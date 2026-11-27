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

  /**
   * 新建摊销计划。
   *
   * 第四轮 P2（设置页永远建不出来）的三个叠加原因，这里一并收口：
   *  a) 页面这条路径没有来源交易：而 `amortization_schedules.transaction_id` 是
   *     NOT NULL + FK(transactions.id)，写 0/NULL 必然失败 → 必须显式选一笔来源交易，
   *     这里做存在性校验并给出可读错误；
   *  b) 页面把 `accounting_subjects.id` 当 `accounts.id` 用（v2 起 `l3_subject_id` 指向
   *     `accounts(id)`）→ 这里按 `accounts` 校验，误传科目 id 会被拦下；
   *  c) 0 期 / 负数 / 期数×每期 ≠ 总额 一律拒绝（以前能静默建出摊不完或摊成负数的计划）。
   */
  async create(data: {
    transactionId?: number | null
    l3SubjectId?: number | null
    totalAmount: number
    periods: number
    amountPerPeriod?: number | null
    startDate: string
  }): Promise<number> {
    const totalAmount = round2(data.totalAmount)
    const periods = Number(data.periods)

    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      throw new Error('摊销总额必须大于 0')
    }
    if (!Number.isInteger(periods) || periods <= 0) {
      throw new Error('摊销期数必须是大于 0 的整数')
    }

    const perPeriod = data.amountPerPeriod === undefined || data.amountPerPeriod === null
      || (data.amountPerPeriod as unknown as string) === ''
      ? round2(totalAmount / periods)
      : round2(Number(data.amountPerPeriod))
    if (!Number.isFinite(perPeriod) || perPeriod <= 0) {
      throw new Error('每期摊销额必须大于 0')
    }
    // 允许除不尽的舍入误差（每期最多 1 分），但不允许"期数×每期"和总额明显对不上
    const drift = Math.abs(round2(perPeriod * periods) - totalAmount)
    if (drift > round2(0.01 * periods) + 0.005) {
      throw new Error(
        `每期 ${perPeriod} × ${periods} 期 = ${round2(perPeriod * periods)}，与摊销总额 ${totalAmount} 不一致`
      )
    }

    const txId = Number(data.transactionId ?? 0)
    if (!Number.isInteger(txId) || txId <= 0) {
      throw new Error('摊销计划必须关联一笔来源交易（例如那笔预付/待摊支出），请先选择交易')
    }
    const tx = await this.db.queryOne<{ id: number; isDeleted: number }>(
      'SELECT id, is_deleted as isDeleted FROM transactions WHERE id = ?', [txId]
    )
    if (!tx) throw new Error(`来源交易 #${txId} 不存在`)
    if (Number(tx.isDeleted) !== 0) throw new Error(`来源交易 #${txId} 已删除，无法挂摊销计划`)

    let l3SubjectId: number | null = null
    if (data.l3SubjectId !== undefined && data.l3SubjectId !== null
      && Number(data.l3SubjectId) !== 0) {
      l3SubjectId = Number(data.l3SubjectId)
      const account = await this.db.queryOne<{ id: number }>(
        'SELECT id FROM accounts WHERE id = ?', [l3SubjectId]
      )
      if (!account) {
        throw new Error(`归集账户 #${l3SubjectId} 不存在：这里要选「账户」，不是「科目」`)
      }
    }

    const startDate = localDateString(data.startDate) || todayStr()
    return this.db.insert(
      `INSERT INTO amortization_schedules
       (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [txId, l3SubjectId, totalAmount, periods, perPeriod, periods, startDate]
    )
  }

  /**
   * DP-05: `dueDate` 必须是 10 字符 `YYYY-MM-DD`（`addMonths` 已保证），
   * 否则落到 `entry_date` 后报表按字符串比较会永久归错月。
   * 审查 A/P2-1: 只返回到期日 <= now 的期次 —— 不再生成未来日期的待办/未来凭证。
   *
   * 审查 C/P1（除不尽）: 每期金额改由 `periodAmount()` 产出 —— 理论月额 + **末期倒挤**，
   * 保证 Σ各期 === 待摊总额，14100 能被摊平到 0。
   * 审查 C/P1（编辑复位）: 已摊期数取「表内剩余期数」与「账本已落账期数」的较大值，
   * 编辑后计划被重建、`remaining_periods` 被复位成全部期数时也不会把同一笔摊两遍。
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

      const start = localDateString(s.startDate)
      if (!start) continue

      const periods = Math.max(1, s.periods)
      const doneCount = await this.effectiveDoneCount(s)
      if (doneCount >= periods) continue

      const elapsed = monthsBetween(start, today)
      if (elapsed <= doneCount) continue

      const label = await this.getScheduleLabel(s)
      for (let i = doneCount; i < elapsed && i < periods; i++) {
        const dueDate = addMonths(start, i + 1)
        if (dueDate > today) break      // P2-1: 未来期次不生成
        const amount = this.periodAmount(s, i + 1)
        if (!(amount > 0)) break        // 已摊满
        items.push({
          id: 0,
          itemType: 'amortization',
          referenceId: s.id,
          description: `摊销：${label}`,
          amount,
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
   *
   * 审查 C/P1: 落账金额以**计划为准**（`periodAmount(nextPeriod)`，末期倒挤），
   * 并再夹一次「14100 该归集账户的剩余余额」，杜绝把待摊费用摊成负数。
   */
  async executePending(item: PendingItem): Promise<void> {
    await this.resolve.preload()
    const schedule = await this.db.queryOne<AmortizationSchedule>(
      `SELECT ${AMORT_COLS} FROM amortization_schedules WHERE id = ?`, [item.referenceId]
    )
    if (!schedule) throw new Error('摊销计划不存在')
    if (!schedule.isActive) throw new Error('摊销计划已终止')

    const periods = Math.max(1, schedule.periods)
    const doneCount = await this.effectiveDoneCount(schedule)
    if (doneCount >= periods) throw new Error('摊销计划已执行完毕')

    const entryDate = localDateString(item.dueDate)
    const l3AccountId = schedule.l3SubjectId ?? null
    const account = l3AccountId ? await this.getAccount(l3AccountId) : null

    // 审查 C/P1：金额由计划推导（末期 = 应摊总额 − 已摊累计），不信任待办里的旧金额
    let amount = this.periodAmount(schedule, doneCount + 1)
    const remainingBalance = await this.prepaidBalance(l3AccountId)
    if (remainingBalance !== null && amount > remainingBalance) {
      amount = round2(Math.max(remainingBalance, 0))
    }
    if (!(amount > 0)) throw new Error('待摊费用已摊满，无需继续摊销')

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

      // 用「已摊期数 + 1」回写剩余期数：即使历史 remaining_periods 被复位过也能自愈
      const remaining = Math.max(periods - (doneCount + 1), 0)
      await this.db.execute(
        `UPDATE amortization_schedules
         SET remaining_periods = ?,
             is_active = CASE WHEN ? <= 0 THEN 0 ELSE is_active END
         WHERE id = ?`,
        [remaining, remaining, schedule.id]
      )
    })
  }

  // ── 内部工具 ────────────────────────────────────────────────

  /**
   * 单期摊销额（与折旧 `buildSchedule()` 同一套口径）：
   * 理论月额 = round2(total / periods)；**末期 = total − 月额×(期数−1)**，
   * 于是 Σ各期 === total，14100 精确归零。
   * @param period 1-based 期次
   */
  private periodAmount(schedule: AmortizationSchedule, period: number): number {
    const periods = Math.max(1, schedule.periods)
    const total = round2(schedule.totalAmount)
    const monthly = round2(total / periods)
    if (period >= periods) return round2(total - monthly * (periods - 1))
    return monthly
  }

  /**
   * 已摊期数 = max(表内口径, 账本口径)，上限 periods。
   *
   * 账本口径（14100 该归集账户的贷方分录期数）用来兜住「编辑预付摊提 → 旧计划被删、
   * 新计划 remaining_periods 复位成全部期数」这条路径：分录还在，进度就不会被抹掉。
   * 偏保守（同账户多计划时可能多算），宁可少摊也不把待摊费用摊成负数。
   */
  private async effectiveDoneCount(schedule: AmortizationSchedule): Promise<number> {
    const periods = Math.max(1, schedule.periods)
    const fromRow = Math.max(0, periods - Number(schedule.remainingPeriods ?? 0))
    const fromLedger = await this.ledgerAmortizedPeriods(schedule)
    return Math.min(periods, Math.max(fromRow, fromLedger))
  }

  /** 账本里已落账的摊销期数（14100 贷方分录，按计划起始日之后、去重日期计） */
  private async ledgerAmortizedPeriods(schedule: AmortizationSchedule): Promise<number> {
    if (!schedule.l3SubjectId) return 0
    const start = localDateString(schedule.startDate)
    if (!start) return 0
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(DISTINCT je.entry_date) as cnt
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       JOIN accounting_subjects s ON s.id = je.subject_id
       WHERE je.l3_subject_id = ? AND je.direction = 'credit'
         AND s.code LIKE '141%' AND je.entry_date >= ?`,
      [schedule.l3SubjectId, start]
    )
    return Number(row?.cnt ?? 0)
  }

  /**
   * 该归集账户上「待摊费用(141xx)」的剩余余额（debit − credit，排除软删除）。
   *
   * 只有存在**借方**（即真的预付过）时才做夹取：合成计划 / 历史数据没有预付借方，
   * 这时返回 null，不参与夹取（否则摊销自身的贷方会被误判成"余额为负"）。
   */
  private async prepaidBalance(accountId: number | null): Promise<number | null> {
    if (!accountId) return null
    const row = await this.db.queryOne<{ debits: number; bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN 1 ELSE 0 END) as debits,
              SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       JOIN accounting_subjects s ON s.id = je.subject_id
       WHERE je.l3_subject_id = ? AND s.code LIKE '141%'`,
      [accountId]
    )
    if (!row || Number(row.debits ?? 0) === 0) return null
    return round2(row.bal ?? 0)
  }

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
