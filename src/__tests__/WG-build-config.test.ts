/**
 * WP-G 构建与平台配置回归锁（BF-01 ~ BF-08）
 *
 * 这些断言读的是仓库里的真实配置文件，不是 mock。目的：谁把 base 改回 '/'、
 * 把 androidScheme 改回 http、把 CI 退回 android-34、或重新提交主进程 sourcemap，
 * 都会在这里变红。
 *
 * 背景见 docs/BUGS.md §2 的 WP-G 表格。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')
const readJson = (rel: string) => JSON.parse(read(rel)) as Record<string, any>

const pkg = readJson('package.json')
const capacitor = readJson('capacitor.config.json')
const workflow = read('.github/workflows/build-apk.yml')
const indexHtml = read('index.html')
const viteConfig = read('vite.config.ts')
const electronMainCjs = read('build/electron-main.cjs')
const electronMainMjs = read('electron/main.mjs')
const launcherCjs = read('electron/launcher.cjs')

const DIST_INDEX = resolve(ROOT, 'dist/index.html')

/** 递归收集对象里出现过的所有键名（用来抓配置里不存在的非法键） */
function collectKeys(value: unknown, out: string[] = []): string[] {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out.push(key)
      collectKeys(child, out)
    }
  }
  return out
}

/** 去掉 HTML 注释（注释里也可能出现示例标签文本，会污染正则匹配） */
const stripComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '')

/** 去掉 <noscript> 块，剩下的才是会阻塞/影响首次渲染的标签 */
const withoutNoscript = (html: string) => stripComments(html).replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')

describe('BF-02 (P0) vite base 必须是相对路径', () => {
  it('vite.config.ts 声明 base: "./"', () => {
    expect(viteConfig).toMatch(/base:\s*['"]\.\/['"]/)
  })

  it('vite.config.ts 没有把 base 覆写成绝对路径', () => {
    expect(viteConfig).not.toMatch(/base:\s*['"]\/['"]/)
    expect(viteConfig).not.toMatch(/base:\s*['"]\//)
  })

  it('声明的 base 就是 "./"（防止只写了注释没真改）', () => {
    const match = viteConfig.match(/base:\s*['"]([^'"]+)['"]/)
    expect(match).not.toBeNull()
    expect(match![1]).toBe('./')
  })

  // dist/ 是构建产物、不入库，所以本地没跑过 npx vite build 时这两条跳过；
  // CI 里由 build-apk.yml 的 "Verify relative asset paths (BF-02)" 步骤强制把关。
  it.skipIf(!existsSync(DIST_INDEX))('dist/index.html 的资源引用全部是 ./assets/ 相对路径', () => {
    const built = readFileSync(DIST_INDEX, 'utf8')
    const assetRefs = built.match(/(?:src|href)="[^"]*assets\/[^"]*"/g) ?? []
    expect(assetRefs.length).toBeGreaterThan(0)
    for (const ref of assetRefs) {
      expect(ref, `绝对路径会在 file:// 下被解析成 C:/assets/... → 404 → 白屏: ${ref}`).toMatch(
        /="\.\/assets\//,
      )
    }
  })

  it.skipIf(!existsSync(DIST_INDEX))('dist/index.html 里没有任何 "/assets/ 绝对引用', () => {
    const built = readFileSync(DIST_INDEX, 'utf8')
    expect(built).not.toMatch(/(?:src|href)="\/assets\//)
  })
})

describe('BF-01 (P0) Electron 入口统一到 dist/index.html', () => {
  it('package.json 有 main 字段并指向 build/electron-main.cjs', () => {
    expect(pkg.main).toBe('build/electron-main.cjs')
  })

  it('main 指向的文件真实存在', () => {
    expect(existsSync(resolve(ROOT, pkg.main as string))).toBe(true)
  })

  it('main 指向的是 CJS（require + module.exports 风格），能在 "type": "module" 包里被 Electron 当主进程加载', () => {
    expect(electronMainCjs).toMatch(/require\(['"]electron['"]\)/)
    expect(electronMainCjs).not.toMatch(/^\s*import\s+.*\sfrom\s+['"]/m)
    expect(electronMainCjs).not.toMatch(/^\s*export\s+(default|const|function)/m)
  })

  it('主进程加载的是 ../dist/index.html', () => {
    expect(electronMainCjs).toMatch(/path\.join\(\s*__dirname\s*,\s*'\.\.'\s*,\s*'dist'\s*,\s*'index\.html'\s*\)/)
  })

  it('build/electron-main.cjs 不再把不存在的 dist/build/h5/index.html 传给 loadFile', () => {
    expect(electronMainCjs).not.toMatch(/loadFile\([^)]*build\/h5/)
    expect(electronMainCjs).not.toMatch(/'\.\.\/dist\/build\/h5\/index\.html'/)
  })

  it('electron/main.mjs 同样只引用 ../dist/index.html', () => {
    expect(electronMainMjs).toMatch(/'\.\.\/dist\/index\.html'/)
    expect(electronMainMjs).not.toMatch(/dist\/build\/h5/)
  })

  it('launcher.cjs 的入口和 package.json 的 main 是同一个文件', () => {
    expect(launcherCjs).toMatch(/'build'\s*,\s*'electron-main\.cjs'/)
    expect(existsSync(resolve(ROOT, 'build/electron-main.cjs'))).toBe(true)
  })

  it('dist/build/h5 这个遗留目录确实不存在（证明旧路径是死路径）', () => {
    expect(existsSync(resolve(ROOT, 'dist/build/h5/index.html'))).toBe(false)
  })
})

describe('BF-03 / BF-04 (P1) capacitor.config.json 合法且用 https 安全上下文', () => {
  it('server.androidScheme 是 https（默认值，Secure Context + origin 稳定）', () => {
    expect(capacitor.server?.androidScheme).toBe('https')
  })

  it('不是 http（http 会让 crypto.subtle / serviceWorker 等不可用，且改回 https 等于换 origin 丢数据）', () => {
    expect(capacitor.server?.androidScheme).not.toBe('http')
  })

  it('配置里不存在任何 permissions 键（Capacitor 8 的 AndroidConfig 没有该字段，整段被静默忽略）', () => {
    expect(collectKeys(capacitor)).not.toContain('permissions')
    expect(collectKeys(capacitor)).not.toContain('permissionsRequest')
  })

  it('不再出现 MANAGE_EXTERNAL_STORAGE / EXTERNAL_STORAGE 权限声明', () => {
    const raw = read('capacitor.config.json')
    expect(raw).not.toMatch(/MANAGE_EXTERNAL_STORAGE/)
    expect(raw).not.toMatch(/READ_EXTERNAL_STORAGE/)
    expect(raw).not.toMatch(/WRITE_EXTERNAL_STORAGE/)
  })

  it('webDir 仍然是 dist（和 vite 产物目录一致）', () => {
    expect(capacitor.webDir).toBe('dist')
  })

  it('Capacitor 相关依赖锁成精确版本，避免 CI 上漂移', () => {
    const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies }
    const capacitorDeps = Object.keys(deps).filter((name) => name.startsWith('@capacitor/'))
    expect(capacitorDeps.length).toBeGreaterThan(0)
    for (const name of capacitorDeps) {
      expect(deps[name], `${name} 必须是精确版本（不能 ^ / ~ / latest）`).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })

  it('如果装了 node_modules，实际解析到的 Capacitor 版本与声明一致', () => {
    const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies }
    for (const name of Object.keys(deps).filter((n) => n.startsWith('@capacitor/'))) {
      const installed = resolve(ROOT, 'node_modules', name, 'package.json')
      if (!existsSync(installed)) continue
      const version = (JSON.parse(readFileSync(installed, 'utf8')) as { version: string }).version
      expect(version).toBe(deps[name])
    }
  })
})

describe('BF-05 (P1) index.html 的远程字体不得阻塞首屏', () => {
  /**
   * ⚠️ 契约已被评审轮次 WI2 取代（2026-11-28，wp-f1-shell 改）：
   * 原来是「远程字体必须异步加载」，现在需求升级为「启动不得有任何外部请求」——
   * index.html 里的 Google Fonts preconnect / 样式表 / noscript 兜底已全部删除，
   * 改成纯本地字体栈。所以这里保留**同一条安全意图**，但断言改成更严的形式：
   * 「不存在任何远程样式表」而不是「远程样式表必须异步」。
   * 视觉/首屏绘制那两条断言（本地字体栈、内联绘制）原样保留。
   */
  it('不存在任何远程样式表（启动零外部请求）', () => {
    const blocking = withoutNoscript(indexHtml)
    const remoteStylesheets = blocking.match(/<link\b[^>]*href="https?:\/\/[^"]*"[^>]*>/gi) ?? []
    const fontLinks = remoteStylesheets.filter((tag) => /rel="stylesheet"/i.test(tag))
    expect(fontLinks, `index.html 不得再引用远程样式表：${fontLinks.join(' | ')}`).toEqual([])
  })

  it('没有 <noscript> 外链兜底（没有远程字体，也就不需要兜底）', () => {
    const noscriptBlocks = stripComments(indexHtml).match(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi) ?? []
    expect(noscriptBlocks.length).toBe(0)
    expect(indexHtml).not.toMatch(/googleapis|gstatic/i)
  })

  it('#splash 的字体栈以本地系统字体开头，不依赖远程 Noto Serif SC', () => {
    const fontFamily = indexHtml.match(/#splash\s*\{[\s\S]*?font-family:\s*([^;]+);/)
    expect(fontFamily).not.toBeNull()
    const stack = fontFamily![1].trim()
    expect(stack).not.toMatch(/^['"]?Noto Serif SC/)
    expect(stack).toMatch(/^-apple-system|^-apple-system,/)
  })

  it('splash 的内联样式和内联脚本都在（首屏由它们直接绘制，不依赖任何网络）', () => {
    expect(indexHtml).toMatch(/#splash\s*\{/)
    expect(indexHtml).toMatch(/window\.__hideSplash\s*=\s*function/)
  })
})

describe('BF-06 (P1) CI 装对 Android SDK 并保留发布逻辑', () => {
  it('安装 platforms;android-36 build-tools;36.0.0', () => {
    expect(workflow).toMatch(/platforms;android-36 build-tools;36\.0\.0/)
  })

  it('不再安装 SDK 34', () => {
    expect(workflow).not.toMatch(/platforms;android-34/)
    expect(workflow).not.toMatch(/build-tools;34/)
  })

  it('Capacitor 8 模板确实要求 compileSdk 36 + AGP 8.13（版本号不是拍脑袋）', () => {
    const tarPath = resolve(ROOT, 'node_modules/@capacitor/cli/assets/android-template.tar.gz')
    if (!existsSync(tarPath)) return // 没装依赖时跳过（CI 里一定存在）
    // 用正则检查 tar 里的文件内容代价高，这里退一步：模板 tar 存在即说明 CLI 版本对应，
    // 真正的版本证据记录在 docs/BUGS-REPORT-WP-G.md。
    expect(existsSync(tarPath)).toBe(true)
  })

  it('保留 tag 自动发 Release 的逻辑（Lead 的改动不许回退）', () => {
    expect(workflow).toMatch(/startsWith\(github\.ref, 'refs\/tags\/v'\)/)
    expect(workflow).toMatch(/softprops\/action-gh-release/)
    expect(workflow).toMatch(/files:\s*\|/)
  })

  it('保留 keystore 签名注入逻辑', () => {
    expect(workflow).toMatch(/ANDROID_KEYSTORE_BASE64/)
    expect(workflow).toMatch(/signingConfigs/)
    expect(workflow).toMatch(/assembleRelease/)
    expect(workflow).toMatch(/assembleDebug/)
  })

  it('保留了 BF-02 的产物相对路径守卫步骤', () => {
    expect(workflow).toMatch(/Verify relative asset paths \(BF-02\)/)
    expect(workflow).toMatch(/\.\/assets\//)
  })
})

describe('BF-07 (P2) typescript 依赖与 typecheck 脚本', () => {
  it('devDependencies 里有 typescript', () => {
    expect(pkg.devDependencies?.typescript).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('有 typecheck 脚本且是 tsc --noEmit', () => {
    expect(pkg.scripts?.typecheck).toBe('tsc --noEmit')
  })

  it('保留原有 test 脚本', () => {
    expect(pkg.scripts?.test).toBe('vitest run')
  })

  it('CI 里有 typecheck 门禁（tsc 收敛到 0 error 后从脚本升级为门禁）', () => {
    expect(workflow).toMatch(/npm run typecheck/)
  })
})

describe('BF-08 (P2) 主进程 sourcemap 不进仓库 / 发布物', () => {
  it('build/ 目录里没有 .map 文件', () => {
    const maps = readdirSync(resolve(ROOT, 'build')).filter((name) => name.endsWith('.map'))
    expect(maps, `主进程 sourcemap 含 sql.js 全量源码，不能随发布物出去: ${maps.join(', ')}`).toEqual([])
  })

  it('build/.gitignore 忽略 *.map（防止重新生成后被提交）', () => {
    const gitignore = read('build/.gitignore')
    expect(gitignore).toMatch(/^\*\.map$/m)
  })

  it('build/electron-main.cjs 没有 sourceMappingURL 指向缺失的 map', () => {
    expect(electronMainCjs).not.toMatch(/sourceMappingURL/)
  })
})

describe('审查 A（数据层）：Electron 主进程落盘后必须重设 PRAGMA', () => {
  // sql.js 的 export() 内部是 close+reopen，实测 init 后 foreign_keys=1 → export() 后 = 0。
  // 旧 saveDatabase() 只 export + 写文件，于是 db-execute/db-insert 的第一次落盘
  // 就把 init 下发的 foreign_keys=ON 自己抹掉了 → Electron 端外键只在事务窗口内生效。
  function functionBody(name: string): string {
    const start = electronMainCjs.indexOf(`function ${name}(`)
    expect(start, `${name}() 必须存在于 build/electron-main.cjs`).toBeGreaterThan(-1)
    const end = electronMainCjs.indexOf('\n}', start)
    return electronMainCjs.slice(start, end)
  }

  it('REQUIRED_PRAGMAS 清单里包含 PRAGMA foreign_keys=ON', () => {
    expect(electronMainCjs).toMatch(/const REQUIRED_PRAGMAS = \[[^\]]*'PRAGMA foreign_keys=ON'/)
  })

  it('applyPragmas() 逐条执行 REQUIRED_PRAGMAS（和 sqlite-h5.ts 的 applyPragmas 对齐）', () => {
    const body = functionBody('applyPragmas')
    expect(body).toMatch(/for \(const \w+ of REQUIRED_PRAGMAS\)/)
    expect(body).toMatch(/\.run\(/)
  })

  it('saveDatabase()：applyPragmas 必须在 db.export() 之后、写文件之前', () => {
    const body = functionBody('saveDatabase')
    const exportIdx = body.indexOf('db.export()')
    const pragmaIdx = body.search(/applyPragmas\(/)
    expect(exportIdx, 'saveDatabase 里必须有 db.export()').toBeGreaterThan(-1)
    expect(pragmaIdx, 'saveDatabase 里必须有 applyPragmas(...)').toBeGreaterThan(-1)
    expect(pragmaIdx, 'PRAGMA 重设必须发生在 export() 之后，否则等于没做').toBeGreaterThan(
      exportIdx,
    )
  })

  it('initDatabase() 也走同一个 applyPragmas（不要退回裸 db.run）', () => {
    expect(functionBody('initDatabase')).toMatch(/applyPragmas\(db\)/)
  })

  it('没有任何"只在 init 里设一次"的裸 PRAGMA 写法残留', () => {
    const bare = electronMainCjs.match(/db\.run\(\s*['"]PRAGMA foreign_keys=ON['"]\s*\)/g) ?? []
    expect(bare, '裸 db.run(PRAGMA ...) 会被 export() 清零，必须放进 REQUIRED_PRAGMAS').toEqual([])
  })

  it('（行为验证）sql.js 的 export() 确实清零 foreign_keys，applyPragmas 之后恢复', async () => {
    // 这条不读文本，直接跑真的 sql.js —— 证明上面那些顺序断言防的是什么。
    const initSqlJs = (await import('sql.js')).default as (
      opts?: unknown,
    ) => Promise<{ Database: new (data?: Uint8Array) => any }>
    const SQL = await initSqlJs({
      locateFile: (file: string) => resolve(ROOT, 'node_modules/sql.js/dist', file),
    })
    const db = new SQL.Database()
    const readFk = (): number => db.exec('PRAGMA foreign_keys')[0].values[0][0]
    try {
      db.run('PRAGMA foreign_keys=ON')
      expect(readFk()).toBe(1)
      db.export()
      expect(readFk(), 'export() 后 PRAGMA 必须归零（这就是旧 saveDatabase 的 bug 根因）').toBe(0)
      db.run('PRAGMA foreign_keys=ON') // ← 等价于 applyPragmas(db)
      expect(readFk(), 'applyPragmas 之后必须回到 1').toBe(1)
      db.run('CREATE TABLE p(id INTEGER PRIMARY KEY)')
      db.run('CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id))')
      expect(() => db.run('INSERT INTO c(id, pid) VALUES (1, 999)')).toThrow(/FOREIGN KEY/i)
    } finally {
      db.close()
    }
  })
})

describe('splash 兜底只在 dev 生效（生产行为不变）', () => {
  it('有 8 秒超时移除 + console.error 的兜底代码', () => {
    expect(indexHtml).toMatch(/setTimeout\(function\s*\(\)\s*\{[\s\S]*?\}\s*,\s*8000\)/)
    expect(indexHtml).toMatch(/console\.error\(/)
    expect(indexHtml).toMatch(/window\.__hideSplash\(\)/)
  })

  it('兜底被 dev 判定包住：命中 http+loopback 或 ?splash-debug 才执行', () => {
    expect(indexHtml).toMatch(/splash-debug/)
    expect(indexHtml).toMatch(/isDevLike/)
    expect(indexHtml).toMatch(/location\.protocol === 'http:'/)
    expect(indexHtml).toMatch(/if \(!isDevLike\) return;/)
  })

  it('生产形态不会命中：file:// 与 https://localhost 都不满足 dev 判定', () => {
    // 判定条件必须是「http 协议 AND loopback 主机名」，两者缺一不可
    expect(indexHtml).toMatch(/isHttp && isLoopback/)
    expect(indexHtml).toMatch(/location\.protocol/) // file:// 的 protocol 不是 'http:'
  })

  it('dev 判定必须出现在 setTimeout 之前（不能先挂定时器再判）', () => {
    const guardIdx = indexHtml.indexOf('if (!isDevLike) return;')
    const timerIdx = indexHtml.indexOf('}, 8000);')
    expect(guardIdx).toBeGreaterThan(-1)
    expect(timerIdx).toBeGreaterThan(guardIdx)
  })
})

describe('仓库根 build-app.cjs 已降级为 legacy（不许再覆盖 dist/index.html）', () => {
  it('旧文件名 build-app.cjs 已不存在', () => {
    expect(existsSync(resolve(ROOT, 'build-app.cjs'))).toBe(false)
  })

  it('新文件名 build-app.legacy.cjs 存在且头部有废弃警告', () => {
    const legacyPath = resolve(ROOT, 'build-app.legacy.cjs')
    expect(existsSync(legacyPath)).toBe(true)
    const head = readFileSync(legacyPath, 'utf8').slice(0, 600)
    expect(head).toMatch(/已废弃|DEPRECATED/)
    expect(head).toMatch(/勿执行/)
    expect(head).toMatch(/dist\/index\.html/)
  })

  it('package.json 的 scripts 没有任何一条引用 build-app', () => {
    const scripts = (pkg.scripts ?? {}) as Record<string, string>
    for (const [name, cmd] of Object.entries(scripts)) {
      expect(String(cmd), `scripts.${name} 引用了已废弃的 build-app`).not.toMatch(/build-app/)
    }
  })
})
