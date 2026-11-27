/**
 * WG — REVIEW-D Top-2「Element Plus 按需引入」回归锁。
 *
 * 三个层次：
 *  1. 配置层：main.ts 不再全量注册 / vite.config.ts 用 unplugin-vue-components + ElementPlusResolver；
 *  2. 解析层：把 src/**\/*.vue 里出现的每一个 `el-*` 标签都用 resolver 真跑一遍，确认能被解析
 *     （漏解析 = 运行期未注册组件 = 白块，这是本任务最大的回归风险）；
 *  3. 产物层：dist/ 里主 chunk / 主 CSS 的字节数 + 组件样式与 CSS 变量是否进包（dist 不存在时跳过）。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8')
/** 去掉 // 与 /* *\/ 注释：注释里会出现“反例文本”，直接正则匹配会被误导 */
const stripComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
const mainTs = stripComments(read('src/main.ts'))
const mainTsRaw = read('src/main.ts')
const viteConfig = read('vite.config.ts')
const pkg = JSON.parse(read('package.json')) as {
  devDependencies?: Record<string, string>
  dependencies?: Record<string, string>
}

/** src 下所有 .vue 里出现的 el-* 标签（去重） */
function collectElTags(): string[] {
  const root = resolve(ROOT, 'src')
  const tags = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.vue')) continue
      const text = readFileSync(full, 'utf8')
      for (const m of text.matchAll(/<(el-[a-z0-9-]+)/g)) tags.add(m[1])
    }
  }
  walk(root)
  return [...tags].sort()
}

const kebabToPascal = (tag: string) =>
  tag
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')

const elTags = collectElTags()
// ElementPlusResolver() 返回 [componentResolver, directiveResolver]，用第一个做组件解析。
// 类型上 ComponentResolver 是 union，resolve 不在公共签名里（unplugin 内部才用），这里显式取。
const [componentResolver] = ElementPlusResolver({ importStyle: 'css' })

interface ResolvedComponentInfo {
  name?: string
  from?: string
  sideEffects?: unknown
}

async function resolveComponent(pascal: string): Promise<ResolvedComponentInfo | undefined> {
  const maybe = componentResolver as unknown as {
    resolve?: (name: string) => ResolvedComponentInfo | Promise<ResolvedComponentInfo> | undefined
  }
  if (typeof maybe.resolve !== 'function') return undefined
  return (await maybe.resolve(pascal)) ?? undefined
}

const DIST_ASSETS = resolve(ROOT, 'dist/assets')
const hasDist = existsSync(DIST_ASSETS)
const distFiles = hasDist ? readdirSync(DIST_ASSETS) : []
const distCss = hasDist
  ? distFiles
      .filter((f) => f.endsWith('.css'))
      .map((f) => readFileSync(resolve(DIST_ASSETS, f), 'utf8'))
      .join('\n')
  : ''
const distJs = hasDist
  ? distFiles
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(resolve(DIST_ASSETS, f), 'utf8'))
      .join('\n')
  : ''

describe('D-1 配置层：Element Plus 不再全量引入', () => {
  it('main.ts 不再 import ElementPlus / 全量 CSS，也不再 app.use(ElementPlus)', () => {
    expect(mainTs).not.toMatch(/from\s+['"]element-plus['"]/)
    expect(mainTs).not.toMatch(/element-plus\/dist\/index\.css/)
    expect(mainTs).not.toMatch(/app\.use\(ElementPlus\)/)
    // 注释里可以解释原因，但代码里不能再出现全量注册
    expect(mainTsRaw).toMatch(/按需/)
  })

  it('main.ts 引入 base.css（CSS 变量默认值 + 基础重置仍在）', () => {
    expect(mainTs).toMatch(/import\s+['"]element-plus\/theme-chalk\/base\.css['"]/)
  })

  it('项目主题覆盖仍在 main.ts 的引入链里（app-theme.css 定义 --el-color-primary）', () => {
    expect(mainTs).toMatch(/import\s+['"]\.\/app-theme\.css['"]/)
    const theme = read('src/app-theme.css')
    expect(theme).toMatch(/--el-color-primary:\s*#1C1915/)
    expect(theme).toMatch(/--el-border-radius|--el-text-color-primary|--el-color-danger/)
  })

  it('vite.config.ts 注册了 unplugin-vue-components + ElementPlusResolver(importStyle: css)', () => {
    expect(viteConfig).toMatch(/from\s+['"]unplugin-vue-components\/vite['"]/)
    expect(viteConfig).toMatch(/from\s+['"]unplugin-vue-components\/resolvers['"]/)
    expect(viteConfig).toMatch(/Components\(\{/)
    expect(viteConfig).toMatch(/ElementPlusResolver\(\{\s*importStyle:\s*'css'\s*\}\)/)
    // 只做 resolver：不自动注册本地组件、不生成 components.d.ts
    expect(viteConfig).toMatch(/dirs:\s*\[\s*\]/)
    expect(viteConfig).toMatch(/dts:\s*false/)
  })

  it('依赖被锁成精确版本（含 unplugin-vue-components）', () => {
    expect(pkg.devDependencies?.['unplugin-vue-components']).toMatch(/^\d+\.\d+\.\d+$/)
    const ep = pkg.dependencies?.['element-plus'] ?? pkg.devDependencies?.['element-plus']
    expect(ep, 'element-plus 仍应是依赖（按需引入只改引入方式，不改来源）').toBeTruthy()
  })
})

describe('D-1 解析层：所有 el-* 标签都能被 ElementPlusResolver 解析', () => {
  it('项目里确实用到了 el-* 组件（清单非空，防止 grep 失效后自欺欺人）', () => {
    expect(elTags.length).toBeGreaterThanOrEqual(10)
  })

  it('每个 el-* 标签都解析到 element-plus 的具名导出', async () => {
    const unresolved: string[] = []
    for (const tag of elTags) {
      const pascal = kebabToPascal(tag)
      const resolved = await resolveComponent(pascal)
      if (!resolved || !resolved.from || !resolved.from.includes('element-plus')) {
        unresolved.push(`${tag} (${pascal})`)
      }
    }
    expect(unresolved, `这些组件没被解析，运行期会渲染成未知标签：${unresolved.join(', ')}`).toEqual([])
  })

  it('解析结果包含组件样式副作用（importStyle: css → style/css）', async () => {
    for (const tag of elTags) {
      const resolved = await resolveComponent(kebabToPascal(tag))
      expect(resolved, `${tag} 未解析`).toBeTruthy()
      const sideEffects = JSON.stringify(resolved?.sideEffects ?? '')
      expect(sideEffects, `${tag} 没有样式副作用`).toMatch(
        /element-plus\/es\/components\/.*\/style\/css/,
      )
    }
  })

  it('抽样：12 个实际用到的组件全在清单里（防止有人删 tag 后清单静默变小）', () => {
    for (const expected of [
      'el-button',
      'el-dialog',
      'el-divider',
      'el-form',
      'el-form-item',
      'el-input',
      'el-input-number',
      'el-option',
      'el-radio',
      'el-radio-group',
      'el-select',
      'el-switch',
    ]) {
      expect(elTags, `清单里缺少 ${expected}`).toContain(expected)
    }
  })
})

describe('D-1 产物层：字节数与样式覆盖（需要先 npx vite build）', () => {
  it.skipIf(!hasDist)('主 chunk 与主 CSS 都瘦下来了（REVIEW-D 目标：JS −81%、CSS −96%）', () => {
    const stats = distFiles
      .filter((f) => /^index-.*\.(js|css)$/.test(f))
      .map((f) => ({ name: f, size: readFileSync(resolve(DIST_ASSETS, f)).length }))
    const mainJs = Math.max(...stats.filter((s) => s.name.endsWith('.js')).map((s) => s.size))
    const mainCss = Math.max(...stats.filter((s) => s.name.endsWith('.css')).map((s) => s.size))

    // 改前基线（同一台机器同一次 vite build 实测）：JS 1,151,770 B / CSS 370,640 B
    // 改后实测：JS 229,392 B（−80.1%）/ CSS 21,309 B（−94.3%）
    expect(mainJs, `主 JS 仍偏大（${mainJs} B），按需引入可能失效`).toBeLessThan(400_000)
    expect(mainCss, `主 CSS 仍偏大（${mainCss} B），全量 index.css 可能被重新引入`).toBeLessThan(60_000)
    // 收益下限：至少削掉 60%（低于这个值说明只做了一半）
    expect(mainJs / 1_151_770).toBeLessThan(0.4)
    expect(mainCss / 370_640).toBeLessThan(0.2)
  })

  it.skipIf(!hasDist)('12 个用到的组件样式都进了某个 CSS chunk', () => {
    const selectorOf: Record<string, RegExp> = {
      'el-button': /\.el-button[\s,{:.]/,
      'el-dialog': /\.el-dialog[\s,{:.]/,
      'el-divider': /\.el-divider[\s,{:.]/,
      'el-form': /\.el-form[\s,{:.]/,
      'el-form-item': /\.el-form-item[\s,{:.]/,
      'el-input': /\.el-input[\s,{:.]/,
      'el-input-number': /\.el-input-number[\s,{:.]/,
      'el-radio': /\.el-radio[\s,{:.]/,
      'el-radio-group': /\.el-radio-group[\s,{:.]/,
      'el-select': /\.el-select[\s,{:.]/,
      'el-switch': /\.el-switch[\s,{:.]/,
      // el-option 自身几乎没有样式，视觉由 select 的下拉项承担
      'el-option(下拉项)': /\.el-select-dropdown__item/,
    }
    for (const [name, re] of Object.entries(selectorOf)) {
      expect(distCss, `缺少 ${name} 的样式`).toMatch(re)
    }
  })

  it.skipIf(!hasDist)('CSS 变量默认值与项目主题色都在产物里（主题不会失效）', () => {
    expect(distCss).toMatch(/--el-border-radius-base/)
    expect(distCss).toMatch(/--el-font-size-base/)
    expect(distCss).toMatch(/--el-color-primary:\s*#1C1915/)
  })

  it.skipIf(!hasDist)('产物里没有未解析组件的痕迹（_resolveComponent("el-")）', () => {
    expect(distJs).not.toMatch(/_resolveComponent\("el-/)
  })
})


