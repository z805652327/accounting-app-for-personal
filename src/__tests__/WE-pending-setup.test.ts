/**
 * WP-E · 待办（DP-09）与首次初始化（DP-10 / DP-11）
 *
 * DP-09：`dismiss()` 只打标记（is_done = -1），`generateAll()` 按
 *         (item_type, reference_id, due_date) 跳过已忽略/已执行的行 ——
 *         忽略过的待办不会每次刷新都回来。
 * DP-10：期初日期用本地日期工具（不再 setDate(0) + toISOString 差一天）。
 * DP-11：向导先全量校验再入库，整段在事务内，失败可回滚。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { TestDatabase } from './setup'
import { PendingService } from '@/services/pending.service'
import { DepreciationService } from '@/services/depreciation.service'
import { SetupService } from '@/services/setup.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { localDateString } from '@/utils/format'

const DATE10 = /^\d{4}-\d{2}-\d{2}$/

function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}

describe('WP-E 待办（DP-09）', () => {
  let db: TestDatabase
  let pending: PendingService
  let depSvc: DepreciationService
  let resolve: SubjectResolver
  let accountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    pending = new PendingService(db)
    depSvc = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '折旧设备', subjectCode: '13103988',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    await depSvc.create({
      accountId, assetName: '折旧设备',
      originalValue: 900, residualValue: 0, usefulMonths: 3,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: monthsAgo(6),
    })
  })

  afterEach(async () => { await db.close() })

  it('DP-09: 忽略中间一期后，重新生成不会复活，且原记录保留为 is_done = -1', async () => {
    const first = await pending.generateAll()
    const depItems = first.filter(i => i.itemType === 'depreciation')
    expect(depItems.length).toBe(3)

    const target = depItems[1]
    await pending.dismiss(target.id)

    // 行没被删掉，只是打了标记
    const row = await db.queryOne<any>('SELECT is_done FROM pending_items WHERE id = ?', [target.id])
    expect(row, 'DP-09: 忽略不应 DELETE').not.toBeNull()
    expect(row.isDone).toBe(-1)

    expect((await pending.getAll()).length).toBe(2)

    // 重新生成（App 每次启动都会跑）：被忽略那期不能回来
    await pending.generateAll()
    const regenerated = (await pending.getAll()).filter(i => i.itemType === 'depreciation')
    expect(regenerated.length, '被忽略的待办不能重生').toBe(2)
    expect(regenerated.map(i => i.dueDate)).not.toContain(target.dueDate)
    for (const item of regenerated) expect(item.dueDate).toMatch(DATE10)
  })

  it('DP-09: 已执行的待办也不会被重新生成', async () => {
    const items = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    expect(items.length).toBe(3)

    await pending.execute(items[0])

    await pending.generateAll()
    const after = (await pending.getAll()).filter(i => i.itemType === 'depreciation')
    expect(after.length).toBe(2)
    expect(after.map(i => i.dueDate)).not.toContain(items[0].dueDate)

    // 只有一份分录，不会重复入账
    const entries = await db.query<any>(
      `SELECT COUNT(*) as cnt FROM journal_entries WHERE entry_date = ?`, [items[0].dueDate]
    )
    expect(entries[0].cnt).toBe(2)
  })

  it('DP-09: executeAll 返回成功/失败明细，全部成功后待办清空', async () => {
    await pending.generateAll()
    const result = await pending.executeAll()
    expect(result.failed).toEqual([])
    expect(result.executed).toBeGreaterThan(0)
    expect((await pending.getAll()).length).toBe(0)
  })

  it('DP-09: 单条执行失败不会阻断其余待办（fail-soft 且不静默）', async () => {
    const good = await pending.generateAll()
    expect(good.length).toBeGreaterThan(0)

    // 手动塞一条指向不存在引用的待办（模拟脏数据）
    await db.insert(
      `INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done)
       VALUES ('depreciation', 99999, '坏数据', 100, ?, 0)`,
      [monthsAgo(1)]
    )

    const result = await pending.executeAll()
    expect(result.failed.length).toBe(1)
    expect(result.failed[0].error).toContain('折旧配置不存在')
    expect(result.executed).toBeGreaterThan(0)
  })
})

describe('WP-E 首次初始化（DP-10 / DP-11）', () => {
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

  it('DP-10: 期初日期是「上个月最后一天」（本地时区，10 字符）', async () => {
    const then = new Date()
    const expected = localDateString(new Date(then.getFullYear(), then.getMonth(), 0))
    const lastDay = new Date(then.getFullYear(), then.getMonth(), 0).getDate()

    await svc.execute({
      accounts: [{
        name: '招商银行', accountType: 'checking',
        subjectId: await resolve.id('10201'), balance: 5000,
      }],
      liabilities: [],
    })

    const txs = await db.query<any>('SELECT DISTINCT tx_date as txDate FROM transactions')
    expect(txs.length).toBe(1)
    expect(txs[0].txDate, 'DP-10: 不应该因为 toISOString 差一天').toBe(expected)
    expect(txs[0].txDate.length).toBe(10)
    expect(Number(txs[0].txDate.slice(8, 10))).toBe(lastDay)

    const entries = await db.query<any>('SELECT entry_date as entryDate FROM journal_entries')
    for (const e of entries) {
      expect(e.entryDate).toBe(expected)
      expect(e.entryDate).toMatch(DATE10)
    }
  })

  it('DP-11: 名称/科目/余额校验', async () => {
    const checking = await resolve.id('10201')

    await expect(svc.execute({
      accounts: [{ name: '   ', accountType: 'checking', subjectId: checking, balance: 100 }],
      liabilities: [],
    })).rejects.toThrow('账户名称不能为空')

    await expect(svc.execute({
      accounts: [{ name: '坏余额', accountType: 'checking', subjectId: checking, balance: 'abc' as any }],
      liabilities: [],
    })).rejects.toThrow('余额必须是有效数字')

    await expect(svc.execute({
      accounts: [{ name: '无科目', accountType: 'checking', subjectId: 0, balance: 100 }],
      liabilities: [],
    })).rejects.toThrow('请选择所属科目')

    await expect(svc.execute({
      accounts: [{ name: '幽灵科目', accountType: 'checking', subjectId: 999999, balance: 100 }],
      liabilities: [],
    })).rejects.toThrow('科目不存在')
  })

  it('DP-11: 允许负余额；全空表单会被拒绝而不是建出空账户', async () => {
    await expect(svc.execute({
      accounts: [{ name: '', accountType: 'checking', subjectId: 0, balance: 0 }],
      liabilities: [],
    })).rejects.toThrow('请至少填写一个')

    // 余额可以是负数（信用卡/透支）—— 但分录必须是「借 1200」而不是「借 -1200」
    await svc.execute({
      accounts: [],
      liabilities: [{
        name: '信用卡', accountType: 'credit_card',
        subjectId: await resolve.id('20100'), balance: -1200,
      }],
    })
    const accounts = await db.query<any>('SELECT * FROM accounts')
    expect(accounts.length).toBe(1)

    const txs = await db.query<any>('SELECT * FROM transactions')
    // R3-F1（P0）后：一次建账 = **一张平衡凭证**（账户腿 + 301 净资产腿在同一张凭证里），
    // 不再是「账户期初 + 期初净资产对冲」两张单腿凭证（那两张各自借贷不等，删一条账就永久不平）。
    expect(txs.length).toBe(1)
    expect(txs[0].txType, '期初用 opening 类型，现金流分类器对它返回 null').toBe('opening')
    expect(txs[0].source, '期初是系统凭证，仓储层禁止当普通交易改/删').toBe('opening')
    // 审查 C/P2：金额永远取正，方向由「类型基准方向 × 余额符号」决定
    expect(txs.every((t: any) => t.amount > 0), '不允许出现负金额交易').toBe(true)

    const cardSubjectId = await resolve.id('20100')
    const entries = await db.query<any>('SELECT * FROM journal_entries')
    expect(entries.length).toBe(2)
    expect(entries.every((e: any) => e.amount > 0), '不允许出现负金额分录').toBe(true)

    const cardEntry = entries.find((e: any) => e.subjectId === cardSubjectId)!
    expect(cardEntry.amount).toBe(1200)
    expect(cardEntry.direction, '负负债 = 借款减少 = 借方').toBe('debit')

    // 借贷仍然平衡：Dr 20100 1200 / Cr 30100 1200
    const debit = entries.filter((e: any) => e.direction === 'debit').reduce((s: number, e: any) => s + e.amount, 0)
    const credit = entries.filter((e: any) => e.direction === 'credit').reduce((s: number, e: any) => s + e.amount, 0)
    expect(Math.round(debit * 100) / 100).toBe(Math.round(credit * 100) / 100)
  })

  it('DP-11: 事务内出错会整段回滚（不留下半套账户）', async () => {
    const checking = await resolve.id('10201')
    const original = db.insert.bind(db)
    const spy = vi.spyOn(db, 'insert').mockImplementation(async (sql: string, params?: any[]) => {
      if (typeof sql === 'string' && sql.includes('INTO transactions')) {
        throw new Error('boom-inside-transaction')
      }
      return original(sql, params)
    })

    await expect(svc.execute({
      accounts: [{ name: '招商银行', accountType: 'checking', subjectId: checking, balance: 5000 }],
      liabilities: [],
    })).rejects.toThrow('boom-inside-transaction')

    spy.mockRestore()

    const accounts = await db.query<any>('SELECT * FROM accounts')
    const txs = await db.query<any>('SELECT * FROM transactions')
    expect(accounts.length, '回滚后不应留下账户').toBe(0)
    expect(txs.length, '回滚后不应留下交易').toBe(0)
  })
})
