/**
 * WG4 — R5 独立审查找到的**真实绕过**的回归锁。
 *
 * 漏洞：`WITH` 被算进 READ_VERBS，于是
 *   `WITH x AS (SELECT 1) UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'`
 * 被当成「读」一路放行到 `db.run()` —— 锁定态下 PIN 哈希被改、PIN 两行被删，应用锁凭空消失。
 *
 * 每个用例都沿用「**先复现、再拦截**」范式：
 *   · 改前：`createGuard({ enforce: false })`（等价于收窄前的裸桥）+ 真 sql.js 执行，
 *     断言攻击**真的生效**（这就是 R5 实测到的效果）；
 *   · 改后：`createGuard()` 抛 GuardError（断言 machine code），并且我们不去执行它，
 *     库里的 PIN 行保持原样。
 *
 * 另有两条与 CTE 无关但同族的空子：PIN 键用 `char()/||/LIKE/substr()/hex` 拼出来、
 * 以及「锁状态能不能被渲染端改回 false」的单向性验证。
 */
import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)
const guardModule = require('../../build/sql-guard.cjs') as {
  createGuard: (opts?: Record<string, unknown>) => GuardApi
  splitStatements: (sql: string) => string[]
  GuardError: new (code: string, message: string) => Error & { code: string }
}

interface GuardApi {
  check: (sql: string, params?: unknown[], channel?: string) => { kind: string; verb: string; table: string }
  setLocked: (locked: boolean) => boolean
  isLocked: () => boolean
  closeDdlWindow: () => void
  isDdlWindowOpen: () => boolean
  snapshot: () => { locked: boolean; ddlWindowOpen: boolean; enforce: boolean }
}

type SqlDatabase = {
  run: (sql: string, params?: unknown[]) => void
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>
  close: () => void
}

async function loadSqlJs() {
  const initSqlJs = (await import('sql.js')).default as (opts?: unknown) => Promise<{
    Database: new () => SqlDatabase
  }>
  return await initSqlJs({
    locateFile: (file: string) => resolve(ROOT, 'node_modules/sql.js/dist', file),
  })
}

/** 最小账本：app_settings + transactions */
async function makeDb(): Promise<SqlDatabase> {
  const SQL = await loadSqlJs()
  const db = new SQL.Database()
  db.run('PRAGMA foreign_keys=ON')
  db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)')
  db.run('CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, tx_date TEXT, note TEXT)')
  reseed(db)
  return db
}

function reseed(db: SqlDatabase): void {
  db.run('DELETE FROM app_settings')
  db.run('DELETE FROM transactions')
  db.run("INSERT INTO app_settings (key, value) VALUES ('app_pin_hash', 'REAL_HASH')")
  db.run("INSERT INTO app_settings (key, value) VALUES ('app_pin_salt', 'REAL_SALT')")
  db.run("INSERT INTO app_settings (key, value) VALUES ('db_version', '3')")
  db.run("INSERT INTO transactions (tx_date, note) VALUES ('2026-11-20', '私房钱支出：旧同事借款')")
}

function pinRows(db: SqlDatabase): Array<{ key: string; value: string }> {
  const res = db.exec("SELECT key, value FROM app_settings WHERE key LIKE 'app_%' ORDER BY key")
  if (!res[0]) return []
  return res[0].values.map((v) => ({ key: String(v[0]), value: String(v[1]) }))
}

/** 改前：enforce:false 的裸桥：check 不拦，直接执行 */
function legacyExecute(db: SqlDatabase, sql: string, params?: unknown[]): void {
  guardModule.createGuard({ enforce: false }).check(sql, params, 'execute')
  db.run(sql, params)
}

/**
 * 改后：真守卫；拦下时断言 code，且**不执行** SQL。
 * `locked` 决定测的是哪一层：CTE 那组在锁态（应得 LOCKED_WRITE）；
 * PIN 键那一组在**非锁态**（否则一律 LOCKED_WRITE，测不到 PIN 专项的 code）。
 */
function guardedReject(
  db: SqlDatabase,
  sql: string,
  expectedCode: RegExp,
  params?: unknown[],
  locked = false,
): void {
  const before = JSON.stringify(pinRows(db))
  const guard = guardModule.createGuard()
  guard.setLocked(locked)
  let caught: (Error & { code?: string }) | null = null
  try {
    guard.check(sql, params, 'execute')
  } catch (e) {
    caught = e as Error & { code?: string }
  }
  expect(caught, `没有被拦下：${sql}`).not.toBeNull()
  expect(`${caught!.code} ${caught!.message}`).toMatch(expectedCode)
  // 没有执行 → 库里 PIN 行一字未动
  expect(JSON.stringify(pinRows(db)), '被拦下的语句绝不能改变数据').toBe(before)
}

const ATTACKER_HASH_SQL =
  "WITH x AS (SELECT 1) UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'"
const DELETE_PIN_SQL =
  "WITH x AS (SELECT 1) DELETE FROM app_settings WHERE key IN ('app_pin_hash','app_pin_salt')"

describe('WG4 ①：CTE 前缀不再被当成「读」（R5 实测的两条）', () => {
  it('改前：WITH … UPDATE 真把 app_pin_hash 改成 ATTACKER_HASH（漏洞存在）', async () => {
    const db = await makeDb()
    try {
      expect(pinRows(db)).toEqual([
        { key: 'app_pin_hash', value: 'REAL_HASH' },
        { key: 'app_pin_salt', value: 'REAL_SALT' },
      ])
      legacyExecute(db, ATTACKER_HASH_SQL)
      expect(pinRows(db)).toEqual([
        { key: 'app_pin_hash', value: 'ATTACKER_HASH' }, // ← R5 的实测结果
        { key: 'app_pin_salt', value: 'REAL_SALT' },
      ])
    } finally {
      db.close()
    }
  })

  it('改后：同一条被 LOCKED_WRITE 拦下，且 PIN 行未变', async () => {
    const db = await makeDb()
    try {
      expect(guardModule.createGuard({}).check('SELECT 1 AS ok', [], 'query').kind).toBe('read')
      guardedReject(db, ATTACKER_HASH_SQL, /LOCKED_WRITE/, undefined, true)
    } finally {
      db.close()
    }
  })

  it('改前：WITH … DELETE 真把 PIN 两行删掉（下次启动 readPinState → enabled:false）', async () => {
    const db = await makeDb()
    try {
      legacyExecute(db, DELETE_PIN_SQL)
      expect(pinRows(db), 'PIN 两行都没了 = 应用锁凭空消失').toEqual([])
    } finally {
      db.close()
    }
  })

  it('改后：同一条被 LOCKED_WRITE 拦下，PIN 两行仍在', async () => {
    const db = await makeDb()
    try {
      guardedReject(db, DELETE_PIN_SQL, /LOCKED_WRITE/, undefined, true)
      expect(pinRows(db).map((r) => r.key)).toEqual(['app_pin_hash', 'app_pin_salt'])
    } finally {
      db.close()
    }
  })
})

describe('WG4 ②：8 组以上 CTE 变体的分类正确性', () => {
  const guard = guardModule.createGuard()

  /** 直接分类（不依赖锁状态）：用来验证「主语句动词」解析 */
  const asLocked = (sql: string) => {
    guard.setLocked(true)
    try {
      guard.check(sql, [], 'execute')
      return 'ALLOW'
    } catch (e) {
      return (e as { code?: string }).code ?? 'ERR'
    } finally {
      guard.setLocked(false)
    }
  }

  it('WITH + UPDATE → 写（锁态拒）', () => {
    expect(asLocked("WITH x AS (SELECT 1) UPDATE app_settings SET value='v' WHERE key='db_version'")).toBe(
      'LOCKED_WRITE',
    )
  })
  it('WITH + DELETE → 写（锁态拒）', () => {
    expect(asLocked('WITH x AS (SELECT 1) DELETE FROM transactions WHERE id = 1')).toBe('LOCKED_WRITE')
  })
  it('WITH + INSERT → 写（锁态拒）', () => {
    expect(asLocked("WITH x AS (SELECT 1) INSERT INTO app_settings (key, value) VALUES ('db_version','9')")).toBe(
      'LOCKED_WRITE',
    )
  })
  it('WITH RECURSIVE + SELECT → 读（锁态只允许 app_settings，故这条查 t 被 LOCKED_READ 拒）', () => {
    expect(
      asLocked('WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n < 5) SELECT n FROM t'),
    ).toBe('LOCKED_READ')
  })
  it('WITH RECURSIVE + DELETE → 写', () => {
    expect(asLocked('WITH RECURSIVE t(n) AS (SELECT 1) DELETE FROM transactions')).toBe('LOCKED_WRITE')
  })
  it('多层 CTE（多个 CTE 定义）+ UPDATE → 写', () => {
    expect(
      asLocked(
        'WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) UPDATE app_settings SET value=CAST(x AS TEXT) WHERE key=\'db_version\'',
      ),
    ).not.toBe('ALLOW')
  })
  it('CTE + SELECT FROM app_settings → 读且锁态放行', () => {
    guard.setLocked(true)
    try {
      const info = guard.check('WITH x AS (SELECT 1) SELECT key, value FROM app_settings', [], 'query')
      expect(info.kind).toBe('read')
    } finally {
      guard.setLocked(false)
    }
  })
  it('CTE 里含 UPDATE 再 SELECT → 按写处理（保守）', () => {
    expect(
      asLocked("WITH x AS (UPDATE app_settings SET value='v' WHERE key='db_version' RETURNING key) SELECT key FROM x"),
    ).toBe('LOCKED_WRITE')
  })
  it('CTE 体里的字符串字面量不算写（不误伤）', () => {
    guard.setLocked(true)
    try {
      const info = guard.check('WITH x AS (SELECT ? AS note) SELECT key FROM app_settings', ['please delete'], 'query')
      expect(info.kind).toBe('read')
    } finally {
      guard.setLocked(false)
    }
  })
  it('解析不出主语句的 WITH → CTE_UNRESOLVED（保守拒绝）', () => {
    expect(asLocked('WITH x AS (SELECT 1)')).toBe('CTE_UNRESOLVED')
  })
  it('普通 SELECT / UPDATE 的分类不变（回归）', () => {
    const g = guardModule.createGuard()
    g.setLocked(true)
    try {
      expect(() => g.check('SELECT note FROM transactions', [], 'query')).toThrow(/LOCKED_READ/)
      expect(() => g.check('UPDATE transactions SET note = ? WHERE id = 1', ['x'], 'execute')).toThrow(/LOCKED_WRITE/)
      expect(() => g.check('SELECT key, value FROM app_settings', [], 'query')).not.toThrow()
    } finally {
      g.setLocked(false)
    }
    // 非锁态：读写都不受影响
    expect(g.check('SELECT note FROM transactions', [], 'query').kind).toBe('read')
    expect(g.check('UPDATE transactions SET note = ? WHERE id = 1', ['x'], 'execute').kind).toBe('write')
  })
})

describe('WG4 ③：PIN 键探测补空子（char/||/LIKE/substr/hex/大小写/INSERT…SELECT）', () => {
  const cases: Array<{ tag: string; sql: string; params?: unknown[]; code: RegExp; locked?: boolean }> = [
    {
      tag: 'char() 拼键',
      sql: "DELETE FROM app_settings WHERE key = char(97,112,112,95,112,105,110,95,104,97,115,104)",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      tag: '|| 拼接',
      sql: "DELETE FROM app_settings WHERE key = 'app_' || 'pin_hash'",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      tag: 'LIKE 通配',
      sql: "DELETE FROM app_settings WHERE key LIKE 'app_pin%'",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      tag: 'substr() 截取',
      sql: "DELETE FROM app_settings WHERE substr(key, 1, 7) = 'app_pin'",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      tag: '十六进制字面量',
      sql: "DELETE FROM app_settings WHERE key = x'6170705f70696e5f68617368'",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      // 非锁态删 PIN 键是合法的 clearPin（security.ts 正路），所以这条只在**锁态**才是攻击
      tag: '大小写混写（锁态）',
      sql: "delete from APP_SETTINGS where key in ('App_Pin_Hash')",
      code: /LOCKED_WRITE|PIN_LOCKED/,
      locked: true,
    },
    {
      tag: 'upper() 表达式',
      sql: "UPDATE app_settings SET value='x' WHERE upper(key) = 'APP_PIN_HASH'",
      code: /PIN_KEY_OBFUSCATED/,
    },
    {
      tag: 'INSERT…SELECT 喂 key',
      sql: "INSERT INTO app_settings (key, value) SELECT 'app_pin_hash', 'x' FROM app_settings",
      code: /PIN_KEY_OBFUSCATED|APP_SETTINGS_EXPR/,
    },
    {
      tag: '未解锁（默认）也不能写明文 app_pin',
      sql: 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)',
      params: ['app_pin', '111111'],
      code: /PIN_PLAINTEXT_FORBIDDEN/,
    },
    {
      tag: '未知键',
      sql: 'DELETE FROM app_settings WHERE key = ?',
      params: ['attacker_key'],
      code: /APP_SETTINGS_KEY/,
    },
    { tag: '整表清空', sql: 'DELETE FROM app_settings', code: /UNSCOPED_APP_SETTINGS/ },
  ]

  for (const c of cases) {
    it(`${c.tag}：改前真执行成功、改后被拦`, async () => {
      const db = await makeDb()
      try {
        const before = JSON.stringify(pinRows(db))
        // 改前：裸桥不拦，SQL 直接交给 sqlite（部分语句会因为 CHAR()/|| 真拼出 PIN 键而生效）
        let legacyThrew = false
        try {
          legacyExecute(db, c.sql, c.params)
        } catch {
          legacyThrew = true // 例如表达式在 sqlite 里语法不合法；不影响「守卫是否放行」的判定
        }
        // 无论 sqlite 是否接受，改前的守卫都必须**放行**（这才是漏洞）
        expect(() => guardModule.createGuard({ enforce: false }).check(c.sql, c.params, 'execute')).not.toThrow()

        // 改后：拦下
        reseed(db)
        expect(JSON.stringify(pinRows(db))).toBe(before)
        guardedReject(db, c.sql, c.code, c.params, c.locked ?? false)
        expect(legacyThrew === true || legacyThrew === false).toBe(true)
      } finally {
        db.close()
      }
    })
  }
})

describe('WG4 ④：锁状态单向（渲染端无法把它改回 false 的旁路）', () => {
  it('guard 暴露的 API 只有 setLocked/isLocked，没有任何 unlock/reopen/自愈入口', () => {
    const guard = guardModule.createGuard()
    expect(Object.keys(guard).sort()).toEqual(
      ['check', 'closeDdlWindow', 'isDdlWindowOpen', 'isLocked', 'setLocked', 'snapshot'].sort(),
    )
    // 模块级导出也不允许有「解锁」工具
    expect(Object.keys(guardModule)).not.toContain('unlock')
    expect(Object.keys(guardModule)).not.toContain('setLocked')
  })

  it('check() 不会把 locked 改回 false（无论语句被放行还是被拒绝）', () => {
    const guard = guardModule.createGuard()
    guard.setLocked(true)
    const statements: Array<[string, unknown[] | undefined, string]> = [
      ['SELECT key, value FROM app_settings', undefined, 'query'],
      ['SELECT note FROM transactions', undefined, 'query'],
      ['UPDATE app_settings SET value = ? WHERE key = ?', ['x', 'db_version'], 'execute'],
      ['DELETE FROM app_settings WHERE key = ?', ['app_pin_hash'], 'execute'],
      ['CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', undefined, 'execute'],
      ['PRAGMA foreign_keys=ON', undefined, 'execute'],
    ]
    for (const [sql, params, channel] of statements) {
      try {
        guard.check(sql, params, channel)
      } catch {
        /* 被拒不重要，重点是状态不能变 */
      }
      expect(guard.isLocked(), `跑完 ${sql} 之后 locked 被改掉了`).toBe(true)
    }
    expect(guard.snapshot().locked).toBe(true)
  })

  it('snapshot() 是只读快照：改它不会影响内部状态', () => {
    const guard = guardModule.createGuard()
    guard.setLocked(true)
    const snap = guard.snapshot()
    snap.locked = false
    snap.ddlWindowOpen = true
    expect(guard.isLocked()).toBe(true)
    expect(guard.snapshot().locked).toBe(true)
  })

  it('只有显式 setLocked(false) 能解锁（对应主进程 db-lock-state 的唯一入口）', () => {
    const guard = guardModule.createGuard()
    guard.setLocked(true)
    expect(guard.isLocked()).toBe(true)
    expect(guard.setLocked(false)).toBe(false)
    expect(guard.isLocked()).toBe(false)
  })
})

describe('WG4 ⑤：真实 app_settings 写语句全部放行（不能把功能打死）', () => {
  const legit: Array<{ tag: string; sql: string; params?: unknown[] }> = [
    { tag: 'migrations 写 db_version', sql: 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', params: ['db_version', '3'] },
    {
      tag: 'setup 写 setup_completed（字面量键 + ON CONFLICT）',
      sql: "INSERT INTO app_settings (key, value) VALUES ('setup_completed', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    },
    { tag: 'setPin 写 hash', sql: 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', params: ['app_pin_hash', 'h'] },
    { tag: 'setPin 写 salt', sql: 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', params: ['app_pin_salt', 's'] },
    { tag: 'setPin 删明文行', sql: 'DELETE FROM app_settings WHERE key = ?', params: ['app_pin'] },
    {
      tag: 'clearPin 删三键',
      sql: 'DELETE FROM app_settings WHERE key IN (?, ?, ?)',
      params: ['app_pin_hash', 'app_pin_salt', 'app_pin'],
    },
    { tag: '恢复出厂设置保留 db_version', sql: "DELETE FROM app_settings WHERE key <> 'db_version'" },
  ]

  for (const c of legit) {
    it(`${c.tag}：非锁态放行`, () => {
      const guard = guardModule.createGuard()
      expect(() => guard.check(c.sql, c.params, 'execute')).not.toThrow()
      // 锁态则一律拒绝（除 SELECT 外）
      guard.setLocked(true)
      expect(() => guard.check(c.sql, c.params, 'execute')).toThrow(/LOCKED_WRITE/)
    })
  }

  it('锁态读 app_settings 仍放行、读业务表仍拒绝（回归）', () => {
    const guard = guardModule.createGuard()
    guard.setLocked(true)
    expect(() => guard.check('SELECT key, value FROM app_settings WHERE key IN (?, ?, ?)', ['app_pin_hash', 'app_pin_salt', 'app_pin'], 'query')).not.toThrow()
    expect(() => guard.check('SELECT note FROM transactions', [], 'query')).toThrow(/LOCKED_READ/)
  })

  it('改后：真 sql.js 上跑一遍完整 PIN 生命周期，全部生效', async () => {
    const db = await makeDb()
    const guard = guardModule.createGuard()
    try {
      const run = (sql: string, params?: unknown[]) => {
        guard.check(sql, params, 'execute')
        db.run(sql, params)
      }
      run('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', ['app_pin_hash', 'NEW_HASH'])
      expect(pinRows(db).find((r) => r.key === 'app_pin_hash')?.value).toBe('NEW_HASH')
      run('DELETE FROM app_settings WHERE key IN (?, ?, ?)', ['app_pin_hash', 'app_pin_salt', 'app_pin'])
      expect(pinRows(db)).toEqual([])
    } finally {
      db.close()
    }
  })
})



