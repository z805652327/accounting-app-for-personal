import type { IDatabase } from '@/database'
import type { AmortizationSchedule, PendingItem } from '@/types'
import { SubjectResolver } from './subject-resolver'
import { todayStr, monthsBetween, addMonths, localDateString } from '@/utils/format'

const AMORT_COLS = `id, transaction_id as transactionId, l3_subject_id as l3SubjectId,
  total_amount as totalAmount, periods, amount_per_period as amountPerPeriod,
  remaining_periods as remainingPeriods, start_date as startDate,
  is_active as isActive, created_at as createdAt`

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/**
 * 待摊费用摊销。
 *
 * 责任边界：`amortization_schedules` 的写入归 WP-C（journal-entry-builder，`persistSideEffects`），
 * 本服务只读该表并生成 / 执行摊销分录。
 *
 * §1 语义（v2）：`l3_subject_id` 是 **accounts.id**（资产/预付账户），不是科目 id ——
 * DP-06 的根因就是拿它去查 `accounting_subjects`，永远查不到。
 */
export class AmortizationService {
  private resolve: SubjectResolver
  private txDepth = 0

  constructor(private db: IDatabase) {
    this.resolve = new SubjectResolver(db)
  }

  /**
   * 活跃摊销计划。
   * 审查 C 的 P1：`amortization_schedules.transaction_id` 自 v2 起是真实交易 id，
   * 所以必须排除「产生该计划的预付摊提交易已被软删」的计划 —— 否则预付款已经从账上消失，
   * 却还在每月继续摊销，把 14100 待摊费用打成负数。
   * 历史计划（transaction_id 为 0/NULL，v2 之前的坏数据）按"有效"处理，避免误伤。
   */
  async findAll(): Promise<AmortizationSchedule[]> {
    return this.db.query<AmortizationSchedule>(
      `SELECT ${AMORT_COLS} FROM amortization_schedules s
       WHERE s.is_active = 1
         AND (
           s.transaction_id IS NULL
           OR s.transaction_id = 0
           OR s.transaction_id IN (SELECT id FROM transactions WHERE is_deleted = 0)
         )
       ORDER BY s.start_date`
    )
  }

  async create(data: {
    transactionId: number
    l3SubjectId: number
    totalAmount: number
    periods: number
    amountPerPeriod: number
    startDate: string
  }): Promise<number> {
    const startDate = localDateString(data.startDate) || todayStr()
    return this.db.insert(
      `INSERT INTO amortization_schedules
       (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [data.transactionId, data.l3SubjectId, round2(data.totalAmount),
       data.periods, round2(data.amountPerPeriod), data.periods, startDate]
    )
  }

  /**
   * DP-05: `dueDate` 必须是 10 字符 `YYYY-MM-DD`（`addMonths` 已保证），
   * 否则落到 `entry_date` 后报表按字符串比较会永久归错月。
   * 审查 A/P2-1: 只返回到期日 <= now 的期次 —— 不再生成未来日期的待办/未来凭证。
   *
   * @param now 可注入"今天"，默认本地当天（测试用）
   */
  async generatePendingItems(now: string = todayStr()): Promise<PendingItem[]> {
    await this.resolve.preload()
    const schedules = await this.findAll()
    const today = localDateString(now)
    const items: PendingItem[] = []

    for (const s of schedules) {
      if (!s.isActive) continue
      if (!(s.remainingPeriods > 0)) continue
      if (!(round2(s.amountPerPeriod) > 0)) continue

      const start = localDateString(s.startDate)
      if (!start) continue

      const elapsed = monthsBetween(start, today)
      const doneCount = Math.max(0, s.periods - s.remainingPeriods)
      if (elapsed <= doneCount) continue

      const label = await this.getScheduleLabel(s)
      for (let i = doneCount; i < elapsed && i < s.periods; i++) {
        const dueDate = addMonths(start, i + 1)
        if (dueDate > today) break      // P2-1: 未来期次不生成
        items.push({
          id: 0,
          itemType: 'amortization',
          referenceId: s.id,
          description: `摊销：${label}`,
          amount: round2(s.amountPerPeriod),
          dueDate,                      // 10 字符
          isDone: false,
          createdAt: today,
        })
      }
    }
    return items
  }

  /**
   * DP-06: 摊销费用科目优先 50702（费用摊销），
   * 归集账户从 `accounts.subject_id` 取（`l3_subject_id` 是账户 id，不是科目 id）。
   * DP-05: 日期统一 10 字符。
   */
  async executePending(item: PendingItem): Promise<void> {
    await this.resolve.preload()
    const schedule = await this.db.queryOne<AmortizationSchedule>(
      `SELECT ${AMORT_COLS} FROM amortization_schedules WHERE id = ?`, [item.referenceId]
    )
    if (!schedule) throw new Error('摊销计划不存在')
    if (!schedule.isActive) throw new Error('摊销计划已终止')
    if (!(schedule.remainingPeriods > 0)) throw new Error('摊销计划已执行完毕')

    const amount = round2(item.amount)
    if (!(amount > 0)) throw new Error('摊销金额必须大于 0')

    const entryDate = localDateString(item.dueDate)
    const l3AccountId = schedule.l3SubjectId ?? null
    const account = l3AccountId ? await this.getAccount(l3AccountId) : null

    // DP-06: 摊销费用科目优先 50702；不存在时回落到 50101（不拿账户 id 当科目 id）
    const expenseSubjectId = (await this.resolve.optional(50702)) ?? (await this.resolve.id(50101))
    const prepaidSubjectId = await this.resolve.id(14100)

    await this.withTransaction(async () => {
      const txId = await this.db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note)
         VALUES ('expense', ?, ?, ?, ?, ?, ?)`,
        [entryDate, amount, expenseSubjectId, l3AccountId,
         account ? l3AccountId : null, item.description || '待摊费用摊销']
      )

      // Dr: 摊销费用(50702)
      await this.db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
         VALUES (?, NULL, ?, ?, 'debit', ?, ?)`,
        [txId, expenseSubjectId, l3AccountId, amount, entryDate]
      )
      // Cr: 待摊费用(14100)
      await this.db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
         VALUES (?, NULL, ?, ?, 'credit', ?, ?)`,
        [txId, prepaidSubjectId, l3AccountId, amount, entryDate]
      )

      await this.db.execute(
        `UPDATE amortization_schedules
         SET remaining_periods = MAX(remaining_periods - 1, 0),
             is_active = CASE WHEN remaining_periods - 1 <= 0 THEN 0 ELSE is_active END
         WHERE id = ?`,
        [schedule.id]
      )
    })
  }

  // ── 内部工具 ────────────────────────────────────────────────

  private async getAccount(accountId: number): Promise<{ subjectId: number; name: string } | null> {
    return this.db.queryOne<{ subjectId: number; name: string }>(
      'SELECT subject_id as subjectId, name FROM accounts WHERE id = ?', [accountId]
    )
  }

  /** l3 是账户 id（v2 语义）：优先用账户名，查不到再回落科目名，最后用 id */
  private async getScheduleLabel(schedule: AmortizationSchedule): Promise<string> {
    if (schedule.l3SubjectId) {
      const account = await this.getAccount(schedule.l3SubjectId)
      if (account?.name) return account.name
    }
    return `计划#${schedule.id}`
  }

  private async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const alreadyInTx =
      this.txDepth > 0 ||
      (this.db as unknown as { inTransaction?: boolean }).inTransaction === true
    if (alreadyInTx) return fn()

    this.txDepth++
    try {
      return await this.db.transaction(fn)
    } finally {
      this.txDepth--
    }
  }
}
