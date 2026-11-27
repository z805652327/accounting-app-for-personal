import initSqlJs from 'sql.js'
import type { IDatabase } from './index'
import { camelKeys } from './sqlite-app'

type SqlJsDatabase = any

const STORAGE_KEY_PREFIX = 'accounting_db_'
const SNAPSHOT_PREFIX = 'b64:'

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

/** 兼容旧格式（JSON 数字数组），新格式 base64。 */
export function decodeSnapshot(raw: string): Uint8Array {
  if (raw.startsWith(SNAPSHOT_PREFIX)) return fromBase64(raw.slice(SNAPSHOT_PREFIX.length))
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error('账本快照格式无法识别')
  return new Uint8Array(parsed as number[])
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
      let bytes: Uint8Array
      try {
        bytes = decodeSnapshot(raw)
      } catch (e) {
        throw new Error(`账本数据损坏，已停止启动以免覆盖原数据：${(e as Error).message}`)
      }
      this.db = new SQL.Database(bytes)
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

  /** 上一次落盘是否因配额/序列化失败 —— 供 UI 提示"本地保存失败" */
  get saveFailed(): boolean {
    return this.lastSaveFailed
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
      localStorage.setItem(STORAGE_KEY_PREFIX + this.dbName, encodeSnapshot(data))
      this.lastSaveFailed = false
    } catch (e) {
      this.lastSaveFailed = true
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

  async execute(sql: string, params?: any[]): Promise<void> {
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
    this.db!.run(sql, params)
    this.scheduleSave()
    return (this.db!.exec("SELECT last_insert_rowid() as id")[0]?.values[0]?.[0] as number) ?? 0
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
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
