/**
 * WI2 — 启动不得外发任何远程字体 / 外部样式表（隐私 + 离线首屏）。
 *
 * 原来的 index.html：`fonts.googleapis.com` 的 preconnect + 样式表 + noscript 兜底
 * → 每次启动都向第三方发请求。现在全删，改本地字体栈。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('index.html')
const stripComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '')
const htmlNoComments = stripComments(html)

/** 所有会真的发起请求的引用点在哪儿：属性值 + CSS url() */
function externalRefs(source: string): string[] {
  const out: string[] = []
  for (const m of source.matchAll(/(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
    if (/^\s*https?:\/\//i.test(m[1])) out.push(`attr:${m[1]}`)
  }
  for (const m of source.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    const v = m[1].trim()
    if (/^https?:\/\//i.test(v)) out.push(`url:${v}`)
  }
  for (const m of source.matchAll(/@import\s+url\(\s*["']?([^"')]+)/gi)) {
    if (/^https?:\/\//i.test(m[1].trim())) out.push(`import:${m[1]}`)
  }
  return out
}

/** 递归收集 src 下的源码文件（跳过 __tests__：测试里可以出现 URL 字面量） */
function collectSrc(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue
      collectSrc(full, out)
    } else if (/\.(ts|vue|css|scss|json)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('WI2 index.html 不含任何外部资源引用', () => {
  it('没有 Google Fonts 相关域名（googleapis / gstatic）', () => {
    expect(html).not.toMatch(/googleapis/i)
    expect(html).not.toMatch(/gstatic/i)
    expect(html).not.toMatch(/fonts\.google/i)
  })

  it('没有 preconnect / dns-prefetch 之类的预连接', () => {
    expect(htmlNoComments).not.toMatch(/rel=["']?(preconnect|dns-prefetch)/i)
  })

  it('没有任何会真的发起网络请求的外部引用（属性 / url() / @import）', () => {
    // data: URI 里的 xmlns="http://www.w3.org/2000/svg" 只是命名空间标识，不会发请求；
    // externalRefs() 只看 href/src/url()/@import 的值，天然不受它影响。
    const refs = externalRefs(htmlNoComments)
    expect(refs, `index.html 仍在引用外部资源：${refs.join(', ')}`).toEqual([])
  })

  it('没有外部样式表 / 脚本 / 图片标签', () => {
    expect(htmlNoComments).not.toMatch(/<link\b[^>]*href=["']https?:/i)
    expect(htmlNoComments).not.toMatch(/<script\b[^>]*src=["']https?:/i)
    expect(htmlNoComments).not.toMatch(/<img\b[^>]*src=["']https?:/i)
    expect(htmlNoComments).not.toMatch(/@import\s+url\(\s*["']?https?:/i)
  })

  it('字体确实走本地字体栈（视觉不塌：仍是 -apple-system 开头 + serif 兜底）', () => {
    const fontFamily = html.match(/#splash\s*\{[\s\S]*?font-family:\s*([^;]+);/)
    expect(fontFamily).not.toBeNull()
    const stack = fontFamily![1].trim()
    expect(stack).toMatch(/^-apple-system/)
    expect(stack).toMatch(/serif$/)
    expect(stack).toContain("'PingFang SC'")
    expect(stack).toContain("'Microsoft YaHei'")
  })

  it('字号 / 字重 / 间距层级没被改动（视觉不塌）', () => {
    expect(html).toMatch(/#splash \.logo \{[^}]*font-size:\s*28px/)
    expect(html).toMatch(/#splash \.logo \{[^}]*font-weight:\s*700/)
    expect(html).toMatch(/#splash \.logo \{[^}]*letter-spacing:\s*0\.04em/)
    expect(html).toMatch(/#splash \.tagline \{[^}]*font-size:\s*13px/)
  })

  it('首屏仍由内联样式与内联脚本直接绘制（不依赖任何网络）', () => {
    expect(html).toMatch(/#splash\s*\{/)
    expect(html).toMatch(/window\.__hideSplash\s*=\s*function/)
    expect(html).toMatch(/<div id="splash">/)
    expect(html).toMatch(/<div id="app"><\/div>/)
  })
})

describe('WI2 src/ 里也没有别处硬编码远程字体', () => {
  const files = collectSrc(path.join(ROOT, 'src'))

  it('扫到源码文件（防止空扫描假绿）', () => {
    expect(files.length).toBeGreaterThan(30)
  })

  it('没有 fonts.googleapis / fonts.gstatic / googleapis', () => {
    const offenders = files.filter((f) => /googleapis|gstatic/i.test(fs.readFileSync(f, 'utf8')))
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([])
  })

  it('CSS 里没有远程 @import / url(http…)', () => {
    const offenders = files
      .filter((f) => /\.(css|scss|vue)$/.test(f))
      .filter((f) => {
        const text = fs.readFileSync(f, 'utf8')
        return /@import\s+url\(\s*["']?https?:/i.test(text) || /url\(\s*["']?https?:\/\//i.test(text)
      })
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([])
  })
})
