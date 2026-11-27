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

/** sha256(salt + pin) */
export function hashPin(pin: string, salt: string): string {
  return sha256Hex(`${salt}${pin}`)
}

/** 纯函数校验：给定 pin 与已存记录，判断是否一致 */
export function verifyPin(pin: string, record: PinRecord | null | undefined): boolean {
  if (!record || !record.hash || !record.salt) return false
  const expected = record.hash.toLowerCase()
  const actual = hashPin(pin, record.salt)
  if (actual.length !== expected.length) return false
  // 定长比较，避免早退
  let diff = 0
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

export type PinState =
  | { enabled: false }
  | { enabled: true; legacy: false; record: PinRecord; corrupted?: boolean }
  | { enabled: true; legacy: true; plain: string }

/** 读取当前 PIN 状态（优先哈希，回落旧的明文 app_pin） */
export async function readPinState(db: IDatabase): Promise<PinState> {
  const rows = await db.query<{ key: string; value: string }>(
    'SELECT key, value FROM app_settings WHERE key IN (?, ?, ?)',
    [PIN_HASH_KEY, PIN_SALT_KEY, LEGACY_PIN_KEY],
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
  if (hash && salt) return { enabled: true, legacy: false, record: { hash, salt } }

  // 审查 E 的 P1：这里原来直接返回 enabled:false —— 于是删掉 salt（或 hash）一行就能
  // 让应用锁凭空消失、直接进账本（fail-open）。现在改成 fail-closed：
  // 只要残留任意一半，就保持锁定且任何输入都验不过，只能走「忘记密码」清数据。
  if (hash || salt) {
    return {
      enabled: true, legacy: false, corrupted: true,
      record: { hash: hash ?? '', salt: salt ?? '' },
    }
  }

  return { enabled: false }
}

export async function isPinEnabled(db: IDatabase): Promise<boolean> {
  return (await readPinState(db)).enabled
}

/** 写入加盐哈希，并删掉旧的明文行 */
export async function setPin(db: IDatabase, pin: string): Promise<PinRecord> {
  const salt = randomSalt()
  const record = { hash: hashPin(pin, salt), salt }
  await db.execute(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    [PIN_HASH_KEY, record.hash],
  )
  await db.execute(
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
    [PIN_SALT_KEY, record.salt],
  )
  await db.execute('DELETE FROM app_settings WHERE key = ?', [LEGACY_PIN_KEY])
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
}

/**
 * 校验用户输入。未设置 PIN 时视为通过。
 * 读到旧明文行 → 校验通过后自动升级为哈希（迁移路径）。
 */
export async function verifyPinFromDb(db: IDatabase, input: string): Promise<boolean> {
  const state = await readPinState(db)
  if (!state.enabled) return true
  if (state.legacy) {
    const ok = input === state.plain
    if (ok) await upgradeLegacyPin(db, input)
    return ok
  }
  // 记录残缺（只有 hash 或只有 salt）：fail-closed，任何输入都不放行
  if (state.corrupted) return false
  return verifyPin(input, state.record)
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
  attempts: number
  busy: boolean
  resolve: ((unlocked: boolean) => void) | null
}

export const pinGate = reactive<PinGateState>({
  visible: false,
  error: '',
  attempts: 0,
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
    pinGate.resolve = resolve
    pinGate.visible = true
  })
}

/**
 * PinDialog 提交一次输入。返回是否通过；通过则会 settle 闸门 promise。
 * db 由调用方注入（App/PinDialog 传 getDatabase()，测试传内存库）。
 */
export async function submitPinAttempt(db: IDatabase, input: string): Promise<boolean> {
  pinGate.busy = true
  try {
    const ok = await verifyPinFromDb(db, input)
    if (ok) {
      pinGate.error = ''
      pinGate.visible = false
      settleGate(true)
    } else {
      pinGate.attempts += 1
      pinGate.error = pinGate.attempts > 1
        ? `密码错误（已错 ${pinGate.attempts} 次），请重试`
        : '密码错误，请重试'
    }
    return ok
  } finally {
    pinGate.busy = false
  }
}

/** 用户选择「忘记密码」逃生口 → 放弃解锁 */
export function cancelPinUnlock(): void {
  pinGate.visible = false
  settleGate(false)
}

/** 测试 / 重新登录时清理闸门状态 */
export function resetPinGate(): void {
  pinGate.visible = false
  pinGate.error = ''
  pinGate.attempts = 0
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
