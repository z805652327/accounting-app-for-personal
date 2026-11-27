import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { BalanceCalculator } from '@/services/balance-calculator'
import { SubjectResolver } from '@/services/subject-resolver'

/**
 * WJ-P —— 报表期间聚合的「期间优先 EXISTS」改造验收（balance-calculator.ts :61 / :79）。
 *
 * 两件事必须同时成立：
 *   1. **零语义变化**：新写法与旧 JOIN 写法在同一批数据上逐行相等（含软删除、孤儿分录）；
 *   2. **执行计划变化**：`journal_entries` 必须由 `entry_date` 索引（idx_je_date）驱动，
 *      而不是"从 transactions 逐行走、再回查 journal_entries(transaction_id)"。
 * 第 2 条写进断言，不做口头结论。
 */

/** 现在的写法（期间发生额） */
const PERIOD_SQL_NEW = `SELECT je.subject_id AS subjectId,
        SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) AS dr,
        SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) AS cr
   FROM journal_entries je
  WHERE EXISTS (
          SELECT 1 FROM transactions t
           WHERE t.id = je.transaction_id AND t.is_deleted = 0)
    AND je.entry_date >= ? AND je.entry_date < ?
  GROUP BY je.subject_id
  ORDER BY je.subject_id`

/** 改造前的写法（JOIN transactions） */
const PERIOD_SQL_OLD = `SELECT je.subject_id AS subjectId,
        SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) AS dr,
        SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) AS cr
   FROM journal_entries je
   JOIN transactions t ON t.id = je.transaction_id
  WHERE t.is_deleted = 0
    AND je.entry_date >= ? AND je.entry_date < ?
  GROUP BY je.subject_id
  ORDER BY je.subject_id`

/** 现在实际发布的期初写法（JOIN，见下方 WJ-P1 第 2 条的理由） */
const OPENING_SQL_SHIPPED = `SELECT je.subject_id AS subjectId,
        SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) AS bal
   FROM journal_entries je
   JOIN transactions t ON t.id = je.transaction_id
  WHERE t.is_deleted = 0
    AND je.entry_date < ?
  GROUP BY je.subject_id
  ORDER BY je.subject_id`

/** 期初改用 EXISTS 的对照写法（实测更慢，所以没有发布；仅用于等价性/计划对照） */
const OPENING_SQL_EXISTS = `SELECT je.subject_id AS subjectId,
        SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) AS bal
   FROM journal_entries je
  WHERE EXISTS (
          SELECT 1 FROM transactions t
           WHERE t.id = je.transaction_id AND t.is_deleted = 0)
    AND je.entry_date < ?
  GROUP BY je.subject_id
  ORDER BY je.subject_id`

interface PlanRow { id: number; parent: number; notused: number; detail: string }

async function plan(db: TestDatabase, sql: string, params: any[]): Promise<string[]> {
  const rows = await db.query<PlanRow>(`EXPLAIN QUERY PLAN ${sql}`, params)
  return rows.map(r => r.detail)
}

describe('WJ-P1 执行计划：journal_entries 由 entry_date 驱动', () => {
  let db: TestDatabase

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
  })
  afterEach(async () => { await db.close() })

  it('期间聚合：新计划走 idx_je_date 范围扫描，transactions 只做 rowid 相关子查询', async () => {
    const lines = await plan(db, PERIOD_SQL_NEW, ['2026-01-01', '2026-02-01'])
    console.log('[WJ-P1] 期间聚合计划 =', JSON.stringify(lines, null, 1))

    // 驱动步骤必须是 journal_entries + entry_date 索引（范围扫描）
    expect(lines[0], '第一条计划必须是驱动表').toMatch(/^SEARCH je USING (COVERING )?INDEX idx_je_date/)
    expect(lines[0]).toContain('entry_date>?')

    // 不得出现"transactions 驱动"的顶层步骤（SEARCH t / SCAN t 的 parent 为 0）
    const rows = await db.query<PlanRow>(`EXPLAIN QUERY PLAN ${PERIOD_SQL_NEW}`, ['2026-01-01', '2026-02-01'])
    const topLevel = rows.filter(r => r.parent === 0).map(r => r.detail)
    expect(topLevel.some(d => /^(SCAN|SEARCH) t\b/.test(d)), `顶层不应由 transactions 驱动：${JSON.stringify(topLevel)}`).toBe(false)

    // 也不应该回退到按 transaction_id 回查
    expect(lines.some(l => /idx_je_transaction/.test(l)), '不应使用 idx_je_transaction 作为驱动路径').toBe(false)

    // 子查询仍然按主键定位交易（语义上需要读 is_deleted）
    expect(lines.some(l => /SEARCH t USING INTEGER PRIMARY KEY/.test(l))).toBe(true)
  })

  it('期初余额：保留 JOIN（EXISTS 版本实测更慢 1.25–1.31×，见注释与汇报）', async () => {
    const shipped = await plan(db, OPENING_SQL_SHIPPED, ['2026-02-01'])
    const exists = await plan(db, OPENING_SQL_EXISTS, ['2026-02-01'])
    console.log('[WJ-P1] 期初 JOIN 计划 =', JSON.stringify(shipped, null, 1))
    console.log('[WJ-P1] 期初 EXISTS 计划 =', JSON.stringify(exists, null, 1))

    // 发布的写法：transactions 走覆盖索引 idx_tx_deleted（is_deleted 在索引里，不回表）
    expect(shipped[0]).toMatch(/^SEARCH t USING COVERING INDEX idx_tx_deleted/)
    expect(shipped.some(l => /^SCAN je\b/.test(l))).toBe(false)

    // 对照：EXISTS 在开放式区间（entry_date < ?）下会全扫 journal_entries，
    // 并对每行做一次 rowid 点查去读 is_deleted —— 12k 交易实测 10.9ms vs JOIN 8.5ms，
    // 强制 INDEXED BY idx_je_date 更差（18.2ms，GROUP BY 需临时 B-tree）。
    expect(exists[0]).toMatch(/^SCAN je USING INDEX idx_je_subject/)
    expect(exists.some(l => /SEARCH t USING INTEGER PRIMARY KEY/.test(l))).toBe(true)
    // 期间聚合（窄区间）才用 EXISTS，因为那时 entry_date 索引能收窄扫描
    expect(shipped[0]).not.toMatch(/idx_je_date/)
  })

  it('对照：改造前的 JOIN 写法确实被 transactions 驱动（这就是 8.92× 的来源）', async () => {
    const lines = await plan(db, PERIOD_SQL_OLD, ['2026-01-01', '2026-02-01'])
    console.log('[WJ-P1] 旧 JOIN 计划 =', JSON.stringify(lines, null, 1))
    expect(lines[0]).toMatch(/^(SEARCH|SCAN) t\b/)
    expect(lines.some(l => /idx_je_transaction/.test(l))).toBe(true)
  })
})

describe('WJ-P2 语义等价：新写法与旧 JOIN 逐行相等', () => {
  let db: TestDatabase
  let resolve: SubjectResolver

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    resolve = new SubjectResolver(db)
    await resolve.preload()
  })
  afterEach(async () => { await db.close() })

  it('软删除交易 / 孤儿分录 / 期间边界：两套 SQL 结果完全一致，且与 calculate() 相符', async () => {
    const cashSub = await resolve.id('10201')
    const incomeSub = await resolve.id('40101')
    const expenseSub = await resolve.id('50201')

    // 交易 1：期间内，正常
    const t1 = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('income', '2026-01-10', 1000, ?)`, [cashSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'debit', 1000, '2026-01-10')`, [t1, cashSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'credit', 1000, '2026-01-10')`, [t1, incomeSub])

    // 交易 2：期间内但已软删除 → 必须被两边同时排除
    const t2 = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, is_deleted, deleted_at)
       VALUES ('expense', '2026-01-12', 400, ?, 1, '2026-01-12')`, [expenseSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'debit', 400, '2026-01-12')`, [t2, expenseSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'credit', 400, '2026-01-12')`, [t2, cashSub])

    // 交易 3：期初（上期）
    const t3 = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('income', '2025-12-05', 700, ?)`, [cashSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'debit', 700, '2025-12-05')`, [t3, cashSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'credit', 700, '2025-12-05')`, [t3, incomeSub])

    // 交易 4：期间边界（2-01 属于下期，不计入）
    const t4 = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('expense', '2026-02-01', 50, ?)`, [expenseSub])
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (?, ?, 'debit', 50, '2026-02-01')`, [t4, expenseSub])

    // 孤儿分录：transaction_id 指向不存在的交易 → INNER JOIN 与 EXISTS 都应排除。
    // 正常的 FK 不允许这种行，这里临时关掉 FK 模拟老库/损坏数据（迁移里也按这个前提处理）。
    await db.execute('PRAGMA foreign_keys = OFF')
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (999999, ?, 'debit', 300, '2026-01-20')`, [expenseSub])
    await db.execute('PRAGMA foreign_keys = ON')

    const params = ['2026-01-01', '2026-02-01']
    const newRows = await db.query<any>(PERIOD_SQL_NEW, params)
    const oldRows = await db.query<any>(PERIOD_SQL_OLD, params)
    console.log('[WJ-P2] 新写法 =', JSON.stringify(newRows))
    console.log('[WJ-P2] 旧写法 =', JSON.stringify(oldRows))
    expect(newRows).toEqual(oldRows)

    const shippedOpening = await db.query<any>(OPENING_SQL_SHIPPED, ['2026-02-01'])
    const existsOpening = await db.query<any>(OPENING_SQL_EXISTS, ['2026-02-01'])
    console.log('[WJ-P2] 期初 JOIN(发布) =', JSON.stringify(shippedOpening),
      'EXISTS(对照) =', JSON.stringify(existsOpening))
    expect(shippedOpening).toEqual(existsOpening)

    // 与 BalanceCalculator 的结果对齐（2 月报表：期初取 1 月及以前，期间取 2 月）
    const calc = new BalanceCalculator(db)
    const balances = await calc.calculate(2026, 2)
    const cash = balances.find(b => b.subjectCode === '10201')!
    const income = balances.find(b => b.subjectCode === '40101')!
    const expense = balances.find(b => b.subjectCode === '50201')!
    console.log('[WJ-P2] calculate(2026,2) 现金 =', cash.closingBalance,
      '收入 =', income.closingBalance, '支出 =', expense.closingBalance)
    expect(cash.closingBalance, '现金 = 期初 700 + 期间 1000（软删除的 400 不计）').toBe(1700)
    expect(income.closingBalance).toBe(1700)
    expect(expense.closingBalance).toBe(50)   // 只有 2-01 那笔；软删除的 400、孤儿 300 都不算
  })

  it('孤儿分录（无对应交易）在两套写法下都不计入余额', async () => {
    const expenseSub = await resolve.id('50201')
    await db.execute('PRAGMA foreign_keys = OFF')
    await db.insert(`INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
                     VALUES (888888, ?, 'debit', 999, '2026-03-05')`, [expenseSub])
    await db.execute('PRAGMA foreign_keys = ON')

    const calc = new BalanceCalculator(db)
    const balances = await calc.calculate(2026, 3)
    const expense = balances.find(b => b.subjectCode === '50201')!
    console.log('[WJ-P2] 只有孤儿分录时 50201 =', expense.closingBalance, expense.debitAmount)
    expect(expense.debitAmount).toBe(0)
    expect(expense.closingBalance).toBe(0)
  })
})
