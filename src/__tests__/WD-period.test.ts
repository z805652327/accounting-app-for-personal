import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { ReportGenerator } from '@/services/report-generator'
import { BalanceCalculator } from '@/services/balance-calculator'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { addMonths, addDays, localDateString, formatDate, formatMoney } from '@/utils/format'

// ============================================================
// RG-09 / RG-08 / RG-07 — date & money helpers
// ============================================================
describe('format helpers — RG-09 addMonths returns a full date', () => {
  it('appends the last day of the target month (10 chars)', () => {
    expect(addMonths('2026-01', 1)).toBe('2026-02-28')
    expect(addMonths('2026-01', 12)).toBe('2027-01-31')
    expect(addMonths('2026-12', 1)).toBe('2027-01-31')
    expect(addMonths('2026-05', 0)).toBe('2026-05-31')
  })

  it('handles leap years and negative offsets', () => {
    expect(addMonths('2024-01', 1)).toBe('2024-02-29')
    expect(addMonths('2026-01', -1)).toBe('2025-12-31')
    expect(addMonths('2026-03', -3)).toBe('2025-12-31')
  })

  it('accepts full dates and still lands on month end', () => {
    expect(addMonths('2026-01-15', 1)).toBe('2026-02-28')
    expect(addMonths('2026-11-30', 2)).toBe('2027-01-31')
  })

  it('always produces YYYY-MM-DD', () => {
    for (let i = -14; i <= 14; i++) {
      expect(addMonths('2026-01', i)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })
})

describe('format helpers — RG-08 pure date strings never go through UTC', () => {
  it('localDateString keeps local calendar fields for Date input', () => {
    expect(localDateString(new Date(2026, 4, 15, 23, 30))).toBe('2026-05-15')
    expect(localDateString(new Date(2026, 11, 31))).toBe('2026-12-31')
    expect(localDateString(new Date(2026, 0, 1, 1, 0))).toBe('2026-01-01')
  })

  it('localDateString normalises strings without shifting the day', () => {
    expect(localDateString('2026-05-15')).toBe('2026-05-15')
    expect(localDateString('2026-05-15T23:59:59Z')).toBe('2026-05-15')
    expect(localDateString('2026-05')).toBe('2026-05-01')
    expect(localDateString('2026-5-5')).toBe('2026-05-05')
    expect(formatDate('2025-12-20')).toBe('2025-12-20')
  })

  it('addDays crosses month/year boundaries in local time', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-05-01', -1)).toBe('2026-04-30')
    expect(addDays('2026-05-15', 0)).toBe('2026-05-15')
  })
})

describe('format helpers — RG-07 formatMoney keeps the sign', () => {
  it('renders negatives with a leading minus', () => {
    expect(formatMoney(-50)).toBe('-¥50.00')
    expect(formatMoney(-1234.5)).toBe('-¥1234.50')
  })

  it('never renders a negative zero', () => {
    expect(formatMoney(-0.001)).toBe('¥0.00')
  })
})

// ============================================================
// Statement behaviour — period isolation / soft delete / balance
// ============================================================
interface EntrySpec {
  direction: 'debit' | 'credit'
  subjectId: number
  amount: number
  accountId?: number | null
}

describe('WP-D statements', () => {
  let db: TestDatabase
  let gen: ReportGenerator
  let resolve: SubjectResolver
  let repo: AccountRepository
  let checkingId: number
  let fixedAssetAccountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    gen = new ReportGenerator(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    repo = new AccountRepository(db)

    checkingId = await repo.create({
      name: '招行', subjectCode: '10201901',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    fixedAssetAccountId = await repo.create({
      name: 'MacBook', subjectCode: '13103901',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => await db.close())

  async function addTx(
    txType: string, date: string, amount: number, subjectId: number,
    entries: EntrySpec[], accountId: number | null = null
  ): Promise<number> {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
       VALUES (?, ?, ?, ?, ?)`,
      [txType, date, amount, subjectId, accountId]
    )
    for (const e of entries) {
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [txId, e.accountId ?? null, e.subjectId, e.direction, e.amount, date]
      )
    }
    return txId
  }

  // --- RG-02: period isolation ---------------------------------------------
  it('isolates periods: May and June P&L only contain their own month', async () => {
    const income40101 = await resolve.id('40101')
    const expense50201 = await resolve.id('50201')
    const asset10201 = await resolve.id('10201')

    // May: income 10000, expense 200
    await addTx('income', '2026-05-10', 10000, income40101, [
      { direction: 'debit', subjectId: asset10201, amount: 10000, accountId: checkingId },
      { direction: 'credit', subjectId: income40101, amount: 10000 },
    ], checkingId)
    await addTx('expense', '2026-05-20', 200, expense50201, [
      { direction: 'debit', subjectId: expense50201, amount: 200 },
      { direction: 'credit', subjectId: asset10201, amount: 200, accountId: checkingId },
    ], checkingId)
    // June: income 5000 only
    await addTx('income', '2026-06-15', 5000, income40101, [
      { direction: 'debit', subjectId: asset10201, amount: 5000, accountId: checkingId },
      { direction: 'credit', subjectId: income40101, amount: 5000 },
    ], checkingId)

    const may = await gen.generateIncomeStatement(2026, 5)
    expect(may.period).toBe('2026-05')
    expect(may.totalIncome).toBe(10000)   // not 15000
    expect(may.totalExpense).toBe(200)
    expect(may.netSurplus).toBe(9800)

    const june = await gen.generateIncomeStatement(2026, 6)
    expect(june.period).toBe('2026-06')
    expect(june.totalIncome).toBe(5000)   // Jan–May must not leak in
    expect(june.totalExpense).toBe(0)
    expect(june.netSurplus).toBe(5000)

    // Statement rows themselves carry period amounts, not cumulative balances
    const mayIncomeRow = may.incomes.find(i => i.code === '40101')
    expect(mayIncomeRow?.amount).toBe(10000)
    const juneIncomeRow = june.incomes.find(i => i.code === '40101')
    expect(juneIncomeRow?.amount).toBe(5000)
  })

  it('includeOpening=false really drops opening balances', async () => {
    const income40101 = await resolve.id('40101')
    const asset10201 = await resolve.id('10201')
    await addTx('income', '2026-04-10', 8000, income40101, [
      { direction: 'debit', subjectId: asset10201, amount: 8000, accountId: checkingId },
      { direction: 'credit', subjectId: income40101, amount: 8000 },
    ], checkingId)

    const calc = new BalanceCalculator(db)
    const withOpening = await calc.calculate(2026, 5, true)
    const withoutOpening = await calc.calculate(2026, 5, false)
    const a = withOpening.find(b => b.subjectId === income40101)!
    const b = withoutOpening.find(x => x.subjectId === income40101)!
    expect(a.openingBalance).toBe(8000)
    expect(a.closingBalance).toBe(8000)   // cumulative
    expect(b.openingBalance).toBe(0)
    expect(b.closingBalance).toBe(0)      // period only
  })

  // --- RG-03: soft delete --------------------------------------------------
  it('soft-deleted transactions disappear from statements immediately', async () => {
    const expense50201 = await resolve.id('50201')
    const asset10201 = await resolve.id('10201')

    const txId = await addTx('expense', '2026-05-12', 300, expense50201, [
      { direction: 'debit', subjectId: expense50201, amount: 300 },
      { direction: 'credit', subjectId: asset10201, amount: 300, accountId: checkingId },
    ], checkingId)

    const before = await gen.generateIncomeStatement(2026, 5)
    expect(before.totalExpense).toBe(300)
    const cfBefore = await gen.generateCashFlow(2026, 5)
    expect(cfBefore.operatingOutflows.reduce((s, i) => s + i.amount, 0)).toBe(300)

    // Soft delete (WP-B keeps `is_deleted` in sync; reports must honour it)
    await db.execute('UPDATE transactions SET is_deleted = 1 WHERE id = ?', [txId])

    const after = await gen.generateIncomeStatement(2026, 5)
    expect(after.totalExpense).toBe(0)
    expect(after.netSurplus).toBe(0)

    const cfAfter = await gen.generateCashFlow(2026, 5)
    expect(cfAfter.operatingOutflows).toHaveLength(0)
    expect(cfAfter.closingCash).toBe(0)   // cash balance also excludes it

    const calc = new BalanceCalculator(db)
    const balances = await calc.calculate(2026, 5)
    expect(balances.find(b => b.subjectId === expense50201)!.debitAmount).toBe(0)
    expect(balances.find(b => b.subjectId === asset10201)!.closingBalance).toBe(0)
  })

  // --- RG-01: balance sheet with fixed assets ------------------------------
  it('balance sheet stays balanced with fixed assets and two depreciation periods', async () => {
    const asset10201 = await resolve.id('10201')
    const equity30100 = await resolve.id('30100')
    const fixed13103 = await resolve.id('13103')   // 电子设备
    const dep15103 = await resolve.id('15103')     // 设备累计折旧
    const depExpense50701 = await resolve.id('50701')

    // Opening net worth 50000 into the bank account
    await addTx('income', '2026-04-01', 50000, equity30100, [
      { direction: 'debit', subjectId: asset10201, amount: 50000, accountId: checkingId },
      { direction: 'credit', subjectId: equity30100, amount: 50000 },
    ], checkingId)

    // Buy a 12000 fixed asset
    await addTx('asset_purchase', '2026-05-02', 12000, fixed13103, [
      { direction: 'debit', subjectId: fixed13103, amount: 12000, accountId: fixedAssetAccountId },
      { direction: 'credit', subjectId: asset10201, amount: 12000, accountId: checkingId },
    ], fixedAssetAccountId)

    // Depreciate 1000/month for two periods (April + May 2026)
    for (const [date, txType] of [['2026-04-30', 'expense'], ['2026-05-31', 'expense']] as const) {
      await addTx(txType, date, 1000, depExpense50701, [
        { direction: 'debit', subjectId: depExpense50701, amount: 1000 },
        { direction: 'credit', subjectId: dep15103, amount: 1000 },
      ])
    }

    const bs = await gen.generateBalanceSheet(2026, 5)

    const originalRow = bs.assets.find(a => a.name === '电子设备')!
    const depRow = bs.assets.find(a => a.name === '设备累计折旧')!
    const netRow = bs.assets.find(a => a.name === '固定资产（净值）')!

    expect(originalRow.amount).toBe(12000)
    // 累计折旧 is stored on an asset-type subject as a credit ⇒ negative balance
    expect(depRow.amount).toBe(-2000)
    // RG-01: net = 原值 − |累计折旧|, and it is NOT 14000 (the add-instead-of-subtract bug)
    expect(netRow.amount).toBe(10000)
    expect(netRow.amount).toBe(originalRow.amount - Math.abs(depRow.amount))
    expect(netRow.amount).not.toBe(14000)

    // 原值明细 + 净值 must not both hit the total (old bug: 48000 → 60000)
    expect(bs.totalAssets).toBe(48000)
    expect(bs.isBalanced).toBe(true)
    expect(bs.totalAssets).toBe(bs.totalLiabilities + bs.totalEquity)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(-2000)
  })

  // --- RG-04: no N+1 -------------------------------------------------------
  it('aggregates balances in a constant number of queries', async () => {
    let queryCount = 0
    const original = db.query.bind(db)
    db.query = (async (sql: string, params?: any[]) => {
      queryCount++
      return original(sql, params)
    }) as typeof db.query

    await gen.generateBalanceSheet(2026, 5)
    // 2 aggregate balance queries + subjects + all-subjects lookup; the old
    // per-subject loop was ~120 subjects × 2 queries.
    expect(queryCount).toBeLessThanOrEqual(8)

    queryCount = 0
    await gen.generateIncomeStatement(2026, 5)
    expect(queryCount).toBeLessThanOrEqual(8)
  })

  // --- RG-05: subject cash-flow category wins over txType -------------------
  it('uses the configured cash_flow_category before falling back to txType', async () => {
    const asset10201 = await resolve.id('10201')
    const investIncome40201 = await resolve.id('40201')  // configured 'investing'

    // txType is 'income' (fallback = operating), but the subject says investing
    await addTx('income', '2026-05-12', 1000, investIncome40201, [
      { direction: 'debit', subjectId: asset10201, amount: 1000, accountId: checkingId },
      { direction: 'credit', subjectId: investIncome40201, amount: 1000 },
    ], checkingId)

    // Unconfigured counter subject (10201) ⇒ fallback keeps operating
    const asset14100 = await resolve.id('14100')
    await addTx('expense', '2026-05-13', 500, asset14100, [
      { direction: 'debit', subjectId: asset14100, amount: 500 },
      { direction: 'credit', subjectId: asset10201, amount: 500, accountId: checkingId },
    ], checkingId)

    const cf = await gen.generateCashFlow(2026, 5)
    const investIn = cf.investingInflows.reduce((s, i) => s + i.amount, 0)
    expect(investIn).toBe(1000)
    expect(cf.operatingInflows).toHaveLength(0)
    expect(cf.operatingOutflows.reduce((s, i) => s + i.amount, 0)).toBe(500)
  })

  // --- RG-06: ordered L1 headers ------------------------------------------
  it('merges L1 headers in code order instead of unshifting them', async () => {
    const asset10201 = await resolve.id('10201')
    const inc40101 = await resolve.id('40101')
    const inc40301 = await resolve.id('40301')

    await addTx('income', '2026-05-05', 100, inc40301, [
      { direction: 'debit', subjectId: asset10201, amount: 100, accountId: checkingId },
      { direction: 'credit', subjectId: inc40301, amount: 100 },
    ], checkingId)
    await addTx('income', '2026-05-06', 200, inc40101, [
      { direction: 'debit', subjectId: asset10201, amount: 200, accountId: checkingId },
      { direction: 'credit', subjectId: inc40101, amount: 200 },
    ], checkingId)

    const inc = await gen.generateIncomeStatement(2026, 5)
    const codes = inc.incomes.map(i => i.code)
    expect(codes).toEqual([...codes].sort())

    // Each L1 header sits directly before its own L2 children
    const headerIdx = inc.incomes.findIndex(i => i.code === '40100')
    expect(headerIdx).toBeGreaterThanOrEqual(0)
    expect(inc.incomes[headerIdx].level).toBe(1)
    expect(inc.incomes[headerIdx + 1].code.startsWith('401')).toBe(true)
    expect(inc.incomes[headerIdx].amount).toBe(200)  // header sums its children
    expect(inc.totalIncome).toBe(300)               // headers are not double counted
  })
})
