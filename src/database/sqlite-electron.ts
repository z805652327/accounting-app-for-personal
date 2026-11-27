import { PlatformSqlDatabase, camelizeRow, camelizeRows } from './sqlite-app'

/** preload（electron/preload.js）通过 contextBridge 暴露的桥接口 */
interface ElectronDBBridge {
  execute(sql: string, params?: any[]): Promise<void>
  query(sql: string, params?: any[]): Promise<any[]>
  queryOne(sql: string, params?: any[]): Promise<any | null>
  insert(sql: string, params?: any[]): Promise<number>
}

function bridge(): ElectronDBBridge {
  const inst = (window as any).electronDB as ElectronDBBridge | undefined
  if (!inst) throw new Error('electronDB not available (not running in Electron?)')
  return inst
}

/**
 * Electron 端 —— DB-06：语义与 h5 / capacitor / app 对齐。
 *
 * 主进程端着色：`build/electron-main.cjs` 已 `PRAGMA foreign_keys=ON`、
 * 在 BEGIN..COMMIT 之外的每条语句后 saveDatabase（事务内不落盘）、
 * db-query 已经把列名转成 camelCase。渲染端这边仍统一走基类：
 *   - init 再设一次 `PRAGMA foreign_keys=ON`（幂等，保证连接被主进程重建后依然开着）
 *   - 查询结果再过一次 camelize（对已 camelCase 的结果幂等），四端形态一致
 *   - 事务嵌套安全由基类保证；BEGIN/COMMIT/ROLLBACK 仍然走桥，主进程据此决定何时落盘
 */
export class ElectronDatabase extends PlatformSqlDatabase {
  protected async run(sql: string, params?: any[]): Promise<void> {
    await bridge().execute(sql, params)
  }

  protected async select<T>(sql: string, params?: any[]): Promise<T[]> {
    return camelizeRows<T>(await bridge().query(sql, params))
  }

  /**
   * 主进程的 db-insert 直接返回 last_insert_rowid，并已做 "id <= 0 就抛错" 的校验，
   * 比在渲染端再查一次 last_insert_rowid() 更可靠（跨 IPC 也少一次往返）。
   */
  async insert(sql: string, params?: any[]): Promise<number> {
    return await bridge().insert(sql, params)
  }

  /** 主进程提供 queryOne 快路径；没有时退回 query()[0] */
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const b = bridge() as Partial<ElectronDBBridge>
    if (typeof b.queryOne === 'function') {
      const row = await b.queryOne(sql, params)
      return row == null ? null : camelizeRow<T>(row as Record<string, unknown>)
    }
    const rows = await this.select<T>(sql, params)
    return rows.length > 0 ? rows[0] : null
  }
}
