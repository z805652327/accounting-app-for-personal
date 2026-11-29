/**
 * WP-E · 独立审查 A（会计正确性）回归测试
 *
 * P1  ：中途改 `useful_months` 会算出两套月额 → 累计折旧超额（原值 12000 被折到 17000+）
 * P2-1：折旧/摊销提前生成"未来日期"的待办 → 落下未来凭证
 * P2-2：`pending.execute()` 不校验状态 → 已忽略（is_done = -1）的项仍能入账、重复扣钱
 * P2-3：`setup` 在「资产 = 负债」（净资产 0）时 `isSetupComplete()` 永远 false
 * P2-4：期初余额被现金流量表算成「经营活动流入」
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { TestDatabase } from './setup'
import { DepreciationService } from '@/services/depreciation.service'
import { AmortizationService } from '@/services/amortization.service'
import { PendingService } from '@/services/pending.service'
import { SetupService } from '@/services/setup.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { ReportGenerator } from '@/services/report-generator'
import { AccountRepository } from '@/repositories/account-repo'
import { addMonths, localDateString, todayStr } from '@/utils/format'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
const DATE10 = /^\d{4}-\d{2}-\d{2}$/

function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}

describe('审查 A · P1 折旧改期不会把累计折旧折过可折旧基数', () => {
  let db: TestDatabase
  let svc: DepreciationService
  let pending: PendingService
  let resolve: SubjectResolver
  let accountId: number

  beforeEach(async () => {
    // 时钟无关（R6）：这些用例依赖「本月这一期尚未到期」，而折旧的到期日是**月末**
    // （addMonths 取目标月最后一天）。在真实时钟下，走进 11-30 这天时本月就到期了 →
    // 待办会多出一期，断言全部漂移。钉到月中，让"本期未到期"这个前提恒成立。
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 15, 10, 0, 0)) // 2026-11-15（月中）
    db = new TestDatabase()
    await db.init()
    svc = new DepreciationService(db)
    pending = new PendingService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '机房设备', subjectCode: '13103901',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => {
    await db.close()
    vi.useRealTimers() // 别污染同文件其它 describe
  })

  it('12 期已提 10 期后改成 36 期：累计折旧恰好等于 原值 − 残值，且永不超过', async () => {
    // 原值 12000 / 残值 0 / 12 期，11 个月前开始（本月这一期还没到期）
    const cfgId = await svc.create({
      accountId, assetName: '机房设备',
      originalValue: 12000, residualValue: 0, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(11, 1),
    })

    const due = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    expect(due.length).toBe(10)          // 每月 1000，已到期 10 期
    for (const item of due) await pending.execute(item)
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(10000)

    // 把期限从 12 改成 36 —— 旧实现会再按 (12000-0)/36=333.33 重算，
    // 累计将达 17000 > 12000（超 5000）
    const nextAmount = await svc.update(cfgId, { usefulMonths: 36 })
    expect(nextAmount).toBe(333.33)

    // ② update() 返回值 === 生成器首期金额（同一公式）
    const future = addMonths(todayStr(), 12)
    const generated = await svc.generatePendingItems(future)
    expect(generated.length).toBeGreaterThan(0)
    expect(generated[0].amount, 'update() 与生成器必须是同一个公式').toBe(nextAmount)
    expect(generated.every(g => g.amount <= round2(12000 - 10000) + 0.005)).toBe(true)

    // 继续提完（把"今天"推到一年后，让剩余期次都已到期）
    for (const item of generated) await svc.executePending(item)

    const accumulated = await svc.getAccumulatedDepreciation(accountId)
    expect(accumulated, '累计折旧必须恰好等于 原值 − 残值').toBe(12000)
    expect(accumulated).toBeLessThanOrEqual(12000)   // 永不超额

    // ③ 提满后再生成 → 0 条
    expect((await svc.generatePendingItems(future)).length).toBe(0)
    expect((await svc.generatePendingItems()).length).toBe(0)
  })

  it('残值非 0 时同样不会折过 原值 − 残值', async () => {
    const repo = new AccountRepository(db)
    const account2 = await repo.create({
      name: '备用设备', subjectCode: '13103902',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    const cfgId = await svc.create({
      accountId: account2, assetName: '备用设备',
      originalValue: 12000, residualValue: 1200, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(11, 1),
    })

    const due = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    await Promise.all(due.map(i => pending.execute(i)))
    const acc1 = await svc.getAccumulatedDepreciation(account2)
    expect(acc1).toBe(9000)

    await svc.update(cfgId, { usefulMonths: 36 })
    const generated = await svc.generatePendingItems(addMonths(todayStr(), 12))
    for (const item of generated) await svc.executePending(item)

    const accumulated = await svc.getAccumulatedDepreciation(account2)
    expect(accumulated).toBe(10800)          // 12000 - 1200
    expect(accumulated).toBeLessThanOrEqual(10800)
  })

  it('【锁定期末行为】月末当天本月这一期到期，因此比月中多 1 期（不是重复计提）', async () => {
    const cfgId = await svc.create({
      accountId, assetName: '机房设备',
      originalValue: 12000, residualValue: 0, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(11, 1),      // 冻结在 11-15 → 2025-12-01 起
    })

    // 月中：本期（11-30 到期）尚未到期 → 10 期
    const midMonth = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    expect(midMonth.length).toBe(10)
    expect(midMonth.some(i => i.dueDate === '2026-11-30')).toBe(false)

    // 走到月末当天：本期到期 → 11 期；多出来的那一期 dueDate 恰是当天
    vi.setSystemTime(new Date(2026, 10, 30, 10, 0, 0))
    const monthEnd = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    expect(monthEnd.length).toBe(midMonth.length + 1)

    const extra = monthEnd.filter(i => !midMonth.some(m => m.dueDate === i.dueDate))
    expect(extra.length).toBe(1)
    expect(extra[0].dueDate).toBe('2026-11-30')
    expect(extra[0].amount).toBe(1000)

    // 所有到期日互不相同（不是同一期被生成两次）
    const dates = monthEnd.map(i => i.dueDate)
    expect(new Set(dates).size).toBe(dates.length)

    // 全部入账后累计折旧仍不超过可折旧基数
    for (const item of monthEnd) await pending.execute(item)
    const accumulated = await svc.getAccumulatedDepreciation(accountId)
    expect(accumulated).toBe(11000)
    expect(accumulated).toBeLessThanOrEqual(12000)
    void cfgId
  })

  it('executePending 拒绝超过剩余可折旧额的金额（脏待办不会把净值折穿）', async () => {
    const cfgId = await svc.create({
      accountId, assetName: '机房设备',
      originalValue: 1000, residualValue: 0, usefulMonths: 10,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(11, 1),
    })
    const first = (await svc.generatePendingItems())[0]
    await svc.executePending(first)

    await expect(svc.executePending({
      ...first,
      amount: 5000,   // 远超剩余可折旧额 900
    })).rejects.toThrow('剩余可折旧额')

    // 提满后继续计提直接失败
    const rest = (await svc.generatePendingItems())
    for (const item of rest) await svc.executePending(item)
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(1000)

    await expect(svc.executePending({ ...first, amount: 100 }))
      .rejects.toThrow('已提满折旧')
    void cfgId
  })
})

describe('审查 A · P2-1 不生成未来日期的待办', () => {
  let db: TestDatabase
  let depSvc: DepreciationService
  let amorSvc: AmortizationService
  let resolve: SubjectResolver

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    depSvc = new DepreciationService(db)
    amorSvc = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
  })

  afterEach(async () => { await db.close() })

  it('折旧：不到期日不生成（期次到期日 = 月末，早于"今天"才返回）', async () => {
    const repo = new AccountRepository(db)
    const accountId = await repo.create({
      name: '本月购入', subjectCode: '13103903',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    const thisMonth = todayStr().slice(0, 7)
    const cfgId = await depSvc.create({
      accountId, assetName: '本月购入',
      originalValue: 1200, residualValue: 0, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: `${thisMonth}-01`,
    })

    // "今天"= 本月 1 日 → 第一期到期日（本月末）还在未来 → 不应生成
    const early = await depSvc.generatePendingItems(`${thisMonth}-01`)
    expect(early.filter(i => i.referenceId === cfgId).length).toBe(0)

    // "今天"= 下月 1 日 → 本月末那期已到期 → 正好 1 期
    const later = await depSvc.generatePendingItems(addMonths(`${thisMonth}-01`, 1))
    const mine = later.filter(i => i.referenceId === cfgId)
    expect(mine.length).toBe(1)
    expect(mine[0].dueDate).toBe(addMonths(`${thisMonth}-01`, 1))

    // 无论怎么生成，都不允许出现晚于"今天"的期次
    for (const item of await depSvc.generatePendingItems()) {
      expect(item.dueDate <= todayStr(), `未来期次 ${item.dueDate}`).toBe(true)
      expect(item.dueDate).toMatch(DATE10)
    }
  })

  it('摊销：同样不生成未来期次', async () => {
    const repo = new AccountRepository(db)
    const accountId = await repo.create({
      name: '预付年费', subjectCode: '14100902',
      accountType: 'prepaid', subjectId: await resolve.id('14100'),
    })
    const dummyTx = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id)
       VALUES ('expense', '2026-01-01', 1, ?)`, [await resolve.id('50101')]
    )
    const thisMonth = todayStr().slice(0, 7)
    const scheduleId = await amorSvc.create({
      transactionId: dummyTx, l3SubjectId: accountId,
      totalAmount: 1200, periods: 12, amountPerPeriod: 100,
      startDate: `${thisMonth}-01`,
    })

    const early = await amorSvc.generatePendingItems(`${thisMonth}-01`)
    expect(early.filter(i => i.referenceId === scheduleId).length).toBe(0)

    const later = await amorSvc.generatePendingItems(addMonths(`${thisMonth}-01`, 2))
    const mine = later.filter(i => i.referenceId === scheduleId)
    expect(mine.length).toBe(2)
    for (const item of mine) expect(item.dueDate).toMatch(DATE10)

    for (const item of await amorSvc.generatePendingItems()) {
      expect(item.dueDate <= todayStr()).toBe(true)
    }
  })
})

describe('审查 A · P2-2 已忽略/已执行的待办不能再入账', () => {
  let db: TestDatabase
  let pending: PendingService
  let resolve: SubjectResolver
  let accountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    pending = new PendingService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '折旧设备', subjectCode: '13103911',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    await new DepreciationService(db).create({
      accountId, assetName: '折旧设备',
      originalValue: 900, residualValue: 0, usefulMonths: 3,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(6),
    })
  })

  afterEach(async () => { await db.close() })

  it('忽略后的待办执行会被拒绝，且不会产生任何交易', async () => {
    const items = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    expect(items.length).toBe(3)
    await pending.dismiss(items[0].id)

    const count = async () => (await db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM transactions'
    ))!.cnt
    const before = await count()

    await expect(pending.execute(items[0])).rejects.toThrow('已忽略')
    expect(await count(), '被忽略的待办不能生成交易').toBe(before)

    const row = await db.queryOne<any>('SELECT is_done FROM pending_items WHERE id = ?', [items[0].id])
    expect(row.isDone).toBe(-1)
  })

  it('已执行的待办重复执行会被拒绝（不会重复扣钱）', async () => {
    const items = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    await pending.execute(items[0])

    const count = async () => (await db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM transactions'
    ))!.cnt
    const afterFirst = await count()

    await expect(pending.execute(items[0])).rejects.toThrow('已执行过')
    expect(await count()).toBe(afterFirst)
  })

  it('不存在的待办 id 直接报错', async () => {
    await expect(pending.execute({
      id: 987654, itemType: 'depreciation', referenceId: 1,
      description: 'x', amount: 1, dueDate: todayStr(), isDone: false, createdAt: todayStr(),
    })).rejects.toThrow('待办不存在')
  })
})

describe('审查 A · P2-3 / P2-4 首次初始化的完成标志与现金流口径', () => {
  let db: TestDatabase
  let svc: SetupService
  let resolve: SubjectResolver

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new SetupService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
  })

  afterEach(async () => { await db.close() })

  it('资产 = 负债（净资产 0）也算初始化完成，标志落在 app_settings', async () => {
    await svc.execute({
      accounts: [{
        name: '现金', accountType: 'cash',
        subjectId: await resolve.id('10100'), balance: 5000,
      }],
      liabilities: [{
        name: '信用卡', accountType: 'credit_card',
        subjectId: await resolve.id('20100'), balance: 5000,
      }],
    })

    const equityId = await resolve.id('30100')
    const equityEntries = await db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM journal_entries WHERE subject_id = ?', [equityId]
    )
    expect(equityEntries!.cnt, '净资产 0 时没有权益分录').toBe(0)

    expect(await svc.isSetupComplete(), '净资产 0 也必须判定为已完成').toBe(true)

    const flag = await db.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'setup_completed'"
    )
    expect(flag?.value).toBe('1')
  })

  it('未初始化时仍然返回 false', async () => {
    expect(await svc.isSetupComplete()).toBe(false)
  })

  it('期初余额不被现金流量表算成经营活动流入', async () => {
    await svc.execute({
      accounts: [{
        name: '招商银行', accountType: 'checking',
        subjectId: await resolve.id('10201'), balance: 10000,
      }],
      liabilities: [],
    })

    // 期初交易不能是 income/expense（会被 classifyCashFlow 归为 operating）
    const txs = await db.query<any>('SELECT tx_type as txType FROM transactions')
    expect(txs.length).toBeGreaterThan(0)
    for (const t of txs) {
      expect(['income', 'expense', 'salary'], `期初用了现金流类型 ${t.txType}`)
        .not.toContain(t.txType)
    }

    // 现金流表把期初余额放进 openingCash，而不是经营流入
    const gen = new ReportGenerator(db)
    const now = new Date()
    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    const cfPrev = await gen.generateCashFlow(prevMonth.getFullYear(), prevMonth.getMonth() + 1)

    // 期初日落在上月末 → 在上月的期间内也不产生任何"现金流"
    expect(cfPrev.operatingInflows, '期初余额不是经营活动流入').toEqual([])
    expect(cfPrev.investingInflows).toEqual([])
    expect(cfPrev.financingInflows).toEqual([])
    expect(cfPrev.netIncrease, '期初余额不产生现金流净变动').toBe(0)

    // 本月的报表：期初余额应该出现在 openingCash，而不是当月流入
    const cfNow = await gen.generateCashFlow(now.getFullYear(), now.getMonth() + 1)
    expect(cfNow.operatingInflows).toEqual([])
    expect(cfNow.netIncrease).toBe(0)
    expect(cfNow.openingCash, '期初余额应落在 openingCash').toBe(10000)
    expect(cfNow.closingCash).toBe(10000)
  })
})
