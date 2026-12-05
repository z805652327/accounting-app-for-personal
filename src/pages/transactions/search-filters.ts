/**
 * WP-F2 — 搜索页 URL 参数（UI-10 的 `transactions/search.vue` 部分）
 *
 * 首页 `index.vue` 用 `goPage('/pages/transactions/search?type=income')` 跳过来，
 * 但搜索页原来完全忽略 `?type=`，筛选条件丢失。这里把「解析 + 组装查询」抽成纯函数，
 * 页面的 `onLoad` 只负责调用，测试可以真跑。
 */

import { normalizeKeyword } from '@/utils/like'

/** 可被 URL 参数筛选的 txType 白名单（与 Transaction.txType 对齐）。 */
export const SEARCHABLE_TX_TYPES = [
  'income', 'expense', 'transfer', 'salary',
  'investment_buy', 'investment_sell', 'valuation_adjust',
  'loan_receive', 'loan_repay', 'prepaid_amortize',
  'asset_purchase', 'asset_dispose', 'credit_card_spend', 'credit_card_repay',
] as const

export type SearchableTxType = (typeof SEARCHABLE_TX_TYPES)[number]

export const TX_TYPE_LABELS: Record<string, string> = {
  income: '收入', expense: '支出', transfer: '转账', salary: '工资',
  investment_buy: '投资买入', investment_sell: '投资卖出', valuation_adjust: '估值调整',
  loan_receive: '借款', loan_repay: '还款', prepaid_amortize: '预付摊提',
  asset_purchase: '购置固定资产', asset_dispose: '资产处置',
  credit_card_spend: '信用卡消费', credit_card_repay: '信用卡还款',
}

/**
 * 解析 `?type=`。非法值（空串、未知类型、注入串）一律返回 null，
 * 由调用方「忽略」而不是报错。
 */
export function parseTxTypeParam(raw: unknown): SearchableTxType | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (!v) return null
  return (SEARCHABLE_TX_TYPES as readonly string[]).includes(v) ? (v as SearchableTxType) : null
}

export function txTypeLabel(t: string | null | undefined): string {
  if (!t) return ''
  return TX_TYPE_LABELS[t] || t
}

export interface SearchFilterState {
  startDate: string
  endDate: string
  subjectId: number
  accountId: number
  /** 关键词（备注 / 标签名）；optional 以兼容既有调用方 */
  keyword?: string
}

export interface SearchQuery {
  startDate?: string
  endDate?: string
  subjectId?: number
  accountId?: number
  txType?: string
  /** 关键词（备注 / 标签名） */
  keyword?: string
}

/** 组装 `txStore.search()` 的参数；`txType` 只写合法值，其余空值不下发。 */
export function buildSearchQuery(f: SearchFilterState, txType?: string | null): SearchQuery {
  const q: SearchQuery = {}
  if (f.startDate) q.startDate = f.startDate
  if (f.endDate) q.endDate = f.endDate
  if (f.subjectId) q.subjectId = f.subjectId
  if (f.accountId) q.accountId = f.accountId
  const t = parseTxTypeParam(txType ?? '')
  if (t) q.txType = t
  // 关键词：去空白 + 截断（空串不下发，仓库侧也就不会拼 `LIKE '%%'`）
  const keyword = normalizeKeyword(f.keyword)
  if (keyword) q.keyword = keyword
  return q
}
