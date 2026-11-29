/**
 * WG3 — sql.js 钉到默认构建（消掉 `exports.browser` 那条分支）。
 *
 * 背景与**经修正的事实**（2026-11-28，最终构建实测）：
 *   · `sql.js` 的 `exports['.']` 有 `"browser": "./dist/sql-wasm-browser.js"`，Vite 走这条分支；
 *     该构建 `locateFile('sql-wasm-browser.wasm')`，而 dist 里只有 `sql-wasm.wasm`。
 *     静态服务器对不存在的路径回落 index.html → **200 + text/html（假 200）** →
 *     `WebAssembly.instantiateStreaming` 会报 "Incorrect response MIME type"。
 *   · 上一轮我据此报过「两份运行时、约 45 KB 重复」——**这个判断是错的**：
 *     `sqlite3_open` 在每个 sql.js 构建内部本来就出现 **2 次**（实测 sql-wasm.js = 2、
 *     sql-wasm-browser.js = 2），旧包一直是「一份运行时」。真实差别只有：
 *       旧：browser 构建（45,001 B）→ 入口 233,888 B
 *       新：default 构建（46,406 B）→ 入口 235,882 B（+1,994 B）
 *     也就是说这轮**不省体积，反而 +2 KB**，换来的是「打包的构建与主进程 Node 侧一致、
 *     不再存在一条会请求不存在文件的死分支」。
 *   · 当时之所以没炸：`src/database/sqlite-h5.ts` 里的 locateFile 已经把任何 `*.wasm`
 *     归一成常量 `'sql-wasm.wasm'`（最终产物里能看到 `const tE="sql-wasm.wasm"`），
 *     所以运行时请求的一直是存在的那个文件。本别名让这件事不再依赖那个归一化器。
 *
 * 断言分两层：
 *   ① 配置层（任何环境都跑）：别名指向默认构建、没有误钉 browser 构建、历史别名没丢；
 *   ② 产物层（**只在 dist 比 vite.config.ts 新时跑**）：产物里出现的是默认构建、
 *      `sql-wasm-browser.wasm` 出现 0 次、运行时只有一份（`sqlite3_open` 次数 ==
 *      `node_modules/sql.js/dist/sql-wasm.js` 里的次数）、入口 JS 没有异常膨胀、wasm 只有一份。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')

const viteConfig = read('vite.config.ts')
const pkg = JSON.parse(read('package.json')) as {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** 单个 sql.js 构建内部 `sqlite3_open` 的出现次数（= 一份运行时的指纹） */
const RUNTIME_MARKER = 'sqlite3_open'
const singleBuildMarkerCount =
  read('node_modules/sql.js/dist/sql-wasm.js').split(RUNTIME_MARKER).length - 1

describe('WG3 ①：vite.config.ts 把 sql.js 钉到默认构建', () => {
  it('存在 sql.js 的别名，且指向 node_modules/sql.js/dist/sql-wasm.js', () => {
    expect(viteConfig).toMatch(/\{\s*find:\s*\/\^sql\\\.js\$\//)
    expect(viteConfig).toMatch(/replacement:\s*resolve\(__dirname,\s*'node_modules\/sql\.js\/dist\/sql-wasm\.js'\)/)
  })

  it('没有误钉到 browser 构建（否则 locateFile 会去要 sql-wasm-browser.wasm）', () => {
    // 只允许出现一次 sql-wasm-browser.js，且必须是在注释里解释原因，而不是 replacement
    const replacementsToBrowser = viteConfig.match(/replacement:\s*resolve\(__dirname,\s*'node_modules\/sql\.js\/dist\/sql-wasm-browser\.js'\)/g)
    expect(replacementsToBrowser).toBeNull()
  })

  it('别名数组写法：正则 find 必须用数组形式（对象形式无法表达正则）', () => {
    expect(viteConfig).toMatch(/alias:\s*\[/)
    // '@' 与 '@dcloudio/uni-app' 这两条历史别名不能丢
    expect(viteConfig).toMatch(/\{\s*find:\s*'@dcloudio\/uni-app'/)
    expect(viteConfig).toMatch(/\{\s*find:\s*'@'/)
  })

  it('默认构建（sql-wasm.js）真的存在，且它会请求 sql-wasm.wasm', () => {
    const target = resolve(ROOT, 'node_modules/sql.js/dist/sql-wasm.js')
    expect(existsSync(target), 'sql-wasm.js 必须存在于 node_modules').toBe(true)
    const source = readFileSync(target, 'utf8')
    expect(source).toContain('sql-wasm.wasm')
    expect(source, '默认构建里不应该出现 browser 变体的 wasm 名字').not.toContain('sql-wasm-browser.wasm')
  })

  it('对照：sql.js 的 browser 条件确实指向浏览器变体（说明这不钉死就会踩）', () => {
    const sqlJsPkg = JSON.parse(read('node_modules/sql.js/package.json')) as {
      exports?: Record<string, { browser?: string; default?: string }>
    }
    const root = sqlJsPkg.exports?.['.']
    expect(root?.browser).toBe('./dist/sql-wasm-browser.js')
    expect(root?.default).toBe('./dist/sql-wasm.js')
    // Node 侧（主进程 require('sql.js')）本来就走 default，所以主进程无需改动
    const resolvedDefault = require.resolve('sql.js')
    expect(resolvedDefault.replace(/\\/g, '/')).toContain('dist/sql-wasm.js')
  })

  it('没有为了这件事往 package.json 里塞 resolve/browser 字段（保持只改 vite.config）', () => {
    expect(pkg.dependencies?.['sql.js'] ?? pkg.devDependencies?.['sql.js']).toBeTruthy()
    const raw = JSON.stringify(pkg)
    expect(raw).not.toMatch(/"browser"\s*:/)
  })
})

// ---------------------------------------------------------------------------
// 产物层：只在「dist 比 vite.config.ts 新」时判定，避免在 build 之前误报
// ---------------------------------------------------------------------------
const distIndex = resolve(ROOT, 'dist/index.html')
const distAssets = resolve(ROOT, 'dist/assets')
const configMtime = statSync(resolve(ROOT, 'vite.config.ts')).mtimeMs
const distIsFresh =
  existsSync(distIndex) && existsSync(distAssets) && statSync(distIndex).mtimeMs > configMtime

const distFiles = distIsFresh ? readdirSync(distAssets) : []
const distJs = distFiles
  .filter((f) => f.endsWith('.js'))
  .map((f) => readFileSync(resolve(distAssets, f), 'utf8'))
  .join('\n')

describe.skipIf(!distIsFresh)('WG3 ②：产物里只有默认构建、且不再出现 browser 变体的名字', () => {
  it('产物 JS 里 sql-wasm-browser.wasm 出现 0 次（browser 构建已不在包里）', () => {
    const hits = distJs.split('sql-wasm-browser.wasm').length - 1
    expect(hits, `还有 ${hits} 处引用 browser 变体（别名没生效）`).toBe(0)
  })

  it(`运行时只有一份：sqlite3_open 次数 == 单个构建内部的次数（${singleBuildMarkerCount}）`, () => {
    const hits = distJs.split(RUNTIME_MARKER).length - 1
    expect(singleBuildMarkerCount, 'sql-wasm.js 里该标记必须出现（指纹有效）').toBeGreaterThan(0)
    expect(hits, `sqlite3_open 出现 ${hits} 次；一份运行时 = ${singleBuildMarkerCount} 次`).toBe(
      singleBuildMarkerCount,
    )
  })

  it('产物 JS 里出现默认构建请求的名字 sql-wasm.wasm', () => {
    expect(distJs.split('sql-wasm.wasm').length - 1).toBeGreaterThanOrEqual(1)
  })

  it('入口 JS 没有异常膨胀（sql.js 只打一份，不做第二名）', () => {
    const entry = (readFileSync(distIndex, 'utf8').match(/src="\.\/assets\/(index-[^"]+\.js)"/) ?? [])[1]
    expect(entry, 'dist/index.html 里找不到入口 JS').toBeTruthy()
    const size = statSync(resolve(distAssets, entry!)).size
    // 历史值：browser 构建 233,888 B → 默认构建 235,882 B → 第四轮功能（PIN 的 PBKDF2、
    // 快照信封、编辑态重建、凭证来源守卫）后 246,660 B。
    // **不要把这里写成"当前字节数上限"**：它每加一个功能就会红一次，而它真正要守的是
    // 「sql.js 别被打进两份」（那条由下面的 `sqlite3_open` 次数与 `sql-wasm-browser.wasm`
    // 出现次数来守）。所以这里只留一个宽松的爆炸阈值。
    expect(size, `入口 JS = ${size} B`).toBeLessThan(400_000)
    // 单份 sql.js 的量级下限：如果哪天把 sql.js 摇树掉了，这里会立刻红
    expect(size, `入口 JS = ${size} B`).toBeGreaterThan(150_000)
  })

  it('dist 里 sql-wasm.wasm 仍只有 1 份、仍是 659,730 B', () => {
    const wasm = readdirSync(resolve(ROOT, 'dist')).filter((f) => f.endsWith('.wasm'))
    expect(wasm).toEqual(['sql-wasm.wasm'])
    expect(statSync(resolve(ROOT, 'dist/sql-wasm.wasm')).size).toBe(659_730)
  })
})
