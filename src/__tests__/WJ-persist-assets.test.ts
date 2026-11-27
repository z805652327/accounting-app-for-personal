/**
 * WJ-PERSIST-4 —— `public/` 只保留一份 wasm（REVIEW-D §P2：产物白背 2.1MB）
 *
 * 关键事实（实测，别凭印象改）：
 *   - `sql-wasm.wasm` 与 `sql-wasm-browser.wasm` **字节完全相同**
 *     （SHA256 都是 438C88F6…，659,730 B），`sql-wasm-debug.wasm` 与
 *     `sql-wasm-browser-debug.wasm` 也互为同一份（739,460 B）；
 *   - 但**请求的文件名不同**：
 *       Node → `sql.js/dist/sql-wasm.js` → 要 `sql-wasm.wasm`
 *       Vite 浏览器构建（`exports.browser`）→ `sql-wasm-browser.js` → 要 `sql-wasm-browser.wasm`
 *     所以"只留一份"的前提是把名字钉死（`locateWasm`），否则真机会 404 白屏。
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { locateWasm } from '@/database/sqlite-h5'

const ROOT = process.cwd()
const PUBLIC_DIR = resolve(ROOT, 'public')

describe('WJ-PERSIST-4 public 只留一份 wasm', () => {
  it('public/ 下恰好 1 个 .wasm，且是 sql-wasm.wasm', () => {
    const wasmFiles = readdirSync(PUBLIC_DIR).filter(f => f.toLowerCase().endsWith('.wasm'))
    expect(wasmFiles).toEqual(['sql-wasm.wasm'])

    const size = statSync(resolve(PUBLIC_DIR, 'sql-wasm.wasm')).size
    // 659,730 = sql.js 1.14.1 的生产版 wasm；调试版是 739,460，不该出现在产物里
    expect(size).toBe(659730)
  })

  it('三个冗余文件确实不在了', () => {
    for (const name of [
      'sql-wasm-browser.wasm',
      'sql-wasm-debug.wasm',
      'sql-wasm-browser-debug.wasm',
    ]) {
      expect(existsSync(resolve(PUBLIC_DIR, name)), `${name} 不该再存在`).toBe(false)
    }
  })

  it('locateWasm 把任何 wasm 请求归一到唯一那份（否则浏览器构建会 404）', () => {
    expect(locateWasm('sql-wasm.wasm')).toBe('sql-wasm.wasm')
    expect(locateWasm('sql-wasm-browser.wasm')).toBe('sql-wasm.wasm')
    expect(locateWasm('sql-wasm-debug.wasm')).toBe('sql-wasm.wasm')
    expect(locateWasm('sql-wasm-browser-debug.wasm')).toBe('sql-wasm.wasm')
    // 非 wasm 请求原样返回（不吞别的资源）
    expect(locateWasm('some-other.txt')).toBe('some-other.txt')
  })

  it('h5 / capacitor 两端都通过 locateWasm 加载（防止有人改回去）', () => {
    const h5 = readFileSync(resolve(ROOT, 'src/database/sqlite-h5.ts'), 'utf8')
    const capacitor = readFileSync(resolve(ROOT, 'src/database/sqlite-capacitor.ts'), 'utf8')

    expect(h5).toMatch(/locateFile:\s*locateWasm/)
    expect(capacitor).toMatch(/locateFile:\s*locateWasm/)
    expect(capacitor).toMatch(/import\s*\{[^}]*locateWasm[^}]*\}\s*from\s*'\.\/sqlite-h5'/)
    // 反向：不允许再出现裸 `locateFile: (file) => file`
    expect(h5).not.toMatch(/locateFile:\s*\(file: string\)\s*=>\s*file/)
    expect(capacitor).not.toMatch(/locateFile:\s*\(file: string\)\s*=>\s*file/)
  })

  it('运行时源码里没有别的 wasm 文件名引用（Electron 走 node_modules，不走 public）', () => {
    const files = [
      'src/database/sqlite-h5.ts',
      'src/database/sqlite-capacitor.ts',
      'src/database/sqlite-app.ts',
      'src/database/sqlite-electron.ts',
    ]
    for (const file of files) {
      // 先去掉注释，避免把说明文字里的旧文件名当成引用
      const text = readFileSync(resolve(ROOT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
      const hits = text.match(/sql-wasm[a-z-]*\.wasm/g) ?? []
      // 只允许出现 WEB 端唯一那份的名字
      for (const hit of hits) expect(hit).toBe('sql-wasm.wasm')
    }
  })
})
