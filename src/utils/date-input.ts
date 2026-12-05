/**
 * 日期输入归一化（搜索页的日期选择器 / 手打输入共用）。
 *
 * 背景（R4 的 D11）：搜索页原来用自由文本输入日期，用户打 `2026-5-1`
 * 会和库里 `2026-05-01` 的字符串比较失败 → 静默 0 结果。
 * 这里把常见写法统一成 10 字符 `YYYY-MM-DD`；不合法一律返回 `''`（调用方据此提示）。
 */

/** 归一化成 `YYYY-MM-DD`；空输入或非法日期返回 `''` */
export function normalizeDateInput(raw: string | number | null | undefined): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''

  // 支持 2026-05-01 / 2026-5-1 / 2026/5/1 / 2026.5.1 / 20260501
  const m = /^(\d{4})[-/.]?(\d{1,2})[-/.]?(\d{1,2})$/.exec(text)
  if (!m) return ''

  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (!(year >= 1900 && year <= 3000)) return ''
  if (!(month >= 1 && month <= 12)) return ''
  if (!(day >= 1 && day <= 31)) return ''

  // 用本地日期组件校验真实日历（2026-02-30 / 2026-04-31 这类直接判非法）
  const dt = new Date(year, month - 1, day)
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) return ''

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** 是否是合法日期输入（空串视为"不限"，也算合法） */
export function isValidDateInput(raw: string | null | undefined): boolean {
  const text = String(raw ?? '').trim()
  return text === '' || normalizeDateInput(text) !== ''
}

/**
 * 校验开始 / 结束日期区间。
 * 返回 `{ ok: true, start, end }` 或 `{ ok: false, message }`（页面据此 toast，不静默 0 结果）。
 */
export function validateDateRange(
  startRaw: string | null | undefined,
  endRaw: string | null | undefined
): { ok: true; start: string; end: string } | { ok: false; message: string } {
  const startText = String(startRaw ?? '').trim()
  const endText = String(endRaw ?? '').trim()

  if (!isValidDateInput(startText)) return { ok: false, message: '开始日期格式无效（应为 YYYY-MM-DD）' }
  if (!isValidDateInput(endText)) return { ok: false, message: '结束日期格式无效（应为 YYYY-MM-DD）' }

  const start = normalizeDateInput(startText)
  const end = normalizeDateInput(endText)
  if (start && end && start > end) {
    return { ok: false, message: '开始日期不能晚于结束日期' }
  }
  return { ok: true, start, end }
}
