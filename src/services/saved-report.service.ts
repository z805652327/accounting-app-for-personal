import type { IDatabase } from '@/database'
import type { SavedReport } from '@/types'

const RPT_COLS = `id, name, filters, sort_field as sortField,
  display_fields as displayFields, is_pinned as isPinned`

/** 14 种交易类型（与 add-form / import-pipeline 的白名单同源语义） */
export const SAVED_REPORT_TX_TYPES = [
  'income', 'expense', 'transfer', 'salary',
  'investment_buy', 'investment_sell', 'valuation_adjust',
  'loan_receive', 'loan_repay', 'prepaid_amortize',
  'asset_purchase', 'asset_dispose', 'credit_card_spend', 'credit_card_repay',
] as const

/**
 * 自定义报表里能存的筛选条件。
 * `subjects` 存的是**科目编码**（历史字段，UI 选择科目时写的是 code），不是 id。
 */
export interface SavedReportFilters {
  /** 科目编码（历史字段） */
  subjects?: string[]
  /** 科目 id（新字段，优先于 subjects 使用） */
  subjectIds?: number[]
  /** 单个科目 id（兼容旧数据 / 校验用） */
  subjectId?: number
  accountId?: number
  /** 交易类型（`type` 是历史字段名，与 `txType` 等价） */
  type?: string
  txType?: string
  /** 备注关键词 */
  keyword?: string
  /** 相对时间范围（thisMonth / lastMonth / thisYear / lastYear / all） */
  dateRange?: string
  /** 显式日期（优先于 dateRange） */
  startDate?: string
  endDate?: string
}

/**
 * `parseFilters()` 的返回值：**筛选字段本身** + 两个结果字段。
 *
 * 为什么是"混合对象"而不是 `{ ok, filters }`：
 *   · 既有调用方（`coverage-gaps` / `round3-features` 等测试）是 `parseFilters(rpt).subjects`
 *     这种直接取字段的写法，改成嵌套会破坏它们；
 *   · 同时又要能给调用方一个**明确的失败信号**（不能像旧实现那样静默返回一份默认筛选）。
 * 所以字段平铺 + `ok/error` 附加，两边都满足。
 */
export interface ParsedFilters extends SavedReportFilters {
  /** 解析 + 校验是否通过 */
  ok: boolean
  /** ok=false 时给出人能看懂的原因（用于 toast） */
  error?: string
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const ymd = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`

/**
 * 相对区间 → 具体日期（本地时区，不走 UTC）。
 * 认不出来的一律当成"不限日期"，不报错（历史数据里可能存过别的值）。
 */
export function dateRangeToBounds(
  range: string | undefined,
  now: Date = new Date(),
): { startDate?: string; endDate?: string } {
  const y = now.getFullYear()
  const m = now.getMonth() + 1 // 1-based
  switch (String(range ?? '').trim()) {
    case 'thisMonth':
      return { startDate: ymd(y, m, 1), endDate: ymd(y, m, new Date(y, m, 0).getDate()) }
    case 'lastMonth': {
      const ly = m === 1 ? y - 1 : y
      const lm = m === 1 ? 12 : m - 1
      return { startDate: ymd(ly, lm, 1), endDate: ymd(ly, lm, new Date(ly, lm, 0).getDate()) }
    }
    case 'thisYear':
      return { startDate: ymd(y, 1, 1), endDate: ymd(y, 12, 31) }
    case 'lastYear':
      return { startDate: ymd(y - 1, 1, 1), endDate: ymd(y - 1, 12, 31) }
    default:
      return {}
  }
}

export interface BuildSearchUrlResult {
  ok: boolean
  url: string
  /** 因为搜索页只支持单科目等原因没能带过去的条件（用于提示用户） */
  dropped: string[]
  error?: string
}

/**
 * 把解析后的条件拼成搜索页 URL。
 *
 * 参数名是与 wp-d-reports 约定好的固定集合：
 *   `keyword` / `startDate` / `endDate` / `subjectId` / `accountId` / `txType`
 */
export function buildSearchUrl(
  filters: SavedReportFilters,
  ctx: { subjectCodeToId?: Map<string, number>; now?: Date } = {},
): BuildSearchUrlResult {
  const params = new URLSearchParams()
  const dropped: string[] = []

  const keyword = typeof filters.keyword === 'string' ? filters.keyword.trim() : ''
  if (keyword) params.set('keyword', keyword)

  // 日期：显式值优先，其次按 dateRange 换算
  let { startDate, endDate } = filters
  if (!startDate && !endDate) {
    const bounds = dateRangeToBounds(filters.dateRange, ctx.now ?? new Date())
    startDate = bounds.startDate
    endDate = bounds.endDate
  }
  if (startDate) params.set('startDate', startDate)
  if (endDate) params.set('endDate', endDate)

  // 科目：id 优先；只有 code 时用 subjectCodeToId 换成 id
  let subjectId: number | undefined = filters.subjectId
  if (subjectId === undefined && filters.subjectIds?.length) {
    subjectId = filters.subjectIds[0]
    if (filters.subjectIds.length > 1) {
      dropped.push(`另外 ${filters.subjectIds.length - 1} 个科目筛选（搜索页一次只能带一个科目）`)
    }
  }
  if (subjectId === undefined && filters.subjects?.length) {
    const code = filters.subjects[0]
    const resolved = ctx.subjectCodeToId?.get(String(code))
    if (resolved !== undefined) subjectId = resolved
    else dropped.push(`科目编码 ${code}（当前账本里找不到）`)
    if (filters.subjects.length > 1) {
      dropped.push(`另外 ${filters.subjects.length - 1} 个科目筛选（搜索页一次只能带一个科目）`)
    }
  }
  if (subjectId !== undefined) params.set('subjectId', String(subjectId))

  if (filters.accountId !== undefined) params.set('accountId', String(filters.accountId))

  const txType = (filters.txType ?? filters.type ?? '').trim()
  if (txType) params.set('txType', txType)

  const qs = params.toString()
  return { ok: true, url: `/pages/transactions/search${qs ? `?${qs}` : ''}`, dropped }
}

export class SavedReportService {
  constructor(private db: IDatabase) {}

  async findAll(): Promise<SavedReport[]> {
    return this.db.query<SavedReport>(
      `SELECT ${RPT_COLS} FROM saved_reports ORDER BY is_pinned DESC, id`
    )
  }

  async findById(id: number): Promise<SavedReport | null> {
    return this.db.queryOne<SavedReport>(
      `SELECT ${RPT_COLS} FROM saved_reports WHERE id = ?`, [id]
    )
  }

  async create(data: {
    name: string
    filters: Record<string, unknown>
    sortField?: string
    displayFields?: string[]
    isPinned?: boolean
  }): Promise<number> {
    return this.db.insert(
      `INSERT INTO saved_reports (name, filters, sort_field, display_fields, is_pinned)
       VALUES (?, ?, ?, ?, ?)`,
      [data.name,
       JSON.stringify(data.filters),
       data.sortField || 'tx_date DESC',
       JSON.stringify(data.displayFields || ['date','subject','amount','account','note']),
       data.isPinned ? 1 : 0]
    )
  }

  async update(id: number, data: {
    name?: string
    filters?: Record<string, unknown>
    sortField?: string
    displayFields?: string[]
    isPinned?: boolean
  }): Promise<void> {
    const fields: string[] = []
    const params: any[] = []
    if (data.name !== undefined) { fields.push('name = ?'); params.push(data.name) }
    if (data.filters !== undefined) { fields.push('filters = ?'); params.push(JSON.stringify(data.filters)) }
    if (data.sortField !== undefined) { fields.push('sort_field = ?'); params.push(data.sortField) }
    if (data.displayFields !== undefined) { fields.push('display_fields = ?'); params.push(JSON.stringify(data.displayFields)) }
    if (data.isPinned !== undefined) { fields.push('is_pinned = ?'); params.push(data.isPinned ? 1 : 0) }
    if (fields.length === 0) return
    params.push(id)
    await this.db.execute(
      `UPDATE saved_reports SET ${fields.join(', ')} WHERE id = ?`, params
    )
  }

  async togglePin(id: number): Promise<void> {
    const rpt = await this.findById(id)
    if (!rpt) return
    await this.update(id, { isPinned: !rpt.isPinned })
  }

  async delete(id: number): Promise<void> {
    await this.db.execute('DELETE FROM saved_reports WHERE id = ?', [id])
  }

  /**
   * 解析并**校验**筛选条件。
   *
   * 和旧实现的区别：旧版 `catch` 后静默返回一个默认筛选（"本月支出"）——
   * 用户点开一条损坏的报表，看到的是**别的条件**的结果，还以为自己存的就长这样。
   * 现在返回明确的 `ok/error`，由调用方提示并允许删除。
   */
  parseFilters(rpt: SavedReport): ParsedFilters {
    const raw = (rpt as { filters?: unknown })?.filters
    // 空值 = 无筛选（等同于"全部交易"），这是合法状态
    if (raw === null || raw === undefined || raw === '') return { ok: true }
    if (typeof raw !== 'string') return { ok: false, error: '筛选条件不是文本' }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { ok: false, error: '筛选条件不是合法的 JSON（已损坏）' }
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: '筛选条件格式不对（应为对象）' }
    }

    const out: SavedReportFilters = {}

    if (parsed.subjects !== undefined) {
      const v = parsed.subjects
      if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.trim())) {
        return { ok: false, error: '科目编码列表格式不对' }
      }
      out.subjects = (v as string[]).map(s => s.trim())
    }

    if (parsed.subjectIds !== undefined) {
      const v = parsed.subjectIds
      if (!Array.isArray(v) || v.some(x => typeof x !== 'number' || !Number.isFinite(x) || x <= 0)) {
        return { ok: false, error: '科目 id 列表格式不对' }
      }
      out.subjectIds = v as number[]
    }

    if (parsed.subjectId !== undefined) {
      const v = parsed.subjectId
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        return { ok: false, error: '科目 id 格式不对（应为正整数）' }
      }
      out.subjectId = v
    }

    if (parsed.accountId !== undefined) {
      const v = parsed.accountId
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        return { ok: false, error: '账户 id 格式不对（应为正整数）' }
      }
      out.accountId = v
    }

    for (const key of ['type', 'txType'] as const) {
      const v = parsed[key]
      if (v === undefined) continue
      if (typeof v !== 'string') return { ok: false, error: `${key} 应为文本` }
      const trimmed = v.trim()
      if (trimmed && !(SAVED_REPORT_TX_TYPES as readonly string[]).includes(trimmed)) {
        return { ok: false, error: `交易类型「${trimmed}」不认识` }
      }
      out[key] = trimmed
    }

    if (parsed.dateRange !== undefined) {
      if (typeof parsed.dateRange !== 'string') {
        return { ok: false, error: 'dateRange 应为文本' }
      }
      out.dateRange = parsed.dateRange.trim()
    }

    for (const key of ['startDate', 'endDate'] as const) {
      const v = parsed[key]
      if (v === undefined || v === '') continue
      if (typeof v !== 'string' || !DATE_RE.test(v.trim())) {
        return { ok: false, error: `${key} 必须是 YYYY-MM-DD` }
      }
      out[key] = v.trim()
    }

    if (parsed.keyword !== undefined) {
      if (typeof parsed.keyword !== 'string') {
        return { ok: false, error: 'keyword 应为文本' }
      }
      out.keyword = parsed.keyword.trim()
    }

    return { ok: true, ...out }
  }

  parseDisplayFields(rpt: SavedReport): string[] {
    try {
      const parsed = JSON.parse(rpt.displayFields)
      if (Array.isArray(parsed) && parsed.every(x => typeof x === 'string')) return parsed
      return ['date', 'subject', 'amount', 'account', 'note']
    } catch {
      return ['date', 'subject', 'amount', 'account', 'note']
    }
  }
}

