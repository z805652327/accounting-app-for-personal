// @vitest-environment happy-dom
/**
 * WX — 桌面端「导入数据」被 CSP 拦死（BF-12，桌面端真跑发现）。
 *
 * 现象：Electron 生产构建里点「选择文件并导入」→ 选完文件后页面毫无反应。
 * 根因：`import.vue` 用 `fetch(blobUrl)` 读文件内容，而 `build/electron-main.cjs` 的
 *      CSP `connect-src 'self' https://fonts.googleapis.com ...` 不含 `blob:` →
 *      `Connecting to 'blob:finbook://app/...' violates the following CSP directive: connect-src`。
 *
 * 修法两道：
 *   1. 读文件改走内存里的原始 File（`readPickedFileText`），不经过网络栈；
 *   2. CSP 补 `blob:`（其它任何走 blob 的 fetch 也一并放行）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { registerPickedFile, readPickedFileText } from '@/uni-shim'

const ROOT = resolve(__dirname, '../..')
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf-8')

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BF-12 桌面端导入不再被 CSP 拦死', () => {
  it('CSP 的 connect-src 放行 blob:（否则 fetch(blob:) 直接被拒）', () => {
    const src = read('build/electron-main.cjs')
    const connectLine = src.split('\n').find(l => l.includes('connect-src'))
    expect(connectLine, 'CSP 里必须有 connect-src').toBeTruthy()
    expect(connectLine!).toContain("'self'")
    expect(connectLine!).toContain('blob:')
  })

  it('CSP 不再给 Google Fonts 开口子（字体已本地化）', () => {
    const src = read('build/electron-main.cjs')
    expect(src).not.toContain('fonts.googleapis.com')
    expect(src).not.toContain('fonts.gstatic.com')
  })

  it('import.vue 不再用裸 fetch 读 blob:（改走 readPickedFileText）', () => {
    const src = read('src/pages/settings/import.vue')
    expect(src).toContain('readPickedFileText')
    // 允许 fetch 出现在注释里做解释，但不允许真的被调用
    expect(/await\s+fetch\s*\(/.test(src)).toBe(false)
  })

  it('readPickedFileText 优先读内存里的 File，不触发任何网络请求', async () => {
    const spy = vi.fn(async () => ({ text: async () => '{"from":"network"}' }))
    vi.stubGlobal('fetch', spy)

    const url = 'blob:finbook://app/unit-test-1'
    registerPickedFile(url, { text: async () => '{"from":"file"}' })

    await expect(readPickedFileText(url)).resolves.toBe('{"from":"file"}')
    expect(spy).not.toHaveBeenCalled()
  })

  it('File.text() 不可用时回落 fetch（其它平台/老 WebView）', async () => {
    const spy = vi.fn(async () => ({ text: async () => '{"from":"network"}' }))
    vi.stubGlobal('fetch', spy)

    const url = 'blob:finbook://app/unit-test-2'
    registerPickedFile(url, {
      text: async () => {
        throw new Error('Blob.text 不可用')
      },
    })

    await expect(readPickedFileText(url)).resolves.toBe('{"from":"network"}')
    expect(spy).toHaveBeenCalledWith(url)
  })

  it('没登记过的 URL 也走 fetch 兜底', async () => {
    const spy = vi.fn(async () => ({ text: async () => 'raw' }))
    vi.stubGlobal('fetch', spy)
    await expect(readPickedFileText('blob:finbook://app/never-registered')).resolves.toBe('raw')
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
