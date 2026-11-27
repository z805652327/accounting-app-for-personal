import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { TestDatabase } from './setup'
import { ReportGenerator } from '@/services/report-generator'
import { BalanceCalculator } from '@/services/balance-calculator'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'

/**
 * 桌面端实测的 P0：年末结账（Dr 302 / Cr 301）之后资产负债表不平。
 *
 * 外部 SQL 实证（Lead 直接打开 Electron 落盘的 accounting.db）：
 *   30100 期初净资产  贷方余额  11800（5000 期初 + 6800 结账）
 *   30200 本期结余    贷方余额  −6800（被结账分录借记了 6800）
 *   40101 工资薪金    贷方余额   8000
 *   50201 餐饮        借方余额   1200
 *
 * 报表口径：`本期结余 = 累计损益 + 302余额`
 *   结账前 6800 + 0 = 6800 → 净资产 5000 + 6800 = 11800 ✓
 *   结账后 6800 + (−6800) = 0 → 净资产 11800 + 0 = 11800 ✓
 */

const round2 = (n: number): number => {
  const v = Math.round(n * 100) / 100
  return v === 0 ? 0 : v
}

interface EntrySpec {
  direction: 'debit' | 'credit'
  subjectId: number
  amount: number
  accountId?: number | null
}

describe('WD 年末结账 — P0 资产负债表平衡', () => {
  let db: TestDatabase
  let gen: ReportGenerator
  let resolve: SubjectResolver
  let checkingId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    gen = new ReportGenerator(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    const repo = new AccountRepository(db)
    checkingId = await repo.create({
      name: '招行', subjectCode: '10201901',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
  })

  afterEach(async () => await db.close())

  async function addTx(
    txType: string, date: string, amount: number, subjectId: number,
    entries: EntrySpec[], accountId: number | null = null, note: string | null = null
  ): Promise<number> {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [txType, date, amount, subjectId, accountId, note]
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

  /** 复刻桌面端实测的三笔数据：期初 5000 → 收入 8000 → 支出 1200 */
  async function seedDesktopScenario(): Promise<void> {
    const bank = await resolve.id('10201')
    const equity301 = await resolve.id('30100')
    const income40101 = await resolve.id('40101')
    const expense50201 = await resolve.id('50201')

    await addTx('income', '2026-10-31', 5000, equity301, [
      { direction: 'debit', subjectId: bank, amount: 5000, accountId: checkingId },
      { direction: 'credit', subjectId: equity301, amount: 5000 },
    ], checkingId, '期初余额')

    await addTx('income', '2026-11-10', 8000, income40101, [
      { direction: 'debit', subjectId: bank, amount: 8000, accountId: checkingId },
      { direction: 'credit', subjectId: income40101, amount: 8000 },
    ], checkingId)

    await addTx('expense', '2026-11-15', 1200, expense50201, [
      { direction: 'debit', subjectId: expense50201, amount: 1200 },
      { direction: 'credit', subjectId: bank, amount: 1200, accountId: checkingId },
    ], checkingId)
  }

  /**
   * 复刻 `pages/settings/year-end-close.vue` 的 doClose 写法：
   * 结转 `未结转损益 = 累计损益 + 302余额`，日期 = period 期末，整段在一个事务里。
   */
  async function closeYear(year: number, month = 12): Promise<number> {
    const calc = new BalanceCalculator(db)
    const balances = await calc.calculate(year, month)
    const cumPnl = round2(
      balances.filter(b => b.subjectType === 'income').reduce((s, b) => s + b.closingBalance, 0)
      - balances.filter(b => b.subjectType === 'expense').reduce((s, b) => s + b.closingBalance, 0)
    )
    const bal302 = round2(balances.find(b => b.subjectCode === '30200')?.closingBalance ?? 0)
    const unclosed = round2(cumPnl + bal302)
    const eq301 = await resolve.id('30100')
    const eq302 = await resolve.id('30200')
    const amount = Math.abs(unclosed)
    const isProfit = unclosed > 0
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${new Date(year, month, 0).getDate()}`

    return db.transaction(async () => {
      const txId = await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
         VALUES ('transfer', ?, ?, ?, '年末结账')`,
        [dateStr, amount, eq302]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, 'debit', ?, ?)`,
        [txId, isProfit ? eq302 : eq301, amount, dateStr]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, 'credit', ?, ?)`,
        [txId, isProfit ? eq301 : eq302, amount, dateStr]
      )
      return txId
    })
  }

  /** 反查科目真实余额（报表恒等式的对照项） */
  async function balancesAt(year: number, month: number) {
    const calc = new BalanceCalculator(db)
    const balances = await calc.calculate(year, month)
    const get = (code: string): number => round2(balances.find(b => b.subjectCode === code)?.closingBalance ?? 0)
    const cumPnl = round2(
      balances.filter(b => b.subjectType === 'income').reduce((s, b) => s + b.closingBalance, 0)
      - balances.filter(b => b.subjectType === 'expense').reduce((s, b) => s + b.closingBalance, 0)
    )
    return { get, cumPnl }
  }

  /**
   * 最本质的断言（Lead 指定）：净资产合计 恒等于 301余额 + 302余额 + 累计损益，
   * 且等于资产合计。任何未来的口径改动都必须过这一关。
   */
  async function expectEquityInvariant(year: number, month: number) {
    const bs = await gen.generateBalanceSheet(year, month)
    const { get, cumPnl } = await balancesAt(year, month)
    const expected = round2(get('30100') + get('30200') + cumPnl + get('30300'))

    expect(bs.totalEquity).toBe(expected)
    expect(bs.totalEquity).toBe(bs.totalAssets)          // 资产 = 净资产（无负债场景）
    expect(bs.isBalanced).toBe(true)
    return bs
  }

  // --- a) 结账前平衡（回归保护） --------------------------------------
  it('a) 结账前：期初 5000 + 本期结余 6800 = 11800，平衡', async () => {
    await seedDesktopScenario()

    const bs = await expectEquityInvariant(2026, 12)
    expect(bs.totalAssets).toBe(11800)
    expect(bs.totalLiabilities).toBe(0)
    expect(bs.equity.find(e => e.name === '期初净资产')!.amount).toBe(5000)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(6800)
    expect(bs.totalEquity).toBe(11800)
  })

  // --- b) 结账后平衡 ---------------------------------------------------
  it('b) 结账后：本期结余归零、期初净资产 11800，仍然平衡（旧 bug 会变成 18600）', async () => {
    await seedDesktopScenario()
    await closeYear(2026)

    const bs = await expectEquityInvariant(2026, 12)
    expect(bs.totalAssets).toBe(11800)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(0)
    const equity301 = bs.equity.find(e => e.name === '期初净资产')!.amount
    expect(equity301).toBeGreaterThanOrEqual(11799.99)
    expect(equity301).toBeLessThanOrEqual(11800.01)
    expect(bs.totalEquity).toBe(11800)

    // 旧的覆盖式写法会得到 11800 + 6800 = 18600
    expect(bs.totalEquity).not.toBe(18600)
  })

  it('b2) 302 的真实余额仍然被计入（不是被派生值覆盖掉）', async () => {
    await seedDesktopScenario()
    await closeYear(2026)

    const { get } = await balancesAt(2026, 12)
    // 账面上 302 被借记 6800 → 贷方余额 −6800；报表行 6800 + (−6800) = 0
    expect(get('30200')).toBe(-6800)
    expect(get('30100')).toBe(11800)

    const bs = await gen.generateBalanceSheet(2026, 12)
    // 报表「本期结余」= 累计损益 + 302 余额
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(0)
  })

  // --- c) 连做两年 -----------------------------------------------------
  it('c) 连续两年：每年结账前后都平衡，且结账后「本期结余」归零', async () => {
    await seedDesktopScenario()

    // 第一年
    await expectEquityInvariant(2026, 12)
    await closeYear(2026)
    let bs = await expectEquityInvariant(2026, 12)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(0)
    expect(bs.totalAssets).toBe(11800)

    // 第二年：再记一笔收入 2000
    const bank = await resolve.id('10201')
    const income = await resolve.id('40101')
    await addTx('income', '2027-03-05', 2000, income, [
      { direction: 'debit', subjectId: bank, amount: 2000, accountId: checkingId },
      { direction: 'credit', subjectId: income, amount: 2000 },
    ], checkingId)

    bs = await expectEquityInvariant(2027, 12)
    expect(bs.totalAssets).toBe(13800)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(2000)

    await closeYear(2027)
    bs = await expectEquityInvariant(2027, 12)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(0)
    expect(bs.totalEquity).toBe(13800)
    expect(bs.equity.find(e => e.name === '期初净资产')!.amount).toBe(13800)

    const { get } = await balancesAt(2027, 12)
    expect(get('30200')).toBe(-8800)   // 两年累计损益 8800 全部进了对手方
  })

  // --- d) 亏损年度 -----------------------------------------------------
  it('d) 亏损年度（支出 > 收入）同样平衡，结账分录方向相反', async () => {
    const bank = await resolve.id('10201')
    const equity301 = await resolve.id('30100')
    const income = await resolve.id('40101')
    const expense = await resolve.id('50201')

    await addTx('income', '2026-01-31', 5000, equity301, [
      { direction: 'debit', subjectId: bank, amount: 5000, accountId: checkingId },
      { direction: 'credit', subjectId: equity301, amount: 5000 },
    ], checkingId, '期初余额')
    await addTx('income', '2026-06-10', 500, income, [
      { direction: 'debit', subjectId: bank, amount: 500, accountId: checkingId },
      { direction: 'credit', subjectId: income, amount: 500 },
    ], checkingId)
    await addTx('expense', '2026-06-20', 1500, expense, [
      { direction: 'debit', subjectId: expense, amount: 1500 },
      { direction: 'credit', subjectId: bank, amount: 1500, accountId: checkingId },
    ], checkingId)

    // 结账前：5000 − 1000 = 4000
    let bs = await expectEquityInvariant(2026, 12)
    expect(bs.totalAssets).toBe(4000)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(-1000)

    const txId = await closeYear(2026)
    bs = await expectEquityInvariant(2026, 12)
    expect(bs.totalAssets).toBe(4000)
    expect(bs.equity.find(e => e.name === '本期结余')!.amount).toBe(0)
    expect(bs.totalEquity).toBe(4000)

    // 亏损年度的方向：Dr 301 / Cr 302
    const entries = await db.query<{ direction: string; subjectId: number; amount: number }>(
      'SELECT direction, subject_id, amount FROM journal_entries WHERE transaction_id = ? ORDER BY direction',
      [txId]
    )
    const eq301 = await resolve.id('30100')
    const eq302 = await resolve.id('30200')
    const debit = entries.find(e => e.direction === 'debit')!
    const credit = entries.find(e => e.direction === 'credit')!
    expect(Number(debit.subjectId)).toBe(eq301)
    expect(Number(credit.subjectId)).toBe(eq302)
    expect(debit.amount).toBe(1000)

    // 账面上 302 被贷记 1000 → 贷方余额 +1000
    const { get } = await balancesAt(2026, 12)
    expect(get('30200')).toBe(1000)
  })

  // --- e) 利润表不受结账影响 -------------------------------------------
  it('e) 结账后利润表不变（期间发生额口径，转账不污染 P&L）', async () => {
    await seedDesktopScenario()
    // 收入/支出发生在 11 月；结账凭证落在 12/31（period 期末）
    const novBefore = await gen.generateIncomeStatement(2026, 11)
    const decBefore = await gen.generateIncomeStatement(2026, 12)

    await closeYear(2026)
    const novAfter = await gen.generateIncomeStatement(2026, 11)
    const decAfter = await gen.generateIncomeStatement(2026, 12)

    expect(novAfter.totalIncome).toBe(novBefore.totalIncome)
    expect(novAfter.totalExpense).toBe(novBefore.totalExpense)
    expect(novAfter.netSurplus).toBe(novBefore.netSurplus)
    expect(novAfter.totalIncome).toBe(8000)
    expect(novAfter.totalExpense).toBe(1200)
    expect(novAfter.netSurplus).toBe(6800)

    // 12 月本身没有损益业务，结账（transfer，无 4xxx/5xxx 科目）不该改变它
    expect(decAfter).toEqual(decBefore)
    expect(decAfter.totalIncome).toBe(0)
    expect(decAfter.totalExpense).toBe(0)
    expect(decAfter.netSurplus).toBe(0)

    // 结账凭证是 transfer（无损益科目），不该出现在收入/支出明细里
    expect(decAfter.incomes.some(r => r.name.includes('年末结账'))).toBe(false)
    expect(decAfter.expenses.some(r => r.name.includes('年末结账'))).toBe(false)
  })

  // --- f) 交易层不变 ---------------------------------------------------
  it('f) 结账只新增 1 笔平衡的 transfer，分录日期 = period 期末', async () => {
    await seedDesktopScenario()
    const txCountBefore = (await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM transactions'))!.cnt

    const txId = await closeYear(2026)

    const txCountAfter = (await db.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM transactions'))!.cnt
    expect(txCountAfter).toBe(txCountBefore + 1)

    const tx = await db.queryOne<{ txType: string; txDate: string; amount: number; note: string }>(
      'SELECT tx_type, tx_date, amount, note FROM transactions WHERE id = ?', [txId]
    )
    expect(tx!.txType).toBe('transfer')
    expect(tx!.note).toBe('年末结账')
    expect(tx!.txDate).toBe('2026-12-31')   // 不是"今天"
    expect(tx!.amount).toBe(6800)

    const entries = await db.query<{ direction: string; amount: number; entryDate: string }>(
      'SELECT direction, amount, entry_date FROM journal_entries WHERE transaction_id = ?', [txId]
    )
    expect(entries).toHaveLength(2)
    const dr = entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0)
    const cr = entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
    expect(round2(dr)).toBe(round2(cr))
    expect(entries.every(e => e.entryDate.length === 10)).toBe(true)
    expect(entries.every(e => e.entryDate === '2026-12-31')).toBe(true)
  })

  // --- 页面侧的 5 项修复（页面是 .vue，harness 没装 plugin-vue，用源码契约锁） ---
  describe('year-end-close.vue 契约', () => {
    const src = readFileSync(resolvePath(process.cwd(), 'src/pages/settings/year-end-close.vue'), 'utf8')

    it('结账成功后重新取数（不再是只把 surplus 置 0）', () => {
      expect(src).toMatch(/await loadData\(\)/)
      // 结果行：本轮结转了多少
      expect(src).toContain('lastClosed')
      expect(src).toContain('本轮结转')
    })

    it('交易 + 两条分录 + 编辑历史在同一个事务里', () => {
      expect(src).toMatch(/db\.transaction\(async \(\) => \{/)
      const txFn = src.slice(src.indexOf('async function doClose'))
      expect(txFn.indexOf('db.transaction(')).toBeLessThan(txFn.indexOf('INSERT INTO transactions'))
    })

    it('分录日期用 period 期末，而不是今天', () => {
      expect(src).toContain('periodEndDate')
      expect(src).toMatch(/new Date\(y, m, 0\)/)
      expect(src).not.toMatch(/now\.getDate\(\)/)
    })

    it('重复结账守卫：按年度查 note=年末结账 且未删除', () => {
      expect(src).toContain("note = '年末结账'")
      expect(src).toContain('is_deleted = 0')
      expect(src).toContain('alreadyExists')
    })

    it('预览行显示「将要结转」与「已结转」而不是恒定的 0', () => {
      expect(src).toContain('将要结转')
      expect(src).toContain('已结转')
      expect(src).toContain('unclosed')
    })
  })
})
