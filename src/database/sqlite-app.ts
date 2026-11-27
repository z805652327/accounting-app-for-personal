import type { IDatabase } from './index'

/** uni-app App 端（plus.sqlite）原生接口 */
interface PlusSqlite {
  openDatabase(params: {name: string; path: string}): void
  isOpenDatabase(params: {name: string; path: string}): boolean
  executeSql(params: {name: string; sql: string; values?: any[]}): Promise<PlusSqliteResult>
  selectSql(params: {name: string; sql: string; values?: any[]}): Promise<PlusSqliteResult>
  closeDatabase(params: {name: string}): void
}

interface PlusSqliteResult {
  type: 'success' | 'fail'
  message?: string
  data?: any[]
}

/**
 * snake_case → camelCase 的目标键名缓存。
 *
 * 列名集合是有限的（整库 schema 也就百来个列名），所以「列名 → 目标键名」只算一次。
 * REVIEW-D §P2 实测：原实现每行每列都跑一次 `String.replace(/re/)`，1000 行 × 17 列
 * 的结果集里映射占 4.6ms（该结果集处理时间的 25%）。改成「每列一次正则 + 按索引赋值」后
 * 目标行处理时间 −25%，导出 20000 行少 ~90ms。
 */
const CAMEL_KEY_CACHE = new Map<string, string>()

/** 单个列名 → camelCase（带缓存） */
export function camelKey(key: string): string {
  const cached = CAMEL_KEY_CACHE.get(key)
  if (cached !== undefined) return cached
  const mapped = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
  CAMEL_KEY_CACHE.set(key, mapped)
  return mapped
}

/** 一批列名 → 目标键名（每列只跑一次正则） */
export function camelKeys(keys: string[]): string[] {
  const targets = new Array<string>(keys.length)
  for (let i = 0; i < keys.length; i++) targets[i] = camelKey(keys[i])
  return targets
}

/** snake_case → camelCase。四端（h5 / capacitor / app / electron）统一的查询结果形态。 */
export function camelizeRow<T>(row: Record<string, unknown>): T {
  const keys = Object.keys(row)
  const targets = camelKeys(keys)
  const mapped: Record<string, unknown> = {}
  for (let i = 0; i < keys.length; i++) mapped[targets[i]] = row[keys[i]]
  return mapped as T
}

/**
 * 批量映射：从第一行取列名算一次目标键名，再按索引逐行赋值。
 *
 * 前提：同一个结果集的行**同构**（SQL 查询天然如此，sql.js / plus.sqlite / IPC 都是一份列清单）。
 * 若某行缺列，该键会以 `undefined` 出现在结果里（旧实现是整键省略）——两种形态对
 * `row.foo === undefined` 的判断等价，且不会出现在真实 SQL 结果上。
 */
export function camelizeRows<T>(rows: unknown[]): T[] {
  const list = (rows ?? []) as Record<string, unknown>[]
  if (list.length === 0) return []

  const keys = Object.keys(list[0])
  const targets = camelKeys(keys)
  const out = new Array<T>(list.length)

  for (let r = 0; r < list.length; r++) {
    const src = list[r]
    const mapped: Record<string, unknown> = {}
    for (let c = 0; c < keys.length; c++) mapped[targets[c]] = src[keys[c]]
    out[r] = mapped as T
  }
  return out
}

/**
 * App 端（plus.sqlite）与 Electron 端（preload 桥）的共用基类 —— DB-06。
 *
 * 与 Lead 修完的 h5 / capacitor 语义对齐的四条：
 *   1. `PRAGMA foreign_keys=ON`：init 时每个连接都设；重建/迁移期间由 migrations.ts
 *      临时关闭并在结束后恢复（PRAGMA 是 per-connection 的）。
 *   2. 查询结果 snake_case → camelCase：映射逻辑只有 camelizeRows 一份，
 *      即使桥接层（electron 主进程）已经映射过也幂等。
 *   3. 事务：嵌套调用共享外层事务（内层不再 BEGIN），异常一律由最外层统一 ROLLBACK，
 *      避免真 SQLite "cannot start a transaction within a transaction" 与半提交。
 *   4. 落盘时机：这两端都是真 SQLite 文件，语句级提交即持久（Electron 主进程在
 *      BEGIN..COMMIT 之外的每条语句后 saveDatabase），因此事务内不做额外的落盘动作 ——
 *      与 h5/capacitor 的 "事务中不 flush、COMMIT 后统一落盘" 等价。
 *
 * 子类只需实现 run / select 两个原语；insert 默认用 `last_insert_rowid()`。
 */
export abstract class PlatformSqlDatabase implements IDatabase {
  private txDepth = 0

  /** 执行一条（或一段多语句）SQL */
  protected abstract run(sql: string, params?: any[]): Promise<void>
  /** 查询。子类返回前必须用 camelizeRows 处理（基类不再重复映射，避免双重开销） */
  protected abstract select<T>(sql: string, params?: any[]): Promise<T[]>

  /** 事务是否进行中（与 H5Database.inTransaction 同名，供 UI/服务判断落盘时机） */
  get inTransaction(): boolean {
    return this.txDepth > 0
  }

  async init(): Promise<void> {
    await this.ensurePragmas()
  }

  async close(): Promise<void> {
    // 连接由平台自己管理（plus.closeDatabase / electron 主进程 will-quit）
  }

  /** 每个新连接都必须重设的 PRAGMA */
  protected async ensurePragmas(): Promise<void> {
    await this.run('PRAGMA foreign_keys=ON')
  }

  async execute(sql: string, params?: any[]): Promise<void> {
    await this.run(sql, params)
  }

  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    return this.select<T>(sql, params)
  }

  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows.length > 0 ? rows[0] : null
  }

  async insert(sql: string, params?: any[]): Promise<number> {
    await this.run(sql, params)
    return this.lastInsertRowid()
  }

  protected async lastInsertRowid(): Promise<number> {
    const row = await this.queryOne<Record<string, unknown>>('SELECT last_insert_rowid() AS id')
    if (!row) return 0
    const id = Number(Object.values(row)[0])
    return Number.isFinite(id) ? id : 0
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.txDepth > 0) {
      // 内层：并入外层事务。这里绝不能 BEGIN，也不能吞异常。
      this.txDepth++
      try {
        return await fn()
      } finally {
        this.txDepth--
      }
    }

    await this.run('BEGIN')
    this.txDepth = 1
    try {
      const result = await fn()
      await this.run('COMMIT')
      return result
    } catch (e) {
      try {
        await this.run('ROLLBACK')
      } catch {
        // 连接已失效时 ROLLBACK 会再抛一次；保留原始错误
      }
      throw e
    } finally {
      this.txDepth = 0
    }
  }
}

export class AppDatabase extends PlatformSqlDatabase {
  private dbName: string
  private dbPath: string
  private sqlite: PlusSqlite | null = null

  constructor(dbName = 'accounting_app') {
    super()
    this.dbName = dbName
    this.dbPath = `_doc/${dbName}.db`
  }

  async init(): Promise<void> {
    // @ts-ignore - plus is available in App platform
    if (typeof plus === 'undefined' || !plus.sqlite) {
      throw new Error('plus.sqlite not available')
    }
    // @ts-ignore
    this.sqlite = plus.sqlite as PlusSqlite

    if (!this.sqlite.isOpenDatabase({name: this.dbName, path: this.dbPath})) {
      this.sqlite.openDatabase({name: this.dbName, path: this.dbPath})
    }

    // DB-06：与 h5 / capacitor 一致，每个连接都开外键
    await this.ensurePragmas()
  }

  async close(): Promise<void> {
    if (this.sqlite) {
      this.sqlite.closeDatabase({name: this.dbName})
      this.sqlite = null
    }
  }

  protected async run(sql: string, params?: any[]): Promise<void> {
    if (!this.sqlite) throw new Error('Database not initialized')
    const result = await this.sqlite.executeSql({
      name: this.dbName,
      sql,
      values: params
    })
    if (result.type === 'fail') {
      throw new Error(result.message || 'SQL execute error')
    }
  }

  protected async select<T>(sql: string, params?: any[]): Promise<T[]> {
    if (!this.sqlite) throw new Error('Database not initialized')
    const result = await this.sqlite.selectSql({
      name: this.dbName,
      sql,
      values: params
    })
    if (result.type === 'fail') {
      throw new Error(result.message || 'SQL query error')
    }
    // Convert snake_case keys to camelCase to match TypeScript interfaces
    return camelizeRows<T>(result.data || [])
  }
}
