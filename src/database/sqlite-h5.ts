import initSqlJs from 'sql.js'
import type { IDatabase } from './index'

type SqlJsDatabase = any

const STORAGE_KEY_PREFIX = 'accounting_db_'
const SNAPSHOT_PREFIX = 'b64:'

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
  private txDepth = 0
  private lastSaveFailed = false

  constructor(dbName = 'accounting_app') {
    this.dbName = dbName
  }

  async init(): Promise<void> {
    const SQL = await initSqlJs({
      locateFile: (file: string) => file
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

    window.addEventListener('beforeunload', () => this.flush())
  }

  async close(): Promise<void> {
    try {
      this.flush()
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
      // 事务结束时的 finally 会重新排一次。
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

  /** Debounced save — batches writes within the same microtask cycle */
  private scheduleSave(): void {
    if (this.saveScheduled) return
    if (this.txDepth > 0) return // COMMIT/ROLLBACK 时统一补一次
    this.saveScheduled = true
    Promise.resolve().then(() => this.flush())
  }

  async execute(sql: string, params?: any[]): Promise<void> {
    this.db!.run(sql, params)
    this.scheduleSave()
  }

  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db!.prepare(sql)
    if (params) stmt.bind(params)
    const results: T[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>
      // Convert snake_case keys to camelCase to match TypeScript interfaces
      const mapped: Record<string, unknown> = {}
      for (const key of Object.keys(row)) {
        const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
        mapped[camelKey] = row[key]
      }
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
      if (this.txDepth === 0) this.scheduleSave()
    }
  }
}
