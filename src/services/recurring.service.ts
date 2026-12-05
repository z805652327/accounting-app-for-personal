import type { IDatabase } from '@/database'
import type { PendingItem } from '@/types'
import { SubjectResolver } from './subject-resolver'
import { todayStr, addDays, addMonths, localDateString } from '@/utils/format'

export interface RecurringRule {
  id: number
  name: string
  txType: string
  amount: number
  subjectId: number
  l3SubjectId: number | null
  accountId: number | null
  toAccountId: number | null
  note: string | null
  frequency: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly'
  startDate: string
  endDate: string | null
  isActive: boolean
  lastGenerated: string | null
  createdAt: string
}

const RULE_COLS = `id, name, tx_type as txType, amount,
  subject_id as subjectId, l3_subject_id as l3SubjectId,
  account_id as accountId, to_account_id as toAccountId,
  note, frequency, start_date as startDate, end_date as endDate,
  is_active as isActive, last_generated as lastGenerated,
  created_at as createdAt`

const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'] as const
type Frequency = (typeof FREQUENCIES)[number]

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
const BALANCE_TOLERANCE = 0.005

/** 单次最多补齐的期次，防止一条陈年 daily 规则把 App 卡死 */
const MAX_PERIODS_PER_RUN = 400

type Direction = 'debit' | 'credit'

interface EntryRow {
  subjectId: number
  accountId: number | null
  l3SubjectId: number | null
  direction: Direction
  amount: number
}

/**
 * 定期记账规则。
 *
 * DP-07：生成分录前先校验「账户/科目齐全 + 类型受支持」，缺则**跳过**（生成阶段）
 * 或**抛错**（直接执行阶段），绝不再写单边分录或空交易。
 * DP-08：从 `lastGenerated` 补齐到今天为止的**全部**到期期次，而不是只补最近一期。
 */
export class RecurringService {
  private resolve: SubjectResolver
  private txDepth = 0

  /** 本服务能独立生成完整分录的交易类型 */
  private static readonly SUPPORTED_TX_TYPES = [
    'income', 'salary', 'expense', 'transfer',
    'loan_receive', 'loan_repay',
    'credit_card_spend', 'credit_card_repay',
    'asset_purchase', 'valuation_adjust',
  ] as const

  /** 需要投资批次 / 折旧 / 摊销副作用的类型：不在这里硬造分录 */
  private static readonly UNSUPPORTED_REASON: Record<string, string> = {
    investment_buy: '投资买入需要写入投资批次（investment_lots），请手动记账',
    investment_sell: '投资卖出需要冲销投资批次与估值储备，请手动记账',
    asset_dispose: '资产处置需要按资产账户冲销累计折旧，请手动记账',
    prepaid_amortize: '预付摊提需要生成摊销计划（amortization_schedules），请手动记账',
  }

  constructor(private db: IDatabase) {
    this.resolve = new SubjectResolver(db)
  }

  async findAll(): Promise<RecurringRule[]> {
    return this.db.query<RecurringRule>(
      `SELECT ${RULE_COLS} FROM recurring_rules WHERE is_active = 1 ORDER BY start_date`
    )
  }

  async findById(id: number): Promise<RecurringRule | null> {
    return this.db.queryOne<RecurringRule>(
      `SELECT ${RULE_COLS} FROM recurring_rules WHERE id = ?`, [id]
    )
  }

  async create(rule: {
    name: string
    txType: string
    amount: number
    subjectId: number
    l3SubjectId?: number | null
    accountId?: number | null
    toAccountId?: number | null
    note?: string | null
    frequency: string
    startDate: string
    endDate?: string | null
  }): Promise<number> {
    if (!FREQUENCIES.includes(rule.frequency as Frequency)) {
      throw new Error(`不支持的频率：${rule.frequency}`)
    }
    const startDate = localDateString(rule.startDate) || todayStr()
    const endDate = rule.endDate ? localDateString(rule.endDate) : null
    return this.db.insert(
      `INSERT INTO recurring_rules (name, tx_type, amount, subject_id, l3_subject_id, account_id, to_account_id, note, frequency, start_date, end_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [rule.name, rule.txType, round2(rule.amount), rule.subjectId,
       rule.l3SubjectId ?? null, rule.accountId ?? null,
       rule.toAccountId ?? null, rule.note ?? null,
       rule.frequency, startDate, endDate]
    )
  }

  async update(id: number, data: Partial<RecurringRule>): Promise<void> {
    if (data.frequency !== undefined && !FREQUENCIES.includes(data.frequency as Frequency)) {
      throw new Error(`不支持的频率：${data.frequency}`)
    }
    const fields: string[] = []
    const params: any[] = []
    const fieldMap: Record<string, string> = {
      name: 'name', txType: 'tx_type', amount: 'amount',
      subjectId: 'subject_id', l3SubjectId: 'l3_subject_id',
      accountId: 'account_id', toAccountId: 'to_account_id',
      note: 'note', frequency: 'frequency',
      startDate: 'start_date', endDate: 'end_date',
      isActive: 'is_active',
    }
    for (const [key, col] of Object.entries(fieldMap)) {
      if ((data as any)[key] !== undefined) {
        fields.push(`${col} = ?`)
        const value = (data as any)[key]
        params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value)
      }
    }
    if (fields.length === 0) return
    params.push(id)
    await this.db.execute(
      `UPDATE recurring_rules SET ${fields.join(', ')} WHERE id = ?`, params
    )
  }

  async toggleActive(id: number, isActive: boolean): Promise<void> {
    await this.db.execute(
      'UPDATE recurring_rules SET is_active = ? WHERE id = ?',
      [isActive ? 1 : 0, id]
    )
  }

  async delete(id: number): Promise<void> {
    await this.db.execute('DELETE FROM recurring_rules WHERE id = ?', [id])
  }

  /**
   * DP-07 + DP-08: 生成待办。
   * - 规则不完整 / 类型不支持 → 跳过（不让一条坏规则拖垮 App 启动时的 generateAll）
   * - 一次补齐 `lastGenerated`（或 startDate）到今天的所有到期期次
   */
  async generatePendingItems(): Promise<PendingItem[]> {
    const rules = await this.findAll()
    const now = todayStr()
    const items: PendingItem[] = []

    for (const rule of rules) {
      const problems = await this.validateRule(rule)
      if (problems.length > 0) {
        console.warn(`[recurring] 跳过规则 #${rule.id}「${rule.name}」：${problems.join('；')}`)
        continue
      }

      // 已结束（endDate 早于今天）的规则不再补期次：用户已经把规则停掉了
      if (rule.endDate && localDateString(rule.endDate) < now) continue

      const dueDates = this.dueDates(rule, now)
      if (dueDates.length === 0) continue

      const subjectName = await this.getSubjectName(rule.subjectId)
      const amount = round2(Math.abs(rule.amount))
      for (const dueDate of dueDates) {
        items.push({
          id: 0,
          itemType: 'recurring',
          referenceId: rule.id,
          description: `${rule.name}（${subjectName}）`,
          amount,
          dueDate,
          isDone: false,
          createdAt: now,
        })
      }
    }
    return items
  }

  /** 执行一条定期规则：先建完整分录，再落交易，最后推进 last_generated（只前进不后退） */
  async executePending(item: PendingItem): Promise<void> {
    const rule = await this.findById(item.referenceId)
    if (!rule) throw new Error('定期记账规则不存在')

    const problems = await this.validateRule(rule)
    if (problems.length > 0) {
      throw new Error(`规则不完整，未创建交易：${problems.join('；')}`)
    }

    const entries = await this.buildEntries(rule)
    if (entries.length === 0) throw new Error('未生成任何会计分录，交易未创建')

    const debitTotal = round2(entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0))
    const creditTotal = round2(entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0))
    if (Math.abs(debitTotal - creditTotal) > BALANCE_TOLERANCE) {
      throw new Error(`分录借贷不平：借 ${debitTotal} / 贷 ${creditTotal}`)
    }

    const entryDate = localDateString(item.dueDate)
    const amount = round2(Math.abs(rule.amount))

    await this.withTransaction(async () => {
      const txId = await this.db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, to_account_id, note, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recurring')`,
        [rule.txType, entryDate, amount, rule.subjectId,
         rule.l3SubjectId ?? null, rule.accountId ?? null, rule.toAccountId ?? null,
         rule.note || `定期记账：${rule.name}`]
      )

      for (const entry of entries) {
        await this.db.insert(
          `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [txId, entry.accountId, entry.subjectId, entry.l3SubjectId,
           entry.direction, entry.amount, entryDate]
        )
      }

      // DP-08: 只前进不后退，补多期时不会被后一期覆盖成更早的日期
      await this.db.execute(
        `UPDATE recurring_rules
         SET last_generated = CASE
           WHEN last_generated IS NULL OR last_generated < ? THEN ?
           ELSE last_generated END
         WHERE id = ?`,
        [entryDate, entryDate, rule.id]
      )
    })
  }

  // ── 期次计算（DP-08）────────────────────────────────────────

  /**
   * 返回 `(lastGenerated, today]` 之间所有到期日，全部 10 字符 `YYYY-MM-DD`。
   * 旧实现只返回最近一期，隔几个月再打开 App 会永久丢期。
   */
  private dueDates(rule: RecurringRule, today: string): string[] {
    const start = localDateString(rule.startDate)
    if (!start || start > today) return []

    const end = rule.endDate ? localDateString(rule.endDate) : null
    const after = rule.lastGenerated ? localDateString(rule.lastGenerated) : null
    const out: string[] = []
    const inWindow = (d: string) =>
      (!after || d > after) && (!end || d <= end)

    if (rule.frequency === 'daily' || rule.frequency === 'weekly') {
      const step = rule.frequency === 'daily' ? 1 : 7
      let cursor = start
      if (after && after >= start) cursor = addDays(after, step)
      while (cursor <= today && out.length < MAX_PERIODS_PER_RUN) {
        if (inWindow(cursor)) out.push(cursor)
        cursor = addDays(cursor, step)
      }
      return out
    }

    const stepMonths = rule.frequency === 'monthly' ? 1 : rule.frequency === 'quarterly' ? 3 : 12
    const dayOfMonth = Number(start.slice(8, 10)) || 1

    for (let i = 0; i < MAX_PERIODS_PER_RUN; i++) {
      // addMonths 落在目标月最后一天；用 start 的「日」裁到当月最大天数
      const monthEnd = addMonths(start, i * stepMonths)
      const monthLastDay = Number(monthEnd.slice(8, 10))
      const day = Math.min(dayOfMonth, monthLastDay)
      const due = `${monthEnd.slice(0, 7)}-${String(day).padStart(2, '0')}`
      if (due > today) break
      if (inWindow(due)) out.push(due)
    }
    return out
  }

  // ── 校验与分录（DP-07）──────────────────────────────────────

  private async validateRule(rule: RecurringRule): Promise<string[]> {
    const problems: string[] = []
    const txType = rule.txType

    if (!(RecurringService.SUPPORTED_TX_TYPES as readonly string[]).includes(txType)) {
      const reason = RecurringService.UNSUPPORTED_REASON[txType]
      problems.push(reason ? `暂不支持：${reason}` : `未知交易类型：${txType}`)
      return problems
    }

    const amount = round2(rule.amount)
    if (txType === 'valuation_adjust') {
      if (amount === 0) problems.push('估值调整额不能为 0')
    } else if (!(amount > 0)) {
      problems.push('金额必须大于 0')
    }

    const needAccount = async (id: number | null, label: string) => {
      if (!id) {
        problems.push(`缺少${label}账户`)
        return
      }
      const account = await this.db.queryOne<{ id: number }>(
        'SELECT id FROM accounts WHERE id = ?', [id]
      )
      if (!account) problems.push(`${label}账户 ${id} 不存在`)
    }

    const needsAccount = ['income', 'salary', 'expense', 'loan_receive', 'loan_repay',
      'credit_card_spend', 'credit_card_repay', 'asset_purchase']
    if (txType === 'transfer') {
      await needAccount(rule.accountId, '转出')
      await needAccount(rule.toAccountId, '转入')
      if (rule.accountId && rule.accountId === rule.toAccountId) {
        problems.push('转出与转入不能是同一个账户')
      }
    } else if (txType === 'credit_card_repay') {
      await needAccount(rule.accountId, '信用卡')
      await needAccount(rule.toAccountId, '付款')
    } else if (needsAccount.includes(txType)) {
      await needAccount(rule.accountId, '结算')
    }

    if (!rule.subjectId) {
      problems.push('缺少科目')
    } else {
      const subject = await this.db.queryOne<{ id: number }>(
        'SELECT id FROM accounting_subjects WHERE id = ?', [rule.subjectId]
      )
      if (!subject) problems.push(`科目 ${rule.subjectId} 不存在`)
    }

    if (txType === 'valuation_adjust' && !rule.l3SubjectId) {
      problems.push('估值调整必须指定投资账户')
    }

    return problems
  }

  private async buildEntries(rule: RecurringRule): Promise<EntryRow[]> {
    await this.resolve.preload()
    const raw = round2(rule.amount)
    const amount = round2(Math.abs(raw))
    const l3 = rule.l3SubjectId ?? null

    const dr = (subjectId: number, accountId: number | null = null, l3SubjectId: number | null = null): EntryRow =>
      ({ subjectId, accountId, l3SubjectId, direction: 'debit', amount })
    const cr = (subjectId: number, accountId: number | null = null, l3SubjectId: number | null = null): EntryRow =>
      ({ subjectId, accountId, l3SubjectId, direction: 'credit', amount })

    switch (rule.txType) {
      case 'income':
      case 'salary': {
        const accSub = await this.accountSubject(rule.accountId, '收入')
        return [dr(accSub, rule.accountId), cr(rule.subjectId, null, l3)]
      }
      case 'expense': {
        const accSub = await this.accountSubject(rule.accountId, '支出')
        return [dr(rule.subjectId, null, l3), cr(accSub, rule.accountId)]
      }
      case 'transfer': {
        const fromSub = await this.accountSubject(rule.accountId, '转账（转出）')
        const toSub = await this.accountSubject(rule.toAccountId, '转账（转入）')
        return [dr(toSub, rule.toAccountId), cr(fromSub, rule.accountId)]
      }
      case 'loan_receive': {
        const accSub = await this.accountSubject(rule.accountId, '借款')
        return [dr(accSub, rule.accountId), cr(rule.subjectId, null, l3)]
      }
      case 'loan_repay': {
        const accSub = await this.accountSubject(rule.accountId, '还款')
        return [dr(rule.subjectId, null, l3), cr(accSub, rule.accountId)]
      }
      case 'credit_card_spend': {
        const creditSub = await this.resolve.id(20100)
        return [dr(rule.subjectId, null, l3), cr(creditSub, rule.accountId)]
      }
      case 'credit_card_repay': {
        const creditSub = await this.resolve.id(20100)
        const paySub = await this.accountSubject(rule.toAccountId, '信用卡还款（付款）')
        return [dr(creditSub, rule.accountId), cr(paySub, rule.toAccountId)]
      }
      case 'asset_purchase': {
        const accSub = await this.accountSubject(rule.accountId, '购置固定资产')
        return [dr(rule.subjectId, null, l3), cr(accSub, rule.accountId)]
      }
      case 'valuation_adjust': {
        const reserveId = await this.resolve.id(30300)
        return raw > 0
          ? [dr(rule.subjectId, null, l3), cr(reserveId, null, l3)]
          : [dr(reserveId, null, l3), cr(rule.subjectId, null, l3)]
      }
      default:
        throw new Error(`未知交易类型：${rule.txType}`)
    }
  }

  // ── 内部工具 ────────────────────────────────────────────────

  private async accountSubject(accountId: number | null, label: string): Promise<number> {
    if (!accountId) throw new Error(`缺少${label}账户`)
    const account = await this.db.queryOne<{ subjectId: number }>(
      'SELECT subject_id as subjectId FROM accounts WHERE id = ?', [accountId]
    )
    if (!account) throw new Error(`${label}账户 ${accountId} 不存在`)
    if (!account.subjectId) throw new Error(`${label}账户 ${accountId} 未绑定科目`)
    return account.subjectId
  }

  private async getSubjectName(subjectId: number): Promise<string> {
    const sub = await this.db.queryOne<{ name: string }>(
      'SELECT name FROM accounting_subjects WHERE id = ?', [subjectId]
    )
    return sub?.name || `科目#${subjectId}`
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
