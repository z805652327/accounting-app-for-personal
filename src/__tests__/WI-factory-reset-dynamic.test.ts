/**
 * WI — 恢复出厂设置的**运行时推导**删除顺序（P1：白名单漂移会让重置整批失败）
 *
 * 旧实现把删除顺序写死成 `RESET_TABLE_ORDER`：
 *   - schema 新增一张未登记的从表（FK→transactions/accounts）→ `DELETE FROM transactions`
 *     被外键打回 → 整段事务回滚 → 用户点「恢复出厂设置」什么都不会发生；
 *   - 未登记的独立表则被静默漏清 → 与「清空全部数据」不符。
 *
 * 现在从 `sqlite_master` + `PRAGMA foreign_key_list` 在运行时求拓扑序。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { PRESET_SUBJECTS } from '@/database/seed'
import {
  resetAllData,
  computeDeleteOrder,
  readDependencyGraph,
  readForeignKeys,
  isDroppableTable,
} from '@/pages/settings/factory-reset'

let db: TestDatabase

async function count(table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`)
  return Number(row?.n ?? 0)
}

async function tableExists(table: string): Promise<boolean> {
  const row = await db.queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", [table]
  )
  return Number(row?.n ?? 0) > 0
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
})

afterEach(async () => {
  await db.close()
})

/** 造「正常用户数据 + 一张未登记从表 + 一张未登记独立表 + 一张未登记 accounts 从表」 */
async function seedWithUnregisteredTables() {
  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  const cash = byCode.get('10201')!
  const expense = byCode.get('50201')!

  const accountId = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['钱包', '10201101', 'cash', cash]
  )
  const txId = await db.insert(
    'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note) VALUES (?, ?, ?, ?, ?, ?)',
    ['expense', '2026-06-01', 100, expense, accountId, '午饭']
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [txId, null, expense, 'debit', 100, '2026-06-01']
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [txId, accountId, cash, 'credit', 100, '2026-06-01']
  )
  await db.insert(
    `INSERT INTO accounting_subjects (code, name, level, parent_id, subject_type, is_system, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
    ['50297', '用户自建', 2, byCode.get('50200')!, 'expense', 97]
  )

  // 未登记从表：FK → transactions（旧实现会在这里整批失败）
  await db.execute(
    `CREATE TABLE coupon_usage (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       transaction_id INTEGER NOT NULL REFERENCES transactions(id),
       note TEXT
     )`
  )
  await db.insert('INSERT INTO coupon_usage (transaction_id, note) VALUES (?, ?)', [txId, '优惠券'])

  // 未登记从表：FK → accounts
  await db.execute(
    `CREATE TABLE account_notes (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       account_id INTEGER NOT NULL REFERENCES accounts(id),
       body TEXT
     )`
  )
  await db.insert('INSERT INTO account_notes (account_id, body) VALUES (?, ?)', [accountId, '备注'])

  // 未登记独立表：无 FK（旧实现会被静默漏清）
  await db.execute('CREATE TABLE note_scratch (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)')
  await db.insert('INSERT INTO note_scratch (body) VALUES (?)', ['草稿'])

  return { accountId, txId }
}

describe('P1 重置：未登记的从表/独立表也不能让重置失败或漏清', () => {
  it('外键图能读到运行时新增的表', async () => {
    await seedWithUnregisteredTables()
    expect(await readForeignKeys(db, 'coupon_usage')).toEqual(['transactions'])
    expect(await readForeignKeys(db, 'account_notes')).toEqual(['accounts'])

    const graph = await readDependencyGraph(db, ['coupon_usage', 'account_notes', 'note_scratch'])
    expect([...graph.get('coupon_usage')!]).toEqual(['transactions'])
    expect([...graph.get('note_scratch')!]).toEqual([])
  })

  it('resetAllData 不会抛 FK 错误，未登记表全部清空', async () => {
    await seedWithUnregisteredTables()

    const report = await resetAllData(db) // 旧实现在这里抛 FOREIGN KEY constraint failed

    expect(await count('coupon_usage')).toBe(0)
    expect(await count('account_notes')).toBe(0)
    expect(await count('note_scratch')).toBe(0)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
    expect(await count('accounts')).toBe(0)

    // 报告要能说清「删了哪些、各删几行」
    expect(report.deletedByTable.coupon_usage).toBe(1)
    expect(report.deletedByTable.account_notes).toBe(1)
    expect(report.deletedByTable.note_scratch).toBe(1)
    expect(report.deletedByTable.transactions).toBe(1)
    expect(report.cycles).toEqual([])
  })

  it('删除顺序里从表必须排在父表前面', async () => {
    await seedWithUnregisteredTables()
    const report = await resetAllData(db)

    const idx = (t: string) => report.deleteOrder.indexOf(t)
    expect(idx('coupon_usage')).toBeGreaterThanOrEqual(0)
    expect(idx('coupon_usage')).toBeLessThan(idx('transactions'))
    expect(idx('account_notes')).toBeLessThan(idx('accounts'))
    // 保留表不参与清空顺序
    expect(report.deleteOrder).not.toContain('accounting_subjects')
    expect(report.deleteOrder).not.toContain('app_settings')
  })

  it('科目只剩预置且 is_system 全为 1；app_settings 只剩 db_version', async () => {
    await seedWithUnregisteredTables()
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('app_pin', '123456')")
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '2')")

    const report = await resetAllData(db)

    expect(await count('accounting_subjects')).toBe(PRESET_SUBJECTS.length)
    expect(report.subjectCount).toBe(PRESET_SUBJECTS.length)

    const nonSystem = await db.queryOne<{ n: number }>(
      'SELECT COUNT(*) AS n FROM accounting_subjects WHERE is_system <> 1'
    )
    expect(Number(nonSystem?.n)).toBe(0)

    const codes = await db.query<{ code: string }>('SELECT code FROM accounting_subjects')
    expect(codes.map(c => c.code)).not.toContain('50297')

    expect(report.keptKeys).toEqual(['db_version'])
    expect(await count('app_settings')).toBe(1)
  })

  it('归档表与迁移残留表仍被 DROP', async () => {
    await seedWithUnregisteredTables()
    await db.execute('CREATE TABLE transactions_orphans AS SELECT * FROM transactions WHERE 0')
    await db.insert('INSERT INTO transactions_orphans (tx_type, tx_date, amount, subject_id) VALUES (?, ?, ?, ?)', ['expense', '2026-01-01', 1, 1])
    await db.execute('CREATE TABLE split_transactions__v2_new (id INTEGER)')

    const report = await resetAllData(db)

    expect(isDroppableTable('transactions_orphans')).toBe(true)
    expect(isDroppableTable('split_transactions__v2_new')).toBe(true)
    expect(report.droppedTables).toEqual(['split_transactions__v2_new', 'transactions_orphans'])
    expect(await tableExists('transactions_orphans')).toBe(false)
    expect(await tableExists('split_transactions__v2_new')).toBe(false)
  })

  it('没有未登记表时也照旧工作（幂等，可重复执行）', async () => {
    await seedWithUnregisteredTables()
    const first = await resetAllData(db)
    const second = await resetAllData(db)

    expect(first.subjectCount).toBe(PRESET_SUBJECTS.length)
    expect(second.subjectCount).toBe(PRESET_SUBJECTS.length)
    expect(second.deletedByTable.transactions).toBe(0)
    expect(await count('accounting_subjects')).toBe(PRESET_SUBJECTS.length)
  })
})

describe('computeDeleteOrder：拓扑排序本身', () => {
  it('子表在前、父表在后（自引用忽略）', () => {
    const graph = new Map<string, Set<string>>([
      ['transactions', new Set(['accounting_subjects', 'accounts'])],
      ['journal_entries', new Set(['transactions', 'accounting_subjects'])],
      ['accounts', new Set(['accounting_subjects'])],
      ['accounting_subjects', new Set(['accounting_subjects'])], // 自引用
      ['tags', new Set<string>()],
    ])
    const { order, cycles } = computeDeleteOrder(
      ['transactions', 'journal_entries', 'accounts', 'accounting_subjects', 'tags'],
      graph
    )
    expect(cycles).toEqual([])
    expect(order.indexOf('journal_entries')).toBeLessThan(order.indexOf('transactions'))
    expect(order.indexOf('transactions')).toBeLessThan(order.indexOf('accounts'))
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('accounting_subjects'))
    expect(order.length).toBe(5)
  })

  it('环：不挂死，按「被引用最少」打破并记录', () => {
    const graph = new Map<string, Set<string>>([
      ['a', new Set(['b'])],
      ['b', new Set(['a'])],
      ['c', new Set(['b'])],
    ])
    const { order, cycles } = computeDeleteOrder(['a', 'b', 'c'], graph)

    expect(order.length).toBe(3)
    expect(cycles.length).toBe(1)
    expect(order).toContain('a')
    expect(order).toContain('b')
    expect(order).toContain('c')
    // c 引用 b，所以 c 必须在 b 之前
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('b'))
  })

  it('引用保留表/不存在表的边不参与排序', () => {
    const graph = new Map<string, Set<string>>([
      ['budget_thresholds', new Set(['accounting_subjects'])],
      ['pending_items', new Set<string>()],
    ])
    const { order } = computeDeleteOrder(['budget_thresholds', 'pending_items'], graph)
    expect(order.length).toBe(2)
  })
})
