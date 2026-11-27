import type { IDatabase } from '@/database'
import initSqlJs from 'sql.js'
import { encodeSnapshot, decodeSnapshot, locateWasm } from './sqlite-h5'
import { camelKeys } from './sqlite-app'

type SqlJsDatabase = any

const DB_FILENAME = 'accounting.db'
const LEGACY_STORAGE_KEY = 'accounting_db_capacitor'

/**
 * 合批窗口（ms）。与 h5 端同一个口径（REVIEW-D §P0）：窗口内多次写只落盘一次，
 * 而不是「每次写都 export 整个库 + 过桥写文件 + 写 localStorage 两份」。
 *
 * 安全边界同样不推迟：`transaction()` 退出时 `await flushNow()`，
 * 卸载/切后台走同步 `flushSync()`（只写 localStorage，不会被打断）。
 */
const SAVE_WINDOW_MS = 250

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
  /** 串行化的落盘链：所有 flush 排队执行，避免并发 export */
  private flushChain: Promise<void> = Promise.resolve()
  private saveScheduled = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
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

    // 三条卸载/切后台路径：合批窗口内切走不能丢数据（同步、只写 localStorage）
    window.addEventListener('beforeunload', () => this.flushSync())
    window.addEventListener('pagehide', () => this.flushSync())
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
      locateFile: locateWasm
    })
  }

  async close(): Promise<void> {
    try {
      await this.flushNow()
      await this.flushChain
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

  /** 取消排队中的合批落盘（不落盘） */
  private cancelScheduled(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.saveScheduled = false
  }

  /**
   * 立即落盘并等待完成。
   *
   * 语义：`await flushNow()` 返回 ⇒ 文件副本与 localStorage 副本都已写完
   * （`transaction()` 退出、`close()` 用它）。合批只减少「多久落一次」，
   * 不改变「await 返回就安全」这一点。
   *
   * 这里**不额外**再调 `flushSync()`：flush 已经把同一份快照写进文件与 localStorage，
   * 多写一次只会让"每次落盘两份"变成"三份"（REVIEW-D §P1 已经在抱怨双写体积）。
   * 卸载/切后台那种"不能 await"的场景才走 flushSync。
   */
  async flushNow(): Promise<void> {
    this.cancelScheduled()
    await this.enqueueFlush()
  }

  /** 把一次落盘排进串行链，返回「这次落盘完成」的 promise */
  private enqueueFlush(): Promise<void> {
    const run = this.flushChain.then(() => this.flush())
    // 链本身吞错：单次失败不能阻断后续落盘（失败已记在 lastSaveFailed + 事件里）
    this.flushChain = run.then(() => {}, () => {})
    return run
  }

  /**
   * 把落盘排进 250ms 时间窗：窗口内无论写多少次，只落盘一次。
   * 与旧实现（每次写都链一次 flush）相比只减少落盘次数，不推迟安全性。
   */
  private scheduleSave(): void {
    if (this.txDepth > 0) return // 事务退出时 await flushNow() 统一落一次
    if (this.saveScheduled) return
    this.saveScheduled = true
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveScheduled = false
      void this.enqueueFlush()
    }, SAVE_WINDOW_MS)
    // Node（测试环境）里不要因为这个计时器拖住进程退出
    const timer = this.saveTimer as unknown as { unref?: () => void }
    if (timer && typeof timer.unref === 'function') timer.unref()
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
      // 事务退出必须落盘完成后再返回：合批窗口不适用于事务边界。
      // 落盘失败已由 flush/flushSync 内部记录并派发事件，这里不能覆盖原始异常。
      if (this.txDepth === 0) {
        try { await this.flushNow() } catch { /* 已记录 */ }
      }
    }
  }
}
