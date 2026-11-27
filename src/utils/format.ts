/**
 * Formatting / date helpers.
 *
 * Rules enforced here (see docs/BUGS.md RG-07/RG-08/RG-09):
 * - Every date that leaves this module is a full `YYYY-MM-DD` string (10 chars).
 * - Pure date strings never go through `new Date(string)` — that parses as UTC
 *   midnight and shifts the day for negative-offset time zones.
 */

/** Currency formatter that keeps the sign (RG-07: no Math.abs) and no grouping. */
const moneyFormatter = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

/** Format an amount as `¥1,234.00`-style CNY, preserving negatives (`-¥50.00`). */
export function formatMoney(n: number): string {
  const v = Number.isFinite(n) ? n : 0
  // Collapse -0.004 → 0 so we never render "-¥0.00"
  const rounded = Math.round(v * 100) / 100
  return moneyFormatter.format(rounded === 0 ? 0 : rounded)
}

/** `YYYY-MM-DD` from a Date (local fields) or from any date-ish string. */
export function localDateString(d: Date | string): string {
  if (typeof d === 'string') {
    const m = /^\s*(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/.exec(d)
    if (m) {
      const year = m[1]
      const month = m[2].padStart(2, '0')
      const day = (m[3] ?? '1').padStart(2, '0')
      return `${year}-${month}-${day}`
    }
    const parsed = new Date(d)
    if (Number.isNaN(parsed.getTime())) return ''
    return localDateString(parsed)
  }
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  return `${y}-${mo}-${da}`
}

/** `YYYY-MM-DD` — local-time safe for both Date and string input. */
export function formatDate(d: string | Date): string {
  return localDateString(d)
}

/** Add `n` days to a `YYYY-MM-DD` string (local calendar arithmetic, no UTC). */
export function addDays(date: string, n: number): string {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})/.exec(date)
  if (!m) throw new Error(`addDays: invalid date string "${date}"`)
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)
  return localDateString(dt)
}

export function getPeriodStart(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}-01`
}

export function getPeriodEnd(year: number, month: number): string {
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 }
  return `${next.y}-${String(next.m).padStart(2, '0')}-01`
}

export function todayStr(): string {
  return localDateString(new Date())
}

/** Months between two date strings (YYYY-MM or YYYY-MM-DD) */
export function monthsBetween(start: string, end: string): number {
  const [sy, sm] = start.split('-').map(Number)
  const [ey, em] = end.split('-').map(Number)
  return (ey - sy) * 12 + (em - sm)
}

/**
 * Add months to a date string and return a full date (RG-09).
 * Always lands on the **last day of the target month**, so the result is safe to
 * use as an `entry_date` / `due_date` (10 chars, `YYYY-MM-DD`).
 *
 *   addMonths('2026-01', 1)     → '2026-02-28'
 *   addMonths('2026-01-15', 1)  → '2026-02-28'
 *   addMonths('2024-01', 1)     → '2024-02-29'
 *   addMonths('2026-01', -1)    → '2025-12-31'
 */
export function addMonths(date: string, months: number): string {
  const m = /^\s*(\d{4})-(\d{1,2})/.exec(date)
  if (!m) throw new Error(`addMonths: invalid date string "${date}"`)
  const baseMonthIndex = Number(m[1]) * 12 + (Number(m[2]) - 1) + months
  const year = Math.floor(baseMonthIndex / 12)
  const monthIndex = ((baseMonthIndex % 12) + 12) % 12
  // Day 0 of next month = last day of the target month (local Date, no UTC parse)
  const lastDay = new Date(year, monthIndex + 1, 0).getDate()
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
}
