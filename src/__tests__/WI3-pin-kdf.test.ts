/**
 * WI3 — 应用锁 KDF 加固（R5）：
 *   · PBKDF2-HMAC-SHA256（≥100k 轮）替代单轮 SHA-256；
 *   · 参数（算法/轮数）存 `app_settings.app_pin_kdf`，将来可升级；
 *   · 旧格式（无 kdf 行的 64 hex 裸 SHA-256 / 明文 app_pin）校验通过后立即重写；
 *   · 失败退避**持久化**（重启不清零），退避期间即使密码正确也不放行；
 *   · `readPinState` 的 fail-closed（只剩半条记录）语义不许退化。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import initSqlJs from 'sql.js'
import type { IDatabase } from '@/database'
import {
  PBKDF2_ITERATIONS,
  PIN_HASH_KEY,
  PIN_SALT_KEY,
  PIN_KDF_KEY,
  PIN_FAIL_KEY,
  LEGACY_PIN_KEY,
  PIN_BACKOFF_STEPS,
  backoffDelayFor,
  formatRetryAfter,
  hashPin,
  hashPinWithKdf,
  legacySha256Pin,
  verifyPin,
  selectKdf,
  hasSubtleCrypto,
  parseKdf,
  serializeKdf,
  DEFAULT_PIN_KDF,
  LEGACY_SHA256_KDF,
  randomSalt,
  readPinState,
  readPinFailState,
  setPin,
  clearPin,
  verifyPinFromDb,
  verifyPinFromDbDetailed,
  submitPinAttempt,
  requestPinUnlock,
  resetPinGate,
  pinGate,
} from '@/stores/security'

/** 只带 app_settings 的最小 sql.js 库 —— 够 PIN 逻辑用，且跑得快 */
class PinDb implements IDatabase {
  db: any = null
  async init() {
    const SQL = await initSqlJs()
    this.db = new SQL.Database()
    await this.execute(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  }
  async close() { this.db?.close(); this.db = null }
  async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: T[] = []
    while (stmt.step()) out.push(stmt.getAsObject() as T)
    stmt.free()
    return out
  }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows.length ? rows[0] : null
  }
  async insert(sql: string, params?: any[]): Promise<number> {
    this.db.run(sql, params)
    return Number(this.db.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] ?? 0)
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.run('BEGIN')
    try { const r = await fn(); this.db.run('COMMIT'); return r }
    catch (e) { this.db.run('ROLLBACK'); throw e }
  }
  /** 拷一份 app_settings（用于模拟"杀进程重开 App"） */
  async dumpSettings(): Promise<Array<{ key: string; value: string }>> {
    return this.query('SELECT key, value FROM app_settings')
  }
}

async function freshDb(rows?: Array<{ key: string; value: string }>): Promise<PinDb> {
  const db = new PinDb()
  await db.init()
  for (const r of rows ?? []) {
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [r.key, r.value])
  }
  return db
}

async function settingsMap(db: PinDb): Promise<Record<string, string>> {
  const rows = await db.query<{ key: string; value: string }>('SELECT key, value FROM app_settings')
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

/** 用指定轮数写入一个 PIN（避免每个用例都跑 12 万轮） */
async function seedPin(db: PinDb, pin: string, iterations = PBKDF2_ITERATIONS) {
  const salt = randomSalt(16)
  const kdf = iterations === 1
    ? LEGACY_SHA256_KDF
    : ({ algorithm: 'pbkdf2-sha256', iterations } as const)
  const hash = await hashPinWithKdf(pin, salt, kdf)
  await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_HASH_KEY, hash])
  await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_SALT_KEY, salt])
  await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_KDF_KEY, serializeKdf(kdf)])
  return { hash, salt, kdf }
}

let db: PinDb

beforeEach(async () => {
  resetPinGate()
  db = await freshDb()
})
afterEach(async () => {
  resetPinGate()
  await db.close()
  vi.restoreAllMocks()
})

describe('WI3 新 KDF（PBKDF2-HMAC-SHA256）', () => {
  it('宿主有 WebCrypto（Electron/WebView/Node 都是），默认 KDF 是 PBKDF2 ≥ 100k 轮', () => {
    expect(hasSubtleCrypto()).toBe(true)
    expect(selectKdf()).toEqual({ algorithm: 'pbkdf2-sha256', iterations: PBKDF2_ITERATIONS })
    expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(100_000)
    expect(serializeKdf(DEFAULT_PIN_KDF)).toBe(`pbkdf2-sha256:${PBKDF2_ITERATIONS}`)
  })

  it('正确密码通过、错误密码失败（且与旧单轮 SHA-256 的哈希不同）', async () => {
    const salt = randomSalt(16)
    const hash = await hashPin('123456', salt)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    // 关键：不再是 `sha256(salt+pin)`，否则等于没换 KDF
    expect(hash).not.toBe(legacySha256Pin('123456', salt))

    expect(await verifyPin('123456', { hash, salt })).toBe(true)
    expect(await verifyPin('123457', { hash, salt })).toBe(false)
    expect(await verifyPin('123456', { hash, salt: randomSalt(16) })).toBe(false)
  })

  it('setPin 把算法与轮数写进 app_pin_kdf，并清掉明文行', async () => {
    const rec = await setPin(db, '123456')
    const rows = await settingsMap(db)
    expect(rows[PIN_KDF_KEY]).toBe(`pbkdf2-sha256:${PBKDF2_ITERATIONS}`)
    expect(rows[PIN_HASH_KEY]).toBe(rec.hash)
    expect(rows[PIN_HASH_KEY]).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[PIN_SALT_KEY]).toMatch(/^[0-9a-f]{32}$/) // 16 字节
    expect(rows[LEGACY_PIN_KEY]).toBeUndefined()
    expect(rec.kdf).toEqual(DEFAULT_PIN_KDF)
    // 明文 PIN 不落库
    expect(JSON.stringify(rows)).not.toContain('123456')
  })

  it('salt 每次不同 → 同一密码两次设置的 hash 也不同', async () => {
    const a = await setPin(db, '123456')
    const b = await setPin(db, '123456')
    expect(a.salt).not.toBe(b.salt)
    expect(a.hash).not.toBe(b.hash)
    // 但两者都能校验通过（各自用自己的 salt）
    expect(await verifyPin('123456', a)).toBe(true)
    expect(await verifyPin('123456', b)).toBe(true)
  })

  it('轮数真的从 app_settings 读取：把 kdf 改成 1 轮后行为跟着变', async () => {
    // 用 1 轮写入（sha256 语义），然后换回 pbkdf2:1 与 pbkdf2:120000 对比
    const salt = randomSalt(16)
    const oneRound = await hashPinWithKdf('123456', salt, { algorithm: 'pbkdf2-sha256', iterations: 1 })
    const manyRounds = await hashPinWithKdf('123456', salt, { algorithm: 'pbkdf2-sha256', iterations: PBKDF2_ITERATIONS })
    expect(oneRound).not.toBe(manyRounds)

    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_HASH_KEY, oneRound])
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_SALT_KEY, salt])
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_KDF_KEY, 'pbkdf2-sha256:1'])
    // 库记 1 轮 → 按 1 轮算 → 通过
    expect(await verifyPinFromDb(db, '123456')).toBe(true)

    // 同一份 hash，但库里记 12 万轮 → 按 12 万轮算 → 不通过（证明参数来自库，不是硬编码）
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_KDF_KEY, `pbkdf2-sha256:${PBKDF2_ITERATIONS}`])
    expect(await verifyPinFromDb(db, '123456')).toBe(false)
  })

  it('parseKdf 对未知/坏参数返回 null（按旧格式处理，不会把人锁在门外）', () => {
    expect(parseKdf('pbkdf2-sha256:120000')).toEqual({ algorithm: 'pbkdf2-sha256', iterations: 120_000 })
    expect(parseKdf('sha256:1')).toEqual(LEGACY_SHA256_KDF)
    expect(parseKdf(null)).toBeNull()
    expect(parseKdf('')).toBeNull()
    expect(parseKdf('argon2:3')).toBeNull()
    expect(parseKdf('pbkdf2-sha256:0')).toBeNull()
  })

  it('降级路径是确定性的：sha256 KDF 等价于旧的 legacySha256Pin', async () => {
    const salt = randomSalt(16)
    expect(await hashPinWithKdf('123456', salt, LEGACY_SHA256_KDF)).toBe(legacySha256Pin('123456', salt))
  })
})

describe('WI3 旧格式平滑迁移', () => {
  it('旧裸 SHA-256（无 app_pin_kdf 行）能登录，登录后 hash 与 kdf 都被升级', async () => {
    const salt = randomSalt(16)
    const legacyHash = legacySha256Pin('246810', salt)
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_HASH_KEY, legacyHash])
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_SALT_KEY, salt])
    // 注意：故意不写 app_pin_kdf → 这就是旧格式判据

    const before = await readPinState(db)
    expect(before.enabled).toBe(true)
    if (!before.enabled || before.legacy) throw new Error('应识别为哈希态')
    expect(before.kdf).toEqual(LEGACY_SHA256_KDF) // 没有 kdf 行 = 旧格式

    const res = await verifyPinFromDbDetailed(db, '246810')
    expect(res.ok).toBe(true)
    expect(res.migrated).toBe(true)

    const rows = await settingsMap(db)
    expect(rows[PIN_KDF_KEY]).toBe(`pbkdf2-sha256:${PBKDF2_ITERATIONS}`)
    expect(rows[PIN_HASH_KEY]).not.toBe(legacyHash)
    expect(rows[PIN_HASH_KEY]).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[PIN_SALT_KEY]).not.toBe(salt) // 升级时换新盐

    // 升级后：新 hash 可用，旧 hash 不再被接受
    const after = await readPinState(db)
    if (!after.enabled || after.legacy) throw new Error('升级后仍是启用态')
    expect(after.kdf).toEqual(DEFAULT_PIN_KDF)
    expect(await verifyPinFromDb(db, '246810')).toBe(true)
    expect(await verifyPin('246810', { hash: legacyHash, salt })).toBe(false)
  })

  it('旧哈希密码错：不通过、也不升级（hash/kdf 保持原样）', async () => {
    const salt = randomSalt(16)
    const legacyHash = legacySha256Pin('135790', salt)
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_HASH_KEY, legacyHash])
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_SALT_KEY, salt])

    const res = await verifyPinFromDbDetailed(db, '000000')
    expect(res.ok).toBe(false)
    expect(res.migrated).toBe(false)
    const rows = await settingsMap(db)
    expect(rows[PIN_HASH_KEY]).toBe(legacyHash)
    expect(rows[PIN_KDF_KEY]).toBeUndefined()
  })

  it('最老的明文 app_pin 仍然兼容，通过后升级成 PBKDF2', async () => {
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [LEGACY_PIN_KEY, '112233'])
    expect(await verifyPinFromDb(db, '112233')).toBe(true)
    const rows = await settingsMap(db)
    expect(rows[LEGACY_PIN_KEY]).toBeUndefined()
    expect(rows[PIN_KDF_KEY]).toBe(`pbkdf2-sha256:${PBKDF2_ITERATIONS}`)
    expect(await verifyPinFromDb(db, '112233')).toBe(true)
    expect(await verifyPinFromDb(db, '332211')).toBe(false)
  })
})

describe('WI3 失败退避与锁定（持久化）', () => {
  it('退避阶梯是确定的：5 次 30s / 8 次 5min / 10 次起 1h 封顶', () => {
    expect(backoffDelayFor(1)).toBe(0)
    expect(backoffDelayFor(4)).toBe(0)
    expect(backoffDelayFor(5)).toBe(30_000)
    expect(backoffDelayFor(7)).toBe(30_000)
    expect(backoffDelayFor(8)).toBe(5 * 60_000)
    expect(backoffDelayFor(9)).toBe(5 * 60_000)
    expect(backoffDelayFor(10)).toBe(60 * 60_000)
    expect(backoffDelayFor(50)).toBe(60 * 60_000) // 封顶
    expect(PIN_BACKOFF_STEPS.map(s => s.failures)).toEqual([5, 8, 10])
    expect(formatRetryAfter(30_000)).toContain('30 秒')
    expect(formatRetryAfter(5 * 60_000)).toContain('5 分钟')
    expect(formatRetryAfter(60 * 60_000)).toContain('1 小时')
  })

  it('连续 5 次失败后进入退避，且退避期间**输对也不放行**', async () => {
    await seedPin(db, '123456', 1) // 1 轮：跑得快，语义一致
    const t0 = 1_000_000

    for (let i = 0; i < 4; i++) {
      const r = await verifyPinFromDbDetailed(db, '999999', t0)
      expect(r.ok).toBe(false)
      expect(r.retryAfterMs).toBe(0) // 前 4 次只有计数，不退避
    }
    const fifth = await verifyPinFromDbDetailed(db, '999999', t0)
    expect(fifth.ok).toBe(false)
    expect(fifth.failures).toBe(5)
    expect(fifth.retryAfterMs).toBe(30_000) // 第 5 次起退避 30s

    // 退避期间即使密码正确也必须拒绝
    const correctWhileLocked = await verifyPinFromDbDetailed(db, '123456', t0 + 1_000)
    expect(correctWhileLocked.ok).toBe(false)
    expect(correctWhileLocked.reason).toBe('locked-out')
    expect(correctWhileLocked.retryAfterMs).toBe(29_000)

    // 退避结束后可以登录
    const afterWait = await verifyPinFromDbDetailed(db, '123456', t0 + 30_000)
    expect(afterWait.ok).toBe(true)
    // 成功后计数清零
    expect((await readPinFailState(db)).count).toBe(0)
    expect(await verifyPinFromDb(db, '999999')).toBe(false) // 计数从 1 重新开始
  })

  it('退避状态写进库，**"重启 App"后仍然有效**', async () => {
    await seedPin(db, '123456', 1)
    const t0 = 2_000_000

    // 每次失败都必须在"退避窗口结束之后"才会计数（退避期间的尝试不算——这本身也是正确行为），
    // 所以这里按 lockedUntil 逐段推进时间：5→30s→6→30s→7→30s→8→5min→9→5min→10→1h
    let now = t0
    let lastFailureAt = t0
    for (let i = 0; i < 10; i++) {
      lastFailureAt = now
      const r = await verifyPinFromDbDetailed(db, '000000', now)
      expect(r.ok).toBe(false)
      expect(r.reason).toBe('wrong-pin')
      const st = await readPinFailState(db)
      now = st.lockedUntil > 0 ? st.lockedUntil : now + 1
    }

    const persisted = await readPinFailState(db)
    expect(persisted.count).toBe(10)
    expect(persisted.lockedUntil).toBe(lastFailureAt + 60 * 60_000) // 第 10 次起 1 小时封顶
    expect((await settingsMap(db))[PIN_FAIL_KEY]).toContain('lockedUntil')

    // 模拟"杀进程重开"：把 app_settings 原样搬到全新实例
    const rebooted = await freshDb(await db.dumpSettings())
    try {
      expect((await readPinFailState(rebooted)).count).toBe(10)
      const res = await verifyPinFromDbDetailed(rebooted, '123456', persisted.lockedUntil - 60_000)
      expect(res.ok).toBe(false)
      expect(res.reason).toBe('locked-out')
      expect(res.retryAfterMs).toBe(60_000)
      // 退避到期后正确密码可以登录
      const afterExpiry = await verifyPinFromDbDetailed(rebooted, '123456', persisted.lockedUntil)
      expect(afterExpiry.ok).toBe(true)
    } finally {
      await rebooted.close()
    }
  })

  it('退避期间 submitPinAttempt 把倒计时写进 pinGate（UI 用）', async () => {
    await seedPin(db, '123456', 1)
    const t0 = 3_000_000
    const gatePromise = requestPinUnlock()

    for (let i = 0; i < 5; i++) {
      expect(await submitPinAttempt(db, '000000', t0)).toBe(false)
    }
    expect(pinGate.lockedUntil).toBe(t0 + 30_000)
    expect(pinGate.failures).toBe(5)
    expect(pinGate.error).toContain('30 秒')

    // 退避中输对也不解锁
    expect(await submitPinAttempt(db, '123456', t0 + 1_000)).toBe(false)
    expect(pinGate.visible).toBe(true)

    // 等够时间后正常解锁
    expect(await submitPinAttempt(db, '123456', t0 + 30_000)).toBe(true)
    await expect(gatePromise).resolves.toBe(true)
    expect(pinGate.lockedUntil).toBe(0)
  })

  it('关掉应用锁会清掉退避记录（否则重设 PIN 后还残留锁定）', async () => {
    await seedPin(db, '123456', 1)
    for (let i = 0; i < 5; i++) await verifyPinFromDbDetailed(db, '000000', 4_000_000)
    expect((await readPinFailState(db)).count).toBe(5)

    await clearPin(db)
    const rows = await settingsMap(db)
    expect(rows[PIN_FAIL_KEY]).toBeUndefined()
    expect(rows[PIN_KDF_KEY]).toBeUndefined()
    expect((await readPinFailState(db)).count).toBe(0)
    // 关锁后校验直接放行（无 PIN 语义）
    expect(await verifyPinFromDb(db, 'whatever')).toBe(true)
  })
})

describe('WI3 fail-closed 语义不许退化', () => {
  it('只剩 hash（缺 salt）→ corrupted，任何输入都不放行', async () => {
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_HASH_KEY, 'deadbeef'])
    const state = await readPinState(db)
    expect(state.enabled).toBe(true)
    if (!state.enabled || state.legacy) throw new Error('应为哈希态')
    expect(state.corrupted).toBe(true)
    expect(await verifyPinFromDb(db, '') ).toBe(false)
    expect(await verifyPinFromDb(db, '000000')).toBe(false)
    expect(await verifyPinFromDb(db, 'deadbeef')).toBe(false)
  })

  it('只剩 salt（缺 hash）→ corrupted，任何输入都不放行', async () => {
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [PIN_SALT_KEY, 'cafe'])
    expect(await verifyPinFromDb(db, 'cafe')).toBe(false)
    expect(await verifyPinFromDb(db, '000000')).toBe(false)
  })

  it('有人记着 kdf 参数却把 hash 删了 → 仍然 locked（不能靠删行绕过）', async () => {
    await seedPin(db, '123456', 1)
    await db.execute('DELETE FROM app_settings WHERE key = ?', [PIN_HASH_KEY])
    expect(await verifyPinFromDb(db, '123456')).toBe(false)
  })
})
