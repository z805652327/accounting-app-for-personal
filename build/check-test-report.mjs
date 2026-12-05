#!/usr/bin/env node
/**
 * CI 测试门禁的判定真源。
 *
 * 为什么存在：旧实现从 `vitest.log` 里用正则抓人类可读的 `Tests  1302 passed | 1 skipped`
 * 汇总行。GitHub Actions 里 `CI=true`，vitest 的终端着色会被打开，那一行实际是
 * `\x1b[2m      \x1b[22m\x1b[1m\x1b[32mTests\x1b[39m\x1b[22m ...`，
 * 正则 `^\s*Tests` 匹配不到 → 判定 "NA" → 门禁恒红。
 * （2026-11-30 起连续 3 次 master 构建都是这样失败的：测试其实全绿，却一个 APK 都没产出。）
 *
 * 换成 vitest 自己的 JSON reporter：字段是机器契约，不带颜色、不随排版变化。
 *
 * 用法：node build/check-test-report.mjs [报告路径] [skip 预算]
 * 退出码：0 通过 / 1 判定失败（有用例失败或 skip 超预算）/ 2 报告缺失或不是合法 JSON
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * 纯函数：给一份 vitest JSON 报告，判定能不能过。
 * @param {any} report
 * @param {number} budget 允许的 skip 条数
 * @returns {{ ok: boolean; code: number; summary: string; errors: string[] }}
 */
export function evaluateReport(report, budget = 1) {
  const errors = []
  const total = Number(report?.numTotalTests ?? 0)
  const passed = Number(report?.numPassedTests ?? 0)
  const failed = Number(report?.numFailedTests ?? 0)
  // JSON reporter 没有单独的 numSkippedTests：`.skip` 记在 pending，`.todo` 记在 todo
  const skipped = Number(report?.numPendingTests ?? 0) + Number(report?.numTodoTests ?? 0)
  const summary = `Tests: total=${total} passed=${passed} failed=${failed} skipped=${skipped}（预算 ${budget}）`

  if (failed > 0 || report?.success === false) {
    const names = []
    for (const file of report?.testResults ?? []) {
      for (const a of file?.assertionResults ?? []) {
        if (a?.status === 'failed') names.push(`${file.name} :: ${a.fullName}`)
      }
    }
    for (const n of names.slice(0, 10)) errors.push(`失败用例：${n}`)
    if (names.length > 10) errors.push(`……另有 ${names.length - 10} 条失败用例`)
    errors.push(`测试未全绿：failed=${failed}`)
    return { ok: false, code: 1, summary, errors }
  }

  if (total === 0) {
    errors.push('报告里一条用例都没有（收集失败？），不能当绿')
    return { ok: false, code: 1, summary, errors }
  }

  if (skipped > budget) {
    errors.push(`skip 数量 ${skipped} 超过预算 ${budget}（基线是 WG2-db-concurrency 的 electron e2e 那 1 条）`)
    return { ok: false, code: 1, summary, errors }
  }

  return { ok: true, code: 0, summary, errors }
}

/** 读文件 + 判定；报告缺失/损坏一律 fail-closed（exit 2，与"用例失败"区分开） */
export function evaluateFile(reportPath, budget = 1) {
  if (!fs.existsSync(reportPath)) {
    return { ok: false, code: 2, summary: '', errors: [`找不到测试报告 ${reportPath} —— vitest 可能根本没跑起来（看 vitest.log）`] }
  }
  let report
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'))
  } catch (e) {
    return { ok: false, code: 2, summary: '', errors: [`测试报告不是合法 JSON：${e.message}`] }
  }
  return evaluateReport(report, budget)
}

// ---- CLI ----
// 只在自己被 `node build/check-test-report.mjs` 直接执行时才跑判定；
// 被 vitest import 进来测纯函数时不留任何副作用。
const invokedDirectly = (() => {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  const reportPath = process.argv[2] || 'vitest-report.json'
  const budget = Number(process.argv[3] ?? 1)
  const result = evaluateFile(reportPath, budget)
  if (result.summary) console.log(result.summary)
  for (const e of result.errors) console.error(`::error::${e}`)
  if (result.ok) console.log('OK: 测试全绿，skip 在预算内')
  process.exit(result.code)
}
