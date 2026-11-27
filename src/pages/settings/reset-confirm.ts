/**
 * WP-F2 — 「恢复出厂设置」的终极确认词（UI-02 同族的确认形同虚设问题）
 *
 * 原来第三次确认没传 `editable`，`showModal` 不显示输入框，也不校验输入内容，
 * 点一下「确认清空」就直接清库。这里把确认词与判定抽成纯函数，页面只负责弹窗。
 */

export const RESET_CONFIRM_WORD = '确认清空'

/** 只有一字不差（允许首尾空白）才算确认；其余一律中止。 */
export function isResetConfirmed(input: unknown): boolean {
  if (typeof input !== 'string') return false
  return input.trim() === RESET_CONFIRM_WORD
}
