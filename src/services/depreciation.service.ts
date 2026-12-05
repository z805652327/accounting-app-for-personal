import type { IDatabase } from '@/database'
import type { DepreciationConfig, PendingItem } from '@/types'
import { SubjectResolver } from './subject-resolver'
import { todayStr, monthsBetween, addMonths, localDateString } from '@/utils/format'

const DEP_COLS = `id, account_id as accountId, asset_name as assetName,
  original_value as originalValue, residual_value as residualValue,
  useful_months as usefulMonths, method,
  depreciation_subject_id as depreciationSubjectId, start_date as startDate,
  is_active as isActive, voided_periods as voidedPeriods, created_at as createdAt`

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
/** 分录方向 */
type Direction = 'debit' | 'credit'

/** 带 voided_periods 的配置行（`DepreciationConfig` 类型在 types/ 里还没这一列，这里本地扩展） */
export type DepreciationConfigRow = DepreciationConfig & { voidedPeriods?: string | null }

/** 自然月键：`YYYY-MM`（作废期间以它为单位存储） */
export type PeriodKey = string

/** `'a','b'` → `["a","b"]`；任何坏数据都当空数组（不抛，避免一条脏行让整页打不开） */
export function parseVoidedPeriods(raw: string | null | undefined): PeriodKey[] {
  const text = String(raw ?? '').trim()
  if (!text) return []
  try {
    const arr = JSON.parse(text)
    if (!Array.isArray(arr)) return []
    return arr
      .map(v => String(v).trim())
      .filter(v => /^\d{4}-\d{2}$/.test(v))
  } catch {
    return []
  }
}

/** 规范化后序列化：去重 + 升序，空数组 -> `''`（与列默认值一致） */
export function serializeVoidedPeriods(list: PeriodKey[]): string {
  const uniq = Array.from(new Set(list.filter(v => /^\d{4}-\d{2}$/.test(v)))).sort()
  return uniq.length > 0 ? JSON.stringify(uniq) : ''
}

interface EntryRow {
  subjectId: number
  l3SubjectId: number | null
  direction: Direction
  amount: number
}

/** 单期计划：期次（1-based）、到期日（10 字符）、金额 */
interface SchedulePeriod {
  period: number
  dueDate: string
  amount: number
}

/** 「作废本期」列表的一项（设置页用） */
export interface DepreciationPeriodState {
  period: number
  dueDate: string
  key: PeriodKey
  amount: number
  status: 'voided' | 'posted' | 'pending' | 'future' | 'unposted'
  transactionId: number | null
}

/**
 * 固定资产折旧（直线法）。
 *
 * 责任边界：`depreciation_configs` 的写入归 WP-C（journal-entry-builder），本服务只读该表；
 * 本服务负责「计提待办 → 生成分录」这条消费链。
 *
 * 金额口径（审查 A/P1）：**所有期次金额都由 `buildSchedule()` 一个公式产出**，
 * `update()` 的返回值来自同一处；并且始终以「剩余可折旧额 = (原值−残值) − 已提累计」为硬上界，
 * 中途修改 `useful_months` 也不会把累计折旧折过可折旧基数。
 */
export class DepreciationService {
  private resolve: SubjectResolver
  private txDepth = 0

  constructor(private db: IDatabase) {
    this.resolve = new SubjectResolver(db)
  }

  /**
   * 活跃折旧配置。
   * 审查 C 的 P1：`depreciation_configs` 没有 transaction_id，所以用 `EXISTS` 关联
   * 「产生该配置的购置交易」判断其存续：资产购置交易被软删后，这台资产已经不在账上，
   * 不能再继续计提（否则固定资产净值被折成负数，而报表仍显示平衡）。
   * 找不到对应购置交易的历史配置按"有效"处理，避免误伤老数据。
   *
   * 第四轮 P1（软删处置后永久不再折旧）：`is_active = 0` 可能是**处置交易**写下的，
   * 处置被软删/永久删后那笔交易不该再让资产"永久停产"。所以这里改成**派生**判断：
   * 只要该资产账户下没有"活着的 asset_dispose"，配置就算有效 —— 于是
   *   软删处置 → 自动恢复可折旧；恢复处置 → 自动重新终止；永久删除处置 → 同样恢复。
   * 全程只读、天然幂等（连点两次不会变两条配置，也不会重复冲销）。
   */
  async findAll(): Promise<DepreciationConfig[]> {
    return this.db.query<DepreciationConfig>(
      `SELECT id, account_id as accountId, asset_name as assetName,
              original_value as originalValue, residual_value as residualValue,
              useful_months as usefulMonths, method,
              depreciation_subject_id as depreciationSubjectId, start_date as startDate,
              CASE WHEN ${DepreciationService.effectiveActive('dc')} THEN 1 ELSE 0 END as is_active,
              ${DepreciationService.voidedPeriodsSelect('dc')},
              created_at as createdAt
       FROM depreciation_configs dc
       WHERE ${DepreciationService.effectiveActive('dc')}
         AND ${DepreciationService.purchaseAlive('dc')}
       ORDER BY dc.start_date`
    )
  }

  /** v5 列可能还没迁移到位（老库直接跑旧代码路径）→ 缺列时给空串，不让整页崩 */
  private static voidedPeriodsSelect(alias: string): string {
    void alias
    return "COALESCE(voided_periods, '') as voidedPeriods"
  }

  /**
   * 「有效活跃」= 数据库标志为 1，或（标志为 `DISPOSED` 且该资产已没有生效中的处置凭证）。
   *
   * 编码说明：处置交易把配置写成 `DISPOSED`（=2）而不是 0 ——
   * 0 表示"用户显式停用 / 提前终止"，必须永久有效；2 表示"因处置而终止"，
   * 处置被软删/永久删后应当自动恢复可折旧。两者不能混用，否则要么把用户的停用弄丢，
   * 要么让资产永久停产。
   */
  private static readonly DISPOSED = 2

  private static effectiveActive(alias: string): string {
    return `(${alias}.is_active = 1 OR (${alias}.is_active = ${DepreciationService.DISPOSED}
      AND NOT ${DepreciationService.disposeAlive(alias)}))`
  }

  /** 该资产账户下是否存在**未删除**的处置凭证 */
  private static disposeAlive(alias: string): string {
    return `EXISTS (
      SELECT 1 FROM transactions t
      WHERE t.l3_subject_id = ${alias}.account_id
        AND t.tx_type = 'asset_dispose'
        AND t.is_deleted = 0)`
  }

  /** 购置交易仍在账上（找不到购置交易的历史配置按有效处理，避免误伤老数据） */
  private static purchaseAlive(alias: string): string {
    return `(
      EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.l3_subject_id = ${alias}.account_id
          AND t.tx_type = 'asset_purchase'
          AND t.is_deleted = 0)
      OR NOT EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.l3_subject_id = ${alias}.account_id
          AND t.tx_type = 'asset_purchase')
    )`
  }

  async findById(id: number): Promise<DepreciationConfig | null> {
    return this.db.queryOne<DepreciationConfig>(
      `SELECT id, account_id as accountId, asset_name as assetName,
              original_value as originalValue, residual_value as residualValue,
              useful_months as usefulMonths, method,
              depreciation_subject_id as depreciationSubjectId, start_date as startDate,
              CASE WHEN ${DepreciationService.effectiveActive('dc')} THEN 1 ELSE 0 END as is_active,
              ${DepreciationService.voidedPeriodsSelect('dc')},
              created_at as createdAt
       FROM depreciation_configs dc WHERE dc.id = ?`,
      [id]
    )
  }

  /**
   * 新建折旧配置。
   * 审查 C/P2（0 期退化）: `usefulMonths` 必须是正整数 —— 否则 `buildSchedule` 里的
   * `Math.max(1, …)` 会把它退化成「1 期一次性提完全部原值」；同时拒绝
   * `原值 <= 0`、`残值 < 0`、`残值 >= 原值`（这些配置会静默产 0 期待办，用户以为配置成功）。
   */
  async create(config: {
    accountId: number
    assetName: string
    originalValue: number
    residualValue: number
    usefulMonths: number
    depreciationSubjectId: number
    startDate: string
  }): Promise<number> {
    const originalValue = round2(config.originalValue)
    const residualValue = round2(config.residualValue)
    const usefulMonths = Number(config.usefulMonths)

    if (!Number.isFinite(originalValue) || originalValue <= 0) {
      throw new Error('资产原值必须大于 0')
    }
    if (!Number.isFinite(residualValue) || residualValue < 0) {
      throw new Error('残值不能为负')
    }
    if (residualValue >= originalValue) {
      throw new Error('残值必须小于原值')
    }
    if (!Number.isFinite(usefulMonths) || !Number.isInteger(usefulMonths) || usefulMonths <= 0) {
      throw new Error('使用月数必须是大于 0 的整数')
    }

    const startDate = localDateString(config.startDate) || todayStr()
    return this.db.insert(
      `INSERT INTO depreciation_configs
       (account_id, asset_name, original_value, residual_value, useful_months, method, depreciation_subject_id, start_date)
       VALUES (?, ?, ?, ?, ?, 'straight_line', ?, ?)`,
      [config.accountId, config.assetName, originalValue,
       residualValue, usefulMonths,
       config.depreciationSubjectId, startDate]
    )
  }

  /**
   * DP-03：修改参数时**必须保留**原 `is_active` —— 已终止的配置不能因为改参数而复活。
   *
   * 审查 A/P1：返回值必须与生成器实际使用的金额**同源** ——
   * 这里直接复用 `nextPeriodAmount()`（= `buildSchedule()` 的首期金额），
   * 不再另算一个 `remaining/monthsRemaining` 造成"两套月额"。
   */
  async update(
    id: number,
    data: { residualValue?: number; usefulMonths?: number; isActive?: boolean },
    now: string = todayStr()
  ): Promise<number> {
    const old = await this.findById(id)
    if (!old) throw new Error('折旧配置不存在')

    const newResidual = round2(data.residualValue ?? old.residualValue)
    const newMonths = data.usefulMonths ?? old.usefulMonths
    if (newResidual < 0) throw new Error('残值不能为负')
    if (!(newMonths > 0)) throw new Error('使用月数必须大于 0')

    // DP-03: 未显式传 isActive 时沿用数据库里的值（而不是一律写 1）；
    // 并保留"终止来源"：2 = 因处置终止（处置被删后可恢复），0 = 显式停用/提前终止（永久）。
    let isActive: number
    if (data.isActive !== undefined) {
      isActive = data.isActive ? 1 : 0
    } else {
      const raw = await this.db.queryOne<{ v: number | null }>(
        'SELECT is_active as v FROM depreciation_configs WHERE id = ?', [id]
      )
      const rawValue = Number(raw?.v ?? 1)
      isActive = rawValue === DepreciationService.DISPOSED ? DepreciationService.DISPOSED
        : (old.isActive ? 1 : 0)
    }

    const monthsElapsed = monthsBetween(localDateString(old.startDate), localDateString(now))
    const accumulated = await this.getAccumulatedDepreciation(old.accountId)
    const total = round2(old.originalValue - newResidual)
    const remainingDepreciable = round2(total - accumulated)

    if (isActive === 1) {
      if (newMonths - monthsElapsed < 1) throw new Error('剩余期限不足')
      if (remainingDepreciable < 0) {
        throw new Error(`残值 ¥${newResidual} 不能高于剩余可折旧额 ¥${round2(old.originalValue - accumulated)}`)
      }
    }

    await this.db.execute(
      `UPDATE depreciation_configs SET
        residual_value = ?, useful_months = ?, is_active = ?
       WHERE id = ?`,
      [newResidual, newMonths, isActive, id]
    )

    // 改完之后，生成器下一期会用到的金额就是返回值（同一公式）
    const updated = await this.findById(id)
    if (!updated) return 0
    return this.nextPeriodAmount(updated)
  }

  /**
   * DP-02: 提前终止。
   *
   * 分录必须自洽：`Dr 资产处置损益(50703) + Dr 累计折旧(151xx) = Cr 固定资产原值`。
   * 冲销额 = 原值 − 已提累计折旧（账面净值），残值只是备忘，不单独入账 ——
   * 旧实现用 `(原值 − 累计折旧) − 残值` 记损失，导致贷方比借方多出一个残值。
   *
   * 审查 C/P2（重复终止）: 入口守卫 `is_active` —— 对同一配置终止两次会二次冲销
   * （固定资产贷穿成负数、处置损失翻倍）。
   */
  async terminate(id: number): Promise<void> {
    const config = await this.findById(id)
    if (!config) throw new Error('折旧配置不存在')
    if (!config.isActive) throw new Error('该折旧配置已终止，不能重复终止')

    const originalValue = round2(config.originalValue)
    const accumulated = Math.min(await this.getAccumulatedDepreciation(config.accountId), originalValue)
    const bookValue = round2(originalValue - accumulated)
    const assetSubjectId = await this.getAccountSubjectId(config.accountId)
    const disposeLossSubjectId = await this.resolve.id(50703)
    const entryDate = todayStr()

    await this.withTransaction(async () => {
      if (bookValue > 0 || accumulated > 0) {
        const txId = await this.db.insert(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note)
           VALUES ('asset_dispose', ?, ?, ?, ?, ?, ?)`,
          [entryDate, bookValue, assetSubjectId, config.accountId, config.accountId,
           `提前终止折旧：${config.assetName}`]
        )

        if (bookValue > 0) {
          // Dr: 资产处置损益（账面净值）
          await this.insertEntry(txId, {
            subjectId: disposeLossSubjectId,
            l3SubjectId: config.accountId,
            direction: 'debit',
            amount: bookValue,
          }, entryDate)
        }
        if (accumulated > 0) {
          // Dr: 累计折旧（冲销已提部分）
          await this.insertEntry(txId, {
            subjectId: config.depreciationSubjectId,
            l3SubjectId: config.accountId,
            direction: 'debit',
            amount: accumulated,
          }, entryDate)
        }
        // Cr: 固定资产原值
        await this.insertEntry(txId, {
          subjectId: assetSubjectId,
          l3SubjectId: config.accountId,
          direction: 'credit',
          amount: originalValue,
        }, entryDate)
      }

      await this.db.execute('UPDATE depreciation_configs SET is_active = 0 WHERE id = ?', [id])
    })
  }

  /**
   * DP-04 / DP-05：生成本期应计提的待办。
   *
   * - 期次上界 = `min(已过期月数, usefulMonths)`，且**只返回到期日 <= now 的期次**（审查 A/P2-1：
   *   不再生成未来日期的期次，避免落下未来凭证）。
   * - 每期金额由 `buildSchedule()` 计算：理论月额 → 末期倒挤 → 再夹「剩余可折旧额」上界，
   *   所以累计折旧永远不会超过 `原值 − 残值`（即使中途改过 useful_months）。
   * - `dueDate` 统一 10 字符 `YYYY-MM-DD`。
   *
   * @param now 可注入"今天"，默认本地当天（测试用）
   */
  async generatePendingItems(now: string = todayStr()): Promise<PendingItem[]> {
    await this.resolve.preload()
    const configs = await this.findAll()
    const today = localDateString(now)
    const items: PendingItem[] = []

    for (const cfg of configs) {
      const schedule = await this.buildSchedule(cfg, today)
      for (const period of schedule) {
        items.push({
          id: 0,
          itemType: 'depreciation',
          referenceId: cfg.id,
          description: `折旧：${cfg.assetName}`,
          amount: period.amount,
          dueDate: period.dueDate,
          isDone: false,
          createdAt: today,
        })
      }
    }
    return items
  }

  /**
   * 计提单期折旧。
   * DP-01: 贷方分录必须带 `l3_subject_id = 资产账户 id`，否则 getAccumulatedDepreciation 恒返回 0。
   * DP-05: `dueDate` 落到 `entry_date` 前补成 10 字符。
   */
  async executePending(item: PendingItem): Promise<void> {
    await this.resolve.preload()
    const config = await this.findById(item.referenceId)
    if (!config) throw new Error('折旧配置不存在')
    if (!config.isActive) throw new Error('折旧配置已终止，无法继续计提')

    const amount = round2(item.amount)
    if (!(amount > 0)) throw new Error('折旧金额必须大于 0')

    // 审查 A/P1：即使调用方传了过期/被改过的金额，也不能把累计折旧折过可折旧基数
    const total = round2(config.originalValue - config.residualValue)
    const accumulated = await this.getAccumulatedDepreciation(config.accountId)
    const budget = round2(total - accumulated)
    if (budget <= 0) throw new Error('该资产已提满折旧，无需继续计提')
    if (amount > budget + 0.005) {
      throw new Error(`本期折旧 ¥${amount} 超过剩余可折旧额 ¥${budget}，请重新生成待办`)
    }

    const entryDate = localDateString(item.dueDate)
    const periodKey = entryDate.slice(0, 7)
    if (parseVoidedPeriods((config as DepreciationConfigRow).voidedPeriods).includes(periodKey)) {
      throw new Error(`该期（${periodKey}）已作废，不能再计提`)
    }
    const depExpenseId = await this.resolve.id(50701)

    await this.withTransaction(async () => {
      const txId = await this.db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note, source)
         VALUES ('expense', ?, ?, ?, ?, ?, ?, 'depreciation')`,
        [entryDate, amount, depExpenseId, config.accountId, config.accountId,
         `折旧：${config.assetName}`]
      )

      // Dr: 折旧费(50701)
      await this.insertEntry(txId, {
        subjectId: depExpenseId,
        l3SubjectId: config.accountId,
        direction: 'debit',
        amount,
      }, entryDate)
      // Cr: 累计折旧(151xx) —— DP-01: l3 必须是资产账户 id
      await this.insertEntry(txId, {
        subjectId: config.depreciationSubjectId,
        l3SubjectId: config.accountId,
        direction: 'credit',
        amount,
      }, entryDate)
    })
  }

  /**
   * 某资产账户累计已提折旧（按 l3 = 资产账户 id 聚合，与 WP-C 的处置口径一致）。
   * 审查 C 的 P0-2：必须排除软删除的折旧凭证，否则与报表口径（BalanceCalculator 排除软删）
   * 打架 —— 删掉一期折旧后处置资产会多借累计折旧，导致资产负债表不平、固定资产净值为负。
   */
  async getAccumulatedDepreciation(accountId: number): Promise<number> {
    const result = await this.db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.l3_subject_id = ? AND je.subject_id IN
       (SELECT id FROM accounting_subjects WHERE code LIKE '151%')`,
      [accountId]
    )
    return round2(Math.abs(result?.bal ?? 0))
  }

  /** 下一期的应提金额（= 生成器首期金额）；已提满或没有期次时返回 0 */
  async nextPeriodAmount(cfg: DepreciationConfig, now: string = todayStr()): Promise<number> {
    const schedule = await this.buildSchedule(cfg, localDateString(now), { ignoreDueDate: true })
    return schedule.length > 0 ? schedule[0].amount : 0
  }

  // ── v5「作废本期」 ─────────────────────────────────────────

  /**
   * 列出该配置每一期的状态（供设置页的「作废本期」列表使用）。
   *
   * 状态口径：`voided` 已作废 > `posted` 已计提 > `pending` 待办未处理 > `future` 未到期 > `unposted`。
   * 金额取「该期理论金额」（末期倒挤），列表只用于展示与二次确认。
   */
  async listPeriods(configId: number, now: string = todayStr()): Promise<DepreciationPeriodState[]> {
    const cfg = await this.findById(configId)
    if (!cfg) throw new Error('折旧配置不存在')
    const today = localDateString(now)
    const start = localDateString(cfg.startDate)
    const months = Math.max(1, cfg.usefulMonths)
    const voided = new Set(parseVoidedPeriods((cfg as DepreciationConfigRow).voidedPeriods))
    const monthly = round2(round2(cfg.originalValue - cfg.residualValue) / months)

    const postedRows = await this.db.query<{ entryDate: string; txId: number }>(
      `SELECT je.entry_date as entryDate, t.id as txId
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
        WHERE je.l3_subject_id = ? AND je.subject_id = ? AND je.direction = 'credit'
          AND COALESCE(t.source, 'manual') <> 'depreciation_void'`,
      [cfg.accountId, cfg.depreciationSubjectId]
    )
    const posted = new Map<string, number>()
    for (const r of postedRows) posted.set(localDateString(r.entryDate), Number(r.txId))

    const pendingRows = await this.db.query<{ dueDate: string }>(
      `SELECT due_date as dueDate FROM pending_items
        WHERE item_type = 'depreciation' AND reference_id = ? AND is_done = 0`,
      [cfg.id]
    )
    const pending = new Set(pendingRows.map(r => localDateString(r.dueDate)))

    const out: DepreciationPeriodState[] = []
    for (let period = 1; period <= months; period++) {
      const dueDate = addMonths(start, period)
      const key = dueDate.slice(0, 7)
      const amount = period >= months
        ? round2(round2(cfg.originalValue - cfg.residualValue) - monthly * (months - 1))
        : monthly
      let status: DepreciationPeriodState['status']
      if (voided.has(key)) status = 'voided'
      else if (posted.has(dueDate)) status = 'posted'
      else if (pending.has(dueDate)) status = 'pending'
      else if (dueDate > today) status = 'future'
      else status = 'unposted'
      out.push({ period, dueDate, key, amount, status, transactionId: posted.get(dueDate) ?? null })
    }
    return out
  }

  /**
   * 作废某一期（`YYYY-MM`）：**冲回该期费用 + 该期永久跳过**。
   *
   * - 冲回凭证：科目/方向与原文对调、金额相同，`source='depreciation_void'`，
   *   `tx_type` 与原凭证一致，`note='折旧作废：<资产> <期间>'`；日期沿用该期到期日
   *   （这样冲回落在**同一期间**，当月利润表净额为 0）。
   * - 幂等：同一期第二次作废直接抛「已作废」，什么都不写。
   * - 该期若还没计提（只有待办）：不写反向凭证，只把待办标记为已忽略并记入作废列表。
   */
  async voidPeriod(
    configId: number,
    periodKey: string,
    now: string = todayStr(),
  ): Promise<{ reversedEntries: number; amount: number }> {
    if (!/^\d{4}-\d{2}$/.test(periodKey)) throw new Error(`期间格式应为 YYYY-MM：${periodKey}`)
    const cfg = await this.findById(configId)
    if (!cfg) throw new Error('折旧配置不存在')

    const start = localDateString(cfg.startDate)
    const months = Math.max(1, cfg.usefulMonths)
    const period = monthsBetween(start, `${periodKey}-01`)
    if (!(period >= 1 && period <= months)) {
      throw new Error(`期间 ${periodKey} 不在该折旧计划范围内（共 ${months} 期）`)
    }
    // 期次 ↔ 期间键必须对得上（防止 '2026-13' 这类被 monthsBetween 归一化成第 12 期）
    const dueDate = addMonths(start, period)
    if (dueDate.slice(0, 7) !== periodKey) {
      throw new Error(`期间 ${periodKey} 不在该折旧计划范围内（共 ${months} 期）`)
    }
    void now
    const voided = parseVoidedPeriods((cfg as DepreciationConfigRow).voidedPeriods)
    if (voided.includes(periodKey)) {
      throw new Error(`该期（${periodKey}）已作废，不能重复作废`)
    }
    let reversedEntries = 0
    let amount = 0

    await this.withTransaction(async () => {
      // 找到该期已计提的原凭证（贷方 = 累计折旧科目、l3 = 资产账户、entry_date = 该期到期日）
      const voucher = await this.db.queryOne<{
        id: number; txType: string; amount: number; subjectId: number; accountId: number | null
      }>(
        `SELECT t.id as id, t.tx_type as txType, t.amount as amount,
                t.subject_id as subjectId, t.account_id as accountId
           FROM transactions t
           JOIN journal_entries je ON je.transaction_id = t.id
          WHERE t.is_deleted = 0
            AND je.entry_date = ? AND je.l3_subject_id = ? AND je.subject_id = ?
            AND je.direction = 'credit'
            AND COALESCE(t.source, 'manual') <> 'depreciation_void'
          ORDER BY t.id DESC LIMIT 1`,
        [dueDate, cfg.accountId, cfg.depreciationSubjectId]
      )

      if (voucher) {
        const legs = await this.db.query<EntryRow>(
          `SELECT subject_id as subjectId, l3_subject_id as l3SubjectId,
                  direction as direction, amount as amount
             FROM journal_entries WHERE transaction_id = ? ORDER BY id`,
          [voucher.id]
        )
        const reverseTxId = await this.db.insert(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, note, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'depreciation_void')`,
          [voucher.txType, dueDate, round2(voucher.amount), voucher.subjectId,
           cfg.accountId, voucher.accountId, `折旧作废：${cfg.assetName} ${periodKey}`]
        )
        for (const leg of legs) {
          if (!(leg.amount > 0)) continue
          await this.insertEntry(reverseTxId, {
            subjectId: leg.subjectId,
            l3SubjectId: leg.l3SubjectId,
            direction: leg.direction === 'debit' ? 'credit' : 'debit',
            amount: round2(leg.amount),
          }, dueDate)
          reversedEntries++
        }
        amount = round2(voucher.amount)
      }

      // 该期的待办（若还没处理）标记成「已忽略」——避免用户再去点它
      await this.db.execute(
        `UPDATE pending_items SET is_done = -1
          WHERE item_type = 'depreciation' AND reference_id = ? AND due_date = ? AND is_done = 0`,
        [cfg.id, dueDate]
      )

      await this.db.execute(
        'UPDATE depreciation_configs SET voided_periods = ? WHERE id = ?',
        [serializeVoidedPeriods([...voided, periodKey]), cfg.id]
      )
    })

    return { reversedEntries, amount }
  }

  // ── 内部工具 ────────────────────────────────────────────────

  /**
   * 唯一的期次金额算法（`update()` / `generatePendingItems()` / `nextPeriodAmount()` 共用）。
   *
   * 每期金额 = min(理论月额, 剩余可折旧额)；**最后一期直接用「剩余可折旧额」一次提完**。
   *
   * 为什么末期必须用 budget 而不是 `total − monthly × (months−1)`（审查 R3 的 F2）：
   * 后者假设前 months−1 期都按**当前**月额提过；一旦改过期数/残值，前面已提的是旧月额，
   * 末期金额补不上差额，而循环到第 months 期就结束 → 剩余可折旧额永久挂在账上
   * （实测 6000/12 期提 3 期后改 6 期：只提到 4500，差 1500，且从此不再生成期次）。
   *
   * 收尾补提：若期次已经用尽（例如把 12 期改成 6 期、而前 8 期都提过了）但预算仍有余额，
   * 在最后一期补一张「一次提完剩余」的期次，保证任何参数变更路径都收敛到 `原值 − 残值`。
   * 仍受「不产生未来日期」约束（dueDate > today 时留给下一次生成）。
   */
  private async buildSchedule(
    cfg: DepreciationConfig,
    today: string,
    opts: { ignoreDueDate?: boolean } = {}
  ): Promise<SchedulePeriod[]> {
    if (!cfg.isActive) return []

    const months = Math.max(1, cfg.usefulMonths)
    const start = localDateString(cfg.startDate)
    if (!start || start > today) return []

    const total = round2(cfg.originalValue - cfg.residualValue)
    if (total <= 0) return []

    // 硬上界：还剩多少可折旧额（含历史超额/改参数后的偏差）
    const accumulated = await this.getAccumulatedDepreciation(cfg.accountId)
    // v5「作废某期」：累计折旧已经净掉了作废额（借 151xx 冲回），
    // 但作废是**永久跳过**——不能靠后期加宽月额把它补回来，否则等于没作废。
    // 所以剩余预算要再减一次"已冲回的金额"：budget = 总额 − 已计提（不含作废）。
    const voidedReversed = await this.voidedReversalAmount(cfg.accountId, cfg.depreciationSubjectId)
    let budget = round2(total - accumulated - voidedReversed)
    if (budget <= 0) return []

    const monthly = round2(total / months)
    const handled = await this.handledPeriods(cfg, start)
    const voided = new Set(parseVoidedPeriods((cfg as DepreciationConfigRow).voidedPeriods))
    const out: SchedulePeriod[] = []

    for (let period = 1; period <= months; period++) {
      const dueDate = addMonths(start, period)          // 10 字符
      if (!opts.ignoreDueDate && dueDate > today) break  // P2-1: 不产生未来日期
      if (voided.has(dueDate.slice(0, 7))) continue      // v5: 已作废期间永久跳过
      if (handled.has(period)) continue

      // 最后一期用「剩余可折旧额」倒挤：
      //   - 除不尽时把余数收进来（333.33×2 + 333.34）；
      //   - 改过期数/残值、前面各期按旧月额提过时，这一期会把欠口一次补齐（F2 的修复点）。
      const isLast = period >= months
      const amount = round2(Math.min(isLast ? budget : monthly, budget))
      if (amount <= 0) break

      out.push({ period, dueDate, amount })
      budget = round2(budget - amount)
    }

    // 收尾补提：期次已经全部提过（例如绕过 update() 把期数改小）但预算仍有余额 →
    // 在最后一期位置补一次「一次提完剩余」。仍受"不产生未来日期"约束。
    if (out.length === 0 && budget > 0.005) {
      const dueDate = addMonths(start, months)
      if (opts.ignoreDueDate || dueDate <= today) {
        out.push({ period: months, dueDate, amount: budget })
      }
    }

    return out
  }

  /**
   * 已被处理过的期次号。
   * - 待办侧：`pending_items.is_done <> 0`（已执行 1 / 已忽略 -1）的到期日；
   * - 账本侧：已经落过账的计提分录（`direction = 'credit'`，l3 = 资产账户）日期 ——
   *   这样即使有人绕过 PendingService 直接 `executePending`，也不会重复生成。
   */
  private async handledPeriods(cfg: DepreciationConfig, startDate: string): Promise<Set<number>> {
    const periods = new Set<number>()
    const add = (dateish: string | null | undefined) => {
      const due = localDateString(dateish || '')
      if (!due) return
      const period = monthsBetween(startDate, due)
      if (period >= 1) periods.add(period)
    }

    const pendingRows = await this.db.query<{ dueDate: string }>(
      `SELECT due_date as dueDate FROM pending_items
       WHERE item_type = 'depreciation' AND reference_id = ? AND is_done <> 0`,
      [cfg.id]
    )
    for (const row of pendingRows) add(row.dueDate)

    const entryRows = await this.db.query<{ entryDate: string }>(
      `SELECT je.entry_date as entryDate FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.l3_subject_id = ? AND je.subject_id = ? AND je.direction = 'credit'`,
      [cfg.accountId, cfg.depreciationSubjectId]
    )
    for (const row of entryRows) add(row.entryDate)

    // v5：作废的期间同样算"已处理"——否则 buildSchedule 会把它重新生成出来
    for (const key of parseVoidedPeriods((cfg as DepreciationConfigRow).voidedPeriods)) {
      add(`${key}-01`)
    }

    return periods
  }

  /**
   * v5：该资产已作废金额（作废凭证的借方合计）。
   * 累计折旧是 `贷 − 借` 的净额，作废冲回已经把累计折旧压回去；
   * 剩余预算要再减掉这一块，作废才是"永久跳过"而不是"挪到后面几期再提"。
   */
  private async voidedReversalAmount(accountId: number, depSubjectId: number): Promise<number> {
    const row = await this.db.queryOne<{ amt: number | null }>(
      `SELECT SUM(je.amount) as amt
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
        WHERE t.source = 'depreciation_void'
          AND je.l3_subject_id = ? AND je.subject_id = ? AND je.direction = 'debit'`,
      [accountId, depSubjectId]
    )
    return round2(row?.amt ?? 0)
  }

  /** 已被处理（已执行 1 / 已忽略 -1）的期次数 —— 报表/诊断口径 */
  async countHandledPeriods(configId: number): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM pending_items
       WHERE item_type = 'depreciation' AND reference_id = ? AND is_done <> 0`,
      [configId]
    )
    return row?.cnt ?? 0
  }

  private async getAccountSubjectId(accountId: number): Promise<number> {
    const account = await this.db.queryOne<{ subjectId: number }>(
      'SELECT subject_id as subjectId FROM accounts WHERE id = ?', [accountId]
    )
    if (!account) throw new Error(`资产账户 ${accountId} 不存在`)
    if (!account.subjectId) throw new Error(`资产账户 ${accountId} 未绑定科目`)
    return account.subjectId
  }

  private async insertEntry(txId: number, entry: EntryRow, entryDate: string): Promise<void> {
    await this.db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, NULL, ?, ?, ?, ?, ?)`,
      [txId, entry.subjectId, entry.l3SubjectId, entry.direction, entry.amount, entryDate]
    )
  }

  /** sql.js 不支持嵌套 BEGIN：已在外层事务里时直接复用（由外层负责提交/回滚） */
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
