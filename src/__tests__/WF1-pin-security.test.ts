// WF1 / UI-01 — 应用锁：PIN 加盐哈希、明文迁移、启动闸门
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import initSqlJs from 'sql.js'
import { SCHEMA_SQL } from '@/database/schema'
import { seedDatabase } from '@/database/seed'
import type { IDatabase } from '@/database'
import {
  PIN_HASH_KEY,
  PIN_SALT_KEY,
  LEGACY_PIN_KEY,
  PIN_LENGTH,
  FORGOT_PIN_HELP,
  sha256Hex,
  randomSalt,
  hashPin,
  verifyPin,
  readPinState,
  setPin,
  clearPin,
  isPinEnabled,
  verifyPinFromDb,
  upgradeLegacyPin,
  pinGate,
  requestPinUnlock,
  submitPinAttempt,
  cancelPinUnlock,
  resetPinGate,
} from '@/stores/security'
import type { PinState } from '@/stores/security'

/**
 * `PinState` 是判别联合：{ enabled: false } 那一支没有 legacy 字段。
 * 断言前必须先真窄化（不是 as any），否则 tsc 报 TS2339。
 */
function expectEnabled(state: PinState): Extract<PinState, { enabled: true }> {
  expect(state.enabled).toBe(true)
  if (!state.enabled) throw new Error('期望 PIN 已启用，实际未设置')
  return state
}

// 真实 sql.js 内存库（camelCase 映射与四个数据库实现一致）
class MemoryDB implements IDatabase {
  db: any = null
  async init() {
    if (this.db) return
    const SQL = await initSqlJs()
    this.db = new SQL.Database()
    this.db.run('PRAGMA foreign_keys = ON')
    await this.execute(SCHEMA_SQL)
    await seedDatabase(this)
  }
  async close() { this.db?.close(); this.db = null }
  async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const rows: T[] = []
    while (stmt.step()) {
      const raw = stmt.getAsObject() as Record<string, unknown>
      const mapped: Record<string, unknown> = {}
      for (const k of Object.keys(raw)) {
        mapped[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = raw[k]
      }
      rows.push(mapped as T)
    }
    stmt.free()
    return rows
  }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const r = await this.query<T>(sql, params)
    return r.length ? r[0] : null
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
}

function readSource(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), 'utf8')
}

// ---------------------------------------------------------------------------
// SHA-256 原语（WebView 非安全上下文下 crypto.subtle 不存在，必须自带）
// ---------------------------------------------------------------------------
describe('WF1 sha256Hex', () => {
  it('matches NIST test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))
      .toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
  })

  it('is deterministic and always 64 hex chars', () => {
    const a = sha256Hex('12 34 56 中文 salt')
    const b = sha256Hex('12 34 56 中文 salt')
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(sha256Hex('abcd')).not.toBe(sha256Hex('abce'))
  })
})

// ---------------------------------------------------------------------------
// hashPin / verifyPin
// ---------------------------------------------------------------------------
describe('WF1 hashPin / verifyPin', () => {
  it('round-trips the correct PIN', async () => {
    const salt = randomSalt()
    const hash = await hashPin('123456', salt)
    expect(await verifyPin('123456', { hash, salt })).toBe(true)
  })

  it('rejects wrong PIN and wrong salt', async () => {
    const salt = randomSalt()
    const hash = await hashPin('123456', salt)
    expect(await verifyPin('654321', { hash, salt })).toBe(false)
    expect(await verifyPin('12345', { hash, salt })).toBe(false)
    expect(await verifyPin('123456', { hash, salt: randomSalt() })).toBe(false)
  })

  it('never stores the raw PIN in the hash', async () => {
    const salt = randomSalt()
    const hash = await hashPin('123456', salt)
    expect(hash).not.toContain('123456')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('produces different hashes for the same PIN with different salts', async () => {
    const s1 = randomSalt()
    const s2 = randomSalt()
    expect(s1).not.toBe(s2)
    const h1 = await hashPin('123456', s1)
    const h2 = await hashPin('123456', s2)
    expect(h1).not.toBe(h2)
    expect(await hashPin('123456', s1)).toBe(h1)
  })

  it('rejects null / empty records', async () => {
    expect(await verifyPin('123456', null)).toBe(false)
    expect(await verifyPin('123456', { hash: '', salt: '' })).toBe(false)
    expect(await verifyPin('123456', { hash: 'deadbeef', salt: '' })).toBe(false)
  })

  it('randomSalt returns hex of the requested size and is unpredictable', () => {
    expect(randomSalt()).toMatch(/^[0-9a-f]{32}$/)
    expect(randomSalt(8)).toMatch(/^[0-9a-f]{16}$/)
    const set = new Set(Array.from({ length: 50 }, () => randomSalt()))
    expect(set.size).toBe(50)
  })
})

// ---------------------------------------------------------------------------
// 存储 + 旧明文迁移
// ---------------------------------------------------------------------------
describe('WF1 PIN 存储 (app_pin_hash + app_pin_salt)', () => {
  let db: MemoryDB

  beforeEach(async () => {
    db = new MemoryDB()
    await db.init()
    resetPinGate()
  })
  afterEach(async () => {
    await db.close()
  })

  it('is disabled on a fresh database', async () => {
    expect(await isPinEnabled(db)).toBe(false)
    expect(await readPinState(db)).toEqual({ enabled: false })
    // 没设密码时校验直接通过（不会被锁在门外）
    expect(await verifyPinFromDb(db, 'anything')).toBe(true)
  })

  it('setPin writes hash + salt and leaves NO plaintext row', async () => {
    const record = await setPin(db, '123456')
    expect(record.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(record.salt).toMatch(/^[0-9a-f]{32}$/)

    const rows = await db.query<{ key: string; value: string }>(
      'SELECT key, value FROM app_settings',
    )
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]))
    expect(map[PIN_HASH_KEY]).toBe(record.hash)
    expect(map[PIN_SALT_KEY]).toBe(record.salt)
    expect(map[LEGACY_PIN_KEY]).toBeUndefined()
    expect(JSON.stringify(map)).not.toContain('"123456"')

    expect(await isPinEnabled(db)).toBe(true)
    expect(await verifyPinFromDb(db, '123456')).toBe(true)
    expect(await verifyPinFromDb(db, '123457')).toBe(false)
  })

  it('verifies a LEGACY plaintext app_pin and then upgrades it to a hash', async () => {
    // 模拟 security.vue 目前的写法：明文
    await db.execute(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
      [LEGACY_PIN_KEY, '246810'],
    )

    const before = expectEnabled(await readPinState(db))
    expect(before.legacy).toBe(true)

    // 错误密码：不通过，也不升级
    expect(await verifyPinFromDb(db, '000000')).toBe(false)
    expect(expectEnabled(await readPinState(db)).legacy).toBe(true)

    // 正确密码：通过 + 自动升级
    expect(await verifyPinFromDb(db, '246810')).toBe(true)

    const after = expectEnabled(await readPinState(db))
    expect(after.legacy).toBe(false)

    const legacyRow = await db.queryOne('SELECT value FROM app_settings WHERE key = ?', [LEGACY_PIN_KEY])
    expect(legacyRow).toBeNull()
    const hashRow = await db.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?', [PIN_HASH_KEY],
    )
    expect(hashRow?.value).toBeDefined()
    expect(hashRow!.value).not.toBe('246810')

    // 升级后仍然能校验，且旧密码仍有效
    expect(await verifyPinFromDb(db, '246810')).toBe(true)
    expect(await verifyPinFromDb(db, '111111')).toBe(false)
  })

  it('upgradeLegacyPin is idempotent', async () => {
    await db.execute(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
      [LEGACY_PIN_KEY, '112233'],
    )
    expect(await upgradeLegacyPin(db, '112233')).toBe(true)
    // 第二次已经不再是 legacy → no-op
    expect(await upgradeLegacyPin(db, '112233')).toBe(false)
    expect(await verifyPinFromDb(db, '112233')).toBe(true)
  })

  it('a NEW plaintext PIN written by security.vue wins over a stale hash', async () => {
    // 已经存在哈希（旧密码 123456）
    await setPin(db, '123456')
    // 用户在设置页（目前仍写明文）改成 778899
    await db.execute(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
      [LEGACY_PIN_KEY, '778899'],
    )

    // 新密码必须能开锁，旧密码必须失效 —— 否则用户被自己的新密码锁在门外
    expect(await verifyPinFromDb(db, '123456')).toBe(false)
    expect(await verifyPinFromDb(db, '778899')).toBe(true)

    // 校验通过后自动收敛成哈希，明文行消失
    const legacyRow = await db.queryOne('SELECT value FROM app_settings WHERE key = ?', [LEGACY_PIN_KEY])
    expect(legacyRow).toBeNull()
    expect(expectEnabled(await readPinState(db)).legacy).toBe(false)
    expect(await verifyPinFromDb(db, '778899')).toBe(true)
  })

  it('clearPin removes every PIN row', async () => {
    await setPin(db, '123456')
    await clearPin(db)
    expect(await isPinEnabled(db)).toBe(false)
    expect(await verifyPinFromDb(db, '123456')).toBe(true) // 没有密码 → 放行
  })

  it('re-setting the PIN invalidates the old one (new salt)', async () => {
    const first = await setPin(db, '123456')
    const second = await setPin(db, '654321')
    expect(first.hash).not.toBe(second.hash)
    expect(await verifyPinFromDb(db, '123456')).toBe(false)
    expect(await verifyPinFromDb(db, '654321')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 启动闸门
// ---------------------------------------------------------------------------
describe('WF1 pinGate 启动闸门', () => {
  let db: MemoryDB

  beforeEach(async () => {
    db = new MemoryDB()
    await db.init()
    await setPin(db, '123456')
    resetPinGate()
  })
  afterEach(async () => {
    resetPinGate()
    await db.close()
  })

  it('opens the dialog and resolves true on the correct PIN', async () => {
    const pending = requestPinUnlock()
    expect(pinGate.visible).toBe(true)

    expect(await submitPinAttempt(db, '123456')).toBe(true)
    await expect(pending).resolves.toBe(true)
    expect(pinGate.visible).toBe(false)
    expect(pinGate.error).toBe('')
  })

  it('keeps retrying on a wrong PIN and never hangs', async () => {
    let settled: boolean | null = null
    const pending = requestPinUnlock().then((v) => { settled = v; return v })

    expect(await submitPinAttempt(db, '000000')).toBe(false)
    expect(pinGate.attempts).toBe(1)
    expect(pinGate.error).toContain('密码错误')
    expect(pinGate.visible).toBe(true)
    expect(settled).toBeNull() // 还没结算

    expect(await submitPinAttempt(db, '000001')).toBe(false)
    expect(pinGate.attempts).toBe(2)
    expect(pinGate.error).toContain('2')

    expect(await submitPinAttempt(db, '123456')).toBe(true)
    await expect(pending).resolves.toBe(true)
    expect(settled).toBe(true)
  })

  it('cancel (忘记密码逃生口) resolves false instead of trapping the user', async () => {
    const pending = requestPinUnlock()
    cancelPinUnlock()
    await expect(pending).resolves.toBe(false)
    expect(pinGate.visible).toBe(false)
  })

  it('a second requestPinUnlock settles the first one (no forever-pending promise)', async () => {
    const first = requestPinUnlock()
    const second = requestPinUnlock()
    const firstResult = await Promise.race([
      first,
      new Promise((r) => setTimeout(() => r('HUNG'), 50)),
    ])
    expect(firstResult).toBe(false)

    cancelPinUnlock()
    await expect(second).resolves.toBe(false) // 第二把也能正常结算
  })

  it('uses a 6 digit PIN and exposes the escape hatch text', () => {
    expect(PIN_LENGTH).toBe(6)
    expect(FORGOT_PIN_HELP).toContain('清除数据')
    expect(FORGOT_PIN_HELP).toContain('备份')
  })
})

// ---------------------------------------------------------------------------
// 组件接线（SFC 无法在 vitest 里编译——vitest.config 没装 plugin-vue，
// 所以这里锁源码契约：闸门必须在首屏之前、不许再用 prompt、UI 必须有逃生口）
// ---------------------------------------------------------------------------
describe('WF1 App.vue / PinDialog.vue 接线契约', () => {
  const appSrc = readSource('../App.vue')
  const pinSrc = readSource('../components/PinDialog.vue')

  it('App.vue no longer calls window.prompt', () => {
    expect(appSrc).not.toMatch(/(?<!\.)\bprompt\s*\(/)
    expect(appSrc).not.toContain('window.prompt')
    expect(appSrc).not.toContain('document.body.innerHTML')
  })

  it('App.vue gates the first screen: router-view only renders when ready', () => {
    expect(appSrc).toContain("status === 'booting'")
    expect(appSrc).toContain("status === 'locked-out'")
    expect(appSrc).toContain('<PinDialog')
    // WI2 起账本分支改用显式判据 shouldRenderLedger(status)（不再是裸 v-else）。
    // 模板里有嵌套 <template v-else-if>，所以按 <script setup 切，不能按第一个 </template> 切。
    const tpl = appSrc.slice(0, appSrc.indexOf('<script setup'))
    const gateIdx = tpl.indexOf('shouldRenderLedger(status)')
    const routerIdx = tpl.indexOf('<router-view />')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(routerIdx).toBeGreaterThan(gateIdx)
    expect(tpl).not.toMatch(/<template\s+v-else\s*>/)
  })

  it('App.vue checks the PIN before loading data / rendering', () => {
    const script = appSrc.slice(appSrc.indexOf('<script'))
    const gateIdx = script.indexOf('await requestPinUnlock()')
    const loadIdx = script.indexOf('await initAfterUnlock(db)')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(loadIdx).toBeGreaterThan(gateIdx)
    expect(script).toContain('readPinState(db)')
  })

  it('PinDialog collects 6 digits, retries, and offers the 忘记密码 escape hatch', () => {
    expect(pinSrc).toContain('submitPinAttempt')
    expect(pinSrc).toContain('cancelPinUnlock')
    expect(pinSrc).toContain('忘记密码')
    expect(pinSrc).toContain('PIN_LENGTH')
    expect(pinSrc).toContain('maxlength')
    expect(pinSrc).not.toContain('prompt(')
    // 输入框必须真实渲染（不能 display:none / 拿不到焦点）
    expect(pinSrc).toMatch(/<input[\s\S]*type="password"/)
    expect(pinSrc).not.toContain('display: none')
  })
})
