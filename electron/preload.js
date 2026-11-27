const { contextBridge, ipcRenderer } = require('electron')

/**
 * 渲染进程可见的能力面。
 *
 * REVIEW-E 的 P1 之后，这一层**不再是裸 SQL 桥**：主进程（build/sql-guard.cjs）会做
 *   · 单语句限制（多语句一律拒绝）
 *   · DDL 形状 + 表名白名单（DROP TABLE tags / DROP TABLE transactions 拒绝）
 *   · PRAGMA 白名单（PRAGMA foreign_keys=OFF / writable_schema 拒绝）
 *   · PIN 键保护（锁定时禁止改动 app_pin*，禁止写明文 app_pin，禁止整表清空 app_settings）
 *   · 只读模式（锁定期间只放行 app_settings 的 SELECT）
 * 拒绝时抛出的 Error.message 以 `[CODE] ` 开头，例如 `[MULTI_STATEMENT] …`。
 */
contextBridge.exposeInMainWorld('electronDB', {
  execute: (sql, params) => ipcRenderer.invoke('db-execute', sql, params),
  query: (sql, params) => ipcRenderer.invoke('db-query', sql, params),
  queryOne: async (sql, params) => {
    const rows = await ipcRenderer.invoke('db-query', sql, params)
    return rows.length > 0 ? rows[0] : null
  },
  insert: (sql, params) => ipcRenderer.invoke('db-insert', sql, params),
  getDbPath: () => ipcRenderer.invoke('get-db-path'),
  selectDbPath: () => ipcRenderer.invoke('select-db-path'),
  /**
   * 应用锁状态：锁定期间主进程只放行 app_settings 的 SELECT，写操作与业务表读取全拒。
   * 调用点：PIN 闸门显示前 `setLockState(true)`，校验通过后 `setLockState(false)`。
   */
  setLockState: (locked) => ipcRenderer.invoke('db-lock-state', locked === true),
  getLockState: () => ipcRenderer.invoke('db-lock-state'),
  /** schema/migrations 跑完后调用，永久关闭运行期 DDL 窗口 */
  markBootstrapComplete: () => ipcRenderer.invoke('db-bootstrap-complete'),
})
