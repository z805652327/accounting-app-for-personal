/**
 * WF3 · UI-03 回归测试
 *
 * 7 处 `<span name="close">` 是 uni `<uni-icons>` 的写法，但本项目
 * 没有 uni-icons 组件、CSS 里也没有任何 `[name=close]` 规则 →
 * 元素零尺寸、不可见、点不到，5 个页面的删除功能全部失效。
 *
 * 这里用 fs 读文件文本做静态断言（无需挂载 uni-app 运行时）：
 *   1. 目标文件里不再存在 name="close"
 *   2. 每个删除控件都是可见字面量 ✕ + .del-btn 点击热区（28×28）
 *   3. 点击事件仍绑定在同一个元素上（功能没被删掉）
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const repo = (p: string) => readFileSync(`${SRC}/pages/${p}`, 'utf8')

/** 从 .vue 文本里取 <style> 块 */
function styleBlock(text: string): string {
  const m = text.match(/<style[^>]*>([\s\S]*?)<\/style>/)
  return m ? m[1] : ''
}

/** 断言某个 .vue 的 .del-btn 规则是「可见可点」的热区 */
function expectClickableHotArea(text: string, file: string) {
  const css = styleBlock(text)
  const rule = css.match(/\.del-btn\s*\{([^}]*)\}/)
  expect(rule, `${file}: 缺少 .del-btn 样式规则`).not.toBeNull()
  const body = rule![1]

  expect(body, `${file}: .del-btn 必须 inline-flex 才能撑开尺寸`).toMatch(/display:\s*inline-flex/)
  expect(body, `${file}: .del-btn 需要 28px 宽热区`).toMatch(/width:\s*28px/)
  expect(body, `${file}: .del-btn 需要 28px 高热区`).toMatch(/height:\s*28px/)
  expect(body, `${file}: .del-btn 需要 cursor:pointer`).toMatch(/cursor:\s*pointer/)
  expect(body, `${file}: .del-btn 必须 align-items:center`).toMatch(/align-items:\s*center/)
  expect(body, `${file}: .del-btn 必须 justify-content:center`).toMatch(/justify-content:\s*center/)
}

/** 统计文件里「✕ + @click」的删除控件数量 */
function deleteControls(text: string): string[] {
  return text.match(/<span[^>]*class="del-btn"[^>]*@click(?:\.stop)?="[^"]+"[^>]*>✕<\/span>/g) || []
}

interface Target {
  file: string
  /** 该文件里应有的删除控件数量 */
  count: number
  /** 删除回调名（确认功能没被删掉） */
  handler: string
}

const TARGETS: Target[] = [
  { file: 'setup/index.vue', count: 2, handler: 'form.accounts.splice' },
  { file: 'settings/budget.vue', count: 1, handler: 'delThreshold' },
  { file: 'settings/indicators.vue', count: 1, handler: 'doDelete' },
  { file: 'settings/recurring.vue', count: 1, handler: 'doRemove' },
  { file: 'settings/saved-reports.vue', count: 1, handler: 'doDelete' },
  { file: 'settings/tags.vue', count: 1, handler: 'delTag' },
]

describe('UI-03 · 删除按钮必须可见可点（7 处 name="close" 已替换）', () => {
  for (const t of TARGETS) {
    it(`${t.file}: 不再有 name="close" 空元素`, () => {
      const text = repo(t.file)
      expect(text, `${t.file} 仍在用不存在的 uni-icons 写法`).not.toMatch(/name="close"/)
      expect(text).not.toMatch(/\[name=close\]/)
    })

    it(`${t.file}: 有 ${t.count} 个可见 ✕ 删除控件且带点击热区`, () => {
      const text = repo(t.file)
      const found = deleteControls(text)
      expect(found, `${t.file} 期望 ${t.count} 个 <span class="del-btn">✕</span>，实际 ${found.length}`)
        .toHaveLength(t.count)
      expectClickableHotArea(text, t.file)
    })

    it(`${t.file}: 删除回调仍绑定（${t.handler}）`, () => {
      const text = repo(t.file)
      expect(text).toContain(t.handler)
      const withHandler = text.match(new RegExp(`<span[^>]*class="del-btn"[^>]*${t.handler.replace(/[.()]/g, '\\$&')}`))
      expect(withHandler, `${t.file}: ✕ 上没绑 ${t.handler}`).not.toBeNull()
    })
  }

  it('setup/index.vue: 资产与负债两组各有一个删除按钮', () => {
    const text = repo('setup/index.vue')
    expect(text).toContain('form.accounts.splice(i, 1)')
    expect(text).toContain('form.liabilities.splice(i, 1)')
    // 都是可见字面量，不是空 span
    const spans = text.match(/>✕</g) || []
    expect(spans.length).toBe(2)
  })

  it('setup/index.vue: 添加行不再使用 name="plus" 空图标', () => {
    const text = repo('setup/index.vue')
    expect(text).not.toMatch(/name="plus"/)
    expect(text).toContain('class="add-icon">＋<')
  })

  it('settings/index.vue 与 reports/index.vue: 箭头占位元素已换成可见 ›', () => {
    for (const f of ['settings/index.vue', 'reports/index.vue']) {
      const text = repo(f)
      expect(text, `${f} 仍有零尺寸 name="arrow-right"`).not.toMatch(/name="arrow-right"/)
      expect(text).toContain('class="arrow-icon">›<')
      expect(styleBlock(text)).toMatch(/\.arrow-icon\s*\{[^}]*width:\s*16px/)
    }
  })

  it('整个 src/pages 下不再出现 uni-icons 风格的 name="…" 空 span', () => {
    const files = [
      'setup/index.vue', 'settings/index.vue', 'settings/budget.vue',
      'settings/indicators.vue', 'settings/recurring.vue',
      'settings/saved-reports.vue', 'settings/tags.vue',
      'reports/index.vue', 'accounts/index.vue', 'accounts/detail.vue',
      'index/index.vue',
    ]
    for (const f of files) {
      const text = repo(f)
      const leftovers = text.match(/<span\s+name="/g) || []
      expect(leftovers, `${f} 还有 ${leftovers.length} 个 <span name="…"> 空元素`).toHaveLength(0)
    }
  })
})
