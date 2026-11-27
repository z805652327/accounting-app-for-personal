import type { IDatabase } from '@/database'
import initSqlJs from 'sql.js'
import { encodeSnapshot, decodeSnapshot } from './sqlite-h5'

type SqlJsDatabase = any

const DB_FILENAME = 'accounting.db'
const LEGACY_STORAGE_KEY = 'accounting_db_capacitor'

async function getFilesystem(): Promise<any> {
  try {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem')
    return { Filesystem, Directory, Encoding }
  } catch { return null }
}

/**
 * 账本快照以 base64 文本落盘：@capacitor/filesystem 的 WriteFileOptions.data 只接受
 * string | Blob（传 Uint8Array 会被原生桥拒绝），因此统一走"base64 字符串 + utf8 编码"，
 * 写入与读回都是文本，字节可以原样往返，不依赖原生的二进制语义。
 */
export class CapacitorDatabase implements IDatabase {
  private db: SqlJsDatabase | null = null
  private flushing = false
  private lastFlush = Promise.resolve()
  private txDepth = 0
  private lastSaveFailed = false
  private lastPersistAt = 0

  async init(): Promise<void> {
    const SQL = await this.getSqlJs()
    let saved: Uint8Array | null = null

    const fs = await getFilesystem()
    if (fs) {
      let raw: string | null = null
      try {
        const result = await fs.Filesystem.readFile({
          path: DB_FILENAME,
          directory: fs.Directory.Data,
          encoding: fs.Encoding.UTF8,
        })
        raw = typeof result.data === 'string'
          ? result.data
          : await (result.data as Blob).text()
      } catch {
        // 只有"文件不存在"可以走空库；这里无法区分权限错误，所以当作首次启动，
        // 但下面若发现 localStorage 里有可用的旧快照会优先用它。
        raw = null
      }
      if (raw) {
        // 解析失败必须抛错：静默当空库会在下一次 flush 时覆盖掉那份可能还能抢救的文件。
        // h5 端对同一场景也是刻意抛错的，两端策略保持一致。
        try {
          saved = decodeSnapshot(raw)
        } catch (e) {
          throw new Error(
            `账本文件已损坏，已停止启动以免覆盖原数据（${DB_FILENAME}）：${(e as Error).message}`
          )
        }
      }
    }

    if (!saved) {
      const backup = localStorage.getItem(LEGACY_STORAGE_KEY)
      if (backup) {
        try {
          saved = decodeSnapshot(backup)
        } catch (e) {
          throw new Error(
            `本地账本备份已损坏，已停止启动以免覆盖原数据：${(e as Error).message}`
          )
        }
      }
    }

    this.db = saved ? new SQL.Database(saved) : new SQL.Database()
    this.applyPragmas()

    window.addEventListener('beforeunload', () => this.flushSync())
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.flushSync()
    })
  }

  private applyPragmas(): void {
    // sql.js 的 export() 内部 close+reopen 连接，PRAGMA 会丢，必须重设
    this.db?.run('PRAGMA foreign_keys=ON')
  }

  private async getSqlJs(): Promise<any> {
    return initSqlJs({
      locateFile: (file: string) => file
    })
  }

  async close(): Promise<void> {
    try {
      await this.lastFlush
      await this.flush()
    } finally {
      this.db?.close()
      this.db = null
    }
  }

  /** 上一次落盘是否失败 —— 供 UI 提示 */
  get saveFailed(): boolean {
    return this.lastSaveFailed
  }

  /** 事务是否进行中 —— 与 h5 / app / electron 四端同名，供上层判断能否安全 export */
  get inTransaction(): boolean {
    return this.txDepth > 0
  }

  /** 上次成功落盘的时间戳（ms）。未落盘过为 0 —— 可用于 UI 的"已保存"提示 */
  get lastPersistedAt(): number {
    return this.lastPersistAt
  }

  /** 同步应急快照：切后台/卸载前调用，只写 localStorage（同步、不会被打断） */
  private flushSync(): void {
    if (!this.db || this.txDepth > 0) return
    try {
      const data = this.db.export()
      this.applyPragmas()
      localStorage.setItem(LEGACY_STORAGE_KEY, encodeSnapshot(data))
      this.lastSaveFailed = false
    } catch (e) {
      this.lastSaveFailed = true
      console.error('[FinBook] 应急保存失败：', e)
    }
  }

  /** 异步落盘：先写文件（主副本），再写 localStorage（备副本） */
  private async flush(): Promise<void> {
    if (!this.db || this.flushing) return
    if (this.txDepth > 0) return // 事务中途 export 会静默摧毁事务
    this.flushing = true
    try {
      const data = this.db.export()
      this.applyPragmas()

      const fs = await getFilesystem()
      if (fs) {
        try {
          await fs.Filesystem.writeFile({
            path: DB_FILENAME,
            data: encodeSnapshot(data),
            directory: fs.Directory.Data,
            encoding: fs.Encoding.UTF8,
          })
          this.lastSaveFailed = false
        } catch (e) {
          this.lastSaveFailed = true
          console.error('[FinBook] 文件落盘失败：', e)
        }
      }

      try {
        localStorage.setItem(LEGACY_STORAGE_KEY, encodeSnapshot(data))
      } catch (e) {
        // 配额溢出：文件副本已成功时不算致命，但要记录下来
        if (!fs) this.lastSaveFailed = true
        console.error('[FinBook] localStorage 备份失败：', e)
      }

      this.lastPersistAt = Date.now()
      if (this.lastSaveFailed) {
        window.dispatchEvent(new CustomEvent('finbook:save-failed'))
      }
    } finally {
      this.flushing = false
    }
  }

  /** Chain flushes to avoid concurrent writes */
  private chainFlush(): void {
    if (this.txDepth > 0) return // COMMIT 时统一补
    this.lastFlush = this.lastFlush.then(() => this.flush()).catch(() => { /* 已记录 */ })
  }

  async execute(sql: string, params?: any[]): Promise<void> {
    this.db!.run(sql, params)
    this.chainFlush()
  }

  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db!.prepare(sql)
    if (params) stmt.bind(params)
    const results: T[] = []
    while (stmt.step()) {
      const row = stmt.getAsObject() as Record<string, unknown>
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
    this.chainFlush()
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
      if (this.txDepth === 0) this.chainFlush()
    }
  }
}
