import type { IDatabase } from '@/database'
import initSqlJs from 'sql.js'
import {
  decodeSnapshotMeta,
  encodeSnapshotMeta,
  locateWasm,
  type DecodedSnapshot,
} from './sqlite-h5'
import { camelKeys } from './sqlite-app'

type SqlJsDatabase = any

const DB_FILENAME = 'accounting.db'
const LEGACY_STORAGE_KEY = 'accounting_db_capacitor'
const WRITER = 'capacitor'

/**
 * 合批窗口（ms）。与 h5 端同一个口径（REVIEW-D §P0）：窗口内多次写只落盘一次，
 * 而不是「每次写都 export 整个库 + 过桥写文件 + 写 localStorage 两份」。
 *
 * 安全边界同样不推迟：`transaction()` 退出时 `await flushNow()`，
 * 卸载/切后台走同步 `flushSync()`（只写 localStorage，不会被打断）。
 */
const SAVE_WINDOW_MS = 250
/** 连续「两份副本都写失败」的次数达到这个值 → 只读降级（R2 P1） */
const MAX_FAILED_FLUSHES = 2
const READONLY_RETRY_MS = 5000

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
  /** 单调递增的快照序号（信封持久化；双副本比较靠它） */
  private seq = 0
  /** 连续「文件与 localStorage 都写失败」的次数 —— 达到 2 次进入只读降级 */
  private failedFlushes = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 启动时读**两份副本**（文件 + localStorage 备份），按信封 `seq` 取最大
   * （seq 相同再比 savedAt，仍相同优先文件）。解析失败的那份降级为"不可用"
   * 而不是"空库"；两份都不可用才抛错。
   *
   * 旧实现只认文件：磁盘满导致文件写失败后，localStorage 里其实有更新的快照，
   * 重启却回退到旧文件（R2 审查实测 `新3` 丢失）；`flushSync()` 写的应急备份
   * 同样永远赢不了文件。
   */
  async init(): Promise<void> {
    const SQL = await this.getSqlJs()

    // ---- 副本 1：文件 ----
    const fs = await getFilesystem()
    let fileRaw: string | null = null
    let fileReadError: unknown = null
    if (fs) {
      try {
        const result = await fs.Filesystem.readFile({
          path: DB_FILENAME,
          directory: fs.Directory.Data,
          encoding: fs.Encoding.UTF8,
        })
        const text = typeof result.data === 'string'
          ? result.data
          : await (result.data as Blob).text()
        fileRaw = text && text.length > 0 ? text : null   // 空文件 = 没有内容，视为无副本
      } catch (e) {
        // 文件不存在 / 权限错误都进这里：这一份记成"不可用"，但不是"空库"
        fileReadError = e
        fileRaw = null
      }
    }

    // ---- 副本 2：localStorage 备份 ----
    let backupRaw: string | null = null
    try {
      backupRaw = localStorage.getItem(LEGACY_STORAGE_KEY)
    } catch {
      backupRaw = null
    }

    const candidates: { label: string; raw: string }[] = []
    if (fileRaw) candidates.push({ label: `${DB_FILENAME}（文件）`, raw: fileRaw })
    if (backupRaw) candidates.push({ label: 'localStorage 备份', raw: backupRaw })

    const usable: (DecodedSnapshot & { label: string })[] = []
    const broken: string[] = []
    for (const c of candidates) {
      try {
        usable.push({ label: c.label, ...decodeSnapshotMeta(c.raw) })
      } catch (e) {
        broken.push(`${c.label}: ${(e as Error).message}`)
      }
    }

    if (candidates.length > 0 && usable.length === 0) {
      throw new Error(
        `账本已损坏，已停止启动以免覆盖原数据（${broken.join('；')}）`
      )
    }

    usable.sort((a, b) => (b.seq - a.seq) || (b.savedAt - a.savedAt) ||
      (a.label === `${DB_FILENAME}（文件）` ? -1 : 1))

    const chosen = usable[0]
    if (chosen) {
      this.seq = chosen.seq
      if (broken.length > 0) {
        console.warn(`[FinBook] 有一份账本副本不可用，已改用较新的合法副本：${broken.join('；')}`)
      }
      if (fileReadError && chosen.label !== `${DB_FILENAME}（文件）`) {
        console.warn('[FinBook] 账本文件不可读，已改用 localStorage 备份：', fileReadError)
      }
    }

    this.db = chosen ? new SQL.Database(chosen.bytes) : new SQL.Database()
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

  /** 只读降级：两份副本连续都写不进去时置位（读仍可用） */
  get readOnly(): boolean {
    return this.failedFlushes >= MAX_FAILED_FLUSHES
  }

  /** 当前快照序号（诊断用） */
  get snapshotSeq(): number {
    return this.seq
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
      const nextSeq = this.seq + 1
      localStorage.setItem(LEGACY_STORAGE_KEY, encodeSnapshotMeta(data, {
        seq: nextSeq, savedAt: Date.now(), writer: WRITER,
      }))
      // 序号必须跟着推进：否则下一次异步落盘会写出更小的 seq，双副本比较会倒挂
      this.seq = nextSeq
      this.lastSaveFailed = false
      this.failedFlushes = 0
    } catch (e) {
      this.lastSaveFailed = true
      this.failedFlushes++
      if (this.readOnly) this.scheduleReadOnlyRetry()
      console.error('[FinBook] 应急保存失败：', e)
    }
  }

  /** 异步落盘：先写文件（主副本），再写 localStorage（备副本），两份都带同一个 seq */
  private async flush(): Promise<void> {
    if (!this.db || this.flushing) return
    if (this.txDepth > 0) return // 事务中途 export 会静默摧毁 transaction
    this.flushing = true
    try {
      const data = this.db.export()
      this.applyPragmas()

      const nextSeq = this.seq + 1
      const savedAt = Date.now()
      const payload = encodeSnapshotMeta(data, { seq: nextSeq, savedAt, writer: WRITER })

      let durable = 0      // 本轮真正写成功的副本数（0 = 没有任何持久化）
      const fs = await getFilesystem()
      if (fs) {
        try {
          await fs.Filesystem.writeFile({
            path: DB_FILENAME,
            data: payload,
            directory: fs.Directory.Data,
            encoding: fs.Encoding.UTF8,
          })
          this.lastSaveFailed = false
          durable++
        } catch (e) {
          this.lastSaveFailed = true
          console.error('[FinBook] 文件落盘失败：', e)
        }
      }

      try {
        localStorage.setItem(LEGACY_STORAGE_KEY, payload)
        durable++
      } catch (e) {
        // 配额溢出：文件副本已成功时不算致命，但要记录下来
        if (!fs) this.lastSaveFailed = true
        console.error('[FinBook] localStorage 备份失败：', e)
      }

      if (durable > 0) {
        this.seq = nextSeq
        this.failedFlushes = 0
      } else {
        this.failedFlushes++
        if (this.readOnly) this.scheduleReadOnlyRetry()
      }

      this.lastPersistAt = Date.now()
      if (this.lastSaveFailed) {
        window.dispatchEvent(new CustomEvent('finbook:save-failed'))
      }
    } finally {
      this.flushing = false
    }
  }

  /** 只读降级（R2 P1）：两份副本连续都写不进去 → 拒绝写操作，别再说"已保存" */
  private assertWritable(): void {
    if (!this.readOnly) return
    const err: Error & { code?: string } = new Error(
      '本地存储写入失败，已进入只读模式：请导出备份并清理存储空间（腾出空间后会自动恢复）'
    )
    err.code = 'ELEDGERREADONLY'
    throw err
  }

  private scheduleReadOnlyRetry(): void {
    if (this.retryTimer !== null) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.readOnly) return
      void this.enqueueFlush()
      if (this.readOnly) this.scheduleReadOnlyRetry()
    }, READONLY_RETRY_MS)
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
      // 事务退出必须落盘完成后再返回：合批窗口不适用于事务边界。
      // 落盘失败已由 flush/flushSync 内部记录并派发事件，这里不能覆盖原始异常。
      if (this.txDepth === 0) {
        try { await this.flushNow() } catch { /* 已记录 */ }
      }
    }
  }
}

