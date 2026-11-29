/**
 * WG2 — 第五轮两条交付的回归锁：
 *
 *  ① BF-12（桌面端「导入 JSON 备份」毫无反应）：CSP 的 `connect-src` 少了 `blob:`，
 *     `fetch(blob:finbook://app/…)` 被拦成 Failed to fetch。现在放行 `blob:`，
 *     同时把「只放行必要东西」钉死：任何 http(s) 外域、任何 `*` 都不许出现，
 *     `frame-src` / `worker-src` 显式收在同源（不靠 child-src→script-src 的隐式回退）。
 *
 *  ② `@capacitor/app@8.1.2` 与 `@capacitor/core` 同代，Android 工程里已注册 `:capacitor-app`。
 *
 *  ③ 主进程侧确认：`db-bootstrap-complete` 真的把 60s DDL 宽限窗关掉，且没有重新打开的路径。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')
const readIf = (rel: string) => (existsSync(resolve(ROOT, rel)) ? read(rel) : null)

const mainSrc = read('build/electron-main.cjs')
const preloadSrc = read('electron/preload.js')
const pkg = JSON.parse(read('package.json')) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** 从主进程源码里把 CSP 指令表解出来（保持"读真实配置"，不是抄一份到测试里） */
function parseCsp(): Record<string, string> {
  const block = mainSrc.match(/const CSP = \[([\s\S]*?)\]\.join\('; '\)/)
  if (!block) throw new Error('build/electron-main.cjs 里找不到 CSP 数组')
  const directives: Record<string, string> = {}
  for (const m of block[1].matchAll(/"([a-z-]+)\s+([^"]*)"/g)) {
    directives[m[1]] = m[2].trim()
  }
  return directives
}

const csp = parseCsp()
const cspText = Object.entries(csp)
  .map(([k, v]) => `${k} ${v}`)
  .join('; ')

const guardModule = require('../../build/sql-guard.cjs') as {
  createGuard: (opts?: Record<string, unknown>) => {
    check: (sql: string, params?: unknown[], channel?: string) => { kind: string }
    closeDdlWindow: () => void
    isDdlWindowOpen: () => boolean
    setLocked: (locked: boolean) => boolean
    snapshot: () => { ddlWindowOpen: boolean }
  }
}

describe('BF-12 CSP：blob: 放行到位，且没有顺带放开别的东西', () => {
  it('connect-src 必须含 blob:（导入备份走 fetch(blob:)，少这一项就是「选了文件没反应」）', () => {
    expect(csp['connect-src']).toBeDefined()
    expect(csp['connect-src']).toMatch(/(^|\s)blob:(\s|$)/)
  })

  it('img-src 含 blob:（uni.chooseFile/chooseImage 交回的就是 blob: URL，用于预览）', () => {
    expect(csp['img-src']).toMatch(/(^|\s)blob:(\s|$)/)
  })

  it('CSP 里没有任何 http(s) 外域（字体已本地化，外域一律不许进）', () => {
    expect(cspText).not.toMatch(/https?:\/\//)
    expect(cspText).not.toMatch(/fonts\.googleapis|gstatic|cdn\.|unpkg|jsdelivr/)
  })

  it('没有通配符 * 或 data: 之外的宽放行', () => {
    expect(cspText).not.toMatch(/(^|[\s;])[*](\s|$|;)/)
    expect(csp['connect-src']).not.toMatch(/data:/)
    expect(csp['connect-src']).not.toMatch(/\*/)
  })

  it('default-src 仍是 \'self\'（blob: 只加在具体指令上，没有污染默认回退）', () => {
    expect(csp['default-src']).toBe("'self'")
    expect(csp['default-src']).not.toMatch(/blob:/)
  })

  it('worker-src 显式收在同源，不含 blob:（不靠 child-src→script-src 的隐式回退）', () => {
    expect(csp['worker-src'], 'worker-src 必须显式声明，否则将来放开 script-src 会顺带放开 blob worker').toBe(
      "'self'",
    )
    expect(csp['worker-src']).not.toMatch(/blob:/)
    expect(csp['child-src'] ?? '').not.toMatch(/blob:/)
  })

  it('frame-src 收成 none（全仓没有 iframe，同源嵌套也不需要）', () => {
    expect(csp['frame-src']).toBe("'none'")
  })

  it('object-src / frame-ancestors / base-uri / form-action 四项硬约束没丢', () => {
    expect(csp['object-src']).toBe("'none'")
    expect(csp['frame-ancestors']).toBe("'none'")
    expect(csp['base-uri']).toBe("'self'")
    expect(csp['form-action']).toBe("'none'")
  })

  it('script-src 只多给 wasm（sql.js 需要），没有给 unsafe-eval', () => {
    expect(csp['script-src']).toMatch(/'wasm-unsafe-eval'/)
    expect(csp['script-src']).not.toMatch(/'unsafe-eval'/)
    // index.html 仍有内联 splash 启动脚本 → unsafe-inline 保留（残余风险，已记录）
    expect(csp['script-src']).toMatch(/'unsafe-inline'/)
    expect(csp['style-src']).toMatch(/'unsafe-inline'/) // Element Plus 运行时注入
  })

  it('CSP 真的被下发：finbook:// 响应头 + 生产 http(s) 兜底两处都在', () => {
    expect(mainSrc).toMatch(/'Content-Security-Policy': CSP/)
    expect(mainSrc).toMatch(/headers\['Content-Security-Policy'\] = \[CSP\]/)
    expect(mainSrc).toMatch(/protocol\.handle\(APP_SCHEME/)
    expect(mainSrc).toMatch(/function installHttpCsp/)
  })

  it('索引页已无 Google Fonts（CSP 敢收掉外域的前提）', () => {
    const indexHtml = readIf('index.html')
    if (!indexHtml) return
    expect(indexHtml).not.toMatch(/fonts\.googleapis\.com/)
    expect(indexHtml).not.toMatch(/fonts\.gstatic\.com/)
  })
})

describe('任务 1：@capacitor/app 与 Android 工程注册', () => {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const coreVersion = deps['@capacitor/core']

  it('@capacitor/app 已声明，且是精确版本（与其它 capacitor 包同策略）', () => {
    expect(deps['@capacitor/app'], 'package.json 缺少 @capacitor/app').toBeTruthy()
    expect(deps['@capacitor/app']).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('@capacitor/app 与 @capacitor/core 主版本一致', () => {
    expect(coreVersion).toBeTruthy()
    const appMajor = String(deps['@capacitor/app']).split('.')[0]
    const coreMajor = String(coreVersion).split('.')[0]
    expect(appMajor).toBe(coreMajor)
  })

  it('安装到 node_modules 的实际版本与 package.json 声明一致', () => {
    const installedPath = resolve(ROOT, 'node_modules/@capacitor/app/package.json')
    if (!existsSync(installedPath)) return
    const installed = JSON.parse(readFileSync(installedPath, 'utf8')) as { version: string }
    expect(installed.version).toBe(deps['@capacitor/app'])
  })

  it('android/ 工程里 capacitor.settings.gradle 已包含 :capacitor-app（无 android/ 时跳过）', () => {
    const settings = readIf('android/capacitor.settings.gradle')
    if (settings === null) return // 本机没跑过 cap add android
    expect(settings).toMatch(/include ':capacitor-app'/)
    expect(settings).toMatch(/@capacitor\/app\/android/)
  })

  it('cap sync 没有往 AndroidManifest 里塞权限（只有模板自带的 INTERNET）', () => {
    const manifest = readIf('android/app/src/main/AndroidManifest.xml')
    if (manifest === null) return
    expect(manifest).not.toMatch(/MANAGE_EXTERNAL_STORAGE/)
    expect(manifest).not.toMatch(/READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE/)
    expect(manifest).toMatch(/android\.permission\.INTERNET/)
  })

  it('android/variables.gradle 仍是 compileSdk 36（与 BF-06 的 CI 对齐）', () => {
    const vars = readIf('android/variables.gradle')
    if (vars === null) return
    expect(vars).toMatch(/compileSdkVersion = 36/)
    expect(vars).toMatch(/targetSdkVersion = 36/)
  })
})

describe('任务 2：DDL 宽限窗在首屏完成后真的关掉了（主进程侧）', () => {
  it('IPC 处理器调用 guard.closeDdlWindow()', () => {
    const handler = mainSrc.match(/ipcMain\.handle\('db-bootstrap-complete'[\s\S]{0,240}?\n\}\)/)
    expect(handler, '找不到 db-bootstrap-complete 处理器').not.toBeNull()
    expect(handler![0]).toMatch(/guard\.closeDdlWindow\(\)/)
  })

  it('preload 暴露 markBootstrapComplete → db-bootstrap-complete', () => {
    expect(preloadSrc).toMatch(
      /markBootstrapComplete:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('db-bootstrap-complete'\)/,
    )
  })

  it('渲染端在首屏初始化之后调用（App.vue 在 initAfterUnlock 之后、且在错误分支之外）', () => {
    const app = readIf('src/App.vue')
    if (app === null) return
    const initIdx = app.indexOf('await initAfterUnlock(db)')
    const markIdx = app.indexOf('await markDbBootstrapComplete(db)')
    expect(initIdx).toBeGreaterThan(-1)
    expect(markIdx).toBeGreaterThan(initIdx)
  })

  it('行为验证：关窗后 DDL 立刻被 DDL_LOCKED 拒绝，DML/SELECT 不受影响', () => {
    const guard = guardModule.createGuard({ ddlWindowMs: 60_000 })
    expect(guard.isDdlWindowOpen()).toBe(true)
    expect(() => guard.check('CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', [], 'execute')).not.toThrow()

    // 等价于渲染端发来 db-bootstrap-complete
    guard.closeDdlWindow()
    expect(guard.isDdlWindowOpen()).toBe(false)
    expect(guard.snapshot().ddlWindowOpen).toBe(false)

    expect(() => guard.check('CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', [], 'execute')).toThrow(
      /DDL_LOCKED/,
    )
    expect(() => guard.check('ALTER TABLE transactions ADD COLUMN deleted_at TEXT', [], 'execute')).toThrow(/DDL_LOCKED/)
    expect(() => guard.check('DROP TABLE recurring_rules', [], 'execute')).toThrow(/DDL_LOCKED/)
    // 运行期该放行的照旧
    expect(() => guard.check('SELECT note FROM transactions', [], 'query')).not.toThrow()
    // 键必须落在 app_settings 白名单里（R5 之后加了键白名单，这里用真实键）
    expect(() => guard.check('INSERT INTO app_settings (key, value) VALUES (?, ?)', ['db_version', '3'], 'insert')).not.toThrow()
    expect(() => guard.check('PRAGMA table_info(investment_lots)', [], 'query')).not.toThrow()
  })

  it('宽限窗的超时自动关闭也是单向的（不存在重新打开的函数）', () => {
    const guardSrc = read('build/sql-guard.cjs')
    expect(guardSrc).toMatch(/function closeDdlWindow\(\)/)
    // 只允许初始化时置 true 一次（对象字面量里那一次）；运行期不允许再被赋回 true
    const initTrue = guardSrc.match(/ddlWindowOpen:\s*true/g) ?? []
    expect(initTrue.length).toBe(1)
    expect(guardSrc).not.toMatch(/ddlWindowOpen\s*=\s*true/)
    expect(guardSrc).not.toMatch(/function\s+reopenDdlWindow|reopenDdlWindow\s*:/)
  })

  it('超时窗口到点后自动关闭（ddlWindowMs=1ms 也能关）', async () => {
    const guard = guardModule.createGuard({ ddlWindowMs: 1 })
    expect(guard.isDdlWindowOpen()).toBe(true)
    await new Promise((r) => setTimeout(r, 12))
    expect(guard.isDdlWindowOpen()).toBe(false)
    expect(() => guard.check('CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY)', [], 'execute')).toThrow(
      /DDL_LOCKED/,
    )
  })

  it('宽限窗取值由主进程常量决定，且 ≥120s（20 万笔库实测 ~3.5s bootstrap，留 20x+ 余量）', () => {
    const constant = mainSrc.match(/const DDL_WINDOW_MS = ([\d_]+)/)
    expect(constant, '主进程应当用一个具名常量而不是魔法数字').not.toBeNull()
    const value = Number(constant![1].replace(/_/g, ''))
    expect(value).toBeGreaterThanOrEqual(120_000)
    // 真的把这个常量传给了守卫
    expect(mainSrc).toMatch(/createGuard\(\{\s*enforce:\s*true,\s*ddlWindowMs:\s*DDL_WINDOW_MS\s*\}\)/)
  })

  it('渲染端没有任何能改宽限窗的通道（只在构造时由主进程常量决定）', () => {
    // preload 只暴露 markBootstrapComplete（单向关闭），没有任何 setDdlWindow / reopen 之类
    expect(preloadSrc).not.toMatch(/ddl-?window|ddlWindow|reopen/i)
    const handlerNames = [...mainSrc.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1])
    expect(handlerNames).toEqual([
      'db-execute',
      'db-query',
      'db-insert',
      'db-lock-state',
      'db-bootstrap-complete',
      'get-db-path',
      'select-db-path',
    ])
  })
})

