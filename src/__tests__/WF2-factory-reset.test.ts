/**
 * WF2 — 「恢复出厂设置」必须真的清空（审查 B P1-A）
 *
 * 旧实现先删 `transactions`，而 `journal_entries` / `amortization_schedules` /
 * `edit_history` / `split_transactions` / `transaction_tags` 的外键是真开着的 →
 * `FOREIGN KEY constraint failed`，一行都没删掉。
 *
 * 这里造一个「什么脏数据都有」的库（交易/分录/分拆/编辑历史/摊销计划/待办/标签关联/
 * 归档孤儿行/自建科目/预算/指标/保存报表），跑 `resetAllData` 后逐表断言 0 行残留，
 * 并断言预置科目被恢复、db_version 保留、归档表被清掉。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { PRESET_SUBJECTS } from '@/database/seed'
import { resetAllData, RESET_TABLE_ORDER } from '@/pages/settings/factory-reset'

let db: TestDatabase
let expenseSubjectId = 0
let assetSubjectId = 0
let accountId = 0
let txId = 0
let txId2 = 0
let tagId = 0
let userSubjectId = 0

async function count(table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

async function tableExists(table: string): Promise<boolean> {
  const row = await db.queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", [table]
  )
  return Number(row?.n ?? 0) > 0
}

/** 造一个「真实用户用过一段时间」的库 */
async function seedDirtyDatabase() {
  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  expenseSubjectId = byCode.get('50201')!
  assetSubjectId = byCode.get('10200')!

  accountId = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['钱包', '10201101', 'cash', assetSubjectId]
  )

  // 用户自建科目（is_system = 0）
  userSubjectId = await db.insert(
    `INSERT INTO accounting_subjects (code, name, level, parent_id, subject_type, is_system, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
    ['50299', '用户自建支出', 2, byCode.get('50200')!, 'expense', 99]
  )

  // 两笔交易 + 分录
  txId = await db.insert(
    'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note) VALUES (?, ?, ?, ?, ?, ?)',
    ['expense', '2026-06-01', 100, expenseSubjectId, accountId, '午饭']
  )
  txId2 = await db.insert(
    'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note) VALUES (?, ?, ?, ?, ?, ?)',
    ['expense', '2026-06-02', 50, userSubjectId, accountId, '打车']
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [txId, null, expenseSubjectId, 'debit', 100, '2026-06-01']
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [txId, accountId, assetSubjectId, 'credit', 100, '2026-06-01']
  )

  // 分拆
  await db.insert(
    'INSERT INTO split_transactions (transaction_id, subject_id, amount, sort_order) VALUES (?, ?, ?, ?)',
    [txId, expenseSubjectId, 100, 0]
  )

  // 编辑历史
  await db.insert(
    'INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (?, ?, ?)',
    [txId, 'user_edit', '{"amount":{"old":1,"new":100}}']
  )

  // 摊销计划（FK → transactions + accounts）
  await db.insert(
    `INSERT INTO amortization_schedules
       (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [txId, accountId, 1200, 12, 100, 12, '2026-06-01']
  )

  // 折旧配置（FK → accounts + subjects, account_id UNIQUE）
  await db.insert(
    `INSERT INTO depreciation_configs
       (account_id, asset_name, original_value, residual_value, useful_months, method, depreciation_subject_id, start_date, is_active)
     VALUES (?, ?, ?, ?, ?, 'straight_line', ?, ?, 1)`,
    [accountId, '笔记本', 6000, 600, 36, byCode.get('15103')!, '2026-06-01']
  )

  // 投资持仓 / 估值（FK → accounts）
  await db.insert(
    'INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost) VALUES (?, ?, ?, ?, ?, ?)',
    [accountId, '2026-01-01', 10, 100, 10, 1000]
  )
  await db.insert(
    'INSERT INTO investment_valuations (l3_subject_id, valuation_date, cost_amount, market_value, unrealized_pnl) VALUES (?, ?, ?, ?, ?)',
    [accountId, '2026-06-01', 1000, 1200, 200]
  )

  // 待办
  await db.insert(
    'INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done) VALUES (?, ?, ?, ?, ?, 0)',
    ['amortization', txId, '摊销房租', 100, '2026-07-01']
  )

  // 标签 + 交易标签关联
  tagId = await db.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['日常', '#007AFF'])
  await db.insert('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [txId, tagId])

  // 预算 / 指标 / 保存报表 / 定期规则
  await db.insert('INSERT INTO budget_overall (monthly_cap, active_month, is_active) VALUES (?, ?, 1)', [5000, '2026-06'])
  await db.insert('INSERT INTO budget_thresholds (subject_id, amount, is_active) VALUES (?, ?, 1)', [expenseSubjectId, 1500])
  await db.insert('INSERT INTO user_indicators (name, formula, decimal_places, is_active) VALUES (?, ?, 2, 1)', ['自定义指标', 'income - expense'])
  await db.insert('INSERT INTO saved_reports (name, filters) VALUES (?, ?)', ['月度支出', '{}'])
  await db.insert(
    `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, account_id, frequency, start_date, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    ['房租', 'expense', 3000, expenseSubjectId, accountId, 'monthly', '2026-06-01']
  )

  // app_settings（db_version + 应用锁）
  await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '2')")
  await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('app_pin', '123456')")

  // 归档表：迁移留下的历史脏行（审查 B 实测重置后仍在）
  await db.execute('CREATE TABLE IF NOT EXISTS amortization_schedules_orphans AS SELECT * FROM amortization_schedules WHERE 0')
  await db.insert(
    `INSERT INTO amortization_schedules_orphans
       (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [0, accountId, 600, 6, 100, 6, '2026-05-01']
  )
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  await seedDirtyDatabase()
})

afterEach(async () => {
  await db.close()
})

describe('P1-A 恢复出厂设置', () => {
  it('脏库重置后所有业务表 0 行残留（旧实现这里会 FOREIGN KEY constraint failed）', async () => {
    // 先确认脏数据真的写进去了
    expect(await count('transactions')).toBe(2)
    expect(await count('journal_entries')).toBe(2)
    const indicatorsBefore = await count('user_indicators')

    const report = await resetAllData(db)

    for (const t of RESET_TABLE_ORDER) {
      // user_indicators 是「预置指标」，清空后会被 seedIndicators 重建，不算用户残留
      if (t === 'user_indicators') continue
      expect({ table: t, rows: await count(t) }).toEqual({ table: t, rows: 0 })
    }
    // 自定义指标被清掉，只剩预置指标
    const indicators = await db.query<{ name: string }>('SELECT name FROM user_indicators')
    expect(indicators.map(i => String(i.name))).not.toContain('自定义指标')
    expect(indicators.length).toBeGreaterThan(0)
    expect(report.deletedByTable.user_indicators).toBe(indicatorsBefore) // 全部清掉后重建预置
    expect(report.deletedByTable.transactions).toBe(2)
    expect(report.deletedByTable.journal_entries).toBe(2)
    expect(report.deletedByTable.split_transactions).toBe(1)
    expect(report.deletedByTable.transaction_tags).toBe(1)
    expect(report.deletedByTable.amortization_schedules).toBe(1)
    expect(report.deletedByTable.pending_items).toBe(1)
    expect(report.deletedByTable.depreciation_configs).toBe(1)
    expect(report.deletedByTable.investment_lots).toBe(1)
    expect(report.deletedByTable.investment_valuations).toBe(1)
    expect(report.deletedByTable.recurring_rules).toBe(1)
    expect(report.deletedByTable.budget_thresholds).toBe(1)
  })

  it('归档表 *_orphans 也被清掉（与「清空全部数据」的承诺一致）', async () => {
    expect(await tableExists('amortization_schedules_orphans')).toBe(true)
    expect(await count('amortization_schedules_orphans')).toBe(1)

    const report = await resetAllData(db)

    expect(report.droppedTables).toContain('amortization_schedules_orphans')
    expect(await tableExists('amortization_schedules_orphans')).toBe(false)
    expect(report.deletedByTable.amortization_schedules_orphans).toBe(1)
  })

  it('预置科目被恢复、用户自建科目被删除', async () => {
    const report = await resetAllData(db)

    expect(report.subjectCount).toBe(PRESET_SUBJECTS.length)
    expect(await count('accounting_subjects')).toBe(PRESET_SUBJECTS.length)

    const codes = await db.query<{ code: string }>('SELECT code FROM accounting_subjects')
    const codeSet = new Set(codes.map(c => String(c.code)))
    for (const s of PRESET_SUBJECTS) expect(codeSet.has(s.code)).toBe(true)
    expect(codeSet.has('50299')).toBe(false) // 用户自建科目已删
    expect(userSubjectId).toBeGreaterThan(0)

    // 预置指标也回来了（user_indicators 被整表清空后重建）
    expect(await count('user_indicators')).toBeGreaterThan(0)
  })

  it('app_settings 只保留 db_version；重置可重复执行（幂等）', async () => {
    const report = await resetAllData(db)

    expect(report.keptKeys).toEqual(['db_version'])
    const row = await db.queryOne<{ value: string }>("SELECT value FROM app_settings WHERE key = 'db_version'")
    expect(row?.value).toBe('2')

    // 再跑一次不炸
    const again = await resetAllData(db)
    expect(again.subjectCount).toBe(PRESET_SUBJECTS.length)
    expect(await count('transactions')).toBe(0)
  })

  it('重置后仍然可以正常记账（库是可用的，不是清成空壳）', async () => {
    await resetAllData(db)

    const subs = await db.query<{ id: number; code: string }>(
      "SELECT id, code FROM accounting_subjects WHERE code = '50201'"
    )
    expect(subs.length).toBe(1)

    const newAccountId = await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['新钱包', '10201102', 'cash', 1]
    )
    const newTxId = await db.insert(
      'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note) VALUES (?, ?, ?, ?, ?, ?)',
      ['expense', '2026-07-01', 20, subs[0].id, newAccountId, '重置后第一笔']
    )
    expect(newTxId).toBeGreaterThan(0)
    expect(await count('transactions')).toBe(1)
  })
})
