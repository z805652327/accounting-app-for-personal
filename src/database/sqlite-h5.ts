import initSqlJs from 'sql.js'
import type { IDatabase } from './index'
import { camelKeys } from './sqlite-app'

type SqlJsDatabase = any

const STORAGE_KEY_PREFIX = 'accounting_db_'
const SNAPSHOT_PREFIX = 'b64:'
/**
 * 版本信封前缀（R2-01/R2-03/R2-07）。
 *
 * 为什么要信封：同一本账有两份副本（Capacitor 是文件 + localStorage，H5 是单份但
 * 未来可能要加第二副本），而旧实现只会「文件非空就用文件」——磁盘满导致文件写失败后，
 * localStorage 里明明有更新的快照，重启却回退到旧文件（R2 审查实测：`新3` 丢失）。
 * 信封把 `seq`（单调递增）+ `savedAt` 一起落盘，启动时**两份都读、按 seq 取最大**
 * （相同再比 savedAt），解析失败的那份降级为"不可用"而不是"空库"。
 *
 * 格式：`b64v2:{"seq":6,"savedAt":1700000000000,"writer":"capacitor","payload":"<base64>"}`
 * 兼容：老的 `b64:<base64>` 与更老的 JSON 数字数组仍可读（seq 视为 0）。
 */
const ENVELOPE_PREFIX = 'b64v2:'

/** 一份快照的元信息（用于双副本比较） */
export interface SnapshotMeta {
  seq: number
  savedAt: number
  writer: string
}

export interface DecodedSnapshot extends SnapshotMeta {
  bytes: Uint8Array
}

/**
 * 合批窗口（ms）。REVIEW-D §P0：原来合批窗口只有一个微任务，等于「每次写都整库落盘」——
 * 5000 笔库上单条写 = 42.20ms，20000 笔 = 157.23ms。改成 250ms 时间窗后，
 * 一次交互（记一笔账 + N 个 tag + 分录 + 副作用）最多落盘一次。
 *
 * **安全边界不因合批而推迟**：
 *   - `transaction()` 退出时 `flushNow()` 同步落盘 → 「await 返回 ⇒ 已落盘」仍然成立；
 *   - `beforeunload` / `pagehide` / `visibilitychange(hidden)` 同步兜底；
 *   - 落盘失败照样派发 `finbook:save-failed`（App.vue 的横幅依赖它）。
 */
const SAVE_WINDOW_MS = 250

/**
 * 唯一一份 wasm（`public/sql-wasm.wasm`）。REVIEW-D §P2：`public/` 原来塞了 4 份，
 * 产物白背 2.1MB。实测 `sql-wasm.wasm` 与 `sql-wasm-browser.wasm` **字节完全相同**
 * （SHA256 都是 438C88F6…），区别只在文件名：
 *   - Node 走 `sql.js/dist/sql-wasm.js` → 请求 `sql-wasm.wasm`
 *   - 浏览器（Vite 的 `browser` 条件）走 `sql.js/dist/sql-wasm-browser.js` → 请求 `sql-wasm-browser.wasm`
 * 所以把名字钉死成一份，两种构建才都能只带一个文件。
 */
const WASM_FILE = 'sql-wasm.wasm'

/** sql.js 的 locateFile：任何 wasm 请求都归一到唯一那份文件（非 wasm 请求原样返回） */
export function locateWasm(file: string): string {
  return /\.wasm$/i.test(file) ? WASM_FILE : file
}

/** sql.js export() 内部是 close+reopen，会丢掉所有 per-connection PRAGMA，每次落盘后必须重设 */
export const REQUIRED_PRAGMAS = ['PRAGMA foreign_keys=ON']

function applyPragmas(db: SqlJsDatabase): void {
  for (const p of REQUIRED_PRAGMAS) db.run(p)
}

/**
 * base64 落盘：1.33x 膨胀，对比旧版 JSON 数组的 3.8x，可用容量提升约 2.9 倍。
 *
 * 性能注意：`String.fromCharCode.apply` 可以直接吃 TypedArray 的 subarray，
 * **不要套 `Array.from`** —— 后者会为每个 32KB 分片新建临时数组。
 * 实测 3.69MB 样本：Array.from 94.4ms → 直传 21.9ms（4.3x），输出字节完全一致。
 * （逐字节 `String.fromCharCode` 拼接反而更慢，250ms，别往那个方向优化。）
 */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[])
  }
  return btoa(binary)
}

function fromBase64(s: string): Uint8Array {
  const binary = atob(s)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/**
 * 快照解码（兼容三种形态：信封 / 老 base64 / 更老的 JSON 数组）。
 *
 * **R2-07：空载荷不许当空库。**
 * `b64:`（空）、`[]`（空数组）、纯空白都会被旧实现解成 0 字节 → `new SQL.Database(0字节)`
 * 是一个空库 → 下一次落盘就把真账本覆盖成空。这里一律抛错。
 */
export function decodeSnapshotMeta(raw: string): DecodedSnapshot {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('账本快照为空')
  }

  let bytes: Uint8Array
  let meta: SnapshotMeta

  if (raw.startsWith(ENVELOPE_PREFIX)) {
    let env: any
    try {
      env = JSON.parse(raw.slice(ENVELOPE_PREFIX.length))
    } catch (e) {
      throw new Error(`快照信封不是合法 JSON：${(e as Error).message}`)
    }
    if (!env || typeof env !== 'object') throw new Error('快照信封格式无法识别')
    const payload = typeof env.payload === 'string' ? env.payload : ''
    if (payload.length === 0) throw new Error('账本快照为空（信封内无数据）')
    bytes = fromBase64(payload)
    meta = {
      seq: Number.isFinite(Number(env.seq)) ? Number(env.seq) : 0,
      savedAt: Number.isFinite(Number(env.savedAt)) ? Number(env.savedAt) : 0,
      writer: typeof env.writer === 'string' ? env.writer : 'unknown',
    }
  } else if (raw.startsWith(SNAPSHOT_PREFIX)) {
    const payload = raw.slice(SNAPSHOT_PREFIX.length)
    if (payload.length === 0) throw new Error('账本快照为空（b64: 无数据）')
    bytes = fromBase64(payload)
    meta = { seq: 0, savedAt: 0, writer: 'legacy-b64' }
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      throw new Error(`账本快照格式无法识别：${(e as Error).message}`)
    }
    if (!Array.isArray(parsed)) throw new Error('账本快照格式无法识别')
    if (parsed.length === 0) throw new Error('账本快照为空（legacy 数组长度为 0）')
    bytes = new Uint8Array(parsed as number[])
    meta = { seq: 0, savedAt: 0, writer: 'legacy-json' }
  }

  if (!bytes || bytes.length === 0) throw new Error('账本快照为空（0 字节）')
  return { ...meta, bytes }
}

/** 兼容入口：只要字节（R2 之前的所有调用点都走这里） */
export function decodeSnapshot(raw: string): Uint8Array {
  return decodeSnapshotMeta(raw).bytes
}

/** 打成版本信封（seq 单调递增，savedAt 墙钟时间，writer 端标识） */
export function encodeSnapshotMeta(bytes: Uint8Array, meta: SnapshotMeta): string {
  return ENVELOPE_PREFIX + JSON.stringify({
    seq: meta.seq,
    savedAt: meta.savedAt,
    writer: meta.writer,
    payload: toBase64(bytes),
  })
}

export function encodeSnapshot(bytes: Uint8Array): string {
  return SNAPSHOT_PREFIX + toBase64(bytes)
}

export class H5Database implements IDatabase {
  private db: SqlJsDatabase | null = null
  private dbName: string
  private saveScheduled = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private txDepth = 0
  private lastSaveFailed = false
  /** 单调递增的快照序号（信封里持久化，供双副本比较 / 未来多写者检测） */
  private seq = 0
  /** 连续落盘失败次数 —— 达到 2 次进入只读降级（R2 P1） */
  private failedFlushes = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private static readonly WRITER = 'h5'
  private static readonly MAX_FAILED_FLUSHES = 2
  private static readonly READONLY_RETRY_MS = 5000

  constructor(dbName = 'accounting_app') {
    this.dbName = dbName
  }

  async init(): Promise<void> {
    const SQL = await initSqlJs({
      locateFile: locateWasm
    })
    const raw = localStorage.getItem(STORAGE_KEY_PREFIX + this.dbName)
    if (raw) {
      // 快照解析失败必须抛错。静默以空库启动会在下一次 flush 时覆盖掉真实账本。
      let decoded: DecodedSnapshot
      try {
        decoded = decodeSnapshotMeta(raw)
      } catch (e) {
        throw new Error(`账本数据损坏，已停止启动以免覆盖原数据：${(e as Error).message}`)
      }
      this.seq = decoded.seq
      this.db = new SQL.Database(decoded.bytes)
    } else {
      this.db = new SQL.Database()
    }
    this.db.run('PRAGMA journal_mode=WAL')
    applyPragmas(this.db)

    // 三条卸载/切后台路径都要同步兜底：合批窗口内切走不能丢数据
    window.addEventListener('beforeunload', () => this.flushNow())
    window.addEventListener('pagehide', () => this.flushNow())
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.flushNow()
      })
    }
  }

  async close(): Promise<void> {
    try {
      this.flushNow()
    } finally {
      this.db?.close()
      this.db = null
    }
  }

  /**
   * 上一次落盘是否因配额/序列化失败 —— 供 UI 提示"本地保存失败"
   */
  get saveFailed(): boolean {
    return this.lastSaveFailed
  }

  /**
   * 只读降级（R2 P1）：连续两次落盘失败 ⇒ 认为存储真的写不进去了。
   * 此时**停止假装成功**：`execute/insert/transaction` 直接抛错，
   * 让调用方/UI 面对"没存下来"这个事实（而不是"记了但没存、只有一条可关的横幅"）。
   * 只要有一次落盘成功（用户腾出空间后 `flushNow()` / 下一次窗口到期都会重试），立即恢复。
   */
  get readOnly(): boolean {
    return this.failedFlushes >= H5Database.MAX_FAILED_FLUSHES
  }

  /** 当前快照序号（诊断用） */
  get snapshotSeq(): number {
    return this.seq
  }

  /** 事务是否在进行中 —— export() 会摧毁事务，必须避开 */
  get inTransaction(): boolean {
    return this.txDepth > 0
  }

  /** 取消排队中的合批落盘（不落盘） */
  private cancelScheduled(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.saveScheduled = false
  }

  /**
   * 立即同步落盘。
   *
   * 调用点：`transaction()` 退出、`close()`、`beforeunload` / `pagehide` /
   * `visibilitychange(hidden)`。语义是「返回时数据已在 localStorage 里」，
   * 合批只影响「多久落一次」，不影响这一点。
   */
  flushNow(): void {
    this.cancelScheduled()
    this.flush()
  }

  /** Export DB to localStorage */
  private flush(): void {
    if (!this.db) {
      this.saveScheduled = false
      return
    }
    if (this.txDepth > 0) {
      // 事务中途绝不能 export：会静默提交前半段并摧毁事务。
      // 但必须在这里复位 saveScheduled，否则它永久停在 true，
      // 之后 scheduleSave() 全部早退，整个会话再也不会落盘。
      // 事务结束时的 finally 会 flushNow() 补一次。
      this.saveScheduled = false
      return
    }
    try {
      const data = this.db.export()
      applyPragmas(this.db) // export 换连接，PRAGMA 已归零
      // 信封里带上单调递增的 seq + 墙钟时间：Capacitor 的双副本 / 未来多写者检测都依赖它
      const nextSeq = this.seq + 1
      localStorage.setItem(STORAGE_KEY_PREFIX + this.dbName, encodeSnapshotMeta(data, {
        seq: nextSeq,
        savedAt: Date.now(),
        writer: H5Database.WRITER,
      }))
      this.seq = nextSeq
      this.lastSaveFailed = false
      this.failedFlushes = 0
    } catch (e) {
      this.lastSaveFailed = true
      this.failedFlushes++
      if (this.readOnly) this.scheduleReadOnlyRetry()
      console.error('[FinBook] 本地保存失败：', e)
      window.dispatchEvent(new CustomEvent('finbook:save-failed', { detail: e }))
    } finally {
      // 无论成败都要复位，否则整个会话再也不会尝试落盘
      this.saveScheduled = false
    }
  }

  /**
   * 把落盘排进 250ms 时间窗：窗口内无论写多少次，只落盘一次。
   *
   * 与旧实现的唯一行为差异是「更少的落盘次数」，不是「更晚才安全」：
   * 事务退出/卸载都会同步落盘，绝不会出现「await 返回了但数据没进存储」。
   */
  private scheduleSave(): void {
    if (this.txDepth > 0) return // 事务退出时 flushNow() 统一落一次
    if (this.saveScheduled) return // 窗口内已有一次排队的落盘
    this.saveScheduled = true
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.flush()
    }, SAVE_WINDOW_MS)
    // Node（测试环境）里不要因为这个计时器拖住进程退出；浏览器没有 unref，忽略即可
    const timer = this.saveTimer as unknown as { unref?: () => void }
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  /** 只读降级时拒绝一切写操作（读仍然可用，方便用户导出备份） */
  private assertWritable(): void {
    if (!this.readOnly) return
    const err: Error & { code?: string } = new Error(
      '本地存储写入失败，已进入只读模式：请导出备份并清理存储空间（腾出空间后会自动恢复）'
    )
    err.code = 'ELEDGERREADONLY'
    throw err
  }

  /** 只读期间周期性重试落盘：一旦成功就自动退出只读（不依赖用户去点横幅） */
  private scheduleReadOnlyRetry(): void {
    if (this.retryTimer !== null) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.readOnly) return
      this.flush()
      if (this.readOnly) this.scheduleReadOnlyRetry()
    }, H5Database.READONLY_RETRY_MS)
    const timer = this.retryTimer as unknown as { unref?: () => void }
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  async execute(sql: string, params?: any[]): Promise<void> {
    this.assertWritable()
    this.db!.run(sql, params)
    this.scheduleSave()
  }

  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db!.prepare(sql)
    if (params) stmt.bind(params)
    const results: T[] = []
    // 列名只解析一次（REVIEW-D §P2）：同一个 statement 的行必然同构
    let keys: string[] | null = null
    let targets: string[] | null = null
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>
      if (keys === null) {
        keys = Object.keys(row)
        targets = camelKeys(keys)
      }
      const mapped: Record<string, unknown> = {}
      for (let i = 0; i < keys.length; i++) mapped[targets![i]] = row[keys[i]]
      results.push(mapped as T)
    }
    stmt.free()
    return results
  }

  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const results = await this.query<T>(sql, params)
    return results.length > 0 ? results[0] : null
  }

  async insert(sql: string, params?: any[]): Promise<number> {
    this.assertWritable()
    this.db!.run(sql, params)
    this.scheduleSave()
    return (this.db!.exec("SELECT last_insert_rowid() as id")[0]?.values[0]?.[0] as number) ?? 0
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.assertWritable()
    this.db!.run('BEGIN')
    this.txDepth++
    try {
      const result = await fn()
      this.db!.run('COMMIT')
      return result
    } catch (e) {
      try { this.db!.run('ROLLBACK') } catch { /* 事务可能已被 export 关闭 */ }
      throw e
    } finally {
      this.txDepth--
      // 事务退出必须「同步落盘」：合批窗口不适用于事务边界，
      // 保证「transaction() 的 await 返回 ⇒ 数据已在存储里」。
      if (this.txDepth === 0) this.flushNow()
    }
  }
}

