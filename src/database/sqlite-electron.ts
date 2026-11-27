import { PlatformSqlDatabase, camelizeRow, camelizeRows } from './sqlite-app'

/** preload（electron/preload.js）通过 contextBridge 暴露的桥接口 */
interface ElectronDBBridge {
  execute(sql: string, params?: any[]): Promise<void>
  query(sql: string, params?: any[]): Promise<any[]>
  queryOne(sql: string, params?: any[]): Promise<any | null>
  insert(sql: string, params?: any[]): Promise<number>
  setLockState?(locked: boolean): Promise<boolean>
  markBootstrapComplete?(): Promise<{ ddlWindowOpen: boolean; locked: boolean }>
}

function bridge(): ElectronDBBridge {
  const inst = (window as any).electronDB as ElectronDBBridge | undefined
  if (!inst) throw new Error('electronDB not available (not running in Electron?)')
  return inst
}

/**
 * 语句切分：只在引号/注释之外的 `;` 上切。
 *
 * 权威实现在 `build/sql-guard.cjs`（主进程真的按它判违规），这里保持同一规则的原因：
 * SCHEMA_SQL / INDEXES_V1 / SCHEMA_V2_SQL 是多条语句拼成的字符串，而主进程现在**只接受单条**。
 * 渲染端先拆包、逐条发送，语义等价（原来是 sql.js 内部按顺序执行），且主进程那道
 * 「禁止多语句」的门不会被合法 schema 初始化撞穿。
 */
export function splitStatements(sql: string): string[] {
  const text = String(sql ?? '')
  const out: string[] = []
  let buf = ''
  let i = 0
  let quote: string | null = null
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]

    if (quote) {
      buf += ch
      if (ch === quote) {
        if (next === quote && (quote === "'" || quote === '"')) {
          buf += next
          i += 2
          continue
        }
        quote = null
      }
      i += 1
      continue
    }

    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') {
        buf += text[i]
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      buf += ch
      buf += next
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        buf += text[i]
        i += 1
      }
      if (i < text.length) {
        buf += '*/'
        i += 2
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch === '[' ? ']' : ch
      buf += ch
      i += 1
      continue
    }
    if (ch === ';') {
      out.push(buf)
      buf = ''
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  out.push(buf)
  return out.map((s) => s.trim()).filter((s) => s.length > 0)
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
 *
 * REVIEW-E 的 P1 之后，桥不再是裸 SQL：主进程 `build/sql-guard.cjs` 对每条语句做
 * 单语句 / DDL 白名单 / PRAGMA 白名单 / PIN 键 / 锁状态检查。这一层负责两件事：
 *   1) 把多语句 SQL 拆成单条逐条发送（schema、索引、迁移都要用）；
 *   2) 把应用锁状态与 bootstrap 完成信号透给主进程（`setLockState` / `markBootstrapComplete`）。
 */
export class ElectronDatabase extends PlatformSqlDatabase {
  protected async run(sql: string, params?: any[]): Promise<void> {
    const statements = splitStatements(sql)
    if (statements.length > 1) {
      // 多语句 + 参数绑定是 SQLite 里本来就不允许的组合；拆包后逐条发
      if (params && params.length > 0) {
        throw new Error('多语句 SQL 不能带参数绑定（请拆成多次 execute）')
      }
      for (const statement of statements) {
        await bridge().execute(statement)
      }
      return
    }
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

  /**
   * 应用锁只读模式（REVIEW-E P1）。
   * 锁定期间主进程只放行 `SELECT … FROM app_settings`，其余业务表读取与所有写操作一律拒绝。
   * 调用点建议：PIN 闸门显示前 `setLockState(true)`，`submitPinAttempt` 返回 true 后
   * `setLockState(false)`。没有 Electron 桥（h5 / capacitor / app 端）时是 no-op。
   */
  async setLockState(locked: boolean): Promise<boolean | undefined> {
    const b = bridge() as Partial<ElectronDBBridge>
    if (typeof b.setLockState !== 'function') return undefined
    return await b.setLockState(locked)
  }

  /** schema/migrations 跑完之后调用：主进程据此永久关闭运行期 DDL 窗口 */
  async markBootstrapComplete(): Promise<void> {
    const b = bridge() as Partial<ElectronDBBridge>
    if (typeof b.markBootstrapComplete !== 'function') return
    await b.markBootstrapComplete()
  }
}
