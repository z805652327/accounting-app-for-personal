/**
 * WF3 · UI-10 / UI-11 回归测试
 *
 * UI-10: reports/balance-sheet.vue、reports/subject-balance.vue 不读首页传入的
 *        ?period= 参数 → 永远显示「本月」。
 * UI-11: index/index.vue 的 txStore.loadRecent() 没有 await → 紧接着遍历
 *        recentTxns 时还是空数组，标签永不显示；Math.max(0, closingBalance)
 *        把负收入/红冲吞掉 → 当月收入虚高。
 *
 * 做法：从 SFC 源码里把纯函数 / 聚合表达式抠出来，用 new Function 真跑一遍，
 * 断言的是「文件里真实存在的那段代码」而不是测试里另抄一份。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const repo = (p: string) => readFileSync(`${SRC}/pages/${p}`, 'utf8')

/** 取 `function NAME(...) { ... }` 的花括号内 body（够用：这些函数体里花括号是配平的） */
function extractBody(text: string, name: string): string {
  const decl = text.indexOf(`function ${name}(`)
  expect(decl, `源码里找不到 function ${name}(`).toBeGreaterThan(-1)
  const open = text.indexOf('{', decl)
  expect(open).toBeGreaterThan(-1)
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return text.slice(open + 1, i)
    }
  }
  throw new Error(`function ${name} 的花括号没配平`)
}

function fnFromBody(body: string, ...params: string[]) {
  // eslint-disable-next-line no-new-func
  return new Function(...params, body) as (...args: any[]) => any
}

// ============================================================
// UI-10 · ?period= 参数
// ============================================================
const PERIOD_FILES = ['reports/balance-sheet.vue', 'reports/subject-balance.vue'] as const

describe('UI-10 · 报表页必须应用 URL 上的 ?period=', () => {
  for (const file of PERIOD_FILES) {
    it(`${file}: 注册了 onLoad 并从参数里取 period`, () => {
      const text = repo(file)
      expect(text, '必须从 uni-shim 引入 onLoad').toMatch(/import\s*\{[^}]*\bonLoad\b[^}]*\}\s*from\s*'@\/uni-shim'/)
      expect(text, '没有 onLoad 就无法拿到页面参数').toMatch(/onLoad\(/)
      expect(text, '必须读 opt.period').toMatch(/opt\?\.period|opt\.period/)
      expect(text, 'period 必须经 normalizePeriod 归一到 YYYY-MM').toMatch(/normalizePeriod\(\s*opt\?\.period\s*\)/)
    })

    it(`${file}: normalizePeriod 真实跑通各种 period 写法`, () => {
      const text = repo(file)
      const normalizePeriod = fnFromBody(extractBody(text, 'normalizePeriod'), 'raw')

      expect(normalizePeriod('2026-05')).toBe('2026-05')
      expect(normalizePeriod('2026-5')).toBe('2026-05')
      expect(normalizePeriod('202605')).toBe('2026-05')
      expect(normalizePeriod('2026-05-20')).toBe('2026-05')
      expect(normalizePeriod('2026/5')).toBe('2026-05')
      expect(normalizePeriod(' 2026-11 ')).toBe('2026-11')

      expect(normalizePeriod('')).toBe('')
      expect(normalizePeriod(undefined)).toBe('')
      expect(normalizePeriod(null)).toBe('')
      expect(normalizePeriod('abc')).toBe('')
      expect(normalizePeriod('2026-13')).toBe('')
      expect(normalizePeriod('2026-00')).toBe('')
      expect(normalizePeriod('999-01')).toBe('')
    })

    it(`${file}: 传入期间会落到实际使用的期间变量上`, () => {
      const text = repo(file)
      // balance-sheet 用 initPeriod，subject-balance 用 periodStr
      const assign = text.match(/onLoad\([\s\S]*?\n\}\)/)
      expect(assign, '找不到 onLoad 回调体').not.toBeNull()
      expect(assign![0]).toMatch(/(initPeriod|periodStr)\.value\s*=\s*period|initPeriod\s*=\s*period/)
    })
  }

  it('balance-sheet.vue: 默认期间只在没有传参时兜底，不再是唯一来源', () => {
    const text = repo('reports/balance-sheet.vue')
    expect(text).toMatch(/if \(!initPeriod\) initPeriod = currentPeriod\(\)/)
    // 旧写法（在 onShow 里硬写当月、忽略参数）必须消失
    expect(text).not.toMatch(/initPeriod = `\$\{now\.getFullYear\(\)\}/)
  })

  it('subject-balance.vue: 月份选择器改动也要归一化，避免非法值', () => {
    const text = repo('reports/subject-balance.vue')
    expect(text).toMatch(/normalizePeriod\(e\?\.detail\?\.value\)/)
  })
})

// ============================================================
// UI-11 · 首页 loadRecent await + 负收入
// ============================================================
describe('UI-11 · 首页最近交易与收支汇总', () => {
  const text = repo('index/index.vue')

  it('txStore.loadRecent() 被 await（否则标签永远不显示）', () => {
    expect(text).toMatch(/await\s+txStore\.loadRecent\(\)/)
  })

  it('loadRecent 的 await 在遍历 recentTxns 打标签之前', () => {
    const idxAwait = text.indexOf('await txStore.loadRecent()')
    const idxLoop = text.indexOf('for (const tx of txStore.recentTxns)')
    expect(idxAwait).toBeGreaterThan(-1)
    expect(idxLoop).toBeGreaterThan(-1)
    expect(idxAwait, 'await 必须在打标签的循环之前').toBeLessThan(idxLoop)
  })

  it('打标签逻辑仍在（没有被顺手删掉）', () => {
    expect(text).toMatch(/transaction_tags/)
    expect(text).toMatch(/\(tx as any\)\.tags = /)
  })

  it('不再用 Math.max(0, closingBalance) 吞掉负收入', () => {
    expect(text).not.toMatch(/Math\.max\(\s*0\s*,\s*b\.closingBalance\s*\)/)
    expect(text).not.toMatch(/Math\.max\(\s*0\s*,\s*b\.closingBalance\s*,/)
  })

  it('收入/支出聚合表达式对负数收入是保留符号的', () => {
    const round2 = fnFromBody(extractBody(text, 'round2'), 'n')
    const incomeExpr = text.match(/incomeTotal\.value = round2\(([\s\S]*?\))\)\s*\n/)
    const expenseExpr = text.match(/expenseTotal\.value = round2\(([\s\S]*?\))\)\s*\n/)
    expect(incomeExpr, '找不到收入聚合表达式').not.toBeNull()
    expect(expenseExpr, '找不到支出聚合表达式').not.toBeNull()

    const evalAgg = (chain: string, rows: any[]) =>
      new Function('balances', 'round2', `return round2(${chain})`)(rows, round2)

    const rows = [
      { subjectType: 'income', closingBalance: 1000 },
      { subjectType: 'income', closingBalance: -300 }, // 红冲 / 退回
      { subjectType: 'expense', closingBalance: 200 },
    ]

    const income = evalAgg(incomeExpr![1], rows)
    const expense = evalAgg(expenseExpr![1], rows)

    // 旧实现 Math.max(0, …) 会得到 1000，虚高 300
    expect(income).toBe(700)
    expect(income).not.toBe(1000)
    expect(expense).toBe(200)
  })

  it('round2 收口到分', () => {
    const round2 = fnFromBody(extractBody(text, 'round2'), 'n')
    expect(round2(0.1 + 0.2)).toBe(0.3)
    expect(round2(-0.1 - 0.2)).toBe(-0.3)
    expect(round2(123.456)).toBe(123.46)
    expect(round2(NaN)).toBe(0)
  })
})
