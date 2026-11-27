/**
 * WP-A — Schema v2 契约自检（DB-01/02/03/05/08 的结构面）
 *
 * 这里锁的是 docs/BUGS.md §1 的字面契约：
 *   - 新库一次建成 v2：transactions.deleted_at、frequency 5 值、amortization_schedules.l3 → accounts(id)
 *   - 6 个新索引存在
 *   - 重复执行 SCHEMA_SQL 幂等（schema 层自身安全）
 *
 * 迁移路径（v1 老库 → v2）在 WA-migration.test.ts。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import initSqlJs from 'sql.js'
import { SCHEMA_SQL, SCHEMA_BASE_SQL, SCHEMA_V2_SQL, FREQUENCIES, V2_INDEX_NAMES, V3_INDEX_NAMES } from '@/database/schema'

class RawDB {
  db: any = null
  async init() {
    const SQL = await initSqlJs()
    this.db = new SQL.Database()
    this.db.run('PRAGMA foreign_keys = ON')
  }
  async close() { this.db?.close(); this.db = null }
  async exec(sql: string, params?: any[]) { this.db.run(sql, params) }
  async rows(sql: string, params?: any[]): Promise<any[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: any[] = []
    while (stmt.step()) out.push(stmt.getAsObject())
    stmt.free()
    return out
  }
  async one(sql: string, params?: any[]): Promise<any | null> {
    const r = await this.rows(sql, params)
    return r.length ? r[0] : null
  }
}

async function tableSql(db: RawDB, name: string): Promise<string> {
  const row = await db.one("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?", [name])
  return String(row?.sql ?? '')
}

describe('WP-A schema v2 契约', () => {
  let db: RawDB

  beforeEach(async () => {
    db = new RawDB()
    await db.init()
  })

  afterEach(async () => { await db.close() })

  it('新库 SCHEMA_SQL 直接含 transactions.deleted_at（DB-01）', async () => {
    await db.exec(SCHEMA_SQL)
    const cols = await db.rows('PRAGMA table_info(transactions)')
    const names = cols.map(c => c.name)
    expect(names).toContain('deleted_at')
    // 列类型必须是 TEXT 且可空：软删除时间 YYYY-MM-DD，NULL = 未删除
    const col = cols.find(c => c.name === 'deleted_at')!
    expect(String(col.type).toUpperCase()).toBe('TEXT')
    expect(col.notnull).toBe(0)
  })

  it('deleted_at 可直接写入并被索引覆盖（DB-01 + DB-05）', async () => {
    await db.exec(SCHEMA_SQL)
    await db.exec("INSERT INTO accounting_subjects (code, name, level, subject_type) VALUES ('50101', '房租', 2, 'expense')")
    await db.exec(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, is_deleted, deleted_at)
       VALUES ('expense', '2026-05-15', 100, 1, 1, '2026-05-16')`
    )
    const row = await db.one('SELECT deleted_at FROM transactions WHERE is_deleted = 1')
    expect(row.deleted_at).toBe('2026-05-16')

    const plan = await db.rows(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tx_deleted'"
    )
    expect(plan).toHaveLength(1)
    const idx = await db.one(
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_tx_deleted'"
    )
    expect(idx.sql).toMatch(/transactions\s*\(\s*is_deleted\s*,\s*deleted_at\s*\)/i)
  })

  it('recurring_rules.frequency CHECK 放开到 5 值（DB-02）', async () => {
    await db.exec(SCHEMA_SQL)
    await db.exec("INSERT INTO accounting_subjects (code, name, level, subject_type) VALUES ('50101', '房租', 2, 'expense')")
    const ddl = await tableSql(db, 'recurring_rules')
    for (const f of FREQUENCIES) expect(ddl).toContain(`'${f}'`)
    expect(FREQUENCIES).toEqual(['daily', 'weekly', 'monthly', 'quarterly', 'yearly'])

    // 5 个频率都能真正落库
    for (const [i, freq] of FREQUENCIES.entries()) {
      await db.exec(
        `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date)
         VALUES (?, 'expense', 100, 1, ?, '2026-01-01')`,
        [`规则-${i}`, freq]
      )
    }
    const cnt = await db.one('SELECT COUNT(*) AS cnt FROM recurring_rules')
    expect(cnt.cnt).toBe(5)

    // 非法频率仍被 CHECK 拦住
    await expect(
      db.exec(
        `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date)
         VALUES ('bad', 'expense', 1, 1, 'hourly', '2026-01-01')`
      )
    ).rejects.toThrow()
  })

  it('amortization_schedules.l3_subject_id 的 FK 指向 accounts(id)（DB-03）', async () => {
    await db.exec(SCHEMA_SQL)
    const ddl = await tableSql(db, 'amortization_schedules')
    expect(ddl).toMatch(/FOREIGN KEY\s*\(\s*l3_subject_id\s*\)\s*REFERENCES\s+accounts/i)
    expect(ddl).not.toMatch(/FOREIGN KEY\s*\(\s*l3_subject_id\s*\)\s*REFERENCES\s+accounting_subjects/i)
    // transaction_id 仍是 NOT NULL + FK(transactions.id)
    expect(ddl).toMatch(/FOREIGN KEY\s*\(\s*transaction_id\s*\)\s*REFERENCES\s+transactions/i)
    const cols = await db.rows('PRAGMA table_info(amortization_schedules)')
    expect(cols.find(c => c.name === 'transaction_id')!.notnull).toBe(1)

    // 外键真的按 accounts 校验：#1 科目表存在但 accounts 里没有 → 必须被拦
    await db.exec("INSERT INTO accounting_subjects (code, name, level, subject_type) VALUES ('10201', '活期账户', 2, 'asset')")
    await db.exec("INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('招行', '10201901', 'checking', 1)")
    await db.exec("INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('expense', '2026-01-01', 1200, 1)")

    // 引用一个只存在于 accounting_subjects 的 id → 被拦（说明 FK 已经不看科目表了）
    await expect(
      db.exec(
        `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
         VALUES (1, 999, 1200, 12, 100, 12, '2026-01-01')`
      )
    ).rejects.toThrow()

    // 引用真实账户 id → 通过
    await db.exec(
      `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (1, 1, 1200, 12, 100, 12, '2026-01-01')`
    )
    const cnt = await db.one('SELECT COUNT(*) AS cnt FROM amortization_schedules')
    expect(cnt.cnt).toBe(1)
  })

  it('§1 的 6 个索引全部存在（DB-05）', async () => {
    await db.exec(SCHEMA_SQL)
    const rows = await db.rows("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
    const names = rows.map(r => r.name)
    for (const idx of V2_INDEX_NAMES) expect(names).toContain(idx)
    expect(V2_INDEX_NAMES).toHaveLength(6)
  })

  it('investment_lots 带 transaction_id（v3）：可空、无外键、有 idx_lots_tx', async () => {
    await db.exec(SCHEMA_SQL)
    const cols = await db.rows('PRAGMA table_info(investment_lots)')
    const col = cols.find(c => c.name === 'transaction_id')
    expect(col).toBeTruthy()
    expect(String(col.type).toUpperCase()).toBe('INTEGER')
    // 历史批次没有归属，必须允许 NULL
    expect(col.notnull).toBe(0)

    const ddl = await tableSql(db, 'investment_lots')
    expect(ddl).toMatch(/transaction_id INTEGER/)
    // 刻意不加外键：删除交易由应用层 clearSideEffects 显式清理
    expect(ddl).not.toMatch(/FOREIGN KEY\s*\(\s*transaction_id\s*\)/i)
    // v2 的原外键不受影响
    expect(ddl).toMatch(/FOREIGN KEY\s*\(\s*l3_subject_id\s*\)\s*REFERENCES\s+accounts/i)

    const rows = await db.rows("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
    const names = rows.map(r => r.name)
    for (const idx of V3_INDEX_NAMES) expect(names).toContain(idx)

    // 可空写入 + 事后补归属都成立
    await db.exec("INSERT INTO accounting_subjects (code, name, level, subject_type) VALUES ('12101', '股票', 2, 'asset')")
    await db.exec("INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('华泰', '12101901', 'investment', 1)")
    await db.exec(
      `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (1, '2026-04-01', 100, 10, 100, 1000)`
    )
    const inserted = await db.one('SELECT transaction_id FROM investment_lots')
    expect(inserted.transaction_id).toBeNull()
  })

  it('SCHEMA_SQL 可重复执行且不报错（幂等）', async () => {
    await db.exec(SCHEMA_SQL)
    await db.exec(SCHEMA_SQL)
    await db.exec(SCHEMA_BASE_SQL)
    await db.exec(SCHEMA_V2_SQL)
    const tables = await db.rows("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table'")
    expect(tables[0].cnt).toBeGreaterThanOrEqual(19)
  })

  it('金额列保持 REAL、account_type/tx_type 不加 CHECK（DB-08 的取舍）', async () => {
    await db.exec(SCHEMA_SQL)
    const txCols = await db.rows('PRAGMA table_info(transactions)')
    expect(String(txCols.find(c => c.name === 'amount')!.type).toUpperCase()).toBe('REAL')
    const accCols = await db.rows('PRAGMA table_info(accounts)')
    expect(String(accCols.find(c => c.name === 'account_type')!.type).toUpperCase()).toBe('VARCHAR(20)')
    // 未加 CHECK：仓储层白名单才是唯一裁决点，schema 不做半套校验
    const accDdl = await tableSql(db, 'accounts')
    expect(accDdl).not.toMatch(/CHECK\s*\(\s*account_type/i)
  })
})
