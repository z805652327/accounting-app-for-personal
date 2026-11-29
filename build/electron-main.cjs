const { app, BrowserWindow, ipcMain, dialog, Menu, protocol, session } = require('electron')
const path = require('path')
const fs = require('fs')
const { createGuard } = require('./sql-guard.cjs')
const { createLock, createDbIo } = require('./db-io.cjs')

const isDev = !app.isPackaged
let dbPath = ''
let db = null
let inTransaction = false

// ---------------------------------------------------------------------------
// REVIEW-E 的 P1：「preload 把任意 SQL 暴露给渲染进程」。
// 语句分类 / DDL-PRAGMA 白名单 / PIN 键保护 / 只读模式全部在 build/sql-guard.cjs，
// 那边是纯函数，可以被单测直接打（src/__tests__/WG-electron-guard.test.ts）。
// ---------------------------------------------------------------------------
/**
 * DDL 宽限窗（主进程常量，**没有 IPC 面**，渲染端无法调整或重新打开）。
 *
 * 为什么是 180s 而不是 60s —— 本机实测（真 sql.js + 真文件，见 docs/BUGS-REPORT-WP-G.md §9）：
 *   · 20 万笔 / 13.5 MB 库：单次落盘 export 3.8ms + write 10.1ms ≈ 13.9ms；
 *     bootstrap 期间约 250 次落盘 → ≈ 3.5s（重开库 10.4ms）；
 *   · 50 万笔 / 34 MB 库：单次 ≈ 39.2ms → ≈ 9.8s。
 * 也就是说正常首屏 1~4s 就会收到 `db-bootstrap-complete`，窗口立刻关闭（这条超时只是
 * 「渲染端一直不发信号」时的兜底）。取 180s 是为了扛住 Windows 上的 10x 抖动：账本默认放在
 * `Documents\个人账本\`，OneDrive 同步 + 杀软对每次 rename 扫描 + 冷盘，都可能把 3.5s 放大到
 * 35s 量级；180s 在 500k + 最坏抖动下仍然有 ~2x 余量。
 * 安全代价接近零：窗口内也只放行「形状 + 表名」白名单里的 DDL（DROP TABLE tags 之类依然被拒）。
 */
const DDL_WINDOW_MS = 180_000

const guard = createGuard({ enforce: true, ddlWindowMs: DDL_WINDOW_MS })

function guardedCheck(sql, params, channel) {
  try {
    return guard.check(sql, params, channel)
  } catch (err) {
    // GuardError 的 message 已经带 `[CODE] ` 前缀（渲染端只能看到 message，
    // IPC 结构化克隆会丢掉自定义属性）；这里补一个 code 供主进程内部判断。
    const code = (err && err.code) || 'GUARD_ERROR'
    const e = new Error(err && err.message ? err.message : String(err))
    e.code = code
    throw e
  }
}

/**
 * sql.js 的 `db.export()` 内部是 close+reopen：执行后**所有 per-connection PRAGMA 归零**
 * （实测 init 后 `foreign_keys` = 1 → `export()` 之后 = 0）。
 * 和 src/database/sqlite-h5.ts 的 REQUIRED_PRAGMAS/applyPragmas() 保持同一份清单：
 * 落盘之后必须重设，否则 init 时下发的 `foreign_keys=ON` 会被本进程的第一次 saveDatabase()
 * 自己抹掉，Electron 端的外键就只在"事务内窗口"生效。
 */
const REQUIRED_PRAGMAS = ['PRAGMA foreign_keys=ON']

function applyPragmas(target) {
  for (const pragma of REQUIRED_PRAGMAS) target.run(pragma)
}

/**
 * 数据库串行化（本次收窄时发现的真实并发隐患）：
 * `app.on('activate')` 会再调一次 `createWindow()` → `initDatabase()`，而 `saveDatabase()`
 * 是「export → 写文件」。两者交错时，init 可能读到正在被写的半截文件（SQLite 对零长度/
 * 截断文件不报错，直接当空库打开），随后这个空库被写回 → 账本被清空。
 * 所以：所有 db 操作走同一条 promise 队列，落盘改成「写 .tmp → rename」的原子替换。
 * 队列与原子写都实现在 `build/db-io.cjs`（纯文件/纯函数，可被单测直接打，不需要 electron）。
 */
const withDbLock = createLock()

let ioCache = null

/**
 * 初始化失败原因（R2-02 fail-closed）。
 *
 * 非 null 时表示「账本文件存在但读不清」：此时**不建空库、不落盘**，
 * 让每个 db-* IPC 处理器抛这个错误，渲染端的 `getDatabase()` 会 reject，
 * App.vue 走 `status='error'` + 「重试」分支（那里已有 UI）。
 * 这条路径是 R2 审查实测出来的：旧实现把 EBUSY 折成 null，随后第一次落盘
 * 把 16384 字节的真账本写成 96 字节的空库。
 */
let initError = null

/** 按当前 dbPath 取 IO 助手；dbPath 变了（select-db-path）就重建 */
function dbIo() {
  if (!ioCache || ioCache.dbPath !== dbPath) ioCache = createDbIo({ dbPath })
  return ioCache
}

/** 每个 db-* 处理器入口调用：初始化失败 / 尚未初始化都直接抛给渲染端 */
function assertDbReady() {
  if (initError) {
    const err = new Error(`账本无法打开：${initError.message}`)
    err.code = initError.code || 'ELEDGER'
    throw err
  }
  if (!db) throw new Error('账本尚未初始化')
}

async function initDatabase() {
  const initSqlJs = require('sql.js')
  const SQL = await initSqlJs({
    locateFile: file => path.join(__dirname, '../node_modules/sql.js/dist/', file)
  })

  let saved
  try {
    // 严格版：只有 ENOENT 返回 null；0 字节 / EBUSY / EACCES 一律抛错
    saved = dbIo().loadBytes()
  } catch (e) {
    // fail-closed：保持 db = null（后续写操作既不会建空库也不会落盘）
    db = null
    initError = e
    console.error('[FinBook] 账本文件无法读取，已停止读写以免覆盖原数据：', e && e.message)
    return false
  }

  initError = null
  db = saved ? new SQL.Database(new Uint8Array(saved)) : new SQL.Database()
  db.run('PRAGMA journal_mode=WAL')
  applyPragmas(db)
  return true
}

function saveDatabase() {
  // 初始化失败时绝不能落盘：那会把"读不清"变成"用空库覆盖"
  if (!db || initError) return
  const data = db.export()
  // export() 换连接 → PRAGMA 已归零，必须紧跟重设（顺序不能挪到写文件之后以外的地方）
  applyPragmas(db)
  // 原子落盘：先写 .tmp 再 rename，避免任何读者（含下一次 initDatabase）看到半截文件
  dbIo().writeAtomic(data)
}

// ---- IPC handlers ----

ipcMain.handle('db-execute', (_, sql, params) =>
  withDbLock(() => {
    assertDbReady()
    guardedCheck(sql, params, 'execute')
    const s = String(sql).trim().toUpperCase()
    if (s === 'BEGIN') inTransaction = true
    else if (s === 'COMMIT' || s === 'ROLLBACK') inTransaction = false
    db.run(sql, params)
    if (!inTransaction) saveDatabase()
  }),
)

ipcMain.handle('db-query', (_, sql, params) =>
  withDbLock(() => {
    assertDbReady()
    guardedCheck(sql, params, 'query')
    const stmt = db.prepare(sql)
    if (params) stmt.bind(params)
    const results = []
    while (stmt.step()) {
      const row = stmt.getAsObject()
      // Convert snake_case keys to camelCase to match front-end TypeScript interfaces
      const mapped = {}
      for (const key of Object.keys(row)) {
        const camelKey = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
        mapped[camelKey] = row[key]
      }
      results.push(mapped)
    }
    stmt.free()
    return results
  }),
)

ipcMain.handle('db-insert', (_, sql, params) =>
  withDbLock(() => {
    assertDbReady()
    guardedCheck(sql, params, 'insert')
    let stmt
    try {
      stmt = db.prepare(sql)
      if (params) stmt.bind(params)
      stmt.step()
      const result = db.exec("SELECT last_insert_rowid() as id")
      const id = result[0]?.values[0]?.[0]
      if (typeof id !== 'number' || id <= 0) {
        throw new Error('数据库插入后无法获取有效ID')
      }
      if (!inTransaction) saveDatabase()
      return id
    } catch (err) {
      throw new Error(`数据库插入失败: ${err.message}`)
    } finally {
      if (stmt) stmt.free()
    }
  }),
)

/**
 * 应用锁状态（REVIEW-E P1 的只读模式）。锁定期间：
 *   · 任何写操作拒绝
 *   · SELECT 只允许 app_settings（应用锁校验需要）
 *   · 任何 DDL 拒绝
 * 默认 false（unlocked），所以不改变现有行为；渲染端在 PIN 闸门前后各调一次即可。
 */
ipcMain.handle('db-lock-state', (_, locked) => {
  // 只接受 boolean：无参调用 = 读取当前状态（绝不因为 undefined 而意外解锁）
  if (typeof locked === 'boolean') return guard.setLocked(locked)
  return guard.isLocked()
})

/** schema/migrations 跑完之后调用，永久关闭运行期 DDL 窗口 */
ipcMain.handle('db-bootstrap-complete', () => {
  guard.closeDdlWindow()
  return { ddlWindowOpen: guard.isDdlWindowOpen(), locked: guard.isLocked() }
})

ipcMain.handle('get-db-path', () => dbPath)

ipcMain.handle('select-db-path', async () => {
  const result = await dialog.showSaveDialog({
    defaultPath: dbPath,
    filters: [{ name: '账本数据库', extensions: ['db'] }]
  })
  if (result.canceled || !result.filePath) return dbPath
  dbPath = result.filePath
  const cfgPath = path.join(app.getPath('userData'), 'electron-config.json')
  fs.writeFileSync(cfgPath, JSON.stringify({ dbPath }))
  await withDbLock(() => initDatabase())
  return dbPath
})

// ---- Chinese menu ----

function setChineseMenu() {
  const template = [
    {
      label: '个人记账',
      submenu: [
        { label: '关于', role: 'about' },
        { type: 'separator' },
        { label: '隐藏', role: 'hide' },
        { label: '隐藏其他', role: 'hideOthers' },
        { type: 'separator' },
        { label: '退出', role: 'quit' }
      ]
    },
    {
      label: '文件',
      submenu: [
        { label: '新建窗口', role: 'newWindow' },
        { label: '关闭', role: 'close' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        // REVIEW-E P1：生产构建菜单里不能有「开发者工具」——它是渲染进程拿到整库的现成入口。
        ...(isDev ? [{ label: '开发者工具', role: 'toggleDevTools' }] : []),
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '重置缩放', role: 'resetZoom' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '了解更多', role: 'about' }
      ]
    }
  ]
  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// BF-01 (P0): 渲染进程入口的唯一事实源。
// 真正的构建产物是 <repo>/dist/index.html；历史上的 dist/build/h5/index.html 是上一代
// uni-app 的遗留路径，从来没有被 vite 生成过 → loadFile 会直接抛 ERR_FILE_NOT_FOUND。
const DIST_DIR = path.join(__dirname, '..', 'dist')
// 保留完整的字面量拼接：Lead 的代码级验收（acceptance-original-p0.test.ts）以此为证据
const INDEX_HTML = path.join(__dirname, '..', 'dist', 'index.html')

// ---------------------------------------------------------------------------
// REVIEW-E P1：生产构建原来完全没有 CSP（Electron 会打「Insecure Content-Security-Policy」警告）。
// file:// 加载时 webRequest 拿不到响应头，没法注 CSP，所以生产环境改用自定义标准协议
// finbook://app/ 提供 dist/ 静态资源，响应头里带 CSP；失败则回落 file://（BF-01 的路径不变）。
// ---------------------------------------------------------------------------
const APP_SCHEME = 'finbook'
const APP_ORIGIN = `${APP_SCHEME}://app`

const CSP = [
  "default-src 'self'",
  // index.html 里有内联的 splash/字体兜底脚本，Element Plus 也往 <head> 注样式
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'", // sql.js 需要 wasm-unsafe-eval
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  // 字体已经本地化（index.html 不再引 Google Fonts），font-src 只留自身与 data:
  "font-src 'self' data:",
  // blob: 是必须的：导入备份时 uni.chooseFile 交回的是 blob: URL，页面用 fetch 读它。
  // 少写这一项，桌面端「导入数据」会直接被 CSP 拦成 Failed to fetch（BF-12）。
  "connect-src 'self' blob:",
  // 显式钉死「worker / frame 只能同源」：这两条以前是靠 child-src → script-src 的
  // 回退链条隐式生效的。写死之后，将来谁给 script-src 加 blob: 也不会顺手把 blob worker 放进来。
  "worker-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/** 把 finbook://app/<path> 映射到 dist/<path>，并挡住 ../ 穿越 */
function resolveDistAsset(requestUrl) {
  let url
  try {
    url = new URL(requestUrl)
  } catch {
    return null
  }
  let rel = decodeURIComponent(url.pathname || '/')
  if (!rel || rel === '/') rel = '/index.html'
  const cleaned = path.normalize(rel).replace(/^[/\\]+/, '')
  const root = path.resolve(DIST_DIR)
  const abs = path.resolve(root, cleaned)
  if (abs !== root && !abs.startsWith(root + path.sep)) return null
  return abs
}

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    const filePath = resolveDistAsset(request.url)
    const baseHeaders = { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' }
    if (!filePath) {
      return new Response('Forbidden', { status: 403, headers: { ...baseHeaders, 'content-type': 'text/plain' } })
    }
    try {
      const body = await fs.promises.readFile(filePath)
      const mime = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
      return new Response(body, { status: 200, headers: { ...baseHeaders, 'content-type': mime } })
    } catch {
      return new Response(`Not Found: ${path.basename(filePath)}`, {
        status: 404,
        headers: { ...baseHeaders, 'content-type': 'text/plain' },
      })
    }
  })
}

// 自定义协议必须在 app ready 之前注册为 privileged（standard + secure → 相对路径、wasm、fetch 都正常）
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
])

/** 生产环境再给 http(s) 响应补一层 CSP（dev server 要 HMR，不加） */
function installHttpCsp() {
  if (isDev) return
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = Object.assign({}, details.responseHeaders)
    headers['Content-Security-Policy'] = [CSP]
    callback({ responseHeaders: headers })
  })
}

// ---- Window ----

async function createWindow() {
  const cfgPath = path.join(app.getPath('userData'), 'electron-config.json')
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'))
    dbPath = cfg.dbPath
  } catch {}
  if (!dbPath) {
    dbPath = path.join(app.getPath('documents'), '个人账本', 'accounting.db')
  }

  await withDbLock(() => initDatabase())

  const win = new BrowserWindow({
    width: 420,
    height: 780,
    webPreferences: {
      preload: path.join(__dirname, '..', 'electron', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // REVIEW-E P1：生产环境彻底关掉 DevTools（菜单项也已按 isDev 条件移除）
      devTools: isDev,
      sandbox: true,
    }
  })

  const devPort = process.env.VITE_DEV_PORT
  if (devPort) {
    try {
      await win.loadURL(`http://localhost:${devPort}`)
      win.webContents.openDevTools()
    } catch {
      await win.loadFile(INDEX_HTML)
    }
  } else {
    if (!fs.existsSync(INDEX_HTML)) {
      console.error(`[FinBook] 找不到渲染进程入口: ${INDEX_HTML}\n先执行 npx vite build 生成 dist/index.html`)
    }
    let loaded = false
    try {
      await win.loadURL(`${APP_ORIGIN}/index.html`)
      loaded = true
    } catch (err) {
      console.warn('[FinBook] finbook:// 协议加载失败，回落 file://：', err && err.message)
    }
    if (!loaded) {
      await win.loadFile(INDEX_HTML)
    }
  }
}

app.whenReady().then(() => {
  try {
    registerAppProtocol()
  } catch (err) {
    console.warn('[FinBook] 注册 finbook:// 协议失败，回落 file://：', err && err.message)
  }
  installHttpCsp()
  setChineseMenu()
  createWindow()
})
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('will-quit', () => { if (db) { saveDatabase(); db.close() } })



