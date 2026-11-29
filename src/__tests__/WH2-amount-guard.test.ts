import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { JournalEntryBuilder, MAX_AMOUNT } from '@/services/journal-entry-builder'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'

/**
 * R6 · P2：`Infinity` / `NaN` / 字符串 / 负数 / 1e13 不允许进账。
 *
 * 背景（R2 审查）：`journal_entries.amount` 曾能写进 `Infinity` —— SQLite 的 REAL 接受它，
 * 随后任何 `SUM(amount)` 都变成 Infinity，资产负债表/利润表整张报废，而 `NaN` 只是因为
 * 恰好违反 NOT NULL 才被拦下。修法在 `JournalEntryBuilder.normalize()`（process/update 的
 * 必经入口）做有限数 + 量级 + 符号的硬校验。
 *
 * 每条用例都断言「库没有任何变化」：拒绝必须发生在写事务之前，不能留下半截交易。
 */

describe('WH2 金额入口硬校验（Infinity / NaN / 字符串 / 负数 / 1e13）', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let resolve: SubjectResolver
  let txRepo: TransactionRepository
  let cashId: number

  const counts = async () => ({
    tx: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM transactions'))?.n ?? 0,
    je: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM journal_entries'))?.n ?? 0,
    splits: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM split_transactions'))?.n ?? 0,
  })

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    txRepo = new TransactionRepository(db)
    const accRepo = new AccountRepository(db)
    cashId = await accRepo.create({
      name: '储蓄卡', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
  })

  afterEach(async () => { await db.close() })

  const expenseInput = (amount: any) => ({
    txType: 'expense' as const,
    txDate: '2026-11-15',
    amount: amount as number,
    subjectId: 0,
    accountId: cashId,
  })

  it('Infinity → 拒绝，且库无变化', async () => {
    const before = await counts()
    await expect(builder.process(expenseInput(Infinity)))
      .rejects.toThrow(/有限数字/)
    await expect(builder.process(expenseInput(-Infinity)))
      .rejects.toThrow(/有限数字/)
    expect(await counts()).toEqual(before)
  })

  it('NaN → 拒绝，且库无变化', async () => {
    const before = await counts()
    await expect(builder.process(expenseInput(NaN)))
      .rejects.toThrow(/有限数字/)
    expect(await counts()).toEqual(before)
  })

  it('数字字符串（"100" / "1e13"）→ 拒绝，不做隐式转换', async () => {
    const before = await counts()
    await expect(builder.process(expenseInput('100'))).rejects.toThrow(/必须是数字/)
    await expect(builder.process(expenseInput('1e13'))).rejects.toThrow(/必须是数字/)
    await expect(builder.process(expenseInput(''))).rejects.toThrow(/必须是数字/)
    expect(await counts()).toEqual(before)
  })

  it('负数 → 拒绝', async () => {
    const before = await counts()
    await expect(builder.process(expenseInput(-1))).rejects.toThrow(/不能为负/)
    await expect(builder.process(expenseInput(-0.01))).rejects.toThrow(/不能为负/)
    expect(await counts()).toEqual(before)
  })

  it('超过 1e12 的有限巨值 → 拒绝；正好 1e12 允许边界', async () => {
    const before = await counts()
    await expect(builder.process(expenseInput(1e13))).rejects.toThrow(/超出允许范围/)
    await expect(builder.process(expenseInput(MAX_AMOUNT + 0.01))).rejects.toThrow(/超出允许范围/)
    expect(await counts()).toEqual(before)

    const ok = await builder.process(expenseInput(MAX_AMOUNT))
    expect(ok.transactionId).toBeGreaterThan(0)
  })

  it('二次入口（update）同样拒绝，且旧分录原样保留', async () => {
    const { transactionId } = await builder.process(expenseInput(100))
    const beforeEntries = await txRepo.getJournalEntries(transactionId)
    expect(beforeEntries.length).toBe(2)

    await expect(builder.update(transactionId, expenseInput(Infinity)))
      .rejects.toThrow(/有限数字/)
    await expect(builder.update(transactionId, expenseInput(1e13)))
      .rejects.toThrow(/超出允许范围/)

    const after = await txRepo.getJournalEntries(transactionId)
    expect(after.map(e => e.amount)).toEqual(beforeEntries.map(e => e.amount))
  })

  it('分拆项金额同样校验（Infinity / 负数 / 超界），且不写 split_transactions', async () => {
    const before = await counts()
    const foodId = await resolve.id('50201')
    const shopId = await resolve.id('50301')

    await expect(builder.process({
      txType: 'expense', txDate: '2026-11-15', amount: 200,
      subjectId: 0, accountId: cashId,
      splits: [
        { subjectId: foodId, amount: Infinity },
        { subjectId: shopId, amount: 200 },
      ],
    } as any)).rejects.toThrow(/分拆第 1 项金额/)

    await expect(builder.process({
      txType: 'expense', txDate: '2026-11-15', amount: 200,
      subjectId: 0, accountId: cashId,
      splits: [
        { subjectId: foodId, amount: 100 },
        { subjectId: shopId, amount: -100 },
      ],
    } as any)).rejects.toThrow(/不能为负/)

    expect(await counts()).toEqual(before)
  })

  it('其它金额字段（税前/利息/市值/数量/单价…）同样不许 Infinity 混进来', async () => {
    const before = await counts()
    await expect(builder.process({
      txType: 'salary', txDate: '2026-11-15', amount: 7660,
      subjectId: await resolve.id('40101'), accountId: cashId,
      grossAmount: Infinity, taxAmount: 90, socialAmount: 2250,
    })).rejects.toThrow(/税前工资必须是有限数字/)

    await expect(builder.process({
      txType: 'loan_repay', txDate: '2026-11-15', amount: 1050,
      subjectId: await resolve.id('22101'), accountId: cashId,
      interestAmount: NaN,
    })).rejects.toThrow(/利息必须是有限数字/)

    expect(await counts()).toEqual(before)
  })
})
