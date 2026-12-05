/**
 * WA2-P2 —— schema v4：`transactions.source` + 历史「单腿期初凭证」幂等修复
 *
 * 复现口径：`docs/RELEASE-REVIEW/R3-accounting.md` §2 F1
 *   老版本 setup 写入 4 条单腿凭证（资产/负债各一条 + 一条期初净资产），逐笔借贷不等；
 *   修复后要求：每张凭证自平、全库借贷相等、重复跑不变、老数据（已平衡的凭证）不被碰。
 */
import { describe, it, expect } from 'vitest'
import initSqlJs from 'sql.js'
import { resolve } from 'node:path'
import { SCHEMA_V1_SQL, SCHEMA_V3_SNAPSHOT_SQL, SCHEMA_SQL } from '@/database/schema'
import { seedDatabase } from '@/database/seed'
import { runMigrations, detectVersion, DB_VERSION } from '@/database/migrations'
import type { IDatabase } from '@/database'

const DIST = resolve(process.cwd(), 'node_modules/sql.js/dist')
const round2 = (n: number) => Math.round((n || 0) * 100) / 100

class MemDb implements IDatabase {
  db: any = null

  async init() {
    const SQL = await initSqlJs({ locateFile: (f: string) => resolve(DIST, f) })
    this.db = new SQL.Database()
    this.db.run('PRAGMA foreign_keys = ON')
  }
  async close() { this.db?.close(); this.db = null }
  async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: T[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>
      const mapped: Record<string, unknown> = {}
      for (const key of Object.keys(row)) {
        mapped[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = row[key]
      }
      out.push(mapped as T)
    }
    stmt.free()
    return out
  }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows.length ? rows[0] : null
  }
  async insert(sql: string, params?: any[]): Promise<number> {
    this.db.run(sql, params)
    return (this.db.exec('SELECT last_insert_rowid() as id')[0]?.values[0]?.[0] as number) ?? 0
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.run('BEGIN')
    try { const r = await fn(); this.db.run('COMMIT'); return r }
    catch (e) { this.db.run('ROLLBACK'); throw e }
  }
  raw(sql: string, params?: any[]): any[] {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: any[] = []
    while (stmt.step()) out.push(stmt.getAsObject())
    stmt.free()
    return out
  }
  cols(table: string): string[] {
    return this.raw(`PRAGMA table_info(${table})`).map(c => String(c.name))
  }
}

async function subjectId(db: MemDb, code: string): Promise<number> {
  const row = await db.queryOne<{ id: number }>('SELECT id FROM accounting_subjects WHERE code = ?', [code])
  return Number(row!.id)
}

/** 造「老版本 setup」的期初数据：每账户一条单腿 + 一条期初净资产单腿（全部借贷不等） */
async function seedLegacyOpening(db: MemDb) {
  const date = '2026-10-31'
  const bank = await db.insert(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('活期','10201901','checking', ?)",
    [await subjectId(db, '10201')])
  const cash = await db.insert(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('现金','10100901','cash', ?)",
    [await subjectId(db, '10100')])
  const card = await db.insert(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('信用卡','20100901','credit_card', ?)",
    [await subjectId(db, '20100')])

  const legs = [
    { subject: '10201', account: bank, dir: 'debit', amount: 5000 },
    { subject: '10100', account: cash, dir: 'debit', amount: 200 },
    { subject: '20100', account: card, dir: 'credit', amount: 2000 },
  ]
  for (const l of legs) {
    const sid = await subjectId(db, l.subject)
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES ('transfer', ?, ?, ?, ?, '期初余额')`,
      [date, l.amount, sid, l.account])
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, ?, ?)`, [txId, l.account, sid, l.dir, l.amount, date])
  }
  // 期初净资产（单腿）
  const eq = await subjectId(db, '30100')
  const eqTx = await db.insert(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
     VALUES ('transfer', ?, 3200, ?, '期初净资产（自动计算）')`, [date, eq])
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, 'credit', 3200, ?)`, [eqTx, eq, date])

  // 另一天：已经平衡的期初凭证（账户页路径写的 Dr 账户 / Cr 301）—— 不该被碰
  const date2 = '2026-11-15'
  const fund = await db.insert(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('货基','10300901','money_market', ?)",
    [await subjectId(db, '10300')])
  const okTx = await db.insert(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('transfer', ?, 1000, ?, ?, '期初余额')`, [date2, await subjectId(db, '10300'), fund])
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, 'debit', 1000, ?)`, [okTx, fund, await subjectId(db, '10300'), date2])
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, 'credit', 1000, ?)`, [okTx, eq, date2])

  return { date, date2, okTx }
}

async function ledgerDiff(db: MemDb): Promise<number> {
  const row = db.raw(
    `SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE 0 END) AS dr,
            SUM(CASE WHEN direction='credit' THEN amount ELSE 0 END) AS cr FROM journal_entries`)[0]
  return round2(Number(row.dr) - Number(row.cr))
}

describe('WA2-P2 schema v4：加列 + 单腿期初凭证幂等修复', () => {
  it('真 v1 库 → v4：4 条单腿合并成 1 张平衡凭证，全库借贷相等，跑三次不变', async () => {
    const db = new MemDb()
    await db.init()
    await db.execute(SCHEMA_V1_SQL)
    await seedDatabase(db)
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '1')")
    const { okTx } = await seedLegacyOpening(db)

    // 迁移前：v1 结构没有 source，且全库借贷不平
    expect(db.cols('transactions')).not.toContain('source')
    expect(db.cols('transactions')).not.toContain('deleted_at')
    const beforeDiff = await ledgerDiff(db)
    const beforeCols = db.cols('transactions')
    // F1 的形态：**全库合计是平的**，但每一张凭证各自借贷不等（删掉任意一张就永久不平）
    expect(beforeDiff).toBe(0)
    const beforeUnbalanced = db.raw(
      `SELECT t.id AS id FROM transactions t JOIN journal_entries je ON je.transaction_id = t.id
        GROUP BY t.id
       HAVING ABS(SUM(CASE WHEN je.direction='debit' THEN je.amount ELSE 0 END)
                - SUM(CASE WHEN je.direction='credit' THEN je.amount ELSE 0 END)) >= 0.005`
    )
    expect(beforeUnbalanced.length).toBe(4)

    await runMigrations(db)

    const afterCols = db.cols('transactions')
    // eslint-disable-next-line no-console
    console.log(`[WA2-P2] transactions 列 v1=${JSON.stringify(beforeCols)}`)
    // eslint-disable-next-line no-console
    console.log(`[WA2-P2] transactions 列 v4=${JSON.stringify(afterCols)}`)
    // eslint-disable-next-line no-console
    console.log(`[WA2-P2] transactions 列 diff：新增 ${JSON.stringify(afterCols.filter(c => !beforeCols.includes(c)))}`
      + `｜迁移前借贷差 ${beforeDiff} → 迁移后 ${await ledgerDiff(db)}`)
    expect(afterCols).toContain('source')
    expect(afterCols).toContain('deleted_at')
    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(DB_VERSION).toBe(6)

    // 全库借贷相等
    expect(await ledgerDiff(db)).toBe(0)

    // 每张凭证都自平
    const perTx = await db.query<any>(
      `SELECT t.id AS id, t.source AS source,
              SUM(CASE WHEN je.direction='debit' THEN je.amount ELSE 0 END) AS dr,
              SUM(CASE WHEN je.direction='credit' THEN je.amount ELSE 0 END) AS cr
         FROM transactions t JOIN journal_entries je ON je.transaction_id = t.id
        GROUP BY t.id ORDER BY t.id`
    )
    // eslint-disable-next-line no-console
    console.log('[WA2-P2] 迁移后凭证 =', JSON.stringify(perTx))
    for (const r of perTx) expect(round2(Number(r.dr) - Number(r.cr)), `凭证 #${r.id} 不平`).toBe(0)

    // 期初凭证被标记为 opening；合并后只剩 1 张（另一天那张已平衡的整体不动）
    const opening = perTx.filter(r => r.source === 'opening')
    expect(opening).toHaveLength(2)   // 合并后的 10-31 一张 + 未被动过的 11-15 一张
    // 11-15 那张保持原 id、原金额
    const untouched = await db.query<any>('SELECT id FROM transactions WHERE id = ?', [okTx])
    expect(untouched).toHaveLength(1)

    // 301 余额 = 净值（5200 − 2000 + 1000 = 4200）
    const eq301 = await db.queryOne<any>(
      `SELECT SUM(CASE WHEN je.direction='credit' THEN je.amount ELSE -je.amount END) AS bal
         FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
        WHERE je.subject_id = ?`, [await subjectId(db, '30100')])
    expect(round2(Number(eq301.bal))).toBe(4200)

    // 审计留痕
    const history = await db.query<any>("SELECT change_reason AS r FROM edit_history")
    expect(history.some((h: any) => h.r === 'opening_balance_repaired')).toBe(true)

    // 幂等：再跑两次，结构/行数/金额都不再变化
    const snap = {
      txs: db.raw('SELECT id, tx_type, amount, source FROM transactions ORDER BY id'),
      entries: db.raw('SELECT id, transaction_id, subject_id, direction, amount FROM journal_entries ORDER BY id'),
      history: db.raw('SELECT id, transaction_id, change_reason FROM edit_history ORDER BY id'),
      indexes: db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name"),
    }
    await runMigrations(db)
    await runMigrations(db)
    expect(db.raw('SELECT id, tx_type, amount, source FROM transactions ORDER BY id')).toEqual(snap.txs)
    expect(db.raw('SELECT id, transaction_id, subject_id, direction, amount FROM journal_entries ORDER BY id'))
      .toEqual(snap.entries)
    expect(db.raw('SELECT id, transaction_id, change_reason FROM edit_history ORDER BY id')).toEqual(snap.history)
    expect(db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")).toEqual(snap.indexes)
    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(await ledgerDiff(db)).toBe(0)

    await db.close()
  })

  it('v3 快照 → v4：只加 source 列，数据一行不动', async () => {
    const db = new MemDb()
    await db.init()
    await db.execute(SCHEMA_V3_SNAPSHOT_SQL)
    await seedDatabase(db)
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '3')")
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('setup_completed', '1')")
    // v3 里的正常手工交易
    const sid = await subjectId(db, '50201')
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
       VALUES ('expense', '2026-06-01', 88, ?, '普通支出')`, [sid])
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, 'debit', 88, '2026-06-01')`, [txId, sid])
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, 'credit', 88, '2026-06-01')`, [txId, await subjectId(db, '10100')])

    const before = db.raw('SELECT id, tx_type, amount, note FROM transactions ORDER BY id')
    await runMigrations(db)

    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(db.cols('transactions')).toContain('source')
    expect(db.raw('SELECT id, tx_type, amount, note FROM transactions ORDER BY id')).toEqual(before)
    const src = await db.queryOne<any>('SELECT source AS s FROM transactions WHERE id = ?', [txId])
    expect(src.s).toBe('manual')
    // 没有期初凭证 → 不做修复，也不该凭空产生 edit_history
    expect(db.raw('SELECT id FROM edit_history')).toHaveLength(0)
    expect(await ledgerDiff(db)).toBe(0)

    await db.close()
  })

  it('新库（SCHEMA_SQL）本身就带 source 列，DEFAULT manual', async () => {
    const db = new MemDb()
    await db.init()
    await db.execute(SCHEMA_SQL)
    await seedDatabase(db)
    const cols = db.raw('PRAGMA table_info(transactions)')
    const source = cols.find((c: any) => c.name === 'source')
    expect(source).toBeTruthy()
    expect(Number(source.notnull)).toBe(1)
    expect(String(source.dflt_value)).toContain('manual')
    await db.close()
  })
})

