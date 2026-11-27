/**
 * WG — REVIEW-E 的 P1「Electron 裸 SQL 桥 / DevTools / CSP」回归锁。
 *
 * 每个攻击用例都是**先复现、再拦截**：
 *   · 「改前」= `createGuard({ enforce: false })`（等价于收窄前的裸桥：直接 db.run）
 *     → 真的在 sql.js 上把攻击跑成功，证明这个洞是存在的；
 *   · 「改后」= `createGuard({ enforce: true })`（主进程现在用的就是它）
 *     → 同一条语句被 GuardError 拦下，且库没有任何变化。
 *
 * 守卫是纯函数/纯状态机（build/sql-guard.cjs 不 require electron），所以不需要真起 Electron。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { SCHEMA_SQL } from '@/database/schema'
import { splitStatements as rendererSplit } from '@/database/sqlite-electron'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)

const guardModule = require('../../build/sql-guard.cjs')
const { createGuard, splitStatements, isKnownTable } = guardModule as {
  createGuard: (opts?: Record<string, unknown>) => {
    check: (sql: string, params?: unknown[], channel?: string) => { kind: string; verb: string }
    setLocked: (locked: boolean) => boolean
    isLocked: () => boolean
    closeDdlWindow: () => void
    isDdlWindowOpen: () => boolean
    snapshot: () => { locked: boolean; ddlWindowOpen: boolean }
  }
  splitStatements: (sql: string) => string[]
  isKnownTable: (name: string) => boolean
}

type SqlDatabase = {
  run: (sql: string, params?: unknown[]) => void
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>
  prepare: (sql: string) => {
    bind: (params?: unknown[]) => void
    step: () => boolean
    getAsObject: () => Record<string, unknown>
    free: () => void
  }
  close: () => void
}

/** 用真的 sql.js 建一个最小账本库（结构对齐 schema.ts 的关键表） */
async function makeLedger(): Promise<SqlDatabase> {
  const initSqlJs = (await import('sql.js')).default as (
    opts?: unknown,
  ) => Promise<{ Database: new () => SqlDatabase }>
  const SQL = await initSqlJs({
    locateFile: (file: string) => resolve(ROOT, 'node_modules/sql.js/dist', file),
  })
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys=ON')
  db.run(
    `CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, tx_date TEXT, amount REAL, note TEXT)`,
  )
  db.run(`CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)`)
  db.run(`CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)`)
  db.run(`INSERT INTO transactions (tx_date, amount, note) VALUES ('2026-11-20', 8888.88, '私房钱支出：旧同事借款')`)
  db.run(`INSERT INTO transactions (tx_date, amount, note) VALUES ('2026-11-21', 30000, '工资')`)
  db.run(`INSERT INTO tags (name) VALUES ('餐饮')`)
  db.run(`INSERT INTO app_settings (key, value) VALUES ('app_pin_hash', 'deadbeef')`)
  db.run(`INSERT INTO app_settings (key, value) VALUES ('app_pin_salt', 'cafe')`)
  db.run(`INSERT INTO app_settings (key, value) VALUES ('db_version', '2')`)
  return db
}

function scalar(db: SqlDatabase, sql: string): unknown {
  const res = db.exec(sql)
  return res[0] ? res[0].values[0][0] : undefined
}

function tableExists(db: SqlDatabase, name: string): boolean {
  const res = db.exec(`SELECT name FROM sqlite_master WHERE type='table' AND name='${name}'`)
  return !!(res[0] && res[0].values.length > 0)
}

/** 把语句跑到底层库上（模拟主进程 handler），违规时抛错；返回是否执行 */
function runThrough(guard: ReturnType<typeof createGuard>, db: SqlDatabase, sql: string, params?: unknown[]): boolean {
  guard.check(sql, params, 'execute')
  db.run(sql, params)
  return true
}

describe('攻击复现：改前能打穿，改后被拦截（REVIEW-E P1）', () => {
  it('攻击 1：上锁状态下 SELECT 出全部交易备注', async () => {
    const db = await makeLedger()
    const legacy = createGuard({ enforce: false }) // 收窄前的裸桥
    const guarded = createGuard() // 收窄后（默认 unlocked，先锁定再测）
    guarded.setLocked(true)
    try {
      // 改前：直接拿到备注
      const stmt = db.prepare(`SELECT id, note FROM transactions ORDER BY id`)
      const notes: unknown[] = []
      while (stmt.step()) notes.push(stmt.getAsObject().note)
      stmt.free()
      expect(legacy.check(`SELECT id, note FROM transactions`, [], 'query').kind).toBe('legacy')
      expect(notes).toEqual(['私房钱支出：旧同事借款', '工资'])

      // 改后：锁定期间业务表读被拒
      expect(() => guarded.check(`SELECT id, note FROM transactions`, [], 'query')).toThrow(/LOCKED_READ/)
      // 锁屏需要的 app_settings 读取仍然放行
      expect(() =>
        guarded.check(`SELECT key, value FROM app_settings WHERE key IN (?, ?, ?)`, [
          'app_pin_hash',
          'app_pin_salt',
          'app_pin',
        ], 'query'),
      ).not.toThrow()
      expect(() => guarded.check(`SELECT last_insert_rowid() AS id`, [], 'query')).not.toThrow()
      // 未锁定时业务表读取正常
      guarded.setLocked(false)
      expect(() => guarded.check(`SELECT id, note FROM transactions`, [], 'query')).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('攻击 2：DROP TABLE tags', async () => {
    const db = await makeLedger()
    const guarded = createGuard()
    try {
      expect(tableExists(db, 'tags')).toBe(true)
      // 改前：真的删掉了
      db.run('DROP TABLE tags')
      expect(tableExists(db, 'tags')).toBe(false)

      // 改后：各种删法都被拦（表名不在重建白名单）
      expect(() => guarded.check('DROP TABLE tags', [], 'execute')).toThrow(/DDL_FORBIDDEN/)
      expect(() => guarded.check('DROP TABLE IF EXISTS transactions', [], 'execute')).toThrow(/DDL_FORBIDDEN/)
      expect(() => guarded.check('DROP TABLE app_settings', [], 'execute')).toThrow(/DDL_FORBIDDEN/)
      // 迁移真正需要的那两张表仍然允许（否则 v1→v2 重建表跑不了）
      expect(isKnownTable('transactions')).toBe(true)
      expect(() => guarded.check('DROP TABLE recurring_rules', [], 'execute')).not.toThrow()
      expect(() => guarded.check('DROP TABLE amortization_schedules', [], 'execute')).not.toThrow()
      expect(() => guarded.check('DROP TABLE recurring_rules__v2_new', [], 'execute')).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('攻击 3：多语句 PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM transactions; COMMIT;', async () => {
    const db = await makeLedger()
    const guarded = createGuard()
    const payload =
      'PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM transactions; COMMIT;'
    try {
      expect(scalar(db, 'SELECT COUNT(*) FROM transactions')).toBe(2)
      // 改前：一次调用清空全表
      for (const part of splitStatements(payload)) db.run(part)
      expect(scalar(db, 'SELECT COUNT(*) FROM transactions')).toBe(0)

      // 改后：多语句整条拒绝（连拆包都不给）
      expect(() => guarded.check(payload, [], 'execute')).toThrow(/MULTI_STATEMENT/)
      // 就算拆成单条，PRAGMA foreign_keys=OFF 也单独被拒
      expect(() => guarded.check('PRAGMA foreign_keys=OFF', [], 'execute')).toThrow(/PRAGMA_FORBIDDEN/)
      expect(() => guarded.check('PRAGMA writable_schema=ON', [], 'execute')).toThrow(/PRAGMA_FORBIDDEN/)
      expect(() => guarded.check('PRAGMA journal_mode=DELETE', [], 'execute')).toThrow(/PRAGMA_FORBIDDEN/)
    } finally {
      db.close()
    }
  })

  it('攻击 4：删掉 app_settings 里的 PIN 两行（等于绕过应用锁）', async () => {
    const db = await makeLedger()
    const locked = createGuard()
    locked.setLocked(true)
    const unlocked = createGuard()
    try {
      const pinRows = () => scalar(db, `SELECT COUNT(*) FROM app_settings WHERE key LIKE 'app_pin%'`)
      expect(pinRows()).toBe(2)

      // 改前：锁着也能删
      db.run(`DELETE FROM app_settings WHERE key IN ('app_pin_hash', 'app_pin_salt')`)
      expect(pinRows()).toBe(0)

      // 改后（锁定态）：任何写都被拒，包括删 PIN
      expect(() =>
        locked.check(`DELETE FROM app_settings WHERE key IN ('app_pin_hash', 'app_pin_salt')`, [], 'execute'),
      ).toThrow(/LOCKED_WRITE|PIN_LOCKED/)
      expect(() => locked.check(`DELETE FROM app_settings WHERE key IN (?, ?, ?)`, ['app_pin_hash', 'app_pin_salt', 'app_pin'], 'execute')).toThrow(
        /LOCKED_WRITE/,
      )
      // 改后（解锁态）：绑定参数里带 PIN 键的删除仍然放行（clearPin 正路），
      // 但整表清空 + 明文 PIN 后门必须拒绝
      expect(() =>
        unlocked.check(`DELETE FROM app_settings WHERE key IN (?, ?, ?)`, ['app_pin_hash', 'app_pin_salt', 'app_pin'], 'execute'),
      ).not.toThrow()
      expect(() => unlocked.check(`DELETE FROM app_settings`, [], 'execute')).toThrow(/UNSCOPED_APP_SETTINGS/)
      expect(() =>
        unlocked.check(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`, ['app_pin', '111111'], 'execute'),
      ).toThrow(/PIN_PLAINTEXT_FORBIDDEN/)
      // 正常写哈希（setPin 的第一步）放行
      expect(() =>
        unlocked.check(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`, ['app_pin_hash', 'newhash'], 'execute'),
      ).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('攻击 5：把写语句塞进只读的 db-query 通道', async () => {
    const guarded = createGuard()
    expect(() => guarded.check(`DELETE FROM transactions`, [], 'query')).toThrow(/CHANNEL_MISMATCH|LOCKED_WRITE/)
    expect(() => guarded.check(`DROP TABLE tags`, [], 'query')).toThrow(/DDL_FORBIDDEN|CHANNEL_MISMATCH/)
    expect(() => guarded.check(`DELETE FROM transactions`, [], 'execute')).not.toThrow()
  })

  it('攻击 6：初始化时间窗关闭后仍然拿 DDL 打库', () => {
    const guard = createGuard({ ddlWindowMs: 60_000 })
    expect(guard.isDdlWindowOpen()).toBe(true)
    expect(() => guard.check('CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', [], 'execute')).not.toThrow()
    guard.closeDdlWindow()
    expect(guard.isDdlWindowOpen()).toBe(false)
    expect(() => guard.check('CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', [], 'execute')).toThrow(
      /DDL_LOCKED/,
    )
  })

  it('攻击 7：CREATE 一张攻击者自己的表 / 往已知表里塞列 / 改表名', () => {
    const guard = createGuard()
    expect(() => guard.check(`CREATE TABLE evil (id INTEGER)`, [], 'execute')).toThrow(/DDL_FORBIDDEN/)
    expect(() => guard.check(`CREATE TABLE tags_orphans (id INTEGER)`, [], 'execute')).not.toThrow()
    expect(() => guard.check(`CREATE TABLE evil_orphans (id INTEGER)`, [], 'execute')).toThrow(/DDL_FORBIDDEN/)
    expect(() => guard.check(`ALTER TABLE transactions DROP COLUMN amount`, [], 'execute')).toThrow(/DDL_FORBIDDEN/)
    expect(() => guard.check(`ALTER TABLE transactions ADD COLUMN deleted_at TEXT`, [], 'execute')).not.toThrow()
    expect(() => guard.check(`ALTER TABLE transactions RENAME TO stolen`, [], 'execute')).toThrow(/DDL_FORBIDDEN/)
    expect(() =>
      guard.check(`ALTER TABLE amortization_schedules__v2_new RENAME TO amortization_schedules`, [], 'execute'),
    ).not.toThrow()
    expect(() => guard.check(`ATTACH DATABASE '/tmp/evil.db' AS evil`, [], 'execute')).toThrow()
    expect(() => guard.check(`PRAGMA writable_schema=ON`, [], 'execute')).toThrow(/PRAGMA_FORBIDDEN/)
  })
})

describe('合法 SQL 不能被打死（app 与 migrations 的真实语句）', () => {
  it('SCHEMA_SQL 拆包后每一条都是单语句且全部通过守卫', () => {
    const statements = splitStatements(SCHEMA_SQL)
    expect(statements.length).toBeGreaterThan(20)
    for (const statement of statements) {
      expect(splitStatements(statement)).toHaveLength(1)
    }
    const guard = createGuard()
    const rejected: Array<{ sql: string; code: string }> = []
    for (const statement of statements) {
      try {
        guard.check(statement, [], 'execute')
      } catch (e) {
        rejected.push({ sql: statement.slice(0, 120), code: (e as { code?: string }).code ?? '?' })
      }
    }
    expect(rejected, `这些合法 schema 语句被误杀：${JSON.stringify(rejected, null, 2)}`).toEqual([])
  })

  it('渲染端 splitStatements 与主进程守卫的 splitStatements 结果一致（同一规则）', () => {
    expect(rendererSplit(SCHEMA_SQL)).toEqual(splitStatements(SCHEMA_SQL))
    const tricky = `-- 注释; 不当分隔符\nSELECT 1; /* a;b */ SELECT ';'; SELECT "x;y";`
    expect(rendererSplit(tricky)).toEqual(splitStatements(tricky))
    expect(rendererSplit(tricky)).toHaveLength(3)
  })

  it('v1→v2 迁移的真实语句全部通过（重建表 / 归档 / 加列 / 回填）', () => {
    const guard = createGuard()
    const migrationsSql = [
      `ALTER TABLE transactions ADD COLUMN deleted_at TEXT`,
      `UPDATE transactions SET deleted_at = tx_date WHERE is_deleted = 1 AND deleted_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS recurring_rules_orphans AS SELECT * FROM recurring_rules WHERE 0`,
      `INSERT INTO recurring_rules_orphans SELECT * FROM recurring_rules AS s WHERE NOT EXISTS (SELECT 1 FROM accounting_subjects p WHERE p.id = s.subject_id)`,
      `DROP TABLE IF EXISTS recurring_rules__v2_new`,
      `CREATE TABLE IF NOT EXISTS recurring_rules__v2_new (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
      `INSERT INTO recurring_rules__v2_new (id, name) SELECT id, name FROM recurring_rules`,
      `DROP TABLE recurring_rules`,
      `ALTER TABLE recurring_rules__v2_new RENAME TO recurring_rules`,
      `CREATE INDEX IF NOT EXISTS idx_je_account ON journal_entries(account_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_reports_name ON saved_reports(name)`,
      `PRAGMA user_version = 2`,
      `PRAGMA user_version`,
      `PRAGMA table_info(transactions)`,
      `PRAGMA foreign_keys=ON`,
      `BEGIN`,
      `COMMIT`,
      `INSERT INTO app_settings (key, value) VALUES (?, ?)`,
      `DELETE FROM app_settings WHERE key = ?`,
    ]
    for (const sql of migrationsSql) {
      expect(() => guard.check(sql, ['app_pin_hash', 'x'], 'execute'), `被误杀：${sql}`).not.toThrow()
    }
  })

  it('PRAGMA table_info 只放行已知表（防止拿它探测别的库）', () => {
    const guard = createGuard()
    expect(() => guard.check('PRAGMA table_info(investment_lots)', [], 'query')).not.toThrow()
    expect(() => guard.check('PRAGMA table_info("app_settings")', [], 'query')).not.toThrow()
    expect(() => guard.check('PRAGMA table_info(evil)', [], 'query')).toThrow(/PRAGMA_FORBIDDEN/)
  })

  it('空语句 / 无法识别的语句被拒', () => {
    const guard = createGuard()
    expect(() => guard.check('   ', [], 'execute')).toThrow(/EMPTY_STATEMENT/)
    expect(() => guard.check('-- 只有注释', [], 'execute')).toThrow(/EMPTY_STATEMENT/)
    expect(() => guard.check('LOAD EXTENSION foo', [], 'execute')).toThrow(/UNSUPPORTED_STATEMENT/)
  })

  it('锁定状态默认是 unlocked（不改变现有行为），且只接受 boolean 切换', () => {
    const guard = createGuard()
    expect(guard.snapshot().locked).toBe(false)
    guard.setLocked(true)
    expect(guard.isLocked()).toBe(true)
    guard.setLocked(false)
    expect(guard.isLocked()).toBe(false)
  })
})

/**
 * 端到端：把真实 ElectronDatabase 接到「守卫 + 真 sql.js」的桥上，跑真实的
 * schema 初始化 / seed / 仓储 / 分录构建。任何一条合法 SQL 被守卫误杀，这里立刻红
 * —— 这是「收窄能力但没把 app 打死」的唯一硬证据（本机没有 Android/JDK，也起不了 Electron 窗口）。
 */
describe('合法路径回归：ElectronDatabase + 守卫 + 真 sql.js 跑完整业务流', () => {
  it('schema → seed → 记账 → 读回 → 更新 → 软删除，全程没有一条语句被拒', async () => {
    const initSqlJs = (await import('sql.js')).default as (opts?: unknown) => Promise<{
      Database: new () => SqlDatabase
    }>
    const SQL = await initSqlJs()
    const raw = new SQL.Database()
    const guardForApp = createGuard()
    const statements: string[] = []

    // 这里等价于 build/electron-main.cjs 的 db-execute / db-query / db-insert 三个 handler
    const execute = (sql: string, params?: unknown[]) => {
      guardForApp.check(sql, params, 'execute')
      statements.push(sql)
      raw.run(sql, params)
    }
    const query = (sql: string, params?: unknown[]) => {
      guardForApp.check(sql, params, 'query')
      statements.push(sql)
      const stmt = raw.prepare(sql)
      if (params) stmt.bind(params)
      const rows: Array<Record<string, unknown>> = []
      while (stmt.step()) rows.push(stmt.getAsObject())
      stmt.free()
      return rows
    }
    const insert = (sql: string, params?: unknown[]) => {
      guardForApp.check(sql, params, 'insert')
      statements.push(sql)
      raw.run(sql, params)
      return Number(scalar(raw, 'SELECT last_insert_rowid() AS id'))
    }

    ;(globalThis as any).window = (globalThis as any).window ?? {}
    ;(globalThis as any).window.electronDB = {
      execute,
      query,
      queryOne: async (sql: string, params?: unknown[]) => query(sql, params)[0] ?? null,
      insert,
      setLockState: async (locked: boolean) => guardForApp.setLocked(locked),
      markBootstrapComplete: async () => {
        guardForApp.closeDdlWindow()
        return { ddlWindowOpen: guardForApp.isDdlWindowOpen(), locked: guardForApp.isLocked() }
      },
    }

    try {
      const { ElectronDatabase } = await import('@/database/sqlite-electron')
      const { SCHEMA_SQL } = await import('@/database/schema')
      const { seedDatabase } = await import('@/database/seed')
      const { SubjectResolver } = await import('@/services/subject-resolver')
      const { AccountRepository } = await import('@/repositories/account-repo')
      const { TransactionRepository } = await import('@/repositories/transaction-repo')
      const { JournalEntryBuilder } = await import('@/services/journal-entry-builder')

      const db = new ElectronDatabase()
      await db.init() // 走桥发 PRAGMA foreign_keys=ON
      await db.execute(SCHEMA_SQL) // 多语句 → 渲染端拆包 → 每条单语句过守卫
      await seedDatabase(db)
      db.markBootstrapComplete?.()

      const resolve = new SubjectResolver(db)
      await resolve.preload()
      const accountRepo = new AccountRepository(db)
      const txRepo = new TransactionRepository(db)
      const builder = new JournalEntryBuilder(db)

      const cashId = await accountRepo.create({
        name: '现金',
        subjectCode: '10100001',
        accountType: 'cash',
        subjectId: await resolve.id('10100'),
      })
      const expenseSubject = await resolve.id('50101')

      const { transactionId } = await builder.process({
        txType: 'expense',
        txDate: '2026-11-20',
        amount: 88.88,
        subjectId: expenseSubject,
        accountId: cashId,
        note: '午饭',
      })
      expect(transactionId).toBeGreaterThan(0)

      const rows = await txRepo.findDetails({})
      expect(rows.length).toBe(1)
      expect(rows[0].note).toBe('午饭')

      const balance = await accountRepo.getBalance(cashId)
      expect(Number.isFinite(Number(balance))).toBe(true)

      await txRepo.update(transactionId, { note: '午饭（改）' })
      expect((await txRepo.findById(transactionId))?.note).toBe('午饭（改）')

      await txRepo.softDelete(transactionId)
      expect((await txRepo.findDetails({})).length).toBe(0)

      // —— 收窄之后仍然全部通过：SQL 集合覆盖 schema/seed/索引/PRAGMA/事务/仓储读写
      expect(statements.length).toBeGreaterThan(100)
      expect(statements.some((s) => /^CREATE /i.test(s.trim()))).toBe(true)
      expect(statements.some((s) => /^PRAGMA foreign_keys=ON/i.test(s.trim()))).toBe(true)
      expect(statements.some((s) => /^BEGIN/i.test(s.trim()))).toBe(true)
      expect(statements.some((s) => /^COMMIT/i.test(s.trim()))).toBe(true)
    } finally {
      raw.close()
    }
  })

  it('同一套桥在锁定状态下会挡住业务表读写（能力收窄是真的生效）', async () => {
    const initSqlJs = (await import('sql.js')).default as (opts?: unknown) => Promise<{
      Database: new () => SqlDatabase
    }>
    const SQL = await initSqlJs()
    const raw = new SQL.Database()
    raw.run(`CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)`)
    raw.run(`CREATE TABLE transactions (id INTEGER PRIMARY KEY, note TEXT)`)
    raw.run(`INSERT INTO transactions (id, note) VALUES (1, '私房钱')`)
    const lockedGuard = createGuard()
    lockedGuard.setLocked(true)
    try {
      expect(() => lockedGuard.check(`SELECT note FROM transactions`, [], 'query')).toThrow(/LOCKED_READ/)
      expect(() => lockedGuard.check(`SELECT key, value FROM app_settings`, [], 'query')).not.toThrow()
      expect(() => lockedGuard.check(`DELETE FROM transactions WHERE id = 1`, [], 'execute')).toThrow(/LOCKED_WRITE/)
      expect(() => lockedGuard.check(`DROP TABLE transactions`, [], 'execute')).toThrow(/DDL_FORBIDDEN/)
      // 解锁后同样的语句立刻放行 —— 证明拒绝只取决于锁状态
      lockedGuard.setLocked(false)
      expect(() => lockedGuard.check(`SELECT note FROM transactions`, [], 'query')).not.toThrow()
      expect(() => lockedGuard.check(`DELETE FROM transactions WHERE id = 1`, [], 'execute')).not.toThrow()
    } finally {
      raw.close()
    }
  })
})

describe('主进程 / preload / 渲染端接线（静态断言）', () => {
  const mainSrc = readFileSync(resolve(ROOT, 'build/electron-main.cjs'), 'utf8')
  const preloadSrc = readFileSync(resolve(ROOT, 'electron/preload.js'), 'utf8')
  const electronDbSrc = readFileSync(resolve(ROOT, 'src/database/sqlite-electron.ts'), 'utf8')

  it('主进程真的 require 了守卫，并且三个通道都过检查', () => {
    expect(mainSrc).toMatch(/require\(['"]\.\/sql-guard\.cjs['"]\)/)
    expect(mainSrc).toMatch(/ipcMain\.handle\('db-execute'[\s\S]{0,200}guardedCheck\(sql, params, 'execute'\)/)
    expect(mainSrc).toMatch(/ipcMain\.handle\('db-query'[\s\S]{0,200}guardedCheck\(sql, params, 'query'\)/)
    expect(mainSrc).toMatch(/ipcMain\.handle\('db-insert'[\s\S]{0,200}guardedCheck\(sql, params, 'insert'\)/)
    expect(mainSrc).toMatch(/ipcMain\.handle\('db-lock-state'/)
    expect(mainSrc).toMatch(/ipcMain\.handle\('db-bootstrap-complete'/)
  })

  it('生产环境关闭 DevTools，菜单里也不再出现 toggleDevTools（仅 dev 保留）', () => {
    expect(mainSrc).toMatch(/devTools:\s*isDev/)
    expect(mainSrc).toMatch(/\.\.\.\(isDev \? \[\{ label: '开发者工具', role: 'toggleDevTools' \}\] : \[\]\)/)
    // 不能有裸的 toggleDevTools 条目
    expect(mainSrc).not.toMatch(/^\s*\{ label: '开发者工具', role: 'toggleDevTools' \},$/m)
  })

  it('CSP 存在且兼容 sql.js（wasm-unsafe-eval）与内联样式/脚本', () => {
    expect(mainSrc).toMatch(/Content-Security-Policy/)
    expect(mainSrc).toMatch(/'wasm-unsafe-eval'/)
    expect(mainSrc).toMatch(/default-src 'self'/)
    expect(mainSrc).toMatch(/script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'/)
    expect(mainSrc).toMatch(/style-src 'self' 'unsafe-inline'/)
    expect(mainSrc).toMatch(/frame-ancestors 'none'/)
    expect(mainSrc).toMatch(/protocol\.registerSchemesAsPrivileged/)
    expect(mainSrc).toMatch(/protocol\.handle\(APP_SCHEME/)
    // 仍然保留 file:// 回落（BF-01 的路径不变）
    expect(mainSrc).toMatch(/loadFile\(INDEX_HTML\)/)
  })

  it('自定义协议只服务 dist/ 且挡 ../ 穿越', () => {
    expect(mainSrc).toMatch(/function resolveDistAsset/)
    expect(mainSrc).toMatch(/startsWith\(root \+ path\.sep\)/)
    expect(mainSrc).toMatch(/status: 403/)
  })

  it('preload 暴露锁状态与 bootstrap 完成信号（不再是纯裸 SQL）', () => {
    expect(preloadSrc).toMatch(/setLockState/)
    expect(preloadSrc).toMatch(/markBootstrapComplete/)
    expect(preloadSrc).toMatch(/db-lock-state/)
    expect(preloadSrc).toMatch(/db-bootstrap-complete/)
    expect(preloadSrc).toMatch(/nodeIntegration|contextBridge/)
  })

  it('渲染端先拆包再逐条发送，并透传锁状态', () => {
    expect(electronDbSrc).toMatch(/export function splitStatements/)
    expect(electronDbSrc).toMatch(/for \(const statement of statements\)/)
    expect(electronDbSrc).toMatch(/async setLockState/)
    expect(electronDbSrc).toMatch(/markBootstrapComplete/)
  })
})
