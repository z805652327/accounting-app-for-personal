/**
 * WY1：CI 测试门禁判定逻辑（build/check-test-report.mjs）的单元测试。
 *
 * 背景：2026-11-30 起 master 的 APK 构建连续 3 次挂在"测试门禁"这一步，
 * 原因不是测试失败，而是门禁用正则去 grep vitest 的人读汇总行，
 * 而 CI 里 `CI=true` 会让那行带上 ANSI 颜色 → 匹配不到 → 判定 NA → exit 1。
 *
 * 所以这里把判定逻辑当纯函数测：报告正常 / 有用例失败 / skip 超预算 / 报告空 /
 * 报告缺失，五种输入必须给出确定的退出码。
 */
import { describe, it, expect } from 'vitest'

// @ts-ignore build/*.mjs 没有类型声明，这里按 any 用
import { evaluateReport, evaluateFile } from '../../build/check-test-report.mjs'

type Result = { ok: boolean; code: number; summary: string; errors: string[] }
const evaluate = evaluateReport as (report: unknown, budget?: number) => Result
const evaluateFromFile = evaluateFile as (path: string, budget?: number) => Result

const report = (over: Record<string, unknown> = {}) => ({
  success: true,
  numTotalTests: 1303,
  numPassedTests: 1302,
  numFailedTests: 0,
  numPendingTests: 1,
  numTodoTests: 0,
  testResults: [],
  ...over,
})

describe('WY1 CI 测试门禁判定', () => {
  it('全绿 + skip 在预算内 → 0', () => {
    const r = evaluate(report(), 1)
    expect(r.ok).toBe(true)
    expect(r.code).toBe(0)
    expect(r.summary).toContain('skipped=1')
  })

  it('skip 就是 baseline 那 1 条，budget=0 时必须红', () => {
    const r = evaluate(report(), 0)
    expect(r.ok).toBe(false)
    expect(r.code).toBe(1)
    expect(r.errors.join('\n')).toContain('超过预算 0')
  })

  it('.skip 记在 numPendingTests、.todo 记在 numTodoTests，两者都算 skip', () => {
    expect(evaluate(report({ numPendingTests: 1, numTodoTests: 0 }), 1).code).toBe(0)
    expect(evaluate(report({ numPendingTests: 0, numTodoTests: 2 }), 1).code).toBe(1)
    expect(evaluate(report({ numPendingTests: 1, numTodoTests: 2 }), 3).code).toBe(0)
  })

  it('有用例失败 → 1，并点名失败用例', () => {
    const r = evaluate(report({
      success: false,
      numPassedTests: 1301,
      numFailedTests: 1,
      testResults: [{
        name: 'src/__tests__/x.test.ts',
        assertionResults: [{ status: 'failed', fullName: '某个用例 详细名' }],
      }],
    }), 1)
    expect(r.code).toBe(1)
    expect(r.errors.join('\n')).toContain('某个用例 详细名')
  })

  it('success=false 但 failed 计数为 0（worker 崩了）也要红', () => {
    expect(evaluate(report({ success: false }), 1).code).toBe(1)
  })

  it('一条用例都没有（收集失败）不能当绿', () => {
    const r = evaluate(report({ numTotalTests: 0, numPassedTests: 0, numPendingTests: 0 }), 1)
    expect(r.code).toBe(1)
    expect(r.errors.join('\n')).toContain('一条用例都没有')
  })

  it('报告缺失 → 2（fail-closed，且与"用例失败"区分开）', () => {
    const r = evaluateFromFile('does-not-exist-vitest-report.json', 1)
    expect(r.code).toBe(2)
    expect(r.errors[0]).toContain('找不到测试报告')
  })

  it('判定不依赖人读汇总行的排版/颜色（这是原故障点）', () => {
    // 只要 JSON 字段对，即便 log 里那行被 ANSI 撕碎也照样能过
    const r = evaluate(report(), 1)
    expect(r.ok).toBe(true)
    expect(r.summary).toBe('Tests: total=1303 passed=1302 failed=0 skipped=1（预算 1）')
  })
})
