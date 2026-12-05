import type { IDatabase } from '@/database'
import type { AmortizationSchedule, PendingItem } from '@/types'
import { SubjectResolver } from './subject-resolver'
import { todayStr, monthsBetween, addMonths, localDateString } from '@/utils/format'

const AMORT_COLS = `id, transaction_id as transactionId, l3_subject_id as l3SubjectId,
  total_amount as totalAmount, periods, amount_per_period as amountPerPeriod,
  remaining_periods as remainingPeriods, start_date as startDate,
  is_active as isActive, voided_periods as voidedPeriods, created_at as createdAt`

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/** 带 voided_periods 的计划行（`AmortizationSchedule` 类型在 types/ 里还没这一列，这里本地扩展） */
export type AmortizationScheduleRow = AmortizationSchedule & { voidedPeriods?: string | null }

/** 「作废本期」列表的一项（设置页用） */
export interface AmortizationPeriodState {
  period: number
  dueDate: string
  key: string
  amount: number
  status: 'voided' | 'posted' | 'pending' | 'future' | 'unposted'
  transactionId: number | null
}

/** 与折旧侧同一口径：`'["2026-11"]'` ⇄ `['2026-11']`；坏数据当空数组 */
export function parseVoidedPeriods(raw: string | null | undefined): string[] {
  const text = String(raw ?? '').trim()
  if (!text) return []
  try {
    const arr = JSON.parse(text)
    if (!Array.isArray(arr)) return []
    return arr.map(v => String(v).trim()).filter(v => /^\d{4}-\d{2}$/.test(v))
  } catch {
    return []
  }
}

export function serializeVoidedPeriods(list: string[]): string {
  const uniq = Array.from(new Set(list.filter(v => /^\d{4}-\d{2}$/.test(v)))).sort()
  return uniq.length > 0 ? JSON.stringify(uniq) : ''
}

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

      // v5：按「期次」而不是「已摊计数」判断，作废/跳期之后也不会把已摊的那一期重新生成出来
      const voided = new Set(parseVoidedPeriods((s as AmortizationScheduleRow).voidedPeriods))
      const posted = await this.postedPeriods(s)
      const fromRow = Math.max(0, periods - Number(s.remainingPeriods ?? 0))
      const label = await this.getScheduleLabel(s)

      for (let period = 1; period <= periods && period <= elapsed; period++) {
        const dueDate = addMonths(start, period)
        if (dueDate > today) break      // P2-1: 未来期次不生成
        if (voided.has(dueDate.slice(0, 7))) continue   // v5: 已作废期间永久跳过
        if (posted.has(period) || period <= fromRow) continue

        const amount = this.periodAmount(s, period)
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

  /** 账本里已经落过账的期次号（14100 贷方分录的日期 → 期次） */
  private async postedPeriods(schedule: AmortizationSchedule): Promise<Set<number>> {
    const out = new Set<number>()
    if (!schedule.l3SubjectId) return out
    const start = localDateString(schedule.startDate)
    if (!start) return out
    const rows = await this.db.query<{ entryDate: string }>(
      `SELECT DISTINCT je.entry_date as entryDate
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
         JOIN accounting_subjects s ON s.id = je.subject_id
        WHERE je.l3_subject_id = ? AND je.direction = 'credit'
          AND s.code LIKE '141%' AND je.entry_date >= ?
          AND COALESCE(t.source, 'manual') <> 'amortization_void'`,
      [schedule.l3SubjectId, start]
    )
    for (const r of rows) {
      const period = monthsBetween(start, localDateString(r.entryDate))
      if (period >= 1) out.add(period)
    }
    return out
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

    const periodKey = entryDate.slice(0, 7)
    if (parseVoidedPeriods((schedule as AmortizationScheduleRow).voidedPeriods).includes(periodKey)) {
      throw new Error(`该期（${periodKey}）已作废，不能再摊销`)
    }
    const startForPeriod = localDateString(schedule.startDate)
    const periodNo = startForPeriod ? monthsBetween(startForPeriod, entryDate) : 0

    // 审查 C/P1：金额由计划推导（末期 = 应摊总额 − 已摊累计），不信任待办里的旧金额。
    // v5：期次优先由到期日反推（作废/跳期后 doneCount+1 不再等于真实期次）。
    let amount = periodNo >= 1 && periodNo <= periods
      ? this.periodAmount(schedule, periodNo)
      : this.periodAmount(schedule, doneCount + 1)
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
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note, source)
         VALUES ('expense', ?, ?, ?, ?, ?, ?, 'amortization')`,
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

  // ── v5「作废本期」 ─────────────────────────────────────────

  /** 列出该计划每一期的状态（供设置页的「作废本期」列表使用） */
  async listPeriods(scheduleId: number, now: string = todayStr()): Promise<AmortizationPeriodState[]> {
    const schedule = await this.db.queryOne<AmortizationSchedule>(
      `SELECT ${AMORT_COLS} FROM amortization_schedules WHERE id = ?`, [scheduleId]
    )
    if (!schedule) throw new Error('摊销计划不存在')
    const today = localDateString(now)
    const start = localDateString(schedule.startDate)
    const periods = Math.max(1, schedule.periods)
    const voided = new Set(parseVoidedPeriods((schedule as AmortizationScheduleRow).voidedPeriods))
    const posted = await this.postedPeriods(schedule)
    const postedTx = new Map<number, number>()
    if (schedule.l3SubjectId) {
      const rows = await this.db.query<{ entryDate: string; txId: number }>(
        `SELECT je.entry_date as entryDate, t.id as txId
           FROM journal_entries je
           JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
           JOIN accounting_subjects s ON s.id = je.subject_id
          WHERE je.l3_subject_id = ? AND je.direction = 'credit'
            AND s.code LIKE '141%' AND je.entry_date >= ?
            AND COALESCE(t.source, 'manual') <> 'amortization_void'`,
        [schedule.l3SubjectId, start]
      )
      for (const r of rows) {
        const p = monthsBetween(start, localDateString(r.entryDate))
        if (p >= 1) postedTx.set(p, Number(r.txId))
      }
    }
    const pendingRows = await this.db.query<{ dueDate: string }>(
      `SELECT due_date as dueDate FROM pending_items
        WHERE item_type = 'amortization' AND reference_id = ? AND is_done = 0`,
      [schedule.id]
    )
    const pending = new Set(pendingRows.map(r => localDateString(r.dueDate)))

    const out: AmortizationPeriodState[] = []
    for (let period = 1; period <= periods; period++) {
      const dueDate = addMonths(start, period)
      const key = dueDate.slice(0, 7)
      let status: AmortizationPeriodState['status']
      if (voided.has(key)) status = 'voided'
      else if (posted.has(period)) status = 'posted'
      else if (pending.has(dueDate)) status = 'pending'
      else if (dueDate > today) status = 'future'
      else status = 'unposted'
      out.push({
        period, dueDate, key,
        amount: this.periodAmount(schedule, period),
        status,
        transactionId: postedTx.get(period) ?? null,
      })
    }
    return out
  }

  /**
   * 作废某一期（`YYYY-MM`）：冲回该期摊销 + 该期永久跳过。
   * 与折旧侧完全同构：反向凭证 `source='amortization_void'`、方向对调、日期沿用该期到期日；
   * 同一期第二次作废抛「已作废」且不写任何东西。
   */
  async voidPeriod(
    scheduleId: number,
    periodKey: string,
  ): Promise<{ reversedEntries: number; amount: number }> {
    if (!/^\d{4}-\d{2}$/.test(periodKey)) throw new Error(`期间格式应为 YYYY-MM：${periodKey}`)
    const schedule = await this.db.queryOne<AmortizationSchedule>(
      `SELECT ${AMORT_COLS} FROM amortization_schedules WHERE id = ?`, [scheduleId]
    )
    if (!schedule) throw new Error('摊销计划不存在')

    const start = localDateString(schedule.startDate)
    const periods = Math.max(1, schedule.periods)
    const period = monthsBetween(start, `${periodKey}-01`)
    if (!(period >= 1 && period <= periods)) {
      throw new Error(`期间 ${periodKey} 不在该摊销计划范围内（共 ${periods} 期）`)
    }
    // 期次 ↔ 期间键必须对得上（'2026-13' 会被 monthsBetween 归一化成第 12 期）
    const dueDate = addMonths(start, period)
    if (dueDate.slice(0, 7) !== periodKey) {
      throw new Error(`期间 ${periodKey} 不在该摊销计划范围内（共 ${periods} 期）`)
    }

    const voided = parseVoidedPeriods((schedule as AmortizationScheduleRow).voidedPeriods)
    if (voided.includes(periodKey)) {
      throw new Error(`该期（${periodKey}）已作废，不能重复作废`)
    }

    const l3 = schedule.l3SubjectId ?? null
    const label = await this.getScheduleLabel(schedule)
    let reversedEntries = 0
    let amount = 0

    await this.withTransaction(async () => {
      if (l3) {
        const voucher = await this.db.queryOne<{
          id: number; txType: string; amount: number; subjectId: number; accountId: number | null
        }>(
          `SELECT t.id as id, t.tx_type as txType, t.amount as amount,
                  t.subject_id as subjectId, t.account_id as accountId
             FROM transactions t
             JOIN journal_entries je ON je.transaction_id = t.id
             JOIN accounting_subjects s ON s.id = je.subject_id
            WHERE t.is_deleted = 0 AND je.entry_date = ? AND je.l3_subject_id = ?
              AND je.direction = 'credit' AND s.code LIKE '141%'
              AND COALESCE(t.source, 'manual') <> 'amortization_void'
            ORDER BY t.id DESC LIMIT 1`,
          [dueDate, l3]
        )
        if (voucher) {
          const legs = await this.db.query<{
            subjectId: number; l3SubjectId: number | null; direction: string; amount: number
          }>(
            `SELECT subject_id as subjectId, l3_subject_id as l3SubjectId,
                    direction as direction, amount as amount
               FROM journal_entries WHERE transaction_id = ? ORDER BY id`,
            [voucher.id]
          )
          const reverseTxId = await this.db.insert(
            `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'amortization_void')`,
            [voucher.txType, dueDate, round2(voucher.amount), voucher.subjectId,
             l3, voucher.accountId, `摊销作废：${label} ${periodKey}`]
          )
          for (const leg of legs) {
            if (!(leg.amount > 0)) continue
            await this.db.insert(
              `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
               VALUES (?, NULL, ?, ?, ?, ?, ?)`,
              [reverseTxId, leg.subjectId, leg.l3SubjectId,
               leg.direction === 'debit' ? 'credit' : 'debit', round2(leg.amount), dueDate]
            )
            reversedEntries++
          }
          amount = round2(voucher.amount)
        }
      }

      await this.db.execute(
        `UPDATE pending_items SET is_done = -1
          WHERE item_type = 'amortization' AND reference_id = ? AND due_date = ? AND is_done = 0`,
        [schedule.id, dueDate]
      )

      await this.db.execute(
        'UPDATE amortization_schedules SET voided_periods = ? WHERE id = ?',
        [serializeVoidedPeriods([...voided, periodKey]), schedule.id]
      )
    })

    return { reversedEntries, amount }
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
