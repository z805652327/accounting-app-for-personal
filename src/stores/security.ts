// UI-01: 应用锁的存储与校验层
//
// 为什么不用 WebCrypto：Capacitor 的 Android WebView 里 `crypto.subtle` 只在
// "安全上下文"（https / localhost / file）下存在，而 capacitor.config.json 当前
// 用的是 `server.androidScheme: "http"` → 非安全上下文 → `crypto.subtle` 是
// undefined。所以这里自带一份纯 TypeScript 的 SHA-256（同步、无依赖、Node 与
// WebView 都能跑）。也不要用 `window.prompt`：Android WebView 不实现它，恒返回
// null（这正是 UI-01 白屏的根因）。
import { reactive } from 'vue'
import type { IDatabase } from '@/database'

/** PIN 长度（security.vue 的输入框也是 6） */
export const PIN_LENGTH = 6
/** 新存储：sha256(salt + pin)，hex */
export const PIN_HASH_KEY = 'app_pin_hash'
/** 新存储：随机盐，hex */
export const PIN_SALT_KEY = 'app_pin_salt'
/** 旧存储：明文 PIN，仅用于迁移读取 */
export const LEGACY_PIN_KEY = 'app_pin'

// ---------------------------------------------------------------------------
// SHA-256（纯 TypeScript）
// ---------------------------------------------------------------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function utf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str)
  const bytes: number[] = []
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) {
      bytes.push(c)
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const c2 = str.charCodeAt(++i)
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      )
    } else {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    }
  }
  return new Uint8Array(bytes)
}

/** 同步 SHA-256，返回小写 hex（64 字符） */
export function sha256Hex(input: string): string {
  const msg = utf8Bytes(input)
  const bitLen = msg.length * 8
  const total = Math.ceil((msg.length + 9) / 64) * 64
  const buf = new Uint8Array(total)
  buf.set(msg)
  buf[msg.length] = 0x80
  const dv = new DataView(buf.buffer)
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000))
  dv.setUint32(total - 4, bitLen >>> 0)

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ])
  const W = new Uint32Array(64)

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3)
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10)
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0
    }

    let a = H[0], b = H[1], c = H[2], d = H[3]
    let e = H[4], f = H[5], g = H[6], h = H[7]

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g; g = f; f = e; e = (d + t1) >>> 0
      d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }

    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0
    H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0
    H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0
  }

  let hex = ''
  for (let i = 0; i < 8; i++) hex += H[i].toString(16).padStart(8, '0')
  return hex
}

// ---------------------------------------------------------------------------
// 盐 / 哈希 / 校验
// ---------------------------------------------------------------------------

/** 生成随机盐（默认 16 字节 → 32 位 hex） */
export function randomSalt(bytes = 16): string {
  const arr = new Uint8Array(bytes)
  const c = (globalThis as any).crypto
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(arr)
  } else {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256)
  }
  let out = ''
  for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0')
  return out
}

export interface PinRecord {
  hash: string
  salt: string
}

// ---------------------------------------------------------------------------
// KDF：PBKDF2-HMAC-SHA256（R5 加固）
//
// 为什么换：单轮 sha256(salt+pin) 的吞吐实测 40 万 hash/s，6 位纯数字的全键空间
// 只有 1e6 → **2.5 秒穷举完**。拿到 app 数据文件（导出 JSON / 备份 / root 后的
// 私有目录）的人等于没有应用锁。PBKDF2 把每次尝试的成本抬到 ~10^5 次迭代。
//
// 参数**存库**（`app_pin_kdf` = `pbkdf2-sha256:120000`）：
//   · 将来提高轮数时，老用户的旧参数仍然能校验（按库里记的轮数算）；
//   · 「有没有 `app_pin_kdf` 行」就是**新/旧格式的唯一判据**（见 readPinState）。
// ---------------------------------------------------------------------------

/** 当前默认 KDF 参数（新密码写入用这个） */
export const PBKDF2_ITERATIONS = 120_000
/** salt 字节数（hex 后 32 字符） */
export const PBKDF2_SALT_BYTES = 16
/** 派生密钥字节数（hex 后 64 字符，与旧格式长度一致，便于日志/断言复用） */
export const PBKDF2_HASH_BYTES = 32
/** KDF 参数存储键 */
export const PIN_KDF_KEY = 'app_pin_kdf'
/** 失败计数 / 退避截止时间存储键（JSON） */
export const PIN_FAIL_KEY = 'app_pin_fail'

export type PinKdf =
  | { algorithm: 'pbkdf2-sha256'; iterations: number }
  /** 降级/旧格式：单轮 sha256（仅当 crypto.subtle 不可用时显式记录，绝不静默） */
  | { algorithm: 'sha256'; iterations: 1 }

export const DEFAULT_PIN_KDF: PinKdf = { algorithm: 'pbkdf2-sha256', iterations: PBKDF2_ITERATIONS }
export const LEGACY_SHA256_KDF: PinKdf = { algorithm: 'sha256', iterations: 1 }

export function serializeKdf(kdf: PinKdf): string {
  return `${kdf.algorithm}:${kdf.iterations}`
}

/**
 * 解析库里的 KDF 参数。**返回 null = 没有这行（旧格式库）**。
 * 行存在但内容坏了 → 也返回 null（按旧格式校验，宁可多算一次 sha256 也不能把用户锁在门外）。
 */
export function parseKdf(raw: string | null | undefined): PinKdf | null {
  if (!raw) return null
  const m = /^(pbkdf2-sha256|sha256):(\d{1,9})$/.exec(String(raw).trim())
  if (!m) return null
  const iterations = Number(m[2])
  if (!Number.isFinite(iterations) || iterations <= 0) return null
  if (m[1] === 'sha256') return LEGACY_SHA256_KDF
  return { algorithm: 'pbkdf2-sha256', iterations }
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.length % 2 === 0 ? hex : '0' + hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substring(i * 2, i * 2 + 2), 16) || 0
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function getSubtle(): SubtleCrypto | null {
  const c = (globalThis as any).crypto
  if (c && c.subtle && typeof c.subtle.deriveBits === 'function' && typeof c.subtle.importKey === 'function') {
    return c.subtle as SubtleCrypto
  }
  return null
}

/** 当前宿主是否有 WebCrypto（Electron 渲染进程 / Android WebView 都有；某些测试环境没有） */
export function hasSubtleCrypto(): boolean {
  return getSubtle() !== null
}

/** 旧格式：单轮 sha256(salt + pin)，**只用于迁移期校验老哈希** */
export function legacySha256Pin(pin: string, salt: string): string {
  return sha256Hex(`${salt}${pin}`)
}

async function derivePbkdf2(pin: string, salt: string, iterations: number): Promise<string> {
  const subtle = getSubtle()
  if (!subtle) throw new Error('crypto.subtle 不可用，无法计算 PBKDF2')
  const key = await subtle.importKey(
    'raw',
    new TextEncoder().encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  )
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(salt),
      iterations: Math.max(1, Math.trunc(iterations)),
      hash: 'SHA-256',
    },
    key,
    PBKDF2_HASH_BYTES * 8,
  )
  return bytesToHex(new Uint8Array(bits))
}

/** 按给定 KDF 参数计算 PIN 哈希（迁移/测试都要能显式指定） */
export async function hashPinWithKdf(pin: string, salt: string, kdf: PinKdf): Promise<string> {
  if (kdf.algorithm === 'sha256') return legacySha256Pin(pin, salt)
  return derivePbkdf2(pin, salt, kdf.iterations)
}

/**
 * 当前默认 KDF：有 WebCrypto 就用 PBKDF2，没有则**显式**降级成 sha256 并警告
 * （降级会被写进 `app_pin_kdf`，不是静默变弱）。
 */
export function selectKdf(): PinKdf {
  if (hasSubtleCrypto()) return DEFAULT_PIN_KDF
  if (typeof console !== 'undefined') {
    console.warn('[FinBook] crypto.subtle 不可用：应用锁降级为单轮 SHA-256（已记录 app_pin_kdf=sha256:1）')
  }
  return LEGACY_SHA256_KDF
}

/** 默认参数（PBKDF2）计算 PIN 哈希 */
export async function hashPin(
  pin: string,
  salt: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  return derivePbkdf2(pin, salt, iterations)
}

/** 定长比较，避免早退泄露前缀信息 */
function timingSafeEqualHex(a: string, b: string): boolean {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  if (x.length !== y.length) return false
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i)
  return diff === 0
}

/** 校验：给定 pin、已存记录与 KDF 参数 */
export async function verifyPin(
  pin: string,
  record: PinRecord | null | undefined,
  kdf: PinKdf = DEFAULT_PIN_KDF,
): Promise<boolean> {
  if (!record || !record.hash || !record.salt) return false
  let actual: string
  try {
    actual = await hashPinWithKdf(pin, record.salt, kdf)
  } catch {
    // 拿不到 WebCrypto 却记着 pbkdf2 参数：判失败（fail-closed），不放行
    return false
  }
  return timingSafeEqualHex(actual, record.hash)
}

// ---------------------------------------------------------------------------
// 失败退避（必须持久化：否则攻击者重启一次就清零）
// ---------------------------------------------------------------------------

export interface BackoffStep {
  /** 累计失败达到这个次数后开始退避 */
  failures: number
  /** 退避时长 */
  delayMs: number
}

/**
 * 退避阶梯（确定性、可测试）：
 *   第 5 次失败 → 30 秒；第 8 次 → 5 分钟；第 10 次起 → 1 小时（封顶）。
 * 6 位 PIN 空间 1e6，若每次尝试要等 1 小时，在线穷举不可行。
 */
export const PIN_BACKOFF_STEPS: readonly BackoffStep[] = [
  { failures: 5, delayMs: 30_000 },
  { failures: 8, delayMs: 5 * 60_000 },
  { failures: 10, delayMs: 60 * 60_000 },
]

/** 当前累计失败次数对应的退避时长（0 = 不退避） */
export function backoffDelayFor(failures: number): number {
  let delay = 0
  for (const step of PIN_BACKOFF_STEPS) {
    if (failures >= step.failures) delay = step.delayMs
  }
  return delay
}

export interface PinFailState {
  /** 连续失败次数（校验成功后清零） */
  count: number
  /** 退避截止时间（epoch ms；0 = 未退避） */
  lockedUntil: number
}

const EMPTY_FAIL_STATE: PinFailState = { count: 0, lockedUntil: 0 }

/** 读取持久化的失败/退避状态。坏数据 → 当作空（不能因为一行 JSON 坏了就让人永远进不去） */
export async function readPinFailState(db: IDatabase): Promise<PinFailState> {
  try {
    const row = await db.queryOne<{ value: string }>(
      'SELECT value FROM app_settings WHERE key = ?',
      [PIN_FAIL_KEY],
    )
    if (!row?.value) return { ...EMPTY_FAIL_STATE }
    const parsed = JSON.parse(row.value) as Partial<PinFailState>
    const count = Number(parsed?.count)
    const lockedUntil = Number(parsed?.lockedUntil)
    return {
      count: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0,
      lockedUntil: Number.isFinite(lockedUntil) && lockedUntil > 0 ? Math.trunc(lockedUntil) : 0,
    }
  } catch {
    return { ...EMPTY_FAIL_STATE }
  }
}

async function writePinFailState(db: IDatabase, state: PinFailState): Promise<void> {
  await db.execute(
    'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)',
    [PIN_FAIL_KEY, JSON.stringify(state)],
  )
}

/** 记一次失败：累计 +1，按阶梯算退避截止时间并落盘 */
export async function recordPinFailure(
  db: IDatabase,
  previous: PinFailState,
  now: number = Date.now(),
): Promise<PinFailState> {
  const count = (previous?.count ?? 0) + 1
  const delay = backoffDelayFor(count)
  const next: PinFailState = { count, lockedUntil: delay > 0 ? now + delay : 0 }
  await writePinFailState(db, next)
  return next
}

/** 校验成功 / 重设 PIN / 关闭应用锁时清零 */
export async function clearPinFailures(db: IDatabase): Promise<void> {
  await db.execute('DELETE FROM app_settings WHERE key = ?', [PIN_FAIL_KEY])
}

/** 退避剩余时间的人类可读文案（PinDialog 用） */
export function formatRetryAfter(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  if (sec <= 0) return '0 秒'
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rest = sec % 60
  if (min < 60) return rest > 0 ? `${min} 分 ${rest} 秒` : `${min} 分钟`
  const hour = Math.floor(min / 60)
  const restMin = min % 60
  return restMin > 0 ? `${hour} 小时 ${restMin} 分` : `${hour} 小时`
}

export type PinState =
  | { enabled: false }
  | { enabled: true; legacy: false; record: PinRecord; kdf: PinKdf; corrupted?: boolean }
  | { enabled: true; legacy: true; plain: string }

/**
 * 读取当前 PIN 状态。
 *
 * 格式判据（明确、可迁移）：
 *   · 有明文 `app_pin` 行 → 最老的格式（legacy: true），校验通过后升级；
 *   · 有 `app_pin_hash` + `app_pin_salt` + **`app_pin_kdf` 行** → 新格式（按库里记的参数校验）；
 *   · 有 hash/salt 但**没有 kdf 行** → 旧的单轮 SHA-256（迁移期），校验通过后重写为新 KDF；
 *   · 只有 hash 或只有 salt → corrupted（fail-closed，任何输入都不放行）。
 */
export async function readPinState(db: IDatabase): Promise<PinState> {
  const rows = await db.query<{ key: string; value: string }>(
    'SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?)',
    [PIN_HASH_KEY, PIN_SALT_KEY, LEGACY_PIN_KEY, PIN_KDF_KEY],
  )
  const map = new Map<string, string>()
  for (const r of rows) map.set(r.key, r.value)

  // 旧明文行优先：在 security.vue 还没改成写哈希之前，只有它会写 app_pin。
  // 如果同时存在哈希和明文，说明用户刚在设置页改了密码 → 必须认新的明文，
  // 校验通过后立即升级成哈希并删掉明文。反过来（哈希优先）会让用户被自己的
  // 新密码锁在门外，等于 UI-01 复发。
  const plain = map.get(LEGACY_PIN_KEY)
  if (plain) return { enabled: true, legacy: true, plain }

  const hash = map.get(PIN_HASH_KEY)
  const salt = map.get(PIN_SALT_KEY)
  if (hash && salt) {
    // 有 kdf 行 = 新格式；没有 = 旧的裸 SHA-256（parseKdf 返回 null）
    const kdf = parseKdf(map.get(PIN_KDF_KEY)) ?? LEGACY_SHA256_KDF
    return { enabled: true, legacy: false, kdf, record: { hash, salt } }
  }

  // 审查 E 的 P1：这里原来直接返回 enabled:false —— 于是删掉 salt（或 hash）一行就能
  // 让应用锁凭空消失、直接进账本（fail-open）。现在改成 fail-closed：
  // 只要残留任意一半，就保持锁定且任何输入都验不过，只能走「忘记密码」清数据。
  if (hash || salt) {
    return {
      enabled: true, legacy: false, corrupted: true,
      kdf: parseKdf(map.get(PIN_KDF_KEY)) ?? LEGACY_SHA256_KDF,
      record: { hash: hash ?? '', salt: salt ?? '' },
    }
  }

  return { enabled: false }
}

export async function isPinEnabled(db: IDatabase): Promise<boolean> {
  return (await readPinState(db)).enabled
}

/**
 * 写入新 PIN：加盐 PBKDF2 哈希 + **KDF 参数**，并删掉旧的明文行、清零失败计数。
 * 返回值带上实际用到的 kdf，方便调用方/测试断言。
 */
export async function setPin(db: IDatabase, pin: string): Promise<PinRecord & { kdf: PinKdf }> {
  const salt = randomSalt(PBKDF2_SALT_BYTES)
  const kdf = selectKdf()
  const hash = await hashPinWithKdf(pin, salt, kdf)
  const record = { hash, salt, kdf }
  await db.execute(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    [PIN_HASH_KEY, record.hash],
  )
  await db.execute(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    [PIN_SALT_KEY, record.salt],
  )
  // 参数落库：将来提高轮数时，老用户的旧参数仍能按库里的值校验
  await db.execute(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    [PIN_KDF_KEY, serializeKdf(kdf)],
  )
  await db.execute('DELETE FROM app_settings WHERE key = ?', [LEGACY_PIN_KEY])
  await clearPinFailures(db)
  return record
}

/** 明文 → 哈希升级（幂等；已经是哈希则不动） */
export async function upgradeLegacyPin(db: IDatabase, pin: string): Promise<boolean> {
  const state = await readPinState(db)
  if (!state.enabled || !state.legacy) return false
  if (pin !== state.plain) return false
  await setPin(db, pin)
  return true
}

export async function clearPin(db: IDatabase): Promise<void> {
  await db.execute('DELETE FROM app_settings WHERE key IN (?, ?, ?)', [
    PIN_HASH_KEY, PIN_SALT_KEY, LEGACY_PIN_KEY,
  ])
  // KDF 参数与失败计数一并清掉：关掉应用锁后不该残留退避状态
  await db.execute('DELETE FROM app_settings WHERE key IN (?, ?)', [PIN_KDF_KEY, PIN_FAIL_KEY])
}

export type PinVerifyReason = 'ok' | 'no-pin' | 'wrong-pin' | 'locked-out'

export interface PinVerifyResult {
  ok: boolean
  reason: PinVerifyReason
  /** 连续失败次数（成功后为 0） */
  failures: number
  /** 还需要等多久才能再试（0 = 可以试） */
  retryAfterMs: number
  /** 本次校验是否顺便把旧格式升级成了新 KDF */
  migrated: boolean
}

/**
 * 带**退避与迁移**的完整校验（所有调用方都应走这里：PinDialog、导出前验证）。
 *
 * 顺序很重要：
 *   1. 先看退避：退避期内**即使密码正确也不放行**（否则退避形同虚设）；
 *   2. 再校验：旧格式（明文/裸 SHA-256）通过后立即用新 KDF 重写；
 *   3. 失败时持久化计数并算下一次退避。
 *
 * 未设置 PIN → `ok: true`（等同于"锁是关着的"）。
 */
export async function verifyPinFromDbDetailed(
  db: IDatabase,
  input: string,
  now: number = Date.now(),
): Promise<PinVerifyResult> {
  const state = await readPinState(db)
  if (!state.enabled) {
    return { ok: true, reason: 'no-pin', failures: 0, retryAfterMs: 0, migrated: false }
  }

  const failState = await readPinFailState(db)
  const retryAfterMs = Math.max(0, (failState.lockedUntil || 0) - now)
  if (retryAfterMs > 0) {
    return { ok: false, reason: 'locked-out', failures: failState.count, retryAfterMs, migrated: false }
  }

  let ok = false
  if (state.legacy) {
    ok = input === state.plain
  } else if (state.corrupted) {
    // 记录残缺：任何输入都不放行（fail-closed），也不做"升级"
    ok = false
  } else {
    ok = await verifyPin(input, state.record, state.kdf)
  }

  if (!ok) {
    const next = await recordPinFailure(db, failState, now)
    return {
      ok: false,
      reason: 'wrong-pin',
      failures: next.count,
      retryAfterMs: Math.max(0, (next.lockedUntil || 0) - now),
      migrated: false,
    }
  }

  // ---- 成功 ----
  await clearPinFailures(db)
  let migrated = false
  if (state.legacy) {
    // 明文 → 新 KDF
    migrated = await tryMigratePin(db, input)
  } else if (!state.corrupted && state.kdf.algorithm !== 'pbkdf2-sha256') {
    // 旧的裸 SHA-256（没有 app_pin_kdf 行）→ 新 KDF
    migrated = await tryMigratePin(db, input)
  }
  return { ok: true, reason: 'ok', failures: 0, retryAfterMs: 0, migrated }
}

/**
 * 升级 PIN 哈希格式。
 *
 * **锁态下这一步必须能被跳过**：Electron 主进程守卫在锁定期间禁止写
 * `app_pin_hash/salt/kdf`，而校验 PIN 恰好发生在锁定期间 —— 如果这里直接 await
 * `setPin()`，写会被 `LOCKED_WRITE` 打回，连正确密码也解不开锁（升级后用户被
 * 永久锁在门外，桌面端实测踩到）。所以失败时把明文暂存下来，由 `App.vue` 在
 * **解锁成功之后**调 `flushPendingPinMigration()` 完成升级。
 */
let pendingKdfMigration: string | null = null

async function tryMigratePin(db: IDatabase, pin: string): Promise<boolean> {
  try {
    await setPin(db, pin)
    pendingKdfMigration = null
    return true
  } catch {
    pendingKdfMigration = pin
    return false
  }
}

/** 解锁成功后补做被推迟的 PIN 哈希升级；返回是否真的升级了 */
export async function flushPendingPinMigration(db: IDatabase): Promise<boolean> {
  const pin = pendingKdfMigration
  if (!pin) return false
  pendingKdfMigration = null
  try {
    await setPin(db, pin)
    return true
  } catch {
    pendingKdfMigration = pin
    return false
  }
}

/**
 * 校验用户输入。未设置 PIN 时视为通过。
 * 旧格式（明文 / 裸 SHA-256）校验通过后自动升级为 PBKDF2（迁移路径）。
 */
export async function verifyPinFromDb(db: IDatabase, input: string): Promise<boolean> {
  return (await verifyPinFromDbDetailed(db, input)).ok
}

/** 忘记密码的逃生口文案（PinDialog 使用） */
export const FORGOT_PIN_HELP =
  '忘记密码无法找回（密码只以加盐哈希保存）。' +
  '可长按应用图标 → 应用信息 → 存储 → 清除数据来重置；' +
  '或在文件管理中删除应用私有目录下的数据库文件。注意：这会清空全部账目，请从备份恢复。'

// ---------------------------------------------------------------------------
// 启动闸门（UI-01）：由 App.vue 在首屏渲染前驱动，由 PinDialog 收集输入
// ---------------------------------------------------------------------------

export interface PinGateState {
  visible: boolean
  error: string
  /** 已累计的失败次数（仅用于文案；真实来源是库里的 app_pin_fail） */
  attempts: number
  /** 连续失败次数（持久化值的镜像） */
  failures: number
  /** 退避截止时间（epoch ms；0 = 未退避）。PinDialog 用它显示倒计时并禁用输入 */
  lockedUntil: number
  busy: boolean
  resolve: ((unlocked: boolean) => void) | null
}

export const pinGate = reactive<PinGateState>({
  visible: false,
  error: '',
  attempts: 0,
  failures: 0,
  lockedUntil: 0,
  busy: false,
  resolve: null,
})

function settleGate(unlocked: boolean): void {
  const fn = pinGate.resolve
  pinGate.resolve = null
  pinGate.busy = false
  if (fn) fn(unlocked)
}

/** App.vue 在渲染任何页面之前 await 这个 promise */
export function requestPinUnlock(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // 上一把还没结束就先当作取消，避免老的 await 永久挂起
    settleGate(false)
    pinGate.error = ''
    pinGate.attempts = 0
    pinGate.busy = false
    // 注意：lockedUntil / failures 不重置 —— 它们来自持久化状态，
    // 重新打开输入框时应当仍然显示剩余等待时间。
    pinGate.resolve = resolve
    pinGate.visible = true
  })
}

/**
 * 打开输入框时把**持久化**的退避状态灌进 gate：
 * 这样"输错 5 次 → 杀进程 → 重开 App"也能立刻显示倒计时，而不是看起来可以随便试。
 */
export async function hydratePinGateLockout(db: IDatabase, now: number = Date.now()): Promise<void> {
  try {
    const state = await readPinFailState(db)
    pinGate.failures = state.count
    const remaining = Math.max(0, (state.lockedUntil || 0) - now)
    pinGate.lockedUntil = remaining > 0 ? state.lockedUntil : 0
    if (remaining > 0) {
      pinGate.error = `尝试次数过多，请 ${formatRetryAfter(remaining)} 后重试`
    }
  } catch {
    /* 读不到失败状态就当作没锁（真正的校验仍会再读一次，不会因此放行） */
  }
}

/**
 * PinDialog 提交一次输入。返回是否通过；通过则会 settle 闸门 promise。
 * db 由调用方注入（App/PinDialog 传 getDatabase()，测试传内存库）。
 *
 * 退避语义：进入退避后**即使输入正确也返回 false**（校验顺序见 verifyPinFromDbDetailed）。
 */
export async function submitPinAttempt(
  db: IDatabase,
  input: string,
  now: number = Date.now(),
): Promise<boolean> {
  pinGate.busy = true
  try {
    const res = await verifyPinFromDbDetailed(db, input, now)
    pinGate.failures = res.failures

    if (res.ok) {
      pinGate.error = ''
      pinGate.attempts = 0
      pinGate.lockedUntil = 0
      pinGate.visible = false
      settleGate(true)
      return true
    }

    pinGate.attempts = res.failures
    if (res.retryAfterMs > 0) {
      pinGate.lockedUntil = now + res.retryAfterMs
      pinGate.error = res.reason === 'locked-out'
        ? `尝试次数过多，请 ${formatRetryAfter(res.retryAfterMs)} 后重试`
        : `密码错误 ${res.failures} 次，请 ${formatRetryAfter(res.retryAfterMs)} 后重试`
    } else {
      pinGate.lockedUntil = 0
      pinGate.error = res.failures > 1
        ? `密码错误（已错 ${res.failures} 次），请重试`
        : '密码错误，请重试'
    }
    return false
  } finally {
    pinGate.busy = false
  }
}

/** 用户选择「忘记密码」逃生口 → 放弃解锁 */
export function cancelPinUnlock(): void {
  pinGate.visible = false
  settleGate(false)
}

/** 测试 / 重新登录时清理闸门状态（同时清掉内存里的退避镜像，不动库里的持久化状态） */
export function resetPinGate(): void {
  pinGate.visible = false
  pinGate.error = ''
  pinGate.attempts = 0
  pinGate.failures = 0
  pinGate.lockedUntil = 0
  pinGate.busy = false
  pinGate.resolve = null
}

// ---------------------------------------------------------------------------
// 切后台自动重锁（审查：只锁启动、切后台永不重锁）
//
// 设计要点：
//   · 纯时间戳差，**不轮询**（不用 setInterval）：隐藏时记下时间，回前台比一次。
//     后台期间定时器会被浏览器节流/冻结，轮询本来就不可靠。
//   · Electron 最小化/失焦同样是 Chromium 驱动 `document.visibilitychange`
//     （minimize → hidden），所以这一条路径就能覆盖桌面端，
//     不需要额外的「主进程通道」。
//   · 闸门状态机留在 App.vue（status = 'locked' → 复用既有的「不渲染 router-view」分支）。
// ---------------------------------------------------------------------------

/** 进入后台超过这个时长（毫秒）再回前台，立即重新上锁。可配置。 */
export const BACKGROUND_LOCK_DELAY_MS = 60_000

/**
 * 回前台时是否必须重新上锁。
 * 纯函数：只比较时间戳差，负数（系统时钟被回拨）视为「不锁」，避免误锁成死循环。
 */
export function shouldRelockOnResume(
  hiddenAtMs: number | null | undefined,
  nowMs: number,
  thresholdMs: number = BACKGROUND_LOCK_DELAY_MS,
): boolean {
  if (hiddenAtMs === null || hiddenAtMs === undefined) return false
  if (!Number.isFinite(hiddenAtMs) || !Number.isFinite(nowMs)) return false
  const threshold = Number.isFinite(thresholdMs) ? thresholdMs : BACKGROUND_LOCK_DELAY_MS
  const elapsed = nowMs - hiddenAtMs
  if (elapsed < 0) return false
  return elapsed >= threshold
}

export interface BackgroundLockController {
  /** 文档隐藏 / 窗口失焦：记录时间戳（重复调用以最后一次为准） */
  noteHidden(atMs?: number): void
  /** 文档可见 / 窗口重新聚焦：超过阈值就触发 onLock，返回是否真的上锁 */
  noteVisible(atMs?: number): boolean
  /** 当前是否处于「已隐藏」状态 */
  isHidden(): boolean
  /** 已隐藏多少毫秒（未隐藏时返回 0） */
  hiddenFor(nowMs?: number): number
  /** 丢弃隐藏时间戳（例如已上锁后调用，避免下一次误锁） */
  reset(): void
}

/**
 * 后台重锁控制器。
 * `isEnabled` 为假（没设 PIN）时永远不上锁 —— 需求 d。
 * 每次「隐藏 → 可见」是一个独立周期：无论是否上锁都会清空时间戳，不跨周期累加。
 *
 * **重复投递必须幂等**（Android 上 `visibilitychange` 与 `@capacitor/app` 的
 * `appStateChange` 会同时/先后各投一次）：
 *   · `noteHidden` 连续调用**保留最早那次**的时间戳 —— 否则后来的事件会把计时起点
 *     往后推，永远算不到 90 秒；
 *   · `noteVisible` 只有第一次能结算（第一个调用就把 hiddenAt 清掉），不会重复上锁。
 */
export function createBackgroundLockController(options: {
  onLock: () => void
  isEnabled?: () => boolean
  thresholdMs?: number
  now?: () => number
}): BackgroundLockController {
  const thresholdMs = options.thresholdMs ?? BACKGROUND_LOCK_DELAY_MS
  const now = options.now ?? (() => Date.now())
  const isEnabled = options.isEnabled ?? (() => true)
  let hiddenAt: number | null = null

  return {
    noteHidden(atMs?: number) {
      // 幂等：已经在「隐藏」周期里就不刷新起点（多路事件都会走到这里）
      if (hiddenAt !== null) return
      hiddenAt = atMs ?? now()
    },
    noteVisible(atMs?: number): boolean {
      if (hiddenAt === null) return false
      const current = atMs ?? now()
      const elapsed = hiddenAt
      hiddenAt = null // 无论结果如何都结束本周期 —— 第二个 noteVisible 自然变成 no-op
      if (!isEnabled()) return false
      if (!shouldRelockOnResume(elapsed, current, thresholdMs)) return false
      options.onLock()
      return true
    },
    isHidden() {
      return hiddenAt !== null
    },
    hiddenFor(nowMs?: number): number {
      if (hiddenAt === null) return 0
      const delta = (nowMs ?? now()) - hiddenAt
      return delta > 0 ? delta : 0
    },
    reset() {
      hiddenAt = null
    },
  }
}

// ---------------------------------------------------------------------------
// 渲染闸门（视图层唯一判据）
// ---------------------------------------------------------------------------

export type AppGateStatus = 'booting' | 'locked' | 'locked-out' | 'ready' | 'error'

/**
 * 只有 `ready` 才允许挂载账本（`<router-view>`）。
 * 任何新增状态如果忘了在这里登记，都会得到 false —— fail-closed。
 */
export function shouldRenderLedger(status: AppGateStatus | string): boolean {
  return status === 'ready'
}

/**
 * 刷新「PIN 是否启用」的快照。
 *
 * 为什么需要：`App.vue` 的 `pinEnabled` 是 bootstrap 时读的一次快照，而用户可能
 * **不重启**就在设置页开启/关闭应用锁。回前台时重读一次，切后台重锁才会跟着设置走。
 *
 * 失败语义：读库抛错 → **保留旧值**，绝不返回 false。
 * 一次读失败就把 `pinEnabled` 置 false 等于 fail-open（锁凭空消失），比漏锁更危险。
 */
export async function refreshPinEnabledFlag(
  db: IDatabase | null | undefined,
  current: boolean,
): Promise<boolean> {
  if (!db) return current
  try {
    return await isPinEnabled(db)
  } catch {
    return current
  }
}

// ---------------------------------------------------------------------------
// Electron 只读模式接线（WP-G 的主进程守卫留了能力，渲染端原来没调）
//
// 主进程在「锁定态」会拒绝一切写操作、只放行 `SELECT … FROM app_settings`。
// 这两个方法是**可选**的：h5 / capacitor / app 三端根本没实现，所以走鸭子类型
// （不改 `IDatabase` 接口，避免影响其他作用域）。
// ---------------------------------------------------------------------------

export interface DbLockBridge {
  setLockState?: (locked: boolean) => Promise<unknown>
  markBootstrapComplete?: () => Promise<unknown>
}

function asLockBridge(db: IDatabase): DbLockBridge {
  return db as unknown as DbLockBridge
}

/**
 * 把锁状态同步给主进程。返回是否真的送达（非 Electron 端恒为 false，静默 no-op）。
 * 失败不能影响 UI：主进程守卫只是纵深防御，锁屏本身由渲染端闸门负责。
 */
export async function syncDbLockState(
  db: IDatabase | null | undefined,
  locked: boolean,
): Promise<boolean> {
  if (!db) return false
  const bridge = asLockBridge(db)
  if (typeof bridge.setLockState !== 'function') return false
  try {
    await bridge.setLockState(locked)
    return true
  } catch {
    return false
  }
}

/** 首屏初始化完成 → 关掉主进程的 DDL 宽限窗口。非 Electron 端 no-op。 */
export async function markDbBootstrapComplete(
  db: IDatabase | null | undefined,
): Promise<boolean> {
  if (!db) return false
  const bridge = asLockBridge(db)
  if (typeof bridge.markBootstrapComplete !== 'function') return false
  try {
    await bridge.markBootstrapComplete()
    return true
  } catch {
    return false
  }
}
