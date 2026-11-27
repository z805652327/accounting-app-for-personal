/**
 * WP-E · 审查 C（第三轮对抗复核）回归测试
 *
 * C-1  摊销除不尽没有末期倒挤 → 100/3 残差 +0.01、100/6 −0.02、100/7 −0.03，14100 永久不归零
 * C-2  编辑已摊销过的预付摊提 → 计划被重建、remaining_periods 复位 → 同一笔摊两遍
 * C-3  terminate() 无 is_active 守卫 → 二次终止二次冲销（13103 → −12000、50703 → 22000）
 * C-4  depreciation.create() 允许 usefulMonths = 0 → 退化成 1 期一次性提完
 * C-5  setup 负余额写成负金额分录 / 0 余额写成 0 元凭证 / 可重复执行把期初记两遍
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { AmortizationService } from '@/services/amortization.service'
import { DepreciationService } from '@/services/depreciation.service'
import { SetupService } from '@/services/setup.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { addMonths, localDateString } from '@/utils/format'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
const DATE10 = /^\d{4}-\d{2}-\d{2}$/

function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}

describe('审查 C · C-1 摊销末期倒挤（除不尽也要摊平）', () => {
  let db: TestDatabase
  let svc: AmortizationService
  let resolve: SubjectResolver
  let accountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '预付课程', subjectCode: '14100911',
      accountType: 'prepaid', subjectId: await resolve.id('14100'),
    })
  })

  afterEach(async () => { await db.close() })

  /** 造一条「预付」原始交易：Dr 14100 / Cr 银行，金额 = total */
  async function makePrepaidOrigin(total: number): Promise<number> {
    const cash = await new AccountRepository(db).create({
      name: '银行', subjectCode: '10201921',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note)
       VALUES ('prepaid_amortize', ?, ?, ?, ?, ?, '预付')`,
      [monthsAgo(12), total, await resolve.id('14100'), accountId, cash]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, 'debit', ?, ?)`,
      [txId, accountId, await resolve.id('14100'), accountId, total, monthsAgo(12)]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, 'credit', ?, ?)`,
      [txId, cash, await resolve.id('10201'), null, total, monthsAgo(12)]
    )
    return txId
  }

  /** 14100 在该归集账户上的余额（借方 − 贷方） */
  async function prepaidResidual(): Promise<number> {
    const row = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       JOIN accounting_subjects s ON s.id = je.subject_id
       WHERE je.l3_subject_id = ? AND s.code LIKE '141%'`,
      [accountId]
    )
    return round2(row?.bal ?? 0)
  }

  const cases = [
    { total: 100, periods: 3, legacy: [33.33, 33.33, 33.33], legacyResidual: 0.01 },
    { total: 100, periods: 6, legacy: Array(6).fill(16.67), legacyResidual: -0.02 },
    { total: 100, periods: 7, legacy: Array(7).fill(14.29), legacyResidual: -0.03 },
    { total: 1000, periods: 3, legacy: [333.33, 333.33, 333.33], legacyResidual: 0.01 },
  ]

  for (const c of cases) {
    it(`${c.total}/${c.periods} 期：末期倒挤后合计 === 待摊总额，14100 归零（旧口径残差 ${c.legacyResidual}）`, async () => {
      // 「改前」证据：旧实现每期恒定 round2(total/periods)，合计与总额不等
      const legacySum = round2(c.legacy.reduce((s, v) => s + v, 0))
      expect(legacySum).not.toBe(c.total)
      expect(round2(c.total - legacySum)).toBe(c.legacyResidual)

      const originTx = await makePrepaidOrigin(c.total)
      const scheduleId = await svc.create({
        transactionId: originTx, l3SubjectId: accountId,
        totalAmount: c.total, periods: c.periods,
        amountPerPeriod: round2(c.total / c.periods),
        startDate: monthsAgo(c.periods + 1, 1),
      })

      const items = await svc.generatePendingItems(addMonths(monthsAgo(1), 12))
        .then(all => all.filter(i => i.referenceId === scheduleId))
      expect(items.length).toBe(c.periods)

      const sum = round2(items.reduce((s, i) => s + i.amount, 0))
      expect(sum, 'Σ各期必须精确等于待摊总额').toBe(c.total)

      for (const item of items) {
        expect(item.dueDate).toMatch(DATE10)
        await svc.executePending(item)
      }

      // 「改后」：待摊费用彻底摊平，不留尾差、也不为负
      expect((await prepaidResidual()) + 0, '14100 必须归零').toBe(0)

      const credits = await db.queryOne<{ total: number | null }>(
        `SELECT SUM(je.amount) as total FROM journal_entries je
         JOIN accounting_subjects s ON s.id = je.subject_id
         WHERE je.l3_subject_id = ? AND s.code LIKE '141%' AND je.direction = 'credit'`,
        [accountId]
      )
      expect(round2(credits?.total ?? 0)).toBe(c.total)
    })
  }

  it('末期金额 = 应摊总额 − 已摊累计（不是恒定月额）', async () => {
    const originTx = await makePrepaidOrigin(100)
    const scheduleId = await svc.create({
      transactionId: originTx, l3SubjectId: accountId,
      totalAmount: 100, periods: 3, amountPerPeriod: 33.33,
      startDate: monthsAgo(4, 1),
    })
    const items = (await svc.generatePendingItems(addMonths(monthsAgo(1), 12)))
      .filter(i => i.referenceId === scheduleId)

    expect(items.map(i => i.amount)).toEqual([33.33, 33.33, 33.34])
  })

  it('已经摊满后再执行会抛错，不会把 14100 打成负数', async () => {
    const originTx = await makePrepaidOrigin(100)
    const scheduleId = await svc.create({
      transactionId: originTx, l3SubjectId: accountId,
      totalAmount: 100, periods: 3, amountPerPeriod: 33.33,
      startDate: monthsAgo(4, 1),
    })
    const items = (await svc.generatePendingItems(addMonths(monthsAgo(1), 12)))
      .filter(i => i.referenceId === scheduleId)
    for (const item of items) await svc.executePending(item)
    expect(await prepaidResidual()).toBe(0)

    await expect(svc.executePending({ ...items[0], amount: 33.33 }))
      .rejects.toThrow('摊销计划已终止')
  })
})

describe('审查 C · C-2 编辑已摊销的预付不会摊两遍', () => {
  let db: TestDatabase
  let svc: AmortizationService
  let resolve: SubjectResolver
  let accountId: number
  let originTx: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '预付年费', subjectCode: '14100912',
      accountType: 'prepaid', subjectId: await resolve.id('14100'),
    })
    const cash = await new AccountRepository(db).create({
      name: '银行', subjectCode: '10201922',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    const start = monthsAgo(4, 1)
    originTx = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note)
       VALUES ('prepaid_amortize', ?, ?, ?, ?, ?, '预付年费')`,
      [start, 12000, await resolve.id('14100'), accountId, cash]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, 'debit', ?, ?)`,
      [originTx, accountId, await resolve.id('14100'), accountId, 12000, start]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, 'credit', ?, ?)`,
      [originTx, cash, await resolve.id('10201'), null, 12000, start]
    )
  })

  afterEach(async () => { await db.close() })

  it('计划被重建且 remaining_periods 复位后，已摊期数仍然被识别（不再重摊）', async () => {
    const start = monthsAgo(4, 1)
    const scheduleId = await svc.create({
      transactionId: originTx, l3SubjectId: accountId,
      totalAmount: 12000, periods: 12, amountPerPeriod: 1000,
      startDate: start,
    })

    // 摊 2 期（now 取 start+2 个月，第 1、2 期已到期）
    const first = (await svc.generatePendingItems(addMonths(start, 2)))
      .filter(i => i.referenceId === scheduleId)
    expect(first.length).toBe(2)
    for (const item of first) await svc.executePending(item)

    const before = await db.queryOne<any>(
      'SELECT remaining_periods as remainingPeriods FROM amortization_schedules WHERE id = ?', [scheduleId]
    )
    expect(before.remainingPeriods).toBe(10)

    // 模拟 WP-C 的「编辑预付」：删旧计划 + 按全量重建（remaining_periods 复位成 12）
    await db.execute('DELETE FROM amortization_schedules WHERE transaction_id = ?', [originTx])
    const rebuiltId = await db.insert(
      `INSERT INTO amortization_schedules
        (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [originTx, accountId, 12000, 12, 1000, 12, start]
    )

    // 重新生成：只应给出「尚未摊」的第 3、4 期，不能从第 1 期重来
    const again = (await svc.generatePendingItems(addMonths(start, 4)))
      .filter(i => i.referenceId === rebuiltId)
    expect(again.length, '编辑后不应重新摊已摊过的 2 期').toBe(2)
    expect(again[0].dueDate).toBe(addMonths(start, 3))
    expect(again[1].dueDate).toBe(addMonths(start, 4))

    for (const item of again) await svc.executePending(item)

    // 累计摊销 = 4 期 × 1000，14100 剩 8000（旧实现会摊成 -2000）
    const residual = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       JOIN accounting_subjects s ON s.id = je.subject_id
       WHERE je.l3_subject_id = ? AND s.code LIKE '141%'`,
      [accountId]
    )
    expect(round2(residual?.bal ?? 0), '14100 不应转负').toBe(8000)

    const after = await db.queryOne<any>(
      'SELECT remaining_periods as remainingPeriods FROM amortization_schedules WHERE id = ?', [rebuiltId]
    )
    expect(after.remainingPeriods).toBe(8)
  })
})

describe('审查 C · C-3 重复终止有守卫', () => {
  let db: TestDatabase
  let svc: DepreciationService
  let resolve: SubjectResolver
  let accountId: number
  let cfgId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    accountId = await new AccountRepository(db).create({
      name: '笔记本', subjectCode: '13103921',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    cfgId = await svc.create({
      accountId, assetName: '笔记本',
      originalValue: 12000, residualValue: 0, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(1, 1),
    })
  })

  afterEach(async () => { await db.close() })

  async function subjectBalance(code: string): Promise<number> {
    const row = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       JOIN accounting_subjects s ON s.id = je.subject_id
       WHERE s.code = ?`, [code]
    )
    return round2(row?.bal ?? 0)
  }

  it('第二次 terminate 被拒绝，资产与处置损益不会被二次冲销', async () => {
    await svc.terminate(cfgId)

    const assetAfterFirst = await subjectBalance('13103')
    const lossAfterFirst = await subjectBalance('50703')
    expect(assetAfterFirst).toBe(-12000)   // 贷 12000（资产清零）
    expect(lossAfterFirst).toBe(12000)     // 借 12000（全部记损失）

    // 「改前」：第二次终止会再冲一遍 → 13103 = -24000 / 50703 = 24000
    await expect(svc.terminate(cfgId)).rejects.toThrow('已终止')
    expect(await subjectBalance('13103')).toBe(assetAfterFirst)
    expect(await subjectBalance('50703')).toBe(lossAfterFirst)

    const disposeTxs = await db.query<any>(
      `SELECT * FROM transactions WHERE tx_type = 'asset_dispose'`
    )
    expect(disposeTxs.length, '只能有一条终止凭证').toBe(1)
  })
})

describe('审查 C · C-4 折旧配置参数校验', () => {
  let db: TestDatabase
  let svc: DepreciationService
  let resolve: SubjectResolver
  let accountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    accountId = await new AccountRepository(db).create({
      name: '服务器', subjectCode: '13103922',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => { await db.close() })

  const base = () => ({
    accountId,
    assetName: '服务器',
    originalValue: 12000,
    residualValue: 0,
    usefulMonths: 12,
    depreciationSubjectId: 0 as number,
    startDate: monthsAgo(1, 1),
  })

  it('usefulMonths = 0 / 负数 / 非整数一律拒绝（不再退化成 1 期提完）', async () => {
    const depSub = await resolve.id('15103')

    await expect(svc.create({ ...base(), usefulMonths: 0, depreciationSubjectId: depSub }))
      .rejects.toThrow('使用月数必须是大于 0 的整数')
    await expect(svc.create({ ...base(), usefulMonths: -6, depreciationSubjectId: depSub }))
      .rejects.toThrow('使用月数必须是大于 0 的整数')
    await expect(svc.create({ ...base(), usefulMonths: 2.5, depreciationSubjectId: depSub }))
      .rejects.toThrow('使用月数必须是大于 0 的整数')

    const count = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM depreciation_configs')
    expect(count!.cnt, '非法参数不应落库').toBe(0)
  })

  it('原值 <= 0 / 残值 < 0 / 残值 >= 原值 一律拒绝（不再静默产 0 期待办）', async () => {
    const depSub = await resolve.id('15103')

    await expect(svc.create({ ...base(), originalValue: 0, depreciationSubjectId: depSub }))
      .rejects.toThrow('资产原值必须大于 0')
    await expect(svc.create({ ...base(), originalValue: -1000, depreciationSubjectId: depSub }))
      .rejects.toThrow('资产原值必须大于 0')
    await expect(svc.create({ ...base(), residualValue: -1, depreciationSubjectId: depSub }))
      .rejects.toThrow('残值不能为负')
    await expect(svc.create({ ...base(), residualValue: 12000, depreciationSubjectId: depSub }))
      .rejects.toThrow('残值必须小于原值')
    await expect(svc.create({ ...base(), residualValue: 20000, depreciationSubjectId: depSub }))
      .rejects.toThrow('残值必须小于原值')

    const count = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM depreciation_configs')
    expect(count!.cnt).toBe(0)
  })

  it('合法参数仍然可以创建', async () => {
    const id = await svc.create({ ...base(), depreciationSubjectId: await resolve.id('15103') })
    expect(id).toBeGreaterThan(0)
    expect((await svc.findById(id))!.usefulMonths).toBe(12)
  })
})

describe('审查 C · C-5 setup 边界（负余额 / 0 余额 / 重复执行）', () => {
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

  async function entryLines() {
    return db.query<any>(
      `SELECT je.direction, je.amount, s.code FROM journal_entries je
       JOIN accounting_subjects s ON s.id = je.subject_id
       ORDER BY je.id`
    )
  }

  it('负的资产余额写成「贷 资产科目」，不是负金额分录', async () => {
    await svc.execute({
      accounts: [{
        name: '透支卡', accountType: 'cash',
        subjectId: await resolve.id('10100'), balance: -1000,
      }],
      liabilities: [],
    })

    const lines = await entryLines()
    expect(lines.every((l: any) => l.amount > 0), '不允许负金额分录').toBe(true)

    const cash = lines.find((l: any) => l.code === '10100')!
    expect(cash.amount).toBe(1000)
    expect(cash.direction, '资产为负 = 贷方').toBe('credit')

    const debit = lines.filter((l: any) => l.direction === 'debit').reduce((s: number, l: any) => s + l.amount, 0)
    const credit = lines.filter((l: any) => l.direction === 'credit').reduce((s: number, l: any) => s + l.amount, 0)
    expect(round2(debit)).toBe(round2(credit))

    const txs = await db.query<any>('SELECT * FROM transactions')
    expect(txs.every((t: any) => t.amount > 0), '不允许负金额交易').toBe(true)
  })

  it('0 余额只建账户、不写 0 元凭证', async () => {
    await svc.execute({
      accounts: [{
        name: '空账户', accountType: 'cash',
        subjectId: await resolve.id('10100'), balance: 0,
      }],
      liabilities: [],
    })

    const accounts = await db.query<any>('SELECT * FROM accounts')
    expect(accounts.length).toBe(1)          // 账户建了

    const txs = await db.query<any>('SELECT * FROM transactions')
    const lines = await entryLines()
    expect(txs.length, '0 余额不应产生交易').toBe(0)
    expect(lines.length, '0 余额不应产生分录').toBe(0)

    expect(await svc.isSetupComplete()).toBe(true)
  })

  it('重复执行被拒绝，期初不会被记两遍', async () => {
    const input = {
      accounts: [{
        name: '招商银行', accountType: 'checking',
        subjectId: await resolve.id('10201'), balance: 5000,
      }],
      liabilities: [],
    }
    await svc.execute(input)

    const txsOnce = await db.query<any>('SELECT * FROM transactions')
    const accountsOnce = await db.query<any>('SELECT * FROM accounts')

    await expect(svc.execute(input)).rejects.toThrow('已完成资产初始化')
    // 第三次也一样
    await expect(svc.execute(input)).rejects.toThrow('已完成资产初始化')

    const txsTwice = await db.query<any>('SELECT * FROM transactions')
    const accountsTwice = await db.query<any>('SELECT * FROM accounts')
    expect(txsTwice.length, '期初交易不能被记两遍').toBe(txsOnce.length)
    expect(accountsTwice.length).toBe(accountsOnce.length)

    const equity = await db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM journal_entries je
       JOIN accounting_subjects s ON s.id = je.subject_id WHERE s.code = '30100'`
    )
    expect(equity!.cnt).toBe(1)
  })
})
