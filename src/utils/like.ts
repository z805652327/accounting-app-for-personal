/**
 * 关键词（备注 / 标签名）搜索的输入处理与 LIKE 转义。
 *
 * 为什么必须转义：SQLite 的 `LIKE` 把 `%`（任意串）和 `_`（任意单字符）当通配符，
 * 用户搜「50%」或「a_b」时不转义就会变成"匹配一切"，既搜错又扫全表。
 * SQL 侧统一写成 `LIKE ? ESCAPE '\'`，配合同一套转义。
 */

/** 关键词长度上限：超过就截断，防止超长输入拼出巨大的 LIKE 模式 */
export const MAX_KEYWORD_LENGTH = 100

/**
 * 转义 LIKE 模式里的元字符：`\` `%` `_`（`\` 必须第一个处理，否则会二次转义）。
 * 例：`escapeLike('50%') === '50\\%'`、`escapeLike('a_b') === 'a\\_b'`。
 */
export function escapeLike(input: string): string {
  return String(input ?? '').replace(/[\\%_]/g, ch => `\\${ch}`)
}

/**
 * 规范化关键词：去首尾空白；空串 → `''`（调用方据此**不加** LIKE 条件，
 * 避免 `LIKE '%%'` 全表扫描）；超长截断到 {@link MAX_KEYWORD_LENGTH}。
 */
export function normalizeKeyword(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  return text.slice(0, MAX_KEYWORD_LENGTH)
}

/** 生成 LIKE 模式：`%关键词%`（已转义）。空关键词返回 `''`，调用方不要把它塞进 SQL。 */
export function likePattern(raw: string | null | undefined): string {
  const keyword = normalizeKeyword(raw)
  return keyword ? `%${escapeLike(keyword)}%` : ''
}
