/**
 * WP-A — DB-01/02/03 迁移验收：v1 老库 → v2
 *
 * 必须证明四件事：
 *   1. v1 库能升到 v2（结构和版本号都到位）
 *   2. **数据不丢**：用户账本行数、id、金额、备注、关系全部原样保留
 *      （包括 v1 时期 `transaction_id = 0` 这种历史脏行 —— 迁移不能因为它整段回滚）
 *   3. **幂等**：runMigrations 重复执行不报错、不重复 seed、不重复重建
 *   4. 已是 v2 的库再进 runMigrations 什么都不做（DB-07：不再每次启动重跑 SCHEMA_SQL + seed）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import initSqlJs from 'sql.js'
import { SCHEMA_V1_SQL, SCHEMA_V2_SNAPSHOT_SQL, SCHEMA_SQL, FREQUENCIES, V2_INDEX_NAMES, V3_INDEX_NAMES } from '@/database/schema'
import { runMigrations, detectVersion, DB_VERSION } from '@/database/migrations'
import { H5Database, encodeSnapshot } from '@/database/sqlite-h5'
import { seedDatabase, PRESET_SUBJECTS } from '@/database/seed'
import type { IDatabase } from '@/database'

/** 内存库，行为与生产端一致：snake_case → camelCase、事务、PRAGMA */
class MemDb implements IDatabase {
  db: any = null

  async init() {
    const SQL = await initSqlJs()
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
    try {
      const r = await fn()
      this.db.run('COMMIT')
      return r
    } catch (e) {
      this.db.run('ROLLBACK')
      throw e
    }
  }

  /** 原生读取（绕过 camelCase），用于断言列名 */
  raw(sql: string, params?: any[]): any[] {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: any[] = []
    while (stmt.step()) out.push(stmt.getAsObject())
    stmt.free()
    return out
  }

  tableSql(name: string): string {
    const row = this.raw("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?", [name])[0]
    return String(row?.sql ?? '')
  }

  cols(name: string): string[] {
    return this.raw(`PRAGMA table_info(${name})`).map(c => String(c.name))
  }
}

/**
 * 造一个真实的 v1 老库：v1 结构 + 已 seed 的科目 + 版本号 1 + 用户数据。
 * 数据刻意包含 v1 时期的历史脏数据（amortization_schedules.transaction_id = 0）。
 */
async function buildV1Fixture(opts: { versionRow?: boolean } = {}): Promise<MemDb> {
  const db = new MemDb()
  await db.init()
  await db.execute(SCHEMA_V1_SQL)
  await seedDatabase(db)

  if (opts.versionRow !== false) {
    await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '1')")
  }

  // 账户：招行活期 + 现金
  await db.execute(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('招行活期', '10201901', 'checking', 3)"
  )
  await db.execute(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('钱包', '10100901', 'cash', 1)"
  )

  // 交易：活跃 2 笔 + 软删除 1 笔（v1 只有 is_deleted，没有 deleted_at）
  await db.execute(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('expense', '2026-05-01', 88.88, 46, 1, '房租')`
  )
  await db.execute(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('income', '2026-05-10', 12000, 33, 1, '工资')`
  )
  await db.execute(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note, is_deleted)
     VALUES ('expense', '2026-05-11', 5.5, 46, 2, '待删', 1)`
  )

  // 分录
  await db.execute(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (1, 1, 46, 'credit', 88.88, '2026-05-01')`
  )
  await db.execute(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (2, 1, 33, 'debit', 12000, '2026-05-10')`
  )

  // 定期规则：v1 只允许 3 值，用户存了一条 monthly
  await db.execute(
    `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, account_id, frequency, start_date, last_generated)
     VALUES ('房租', 'expense', 3500, 46, 1, 'monthly', '2026-01-01', '2026-05-01')`
  )
  await db.execute(
    `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date, is_active)
     VALUES ('年终奖', 'income', 30000, 33, 'yearly', '2026-12-31', 0)`
  )

  // 摊销计划：一条正常（l3 = 账户 1），一条历史脏行（transaction_id = 0，JE-06 的产物）。
  // 真实老库里这条脏行是在外键关闭的连接上写进去的（H5/App 早就 ON，Electron 旧版默认 OFF 也能写），
  // 所以这里也先关外键再写，还原真实数据形态。
  await db.execute(
    `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
     VALUES (1, 1, 1200, 12, 100, 9, '2026-01-01')`
  )
  await db.execute('PRAGMA foreign_keys=OFF')
  try {
    await db.execute(
      `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (0, 2, 600, 6, 100, 4, '2026-02-01')`
    )
  } finally {
    await db.execute('PRAGMA foreign_keys=ON')
  }

  // 分拆 / 编辑历史 / 标签（v2 新索引涉及的表）
  await db.execute(
    "INSERT INTO split_transactions (transaction_id, subject_id, amount, note) VALUES (1, 46, 88.88, '全部分摊')"
  )
  await db.execute(
    "INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (1, '改金额', '{\"amount\":[80,88.88]}')"
  )
  await db.execute("INSERT INTO tags (name, color) VALUES ('家庭', '#FF0000')")

  return db
}

const TX_COLS = `id, tx_type, tx_date, amount, subject_id, account_id, note, is_deleted, archived`

describe('WP-A 迁移 v1 → v2', () => {
  let db: MemDb

  beforeEach(async () => { db = await buildV1Fixture() })
  afterEach(async () => { await db.close() })

  it('v1 库能被识别为 v1 并一路升到 v6', async () => {
    expect(await detectVersion(db)).toBe(1)
    await runMigrations(db)
    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(DB_VERSION).toBe(6)

    // 版本号双写：app_settings 与 PRAGMA user_version
    const row = await db.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'db_version'"
    )
    expect(row!.value).toBe(String(DB_VERSION))
    const uv = db.raw('PRAGMA user_version')[0]
    expect(Number(Object.values(uv)[0])).toBe(DB_VERSION)
  })

  it('transactions.deleted_at 加上了，且老行一个不少、数值不变（DB-01）', async () => {
    const before = db.raw(`SELECT ${TX_COLS} FROM transactions ORDER BY id`)

    await runMigrations(db)

    expect(db.cols('transactions')).toContain('deleted_at')
    const after = db.raw(`SELECT ${TX_COLS} FROM transactions ORDER BY id`)
    expect(after).toEqual(before)
    expect(after).toHaveLength(3)

    // 回填契约：v1 的历史软删除行没有时间戳，迁移用 tx_date 补齐；
    // 活跃行的 deleted_at 必须是 NULL（不能被误写）。
    const deletedAt = db.raw('SELECT id, is_deleted, tx_date, deleted_at FROM transactions ORDER BY id')
    const active = deletedAt.filter(r => r.is_deleted === 0)
    expect(active.every(r => r.deleted_at === null)).toBe(true)
    const softDeleted = deletedAt.filter(r => r.is_deleted === 1)
    expect(softDeleted).toHaveLength(1)
    expect(softDeleted[0].deleted_at).toBe(softDeleted[0].tx_date)

    // 新列可写
    await db.execute("UPDATE transactions SET deleted_at = '2026-05-12' WHERE id = 3")
    const updated = db.raw('SELECT deleted_at FROM transactions WHERE id = 3')[0]
    expect(updated.deleted_at).toBe('2026-05-12')
  })

  it('recurring_rules 重建后行数/id/数据不变，且频率放开到 5 值（DB-02）', async () => {
    const before = db.raw(
      'SELECT id, name, tx_type, amount, subject_id, account_id, frequency, start_date, last_generated, is_active FROM recurring_rules ORDER BY id'
    )

    await runMigrations(db)

    const after = db.raw(
      'SELECT id, name, tx_type, amount, subject_id, account_id, frequency, start_date, last_generated, is_active FROM recurring_rules ORDER BY id'
    )
    expect(after).toEqual(before)
    expect(after).toHaveLength(2)

    const ddl = db.tableSql('recurring_rules')
    for (const f of FREQUENCIES) expect(ddl).toContain(`'${f}'`)
    expect(ddl).not.toMatch(/recurring_rules__v2_new/)

    // 升级后 UI 的"每天/每周"能存进去
    for (const freq of ['daily', 'weekly'] as const) {
      await db.execute(
        `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date)
         VALUES (?, 'expense', 10, 46, ?, '2026-06-01')`,
        [`新规则-${freq}`, freq]
      )
    }
    const cnt = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM recurring_rules')
    expect(cnt!.cnt).toBe(4)

    // AUTOINCREMENT 序列没被打回 0
    const nextId = await db.insert(
      `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date)
       VALUES ('续号', 'expense', 1, 46, 'monthly', '2026-06-01')`
    )
    expect(nextId).toBeGreaterThan(4)
  })

  it('amortization_schedules 重建后 FK 指向 accounts(id)，孤儿行归档而非删除（DB-03）', async () => {
    const before = db.raw(
      'SELECT id, transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active FROM amortization_schedules ORDER BY id'
    )
    expect(before).toHaveLength(2)

    await runMigrations(db)

    const after = db.raw(
      'SELECT id, transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active FROM amortization_schedules ORDER BY id'
    )
    // 主表现在只装外键合法的计划（新表 FK 立即检查，transaction_id = 0 的行进不去）
    expect(after).toHaveLength(1)
    expect(after[0].transaction_id).toBe(1)
    expect(after[0]).toEqual(before[0])

    // 孤儿行没有被删掉：原样归档到 <table>_orphans
    const archived = db.raw(
      'SELECT id, transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active FROM amortization_schedules_orphans ORDER BY id'
    )
    expect(archived).toHaveLength(1)
    expect(archived[0]).toEqual(before[1])
    expect(archived[0].transaction_id).toBe(0)

    const ddl = db.tableSql('amortization_schedules')
    expect(ddl).toMatch(/FOREIGN KEY\s*\(\s*l3_subject_id\s*\)\s*REFERENCES\s+accounts/i)
    expect(ddl).not.toMatch(/REFERENCES\s+accounting_subjects/i)
    expect(ddl).toMatch(/FOREIGN KEY\s*\(\s*transaction_id\s*\)\s*REFERENCES\s+transactions/i)

    // 外键在迁移后是开着的：再写一条指向不存在账户的计划会被拦
    await expect(
      db.execute(
        `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
         VALUES (1, 99999, 100, 1, 100, 1, '2026-06-01')`
      )
    ).rejects.toThrow()
  })

  it('l3_subject_id 悬空（v1 里是科目 id、accounts 里没有）时归一成 NULL，不让整行被 FK 拦下（DB-03）', async () => {
    // 真实 v1 数据形态：l3_subject_id 存的是**科目** id（如房租 46），它在 v1 的外键
    // （→ accounting_subjects）下完全合法，但 v2 的外键改指 accounts 之后就成了悬空引用。
    await db.execute(
      `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (1, 46, 300, 3, 100, 2, '2026-03-01')`
    )

    await runMigrations(db)

    const row = db.raw(
      'SELECT l3_subject_id FROM amortization_schedules WHERE total_amount = 300'
    )
    // 行还在（不是孤儿：transaction_id 合法），只是归集账户被归一成 NULL
    expect(row).toHaveLength(1)
    expect(row[0].l3_subject_id).toBeNull()
    const archived = db.raw("SELECT COUNT(*) AS c FROM amortization_schedules_orphans WHERE total_amount = 300")
    expect(archived[0].c).toBe(0)
  })

  it('分派 6 个 v2 索引，且外键恢复为 ON（DB-05 + DB-06）', async () => {
    await runMigrations(db)
    const rows = db.raw("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
    const names = rows.map(r => String(r.name))
    for (const idx of V2_INDEX_NAMES) expect(names).toContain(idx)

    const fk = db.raw('PRAGMA foreign_keys')[0]
    expect(Number(Object.values(fk)[0])).toBe(1)
  })

  it('不重复 seed，也不覆盖用户改过的科目（DB-07）', async () => {
    // 用户改名 + 删掉一个预置科目，并自建一个科目
    await db.execute("UPDATE accounting_subjects SET name = '房租（我改过）' WHERE code = '50101'")
    await db.execute("DELETE FROM accounting_subjects WHERE code = '59901'")
    await db.execute(
      "INSERT INTO accounting_subjects (code, name, level, subject_type, is_system) VALUES ('59902', '自建科目', 2, 'expense', 0)"
    )
    const before = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM accounting_subjects')

    await runMigrations(db)

    const after = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM accounting_subjects')
    // 被删掉的预置科目不会被迁移"复活"，行数不变
    expect(after!.cnt).toBe(before!.cnt)

    const renamed = await db.queryOne<{ name: string }>(
      "SELECT name FROM accounting_subjects WHERE code = '50101'"
    )
    expect(renamed!.name).toBe('房租（我改过）')

    const deleted = await db.queryOne<{ id: number }>(
      "SELECT id FROM accounting_subjects WHERE code = '59901'"
    )
    expect(deleted).toBeNull()
  })

  it('重复执行幂等：结构和数据都不再变化（DB-01）', async () => {
    await runMigrations(db)
    const snapshot1 = {
      subjects: db.raw('SELECT id, code, name, parent_id FROM accounting_subjects ORDER BY id'),
      tx: db.raw(`SELECT ${TX_COLS}, deleted_at FROM transactions ORDER BY id`),
      rules: db.raw('SELECT * FROM recurring_rules ORDER BY id'),
      amort: db.raw('SELECT * FROM amortization_schedules ORDER BY id'),
      indexes: db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name"),
      tables: db.raw("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"),
    }

    await runMigrations(db)
    await runMigrations(db)

    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(db.raw('SELECT id, code, name, parent_id FROM accounting_subjects ORDER BY id'))
      .toEqual(snapshot1.subjects)
    expect(db.raw(`SELECT ${TX_COLS}, deleted_at FROM transactions ORDER BY id`)).toEqual(snapshot1.tx)
    expect(db.raw('SELECT * FROM recurring_rules ORDER BY id')).toEqual(snapshot1.rules)
    expect(db.raw('SELECT * FROM amortization_schedules ORDER BY id')).toEqual(snapshot1.amort)
    expect(db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name"))
      .toEqual(snapshot1.indexes)
    expect(db.raw("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"))
      .toEqual(snapshot1.tables)
  })

  it('没有 db_version 但有 PRAGMA user_version=1 的老库同样能升级', async () => {
    const legacy = await buildV1Fixture({ versionRow: false })
    try {
      await legacy.execute('PRAGMA user_version = 1')
      expect(await detectVersion(legacy)).toBe(1)

      await runMigrations(legacy)

      expect(await detectVersion(legacy)).toBe(DB_VERSION)
      expect(legacy.cols('transactions')).toContain('deleted_at')
      const txCnt = (await legacy.queryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM transactions'
      ))!.cnt
      expect(txCnt).toBe(3)
    } finally {
      await legacy.close()
    }
  })
})

/**
 * 造一个真实的 v2 库：v2 结构（冻结快照）+ 已 seed + 版本号 2 + 投资批次数据。
 * 用来验证 v2 → v3 这条链路（v1 → v2 已在别处覆盖）。
 * 批次刻意造「同一账户、同一天的两笔买入」—— 正是缺 transaction_id 时会被删错批次的场景。
 */
async function buildV2Fixture(): Promise<MemDb> {
  const db = new MemDb()
  await db.init()
  await db.execute(SCHEMA_V2_SNAPSHOT_SQL)
  await seedDatabase(db)

  await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '2')")
  await db.execute('PRAGMA user_version = 2')

  await db.execute(
    "INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES ('华泰证券', '12101901', 'investment', 8)"
  )
  // 同日同账户两笔买入
  await db.execute(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('investment_buy', '2026-04-01', 1000, 8, 1, '第一笔')`
  )
  await db.execute(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('investment_buy', '2026-04-01', 2500, 8, 1, '第二笔')`
  )
  // v2 的 investment_lots 没有 transaction_id
  await db.execute(
    `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
     VALUES (1, '2026-04-01', 100, 10, 100, 1000)`
  )
  await db.execute(
    `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
     VALUES (1, '2026-04-01', 200, 12.5, 200, 2500)`
  )

  return db
}

describe('WP-A 迁移 v2 → v3 → v4', () => {
  let db: MemDb

  beforeEach(async () => { db = await buildV2Fixture() })
  afterEach(async () => { await db.close() })

  it('v2 库一路升到 v6：加列、原有行 transaction_id 为 NULL、数据不变', async () => {
    expect(await detectVersion(db)).toBe(2)
    expect(db.cols('investment_lots')).not.toContain('transaction_id')

    const before = db.raw(
      'SELECT id, l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost FROM investment_lots ORDER BY id'
    )
    expect(before).toHaveLength(2)

    await runMigrations(db)

    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(DB_VERSION).toBe(6)

    const cols = db.cols('investment_lots')
    expect(cols).toContain('transaction_id')

    // 数据一行不少、数值不变
    const after = db.raw(
      'SELECT id, l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost FROM investment_lots ORDER BY id'
    )
    expect(after).toEqual(before)

    // 刻意不回填：历史批次无法可靠推断归属，全部保持 NULL
    const owners = db.raw('SELECT transaction_id FROM investment_lots ORDER BY id')
    expect(owners.map(r => r.transaction_id)).toEqual([null, null])

    // 列可空、且没有外键（历史行是 NULL，删除交易由应用层清理）
    const colInfo = db.raw('PRAGMA table_info(investment_lots)')
    const txCol = colInfo.find(c => c.name === 'transaction_id')!
    expect(txCol.notnull).toBe(0)
    expect(String(txCol.type).toUpperCase()).toBe('INTEGER')
    expect(db.tableSql('investment_lots')).not.toMatch(/FOREIGN KEY\s*\(\s*transaction_id\s*\)/i)

    // v3 索引
    const idx = db.raw("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_lots_tx'")
    expect(idx).toHaveLength(1)
    for (const name of V3_INDEX_NAMES) {
      expect(db.raw("SELECT name FROM sqlite_master WHERE type='index' AND name = ?", [name])).toHaveLength(1)
    }

    // v2 的成果没有被回退
    expect(db.cols('transactions')).toContain('deleted_at')
    expect(db.tableSql('recurring_rules')).toMatch(/'daily'/)
    expect(db.tableSql('amortization_schedules')).toMatch(/REFERENCES accounts/i)
    for (const name of V2_INDEX_NAMES) {
      expect(db.raw("SELECT name FROM sqlite_master WHERE type='index' AND name = ?", [name])).toHaveLength(1)
    }
  })

  it('新写入的批次可以带上真实 transaction_id（WP-C 的 persistSideEffects 用）', async () => {
    await runMigrations(db)

    await db.execute(
      `INSERT INTO investment_lots (l3_subject_id, transaction_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (1, 1, '2026-04-01', 100, 10, 100, 1000)`
    )
    const row = db.raw(
      'SELECT transaction_id FROM investment_lots WHERE transaction_id IS NOT NULL ORDER BY id'
    )
    expect(row).toHaveLength(1)
    expect(row[0].transaction_id).toBe(1)

    // 精确删掉「第一笔买入」的批次不再靠 (l3, buy_date) 猜
    await db.execute('DELETE FROM investment_lots WHERE transaction_id = 1')
    const rest = db.raw('SELECT id, remaining_cost FROM investment_lots ORDER BY id')
    expect(rest).toHaveLength(2)
    expect(rest.reduce((s, r) => s + Number(r.remaining_cost), 0)).toBe(3500)
  })

  it('重复执行幂等：结构、数据、版本号都不再变化', async () => {
    await runMigrations(db)
    const snap1 = {
      lots: db.raw('SELECT * FROM investment_lots ORDER BY id'),
      tx: db.raw('SELECT * FROM transactions ORDER BY id'),
      subjects: db.raw('SELECT id, code, name FROM accounting_subjects ORDER BY id'),
      indexes: db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name"),
      tables: db.raw("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"),
      lotsSql: db.tableSql('investment_lots'),
    }

    await runMigrations(db)
    await runMigrations(db)

    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(db.raw('SELECT * FROM investment_lots ORDER BY id')).toEqual(snap1.lots)
    expect(db.raw('SELECT * FROM transactions ORDER BY id')).toEqual(snap1.tx)
    expect(db.raw('SELECT id, code, name FROM accounting_subjects ORDER BY id')).toEqual(snap1.subjects)
    expect(db.raw("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")).toEqual(snap1.indexes)
    expect(db.raw("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")).toEqual(snap1.tables)
    // 列没有被重复添加
    expect(db.cols('investment_lots').filter(c => c === 'transaction_id')).toHaveLength(1)
  })

  it('v1 库一口气升到 v6，各步结构改动都到位', async () => {
    const v1 = await buildV1Fixture()
    try {
      await runMigrations(v1)
      expect(await detectVersion(v1)).toBe(DB_VERSION)
      // v2 的改动还在
      expect(v1.cols('transactions')).toContain('deleted_at')
      expect(v1.tableSql('recurring_rules')).toMatch(/'daily'/)
      // v3 的改动
      expect(v1.cols('investment_lots')).toContain('transaction_id')
      const idx = v1.raw("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_lots_tx'")
      expect(idx).toHaveLength(1)
    } finally {
      await v1.close()
    }
  })
})

describe('WP-A 新库（版本 0）', () => {
  let db: MemDb

  beforeEach(async () => { db = new MemDb(); await db.init() })
  afterEach(async () => { await db.close() })

  it('空库直接建成 v6 + seed 一次', async () => {
    expect(await detectVersion(db)).toBe(0)
    await runMigrations(db)

    expect(await detectVersion(db)).toBe(DB_VERSION)
    expect(db.cols('transactions')).toContain('deleted_at')
    const subjects = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM accounting_subjects')
    expect(subjects!.cnt).toBe(PRESET_SUBJECTS.length)
    const indicators = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM user_indicators')
    expect(indicators!.cnt).toBeGreaterThan(0)

    const rows = db.raw("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
    const names = rows.map(r => String(r.name))
    for (const idx of V2_INDEX_NAMES) expect(names).toContain(idx)
  })

  it('已是 v6 时不重跑 SCHEMA_SQL / seed（DB-07）', async () => {
    await runMigrations(db)
    // 用户删了一个预置科目：如果 runMigrations 无条件重跑 seed，它就会"复活"
    await db.execute("DELETE FROM accounting_subjects WHERE code = '59901'")
    const before = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM accounting_subjects')

    await runMigrations(db)

    const after = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM accounting_subjects')
    expect(after!.cnt).toBe(before!.cnt)
    const gone = await db.queryOne<{ id: number }>(
      "SELECT id FROM accounting_subjects WHERE code = '59901'"
    )
    expect(gone).toBeNull()
  })

  it('SCHEMA_SQL 与迁移结果结构等价（新库 vs 老库升级）', async () => {
    // 新库路径：SCHEMA_SQL 直接建
    const fresh = new MemDb()
    await fresh.init()
    try {
      await fresh.execute(SCHEMA_SQL)

      // 老库路径
      const old = await buildV1Fixture()
      try {
        await runMigrations(old)

        // 两张重建表走得是同一份 DDL，升级结果必须逐字相同
        // （ALTER TABLE ... RENAME TO 会把表名改写成 "带双引号" 的形式，属于 SQLite 的
        //   等价重写，比较时去掉双引号）
        const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/"/g, '').trim()
        expect(norm(old.tableSql('recurring_rules'))).toBe(norm(fresh.tableSql('recurring_rules')))
        expect(norm(old.tableSql('amortization_schedules')))
          .toBe(norm(fresh.tableSql('amortization_schedules')))
        expect(old.tableSql('recurring_rules')).not.toContain('__v2_new')

        // transactions 走 ALTER ADD COLUMN（不重建，避免动到 4 张子表的外键）：
        // 列集合必须一致，但新列会排在末尾 —— SQLite 的 ALTER 语义，列位差异对所有
        // 按列名取值的调用方无影响（仓储层全是用 getAsObject/显式列名）。
        const freshCols = fresh.cols('transactions')
        const oldCols = old.cols('transactions')
        expect([...oldCols].sort()).toEqual([...freshCols].sort())
        expect(oldCols).toContain('deleted_at')
      } finally {
        await old.close()
      }
    } finally {
      await fresh.close()
    }
  })
})

describe('WP-A H5 端到端：含脏行的真实 v1 快照能升级（审查 B P0 回归）', () => {
  const name = 'wp_a_h5_dirty_' + Math.random().toString(36).slice(2, 8)

  afterEach(() => {
    localStorage.removeItem('accounting_db_' + name)
  })

  it('v1 快照带 transaction_id = 0 的孤儿计划：H5Database + runMigrations 必须不抛 FOREIGN KEY', async () => {
    // 用 v1 结构 + 脏行造一个真实快照（脏行是在 FK 关闭的旧连接上写进去的）
    const v1 = await buildV1Fixture()
    let bytes: Uint8Array
    try {
      bytes = v1.db.export() as Uint8Array
    } finally {
      await v1.close()
    }
    localStorage.setItem('accounting_db_' + name, encodeSnapshot(bytes))

    const db = new H5Database(name)
    await db.init()
    try {
      expect(await detectVersion(db)).toBe(1)

      // 这是关键断言：H5 端的防抖 flush 会把 PRAGMA foreign_keys 重设回 ON，
      // 迁移动绝不能依赖 "FK 关着" 这个前提，否则 v1 老库永远升不上去。
      await runMigrations(db)

      expect(await detectVersion(db)).toBe(DB_VERSION)

      const valid = await db.query<Record<string, unknown>>(
        'SELECT transaction_id FROM amortization_schedules ORDER BY id'
      )
      expect(valid).toHaveLength(1)
      expect(valid[0].transactionId).toBe(1)

      const archived = await db.query<Record<string, unknown>>(
        'SELECT transaction_id, total_amount FROM amortization_schedules_orphans'
      )
      expect(archived).toHaveLength(1)
      expect(archived[0].transactionId).toBe(0)
      expect(archived[0].totalAmount).toBe(600)

      // 交易与回填
      const tx = await db.query<Record<string, unknown>>(
        'SELECT id, is_deleted, tx_date, deleted_at FROM transactions ORDER BY id'
      )
      expect(tx).toHaveLength(3)
      const soft = tx.find(r => r.isDeleted === 1)!
      expect(soft.deletedAt).toBe(soft.txDate)

      // 频率放开到 5 值
      await db.execute(
        `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, frequency, start_date)
         VALUES ('每天记账', 'expense', 1, 46, 'daily', '2026-06-01')`
      )
      const rules = await db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM recurring_rules')
      expect(rules!.cnt).toBe(3)

      // 外键仍然开着
      const fk = await db.queryOne<Record<string, unknown>>('PRAGMA foreign_keys')
      expect(Number(Object.values(fk!)[0])).toBe(1)
    } finally {
      await db.close()
    }
  })
})

describe('WP-A H5 端到端：第二次启动不重跑 schema/seed（DB-07 + 持久化）', () => {
  const name = 'wp_a_h5_' + Math.random().toString(36).slice(2, 8)

  afterEach(() => {
    localStorage.removeItem('accounting_db_' + name)
  })

  it('v6 快照落盘后再启动：版本仍是 6，被删的预置科目不会复活', async () => {
    const db1 = new H5Database(name)
    await db1.init()
    await runMigrations(db1)
    expect(await detectVersion(db1)).toBe(DB_VERSION)

    // 用户删掉一个预置科目（如果第二次启动重跑 seed，它就会复活）
    await db1.execute("DELETE FROM accounting_subjects WHERE code = '59901'")
    const cnt1 = (await db1.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM accounting_subjects'
    ))!.cnt
    await db1.close() // flush → localStorage（base64 快照）

    const db2 = new H5Database(name)
    await db2.init()
    await runMigrations(db2)

    expect(await detectVersion(db2)).toBe(DB_VERSION)
    const cnt2 = (await db2.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM accounting_subjects'
    ))!.cnt
    expect(cnt2).toBe(cnt1)

    const gone = await db2.queryOne<{ id: number }>(
      "SELECT id FROM accounting_subjects WHERE code = '59901'"
    )
    expect(gone).toBeNull()

    // 快照往返后 v2 结构仍在
    const cols = await db2.query<{ name: string }>('PRAGMA table_info(transactions)')
    expect(cols.map(c => c.name)).toContain('deleted_at')
    // 外键在 export→重开之后依然开着（Lead 修过的 PRAGMA 重设）
    const fk = await db2.queryOne<Record<string, unknown>>('PRAGMA foreign_keys')
    expect(Number(Object.values(fk!)[0])).toBe(1)

    await db2.close()
  })
})


