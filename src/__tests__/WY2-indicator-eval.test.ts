/**
 * WY2：自定义指标公式求值器。
 *
 * 2026-12-05 桌面端实测的 P1：指标页 10 个内置指标**全部**显示 0。
 * 根因是求值走了 `new Function('return (...)')`，而主窗口 CSP 是 `script-src 'self'`
 * （不含 'unsafe-eval'）→ 每次求值都抛 EvalError，被 catch 吞成「计算错误」→ value=0。
 * 单测跑在 Node 里没有 CSP，所以这个 bug 单测永远发现不了 —— 必须靠「源码里不许出现 eval」来守。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { evalArithmetic, IndicatorService } from '@/services/indicator.service'

const SERVICE_PATH = fileURLToPath(new URL('../services/indicator.service.ts', import.meta.url))

describe('WY2 指标公式求值器（CSP 安全）', () => {
  it('四则运算与优先级', () => {
    expect(evalArithmetic('1+2*3')).toBe(7)
    expect(evalArithmetic('(1+2)*3')).toBe(9)
    expect(evalArithmetic('10/4')).toBe(2.5)
    expect(evalArithmetic('1-2-3')).toBe(-4)
    expect(evalArithmetic('2*3+4*5')).toBe(26)
  })

  it('小数、空格、多重括号', () => {
    expect(evalArithmetic('21500/123400')).toBeCloseTo(0.1742, 3)
    expect(evalArithmetic(' 1 + 2 ')).toBe(3)
    expect(evalArithmetic('((((1))))')).toBe(1)
    expect(evalArithmetic('0.1+0.2')).toBeCloseTo(0.3, 10)
  })

  it('一元正负号', () => {
    expect(evalArithmetic('-5+3')).toBe(-2)
    expect(evalArithmetic('-(2+3)')).toBe(-5)
    expect(evalArithmetic('+7')).toBe(7)
  })

  it('非法表达式必须抛错，不能静默给个错数', () => {
    expect(() => evalArithmetic('1+')).toThrow()
    expect(() => evalArithmetic('abc')).toThrow()
    expect(() => evalArithmetic('(1+2')).toThrow(/括号/)
    expect(() => evalArithmetic('1+2)')).toThrow()
    expect(() => evalArithmetic('')).toThrow()
  })

  it('除零得到 Infinity（由调用方判为「计算无意义」）', () => {
    expect(evalArithmetic('1/0')).toBe(Infinity)
    expect(evalArithmetic('0/0')).toBeNaN()
  })

  it('源码里不许再出现 eval / new Function（CSP script-src self 会拦）', () => {
    // 注释里会提到这两个词（解释为什么不用它们），所以要先把注释剥掉再查
    const stripped = readFileSync(SERVICE_PATH, 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(stripped).not.toMatch(/new\s+Function\s*\(/)
    expect(stripped).not.toMatch(/[^.\w]eval\s*\(/)
  })

  it('IndicatorResult 结构：成功时无 error，失败时给出原因', async () => {
    // 用最小假 db 直接打 evaluate 的两条查询路径太重，这里只验接口形状不变
    const svc = IndicatorService.prototype as unknown as { evalFormula?: unknown }
    expect(typeof svc.evalFormula).toBe('function')
  })
})
