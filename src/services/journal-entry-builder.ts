import type { IDatabase } from '@/database'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { SubjectRepository } from '@/repositories/subject-repo'
import { AccountRepository } from '@/repositories/account-repo'
import { SubjectResolver } from './subject-resolver'
import {
  SplitTransactionService,
  splitTotal,
  assertSplitAmount,
  type SplitInput,
} from './split-transaction.service'
import type { Transaction } from '@/types'

export interface JournalInput {
  txType: Transaction['txType']
  txDate: string
  amount: number
  subjectId: number
  l3SubjectId?: number | null
  accountId?: number | null
  toAccountId?: number | null
  toSubjectId?: number | null
  note?: string | null
  splits?: SplitInput[]
  grossAmount?: number
  taxAmount?: number
  socialAmount?: number
  quantity?: number
  unitPrice?: number
  interestAmount?: number
  principalAmount?: number
  originalCost?: number
  marketValue?: number
  depreciationMonths?: number
  residualValue?: number
  depositAmount?: number
  prepaidAmount?: number
  disposalProceeds?: number
  disposalReason?: string
  /** 资产名称（固定资产购置时用来给账户/折旧配置命名；不再被丢弃） */
  assetName?: string
  /** 投资品名称（买入时归集账户的名称，仅建账户时使用） */
  l3SubjectName?: string
}

/** 单条待入账分录（纯数据结构，不含 id / 交易 id） */
export interface BuiltEntry {
  direction: 'debit' | 'credit'
  subjectId: number
  accountId: number | null
  l3SubjectId: number | null
  amount: number
}

/**
 * 副作用告警的稳定标识 —— UI / 测试只认 code，`message` 文案可以随时改。
 * （教训：拿中文字符串当契约，文案一调断言/UI 判断就静默失效。）
 */
export type SideEffectWarningCode =
  | 'SCHEMA_V3_PENDING' // 账本 investment_lots 还没有 transaction_id，批次只能按签名匹配
  | 'LOT_AMBIGUOUS'     // 同日同账户有多条无 txId 老批次，无法确定哪条属于本交易

export interface SideEffectWarning {
  code: SideEffectWarningCode
  message: string
}

/** JE-11: 金额唯一收口函数 —— 全项目金额比较用整数分，入账前必须过这里 */
export const round2 = (x: number | null | undefined): number => {
  const n = Number(x)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

/** 资产科目编码 → 累计折旧科目编码 */
const DEPRECIATION_SUBJECT_BY_ASSET_CODE: Record<string, string> = {
  '13101': '15101',
  '13102': '15102',
  '13103': '15103',
  '13104': '15104',
}

/** 借贷平衡容差：半分钱 */
export const BALANCE_TOLERANCE = 0.005

/** 数量专用取整（4 位小数）：份额可以有 0.25 / 1.005 这种值，用金额的 round2 会把它们悄悄改掉 */
const roundQty = (x: number | null | undefined): number => Math.round((Number(x) || 0) * 1e4) / 1e4

/**
 * 单笔金额上界 —— 与导入侧 `import-pipeline.ts` 的 `MAX_AMOUNT = 1e12` 同口径。
 * 超过它的"数字"没有任何会计意义，只会在报表里毁掉 SUM 的可读性。
 */
export const MAX_AMOUNT = 1e12

/**
 * 金额硬校验：必须是**有限的 number**（不接受数字字符串）、不为负、不超过 1e12。
 *
 * R2 审查：`journal_entries.amount` 曾能写进 `Infinity`（SUM 变 Infinity、报表全毁），
 * `NaN` 只是碰巧被 NOT NULL 拦下。这里在 `process()/update()` 的必经入口统一拦。
 */
function assertFiniteAmount(label: string, value: unknown): number {
  if (typeof value !== 'number') {
    throw new Error(`${label}必须是数字（收到 ${typeof value}：${String(value)}）`)
  }
  if (!Number.isFinite(value)) {
    throw new Error(`${label}必须是有限数字（收到 ${String(value)}）`)
  }
  if (value < 0) throw new Error(`${label}不能为负（收到 ${value}）`)
  if (value > MAX_AMOUNT) {
    throw new Error(`${label}超出允许范围（单笔 ≤ ${MAX_AMOUNT.toExponential(0)}，收到 ${value}）`)
  }
  return value
}

/**
 * 日期唯一收口：无论调用方给 `YYYY`、`YYYY-MM`、`YYYYMMDD` 还是 `YYYY-MM-DD`，
 * 一律返回 10 字符 `YYYY-MM-DD`（BUGS.md §0.7 / §3.7）。
 */
export function fullDate(input: string | null | undefined): string {
  const raw = String(input ?? '').trim()
  const dashed = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(raw)
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(raw)
  const yearOnly = /^(\d{4})$/.exec(raw)
  let y: number, m: number, d: number

  if (dashed) {
    y = Number(dashed[1]); m = Number(dashed[2]); d = Number(dashed[3] ?? '01')
  } else if (compact) {
    y = Number(compact[1]); m = Number(compact[2]); d = Number(compact[3])
  } else if (yearOnly) {
    y = Number(yearOnly[1]); m = 1; d = 1
  } else {
    throw new Error(`日期格式非法（要求 YYYY-MM-DD）：${raw || '(空)'}`)
  }

  const probe = new Date(y, m - 1, d)
  if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) {
    throw new Error(`日期不存在：${raw}`)
  }
  const out = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  if (out.length !== 10) throw new Error(`日期未收敛到 10 字符：${out}`)
  return out
}

/** entry_date 硬校验：数据库里只允许 10 字符全日期 */
function assertFullDate(value: string): string {
  if (typeof value !== 'string' || value.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`entry_date 必须是 YYYY-MM-DD（10 字符），实际为 ${JSON.stringify(value)}`)
  }
  return value
}

/** 会计恒等式守卫：Σdebit === Σcredit（误差 < 0.005） */
export function assertBalanced(entries: BuiltEntry[], context = '分录'): void {
  let debit = 0
  let credit = 0
  for (const e of entries) {
    if (!(e.amount > 0)) throw new Error(`${context}存在非正金额：${e.amount}`)
    if (!(e.subjectId > 0)) throw new Error(`${context}存在空科目（subjectId=${e.subjectId}）`)
    if (e.direction === 'debit') debit += e.amount
    else credit += e.amount
  }
  if (Math.abs(debit - credit) >= BALANCE_TOLERANCE) {
    throw new Error(
      `${context}借贷不平：Σdebit=${round2(debit)} / Σcredit=${round2(credit)}（差 ${round2(debit - credit)}）`
    )
  }
}

// ---- Entry factory helpers (pure functions, no DB) ----

const dr = (
  subjectId: number,
  amount: number,
  accountId?: number | null,
  l3SubjectId?: number | null,
): BuiltEntry => ({
  direction: 'debit', subjectId, accountId: accountId ?? null,
  l3SubjectId: l3SubjectId ?? null, amount: round2(amount),
})

const cr = (
  subjectId: number,
  amount: number,
  accountId?: number | null,
  l3SubjectId?: number | null,
): BuiltEntry => ({
  direction: 'credit', subjectId, accountId: accountId ?? null,
  l3SubjectId: l3SubjectId ?? null, amount: round2(amount),
})

function assertEditable(tx: Transaction): void {
  if (tx.isDeleted) throw new Error('已删除的交易无法修改')
  if (tx.archived) throw new Error('已归档的交易无法修改')
}

export class JournalEntryBuilder {
  private txRepo: TransactionRepository
  private subjectRepo: SubjectRepository
  private accountRepo: AccountRepository
  private resolve: SubjectResolver
  private txDepth = 0

  constructor(private db: IDatabase) {
    this.txRepo = new TransactionRepository(db)
    this.subjectRepo = new SubjectRepository(db)
    this.accountRepo = new AccountRepository(db)
    this.resolve = new SubjectResolver(db)
  }

  // ================================================================
  // Public API
  // ================================================================

  /**
   * 新建交易。
   * JE-03: 建交易 + 写分录 + 写副作用 + 存分拆 全部在 `db.transaction` 内，
   * 任何一步失败整体回滚，不会留下"有交易没分录"的幽灵账。
   */
  async process(input: JournalInput): Promise<{ transactionId: number; entries: BuiltEntry[] }> {
    await this.resolve.preload()
    this.lotCarry = null // 新建交易不吃编辑遗留的"已卖数量"

    const normalized = await this.normalize(input)
    // buildEntries 是纯函数：先算成功，再开事务写库
    const entries = await this.buildEntries(normalized)
    this.assertUsable(entries, normalized)
    // 会计恒等式闸门：任何模板写错借贷都在这里炸掉，绝不静默入库
    assertBalanced(entries, '新建交易分录')

    const transactionId = await this.withTransaction(async () => {
      const txId = await this.saveTransaction(normalized)
      await this.persistEntries(txId, entries, normalized.txDate)
      // JE-01/JE-06/JE-07: 副作用三张表必须在拿到真实 txId 之后写
      await this.persistSideEffects(txId, normalized)
      if (normalized.splits && normalized.splits.length > 0) {
        await new SplitTransactionService(this.db).saveSplits(txId, normalized.splits)
      }
      // v6 审计：新建即留一条 create（before=NULL / after=分录摘要），出事了能回溯原始分录
      await this.txRepo.recordEditHistory(txId, 'create', {}, {
        before: null,
        after: await this.txRepo.buildEntrySnapshot(txId),
      })
      return txId
    })

    return { transactionId, entries }
  }

  /**
   * 编辑交易。
   * JE-02: 顺序固定为 —— 归档/删除守卫 → buildEntries 成功 → 事务内清理旧副作用
   * → 删旧分录 → 写新分录 → 回填主表。绝不允许"先删后建"。
   */
  async update(
    txId: number,
    input: JournalInput,
    changeReason = 'user_edit',
  ): Promise<{ warnings: SideEffectWarning[] }> {
    await this.resolve.preload()

    const old = await this.txRepo.findById(txId)
    if (!old) throw new Error('交易不存在')
    // 守卫必须发生在任何 DELETE 之前：归档交易被清空是 JE-02 的原始症状
    assertEditable(old)

    const normalized = await this.normalize(input, old)
    const entries = await this.buildEntries(normalized)
    this.assertUsable(entries, normalized)
    // 借贷不平必须在删旧分录之前炸掉，否则旧数据已被清空
    assertBalanced(entries, '编辑交易分录')
    this.lotCarry = null // 由 clearSideEffects 在删除旧批次前重新捕获

    const amount = this.semanticAmount(normalized)
    const warnings: SideEffectWarning[] = []

    await this.withTransaction(async () => {
      const current = await this.txRepo.findById(txId)
      if (!current) throw new Error('交易不存在')
      assertEditable(current)

      // JE-07: 先清掉这条交易上一次产生的 lot / 折旧配置 / 摊提计划
      warnings.push(...(await this.clearSideEffects(txId, current)))

      // v6 审计：删旧分录**之前**抓一份 before 摘要（否则永远拿不到"改之前长什么样"）
      const beforeSnapshot = await this.txRepo.buildEntrySnapshot(txId)

      await this.db.execute('DELETE FROM journal_entries WHERE transaction_id = ?', [txId])
      await this.persistEntries(txId, entries, normalized.txDate)

      await this.txRepo.update(txId, {
        txType: normalized.txType,
        txDate: normalized.txDate,
        amount,
        subjectId: normalized.subjectId,
        l3SubjectId: normalized.l3SubjectId ?? null,
        accountId: normalized.accountId ?? null,
        toAccountId: normalized.toAccountId ?? null,
        toSubjectId: normalized.toSubjectId ?? null,
        note: normalized.note ?? null,
      })

      await this.persistSideEffects(txId, normalized)

      const splitSvc = new SplitTransactionService(this.db)
      // 编辑后「不再分拆」或分拆行数变少时，旧 split_transactions 会残留 →
      // 报表/只读分析按分拆科目汇总会多算。这里一律先清后写（空数组 = 纯清理）。
      await splitSvc.deleteByTransaction(txId)
      if (normalized.splits && normalized.splits.length > 0) {
        await splitSvc.saveSplits(txId, normalized.splits)
      }

      const changes: Record<string, { old: any; new: any }> = {}
      if (old.txDate !== normalized.txDate) changes.txDate = { old: old.txDate, new: normalized.txDate }
      if (round2(old.amount) !== amount) changes.amount = { old: old.amount, new: amount }
      if (old.subjectId !== normalized.subjectId) changes.subjectId = { old: old.subjectId, new: normalized.subjectId }
      if ((old.note ?? '') !== (normalized.note ?? '')) changes.note = { old: old.note, new: normalized.note }
      if (old.txType !== normalized.txType) changes.txType = { old: old.txType, new: normalized.txType }
      if (Object.keys(changes).length > 0) {
        // v6 审计：字段 diff（老形态，保持兼容）+ 分录摘要前后对照
        await this.txRepo.recordEditHistory(txId, changeReason, changes, {
          before: beforeSnapshot,
          after: await this.txRepo.buildEntrySnapshot(txId),
        })
      }

      // 副作用无法自动归属 → 批次成本可能不准，必须留审计痕迹（不能只打日志）
      if (warnings.length > 0) {
        await this.txRepo.recordEditHistory(txId, 'side_effect_unresolved', {
          investmentLots: {
            old: warnings.map(w => `${w.code}: ${w.message}`).join(' | '),
            new: 'manual_check_required',
          },
        })
      }
    })

    return { warnings }
  }

  // ================================================================
  // 副作用（三张表）—— C 负责写，E 负责读
  // ================================================================

  /**
   * 分录之外的持久化：`investment_lots` / `depreciation_configs` / `amortization_schedules`。
   * 必须在拿到真实 txId、且处于 `db.transaction` 内时调用。
   */
  async persistSideEffects(txId: number, input: JournalInput): Promise<void> {
    switch (input.txType) {
      case 'investment_buy':
        return this.persistInvestmentLot(txId, input)
      case 'investment_sell':
        return this.persistInvestmentSell(txId, input)
      case 'prepaid_amortize':
        return this.persistAmortizationSchedule(txId, input)
      case 'asset_purchase':
        return this.persistAssetPurchaseSideEffects(txId, input)
      case 'asset_dispose':
        return this.persistAssetDisposeSideEffects(input)
      default:
        return
    }
  }

  /** 清理某条交易上一版留下的副作用行（编辑时调用，JE-07）。返回无法自动归属的告警。 */
  async clearSideEffects(txId: number, old: Transaction): Promise<SideEffectWarning[]> {
    const warnings: SideEffectWarning[] = []
    // amortization_schedules 有 transaction_id，可以精确定位
    await this.db.execute('DELETE FROM amortization_schedules WHERE transaction_id = ?', [txId])

    // investment_lots：有 transaction_id 列时按交易精确删；
    // 只有"这条交易根本没有带 tx id 的批次"（v3 之前入库的老行）才走 NULL 兜底，
    // 否则会误删另一笔老交易的同日同成本批次。
    if (old.txType === 'investment_buy' && old.l3SubjectId) {
      // REVIEW-C C-2①：编辑前先把"已软删卖出"的回补落地，
      // 否则下面读到的 remaining_qty 还带着那笔已作废卖出的折减，soldQty 会被高估。
      await this.materializeSellMarkers(old.l3SubjectId)

      if (await this.lotHasTransactionId()) {
        const tagged = await this.db.queryOne<{ c: number }>(
          'SELECT COUNT(*) as c FROM investment_lots WHERE transaction_id = ?', [txId]
        )
        if ((tagged?.c ?? 0) > 0) {
          await this.captureLotCarry(txId, old)
          await this.db.execute('DELETE FROM investment_lots WHERE transaction_id = ?', [txId])
        } else {
          const warning = await this.deleteOrphanLot(old)
          if (warning) warnings.push(warning)
        }
      } else {
        // 库没升级到 v3：不静默降级——把"只能按成本/数量匹配"这件事透出给调用方
        warnings.push({
          code: 'SCHEMA_V3_PENDING',
          message: '当前账本的 investment_lots 缺少 transaction_id 列（schema 未升级到 v3），'
            + '本次编辑只能按成本/数量匹配旧批次。请重启应用以触发 v3 迁移后再编辑投资交易',
        })
        const warning = await this.deleteOrphanLot(old)
        if (warning) warnings.push(warning)
      }
    }

    // depreciation_configs.account_id 是 UNIQUE → 编辑时按资产账户清掉重建
    if (old.txType === 'asset_purchase' && old.l3SubjectId) {
      await this.db.execute('DELETE FROM depreciation_configs WHERE account_id = ?', [old.l3SubjectId])
    }

    return warnings
  }

  /**
   * 删除「本交易建的、但还没有 transaction_id 的」旧批次，返回无法自动归属的告警。
   *
   * 两档，越往后越保守：
   * 1. 签名匹配（`remaining_cost = 旧金额` 且 `remaining_qty = quantity`）= 一次都没卖过的批次，
   *    一定对得上；同签名多行时它们成本/数量完全等价，删哪条对成本总额都无差别；
   * 2. 已被部分卖出 → 签名必落空。只有 `(l3, buy_date)` 下**唯一**一条未归属批次才删；
   *    命中 0 或多条 → 一行都不删，返回 `LOT_AMBIGUOUS` 告警（绝不按 id 大小猜一个）。
   */
  private async deleteOrphanLot(old: Transaction): Promise<SideEffectWarning | null> {
    const l3 = old.l3SubjectId!
    const date = this.safeDate(old.txDate)
    const cost = round2(old.amount)
    const orphan = await this.orphanLotPredicate()

    const matched = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM investment_lots
       WHERE l3_subject_id = ? AND buy_date = ?
         AND ABS(remaining_cost - ?) < 0.005
         AND ABS(remaining_qty - quantity) < 0.0001
         AND ${orphan}
       ORDER BY id ASC LIMIT 1`,
      [l3, date, cost]
    )
    if (matched) {
      await this.captureLotCarryById(matched.id, cost)
      await this.db.execute('DELETE FROM investment_lots WHERE id = ?', [matched.id])
      return null
    }

    // 第二档：仓位动过，签名对不上 —— 只有"唯一候选"才敢删
    const candidates = await this.db.query<{ id: number }>(
      `SELECT id FROM investment_lots
       WHERE l3_subject_id = ? AND buy_date = ? AND ${orphan}
       LIMIT 2`,
      [l3, date]
    )

    if (candidates.length === 1) {
      await this.captureLotCarryById(candidates[0].id, cost)
      await this.db.execute('DELETE FROM investment_lots WHERE id = ?', [candidates[0].id])
      return null
    }
    if (candidates.length === 0) return null

    return {
      code: 'LOT_AMBIGUOUS',
      message: `投资批次无法自动归属：账户 ${l3} 在 ${date} 存在多条无 transaction_id 的历史批次，`
        + `且成本已被卖出改变，无法确定哪条属于本交易。已保留全部旧行并新建本交易批次，`
        + `请到 investment_lots 手工核对（避免静默算错成本）`,
    }
  }

  /** 只在「有 transaction_id 列」时把范围限制为旧脏行，否则全表 */
  private async orphanLotPredicate(): Promise<string> {
    return (await this.lotHasTransactionId()) ? 'transaction_id IS NULL' : '1 = 1'
  }

  // ================================================================
  // 投资批次生命周期（REVIEW-C C-2）
  // ================================================================

  /**
   * C-2①：编辑买入前记下"这笔买入已经卖掉多少股、已结转多少成本"。
   * 重建批次时必须按这两个数折减，否则：
   *   ① 被卖掉的股份随编辑"复活"（remaining 复位成全量）；
   *   ② 已结转成本被抹掉，最后一块投资资产永久挂在账上（审查 C 实测残留 800）。
   * 成本按「成本守恒」还原：新批次的 remaining_cost = 新金额 − 已结转成本，
   * 这样剩余股份卖完后投资资产正好清零，且整个持仓的累计损益 = 实收 − 实付。
   */
  private lotCarry: { soldQty: number; soldCost: number } | null = null

  private async captureLotCarry(txId: number, old: Transaction): Promise<void> {
    this.lotCarry = null
    if (old.txType !== 'investment_buy' || !old.l3SubjectId) return
    const row = await this.db.queryOne<{
      quantity: number; remainingQty: number; remainingCost: number
    }>(
      `SELECT quantity, remaining_qty as remainingQty, remaining_cost as remainingCost
       FROM investment_lots WHERE transaction_id = ? ORDER BY id LIMIT 1`, [txId]
    )
    this.applyCarryFromRow(row, round2(old.amount))
  }

  private async captureLotCarryById(lotId: number, originalCost: number): Promise<void> {
    this.lotCarry = null
    const row = await this.db.queryOne<{
      quantity: number; remainingQty: number; remainingCost: number
    }>(
      `SELECT quantity, remaining_qty as remainingQty, remaining_cost as remainingCost
       FROM investment_lots WHERE id = ?`, [lotId]
    )
    this.applyCarryFromRow(row, originalCost)
  }

  private applyCarryFromRow(
    row: { quantity: number; remainingQty: number; remainingCost: number } | null,
    originalCost: number,
  ): void {
    if (!row) return
    const qty = roundQty(row.quantity)
    const remainingQty = roundQty(row.remainingQty)
    if (!(qty > 0)) return
    const soldQty = roundQty(Math.max(0, qty - remainingQty))
    if (soldQty <= 0) return
    const soldCost = round2(Math.max(0, originalCost - round2(row.remainingCost)))
    this.lotCarry = { soldQty, soldCost }
  }

  /**
   * C-2②：卖出的"卖出量/结转成本"要能被回补。
   *
   * `investment_lots` 只有买入批次，且卖出是**就地按比例折减**的，一旦卖出交易被软删，
   * 折减没人撤销 → 账面 100 股、批次只剩 60 股，用户再卖自己的持仓会被"超过持仓"拦住。
   *
   * 做法：每次卖出额外写一条**卖出记录行**（同一张表，`remaining_qty = 0` 所以永不参与持仓汇总，
   * `remaining_cost` 当"回补是否已落地"的标志位：0=未落地，-1=已落地），
   * 于是"卖出量 + 结转成本"变成了持久数据，软删/恢复都能反推：
   *   - 卖出被软删且未落地 → 读侧虚拟回补（+qty/+cost），写侧按比例加回批次行；
   *   - 卖出被恢复但已落地  → 读侧虚拟扣减，写侧按比例再扣回批次行。
   * 全程幂等，且不需要改动仓储层（软删只翻 `transactions.is_deleted`，这里靠延迟同步自愈）。
   */
  private async getSellMarkers(l3SubjectId: number): Promise<{
    id: number; qty: number; unitCost: number; materialized: boolean; alive: boolean
  }[]> {
    // 没有 transaction_id 列（v2 老库）时无法把卖出记录归属到交易，直接视为无记录
    if (!(await this.lotHasTransactionId())) return []
    const rows = await this.db.query<{
      id: number; qty: number; unitCost: number; flag: number; isDeleted: number
    }>(
      `SELECT l.id as id, l.quantity as qty, l.unit_cost as unitCost,
              l.remaining_cost as flag, t.is_deleted as isDeleted
       FROM investment_lots l
       JOIN transactions t ON t.id = l.transaction_id AND t.tx_type = 'investment_sell'
       WHERE l.l3_subject_id = ? AND l.remaining_qty = 0`,
      [l3SubjectId]
    )
    return rows.map(r => ({
      id: Number(r.id),
      qty: roundQty(r.qty),
      unitCost: Number(r.unitCost) || 0,
      materialized: round2(r.flag) < 0,
      alive: Number(r.isDeleted) === 0,
    }))
  }

  /** 虚拟回补/扣减（只读）：把"已软删但还没落地"的卖出加回，把"已恢复但已落地"的卖出扣掉 */
  private async lotMarkerAdjustment(l3SubjectId: number): Promise<{ qty: number; cost: number }> {
    let qty = 0
    let cost = 0
    for (const m of await this.getSellMarkers(l3SubjectId)) {
      const markerCost = round2(m.qty * m.unitCost)
      if (!m.alive && !m.materialized) { qty += m.qty; cost += markerCost }
      else if (m.alive && m.materialized) { qty -= m.qty; cost -= markerCost }
    }
    return { qty: roundQty(qty), cost: round2(cost) }
  }

  /** 写侧同步：把虚拟调整落地到批次行（幂等），在事务内调用 */
  private async materializeSellMarkers(l3SubjectId: number): Promise<void> {
    for (const m of await this.getSellMarkers(l3SubjectId)) {
      const markerCost = round2(m.qty * m.unitCost)
      if (!m.alive && !m.materialized) {
        await this.adjustLotRows(l3SubjectId, m.qty, markerCost)
        await this.db.execute('UPDATE investment_lots SET remaining_cost = -1 WHERE id = ?', [m.id])
      } else if (m.alive && m.materialized) {
        await this.adjustLotRows(l3SubjectId, -m.qty, -markerCost)
        await this.db.execute('UPDATE investment_lots SET remaining_cost = 0 WHERE id = ?', [m.id])
      }
    }
  }

  /** 按比例给活跃批次加/减 (dQty, dCost)；没有存量持仓时建一条无归属批次承载回补 */
  private async adjustLotRows(l3SubjectId: number, dQty: number, dCost: number): Promise<void> {
    if (Math.abs(dQty) < 0.00005 && Math.abs(dCost) < 0.005) return
    const sum = await this.db.queryOne<{ q: number | null; c: number | null }>(
      `SELECT SUM(l.remaining_qty) as q, SUM(l.remaining_cost) as c
       FROM investment_lots l
       WHERE l.l3_subject_id = ? AND l.remaining_qty > 0 AND ${JournalEntryBuilder.ACTIVE_LOT}`,
      [l3SubjectId]
    )
    const q = roundQty(sum?.q ?? 0)
    const c = round2(sum?.c ?? 0)

    if (!(q > 0)) {
      if (dQty <= 0) return
      const unit = round2(dCost / dQty)
      await this.db.insert(
        `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [l3SubjectId, this.safeDate(new Date().toISOString().slice(0, 10)),
         roundQty(dQty), unit, roundQty(dQty), round2(dCost)]
      )
      return
    }

    const kQ = (q + dQty) / q
    const kC = c > 0 ? (c + dCost) / c : 1
    await this.db.execute(
      `UPDATE investment_lots
       SET remaining_qty = ROUND(remaining_qty * ?, 4), remaining_cost = ROUND(remaining_cost * ?, 2)
       WHERE l3_subject_id = ? AND remaining_qty > 0
         AND (transaction_id IS NULL
              OR transaction_id IN (SELECT id FROM transactions WHERE is_deleted = 0))`,
      [kQ, kC, l3SubjectId]
    )
  }

  /** 卖出记录行（不参与持仓汇总，只承载卖出量与结转成本） */
  private async insertSellMarker(
    txId: number, l3SubjectId: number, sellQty: number, releasedCost: number, date: string,
  ): Promise<void> {
    if (!(sellQty > 0)) return
    await this.db.insert(
      `INSERT INTO investment_lots
        (transaction_id, l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
      [txId, l3SubjectId, date, roundQty(sellQty), Math.round((releasedCost / sellQty) * 1e6) / 1e6]
    )
  }

  /**
   * `investment_lots.transaction_id` 是否已由 schema v3 迁移补齐（结果缓存）。
   *
   * 探测只做"兼容旧快照"，不允许变成掩盖未迁移的静音开关：
   * - PRAGMA 读不出来 → 直接抛错（宁可让用户看到"请重启完成迁移"，也不猜着删批次）；
   * - 列确实不存在（v2 老库在本次编辑时还没迁移）→ 返回 false，由 clearSideEffects 发告警。
   */
  private lotTxIdColumn: boolean | null = null
  private async lotHasTransactionId(): Promise<boolean> {
    if (this.lotTxIdColumn !== null) return this.lotTxIdColumn
    let cols: { name: string }[]
    try {
      cols = await this.db.query<{ name: string }>('PRAGMA table_info(investment_lots)')
    } catch (e) {
      throw new Error(
        '无法读取 investment_lots 结构（PRAGMA table_info 失败）：'
        + `请重启应用以触发 schema v3 迁移后再操作投资交易。原始错误：${(e as Error).message}`
      )
    }
    if (!cols || cols.length === 0) {
      throw new Error('无法读取 investment_lots 结构（表不存在或不可读）：请重启应用以完成数据库初始化')
    }
    this.lotTxIdColumn = cols.some(c => c.name === 'transaction_id')
    return this.lotTxIdColumn
  }

  /**
   * 买入数量推导（保留 4 位小数：场内 A 股是整数，场外基金/理财常见 2~4 位）。
   * 显式 quantity 优先；否则用 总金额 ÷ 单价；都拿不到时按 1 股（老行为）。
   */
  private deriveQuantity(input: JournalInput): number {
    const raw = input.quantity && input.quantity > 0
      ? input.quantity
      : input.unitPrice && input.unitPrice > 0
        ? input.amount / input.unitPrice
        : 1
    const q = Math.round(raw * 1e4) / 1e4
    return q > 0 ? q : 1
  }

  private async persistInvestmentLot(txId: number, input: JournalInput): Promise<void> {
    const l3 = input.l3SubjectId
    if (!l3) return // 没有归集账户就无法建批次，但不影响分录本身
    // 数量推导：显式数量 > 总金额/单价 > 1 股。
    // 旧实现只认显式数量，而投资买入表单只填「单价 + 总金额」（没有数量框），
    // 于是每次买入都建出 1 股、单价=用户输入的单价、成本却是总金额的批次 ——
    // 卖出时按 1 股算持仓，"卖出 1000 股超过持仓 1"直接卡死（2026-12-05 桌面实测）。
    const qty = this.deriveQuantity(input)
    const unitCost = round2(
      input.unitPrice && input.unitPrice > 0 ? input.unitPrice : input.amount / (qty || 1)
    )
    const cost = round2(input.amount)
    const date = this.safeDate(input.txDate)

    // C-2①：编辑买入时必须保留"已卖掉的那部分"，不能把 remaining 重置成全量
    const carry = this.lotCarry
    this.lotCarry = null
    let remainingQty = qty
    let remainingCost = cost
    if (carry && carry.soldQty > 0) {
      if (qty + 0.0001 < carry.soldQty) {
        throw new Error(
          `新数量 ${qty} 小于已卖出数量 ${carry.soldQty}，无法编辑这笔买入（请先处理对应的卖出记录）`
        )
      }
      remainingQty = Math.round((qty - carry.soldQty) * 1e4) / 1e4
      // 成本守恒：已结转给卖出交易的成本不能凭空消失，否则剩余股份卖完账面仍留一块资产
      remainingCost = round2(cost - carry.soldCost)
      if (remainingCost < -0.005) {
        throw new Error(
          `新金额 ${cost} 小于该买入已结转的成本 ${carry.soldCost}，无法编辑（对应卖出记录的损益会失真）`
        )
      }
      remainingCost = Math.max(0, remainingCost)
    }

    if (await this.lotHasTransactionId()) {
      await this.db.insert(
        `INSERT INTO investment_lots
          (transaction_id, l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [txId, l3, date, qty, unitCost, remainingQty, remainingCost]
      )
      return
    }

    await this.db.insert(
      `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [l3, date, qty, unitCost, remainingQty, remainingCost]
    )
  }

  /**
   * C-2②：卖出 = 先把"作废卖出"的回补落地 → 再按比例折减活跃批次 → 最后记一条卖出记录。
   * 卖出记录让"卖出量/结转成本"成为持久数据，软删/恢复卖出才能真正回补（见 getSellMarkers 注释）。
   */
  private async persistInvestmentSell(txId: number, input: JournalInput): Promise<void> {
    const l3 = input.l3SubjectId
    if (!l3) return
    const before = await this.getLotSummary(l3)
    const sellQty = input.quantity && input.quantity > 0
      ? Math.min(roundQty(input.quantity), before.totalQty)
      : before.totalQty
    const ratio = before.totalQty > 0 ? sellQty / before.totalQty : 0
    const releasedCost = round2(before.totalCost * ratio)

    await this.materializeSellMarkers(l3)
    await this.reduceLots(l3, input.quantity)
    if (await this.lotHasTransactionId()) {
      await this.insertSellMarker(txId, l3, sellQty, releasedCost, this.safeDate(input.txDate))
    }
  }

  private async persistAmortizationSchedule(txId: number, input: JournalInput): Promise<void> {
    const prepaid = round2(input.prepaidAmount ?? 0)
    if (prepaid <= 0) return
    const months = this.estimatePrepaidMonths(input)
    if (months <= 0) return

    // JE-06: 用真实 txId；l3SubjectId 为空时退到付款账户，保证计划仍有归集对象
    const l3 = input.l3SubjectId ?? input.accountId ?? null
    if (!l3) return

    await this.db.insert(
      `INSERT INTO amortization_schedules
        (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        txId, l3, prepaid, months,
        round2(prepaid / months), months,
        assertFullDate(fullDate(input.txDate)),
      ]
    )
  }

  private async persistAssetPurchaseSideEffects(txId: number, input: JournalInput): Promise<void> {
    const months = Number(input.depreciationMonths ?? 0)
    if (!(months > 0)) return

    const subject = await this.subjectRepo.findById(input.subjectId)
    if (!subject) return
    const depCode = DEPRECIATION_SUBJECT_BY_ASSET_CODE[subject.code]
    if (!depCode) return // 该资产科目不计提折旧

    let assetAccountId = input.l3SubjectId ?? null
    // 用户填了「资产名称」就必须用它：旧实现只认 note，没写备注时账户名变成「固定资产」、
    // 折旧配置名变成科目名（电子设备），用户在账户列表里根本认不出这是自己刚买的那台电脑。
    const typedName = String(input.assetName ?? '').trim()
    if (!assetAccountId) {
      const assetName = typedName || input.note || '固定资产'
      const subjectCode = await this.accountRepo.getNextSubjectCode(input.subjectId)
      assetAccountId = await this.accountRepo.create({
        name: assetName,
        subjectCode,
        accountType: 'fixed_asset',
        subjectId: input.subjectId,
      })
    } else {
      // 明着选了「已有资产账户」：如果它已经在计提折旧，这次购置会覆盖掉原配置
      // （depreciation_configs.account_id 是 UNIQUE，下面要 DELETE + INSERT），
      // 等于把上一台设备的原值/期数悄悄改掉。宁可炸掉让用户另建资产。
      // 编辑路径不受影响：`update()` 会先 clearSideEffects 把本交易的配置删掉。
      const existing = await this.db.queryOne<{ id: number }>(
        'SELECT id FROM depreciation_configs WHERE account_id = ?', [assetAccountId]
      )
      if (existing) {
        throw new Error('该资产账户已在计提折旧，不能再叠加购置（会把原折旧配置覆盖掉）；'
          + '请另填新的「资产名称」购置，或先到折旧管理终止原配置')
      }
    }

    const depSubjId = await this.resolve.id(depCode)
    const assetName = typedName || input.note || subject.name || '固定资产'

    // account_id UNIQUE：先删后建，编辑多少次都只有一行（JE-07）
    await this.db.execute('DELETE FROM depreciation_configs WHERE account_id = ?', [assetAccountId])
    await this.db.insert(
      `INSERT INTO depreciation_configs
        (account_id, asset_name, original_value, residual_value, useful_months, method, depreciation_subject_id, start_date, is_active)
       VALUES (?, ?, ?, ?, ?, 'straight_line', ?, ?, 1)`,
      [
        assetAccountId, assetName, round2(input.amount), round2(input.residualValue ?? 0),
        Math.trunc(months), depSubjId, assertFullDate(fullDate(input.txDate)),
      ]
    )

    // 把资产账户回填到主表与购置分录，WP-E 按 l3 归集累计折旧才有依据（JE-12）
    await this.db.execute('UPDATE transactions SET l3_subject_id = ? WHERE id = ?', [assetAccountId, txId])
    await this.db.execute(
      `UPDATE journal_entries SET l3_subject_id = ?
       WHERE transaction_id = ? AND subject_id = ? AND direction = 'debit'`,
      [assetAccountId, txId, input.subjectId]
    )
  }

  /**
   * 处置固定资产 → 折旧配置终止。
   *
   * 第四轮 P1：这里必须写 `is_active = 2`（"因处置终止"）而不是 0。
   * 0 留给"用户显式停用 / 提前终止"（永久有效）；2 让 `DepreciationService` 能派生：
   * 处置交易被软删/永久删后自动恢复可折旧，恢复处置后自动重新终止（且天然幂等）。
   * 旧实现写 0，处置被删掉后配置永远停在 0 → 该资产永久不再计提，用户无从发现。
   */
  private async persistAssetDisposeSideEffects(input: JournalInput): Promise<void> {
    if (!input.l3SubjectId) return
    await this.db.execute(
      'UPDATE depreciation_configs SET is_active = 2 WHERE account_id = ?',
      [input.l3SubjectId]
    )
  }

  // ================================================================
  // 输入归一化 / 校验
  // ================================================================

  /**
   * 统一入口解析（JE-09 / JE-10 / JE-11）：
   * - 日期收敛到 10 字符；
   * - 金额 round2；
   * - subjectId<=0 不再静默写 0，先按分拆/账户回推，仍拿不到就抛错；
   * - 分拆合计必须等于表单金额。
   */
  private async normalize(raw: JournalInput, old?: Transaction | null): Promise<JournalInput> {
    const input: JournalInput = { ...raw }
    input.txDate = assertFullDate(fullDate(raw.txDate))
    // R2 发现的 `Infinity` 入账：`round2` 会把非有限数收成 0，看起来"被拦住了"，
    // 但 1e13 这种有限巨值照样能进库；`SUM()` 一旦遇到 Infinity 就永久污染报表。
    // 所以在收口之前先做**有限数 + 量级 + 符号**的硬校验（与导入侧 checkAmount 同阈值）。
    input.amount = round2(assertFiniteAmount('金额', raw.amount))
    for (const [label, value] of [
      ['税前工资', raw.grossAmount],
      ['税费', raw.taxAmount],
      ['社保', raw.socialAmount],
      ['利息', raw.interestAmount],
      ['本金', raw.principalAmount],
      ['押金', raw.depositAmount],
      ['待摊金额', raw.prepaidAmount],
      ['处置收款', raw.disposalProceeds],
      ['市值', raw.marketValue],
      ['数量', raw.quantity],
      ['单价', raw.unitPrice],
      ['原始成本', raw.originalCost],
    ] as [string, unknown][]) {
      if (value === undefined || value === null) continue
      assertFiniteAmount(label, value)
    }
    input.accountId = raw.accountId ?? null
    input.l3SubjectId = raw.l3SubjectId ?? null
    input.toAccountId = raw.toAccountId ?? null
    input.toSubjectId = raw.toSubjectId ?? null
    input.note = raw.note ?? null

    if (raw.splits) {
      input.splits = raw.splits.map((s, i) => ({
        subjectId: Number(s.subjectId) || 0,
        l3SubjectId: s.l3SubjectId ?? null,
        amount: round2(assertFiniteAmount(`分拆第 ${i + 1} 项金额`, s.amount)),
        note: s.note,
      }))
    }

    const hasSplits = !!input.splits && input.splits.length > 0
    if (!(input.amount > 0) && !hasSplits && !((raw.marketValue ?? 0) > 0)) {
      throw new Error('金额必须大于 0')
    }

    if (hasSplits) {
      // JE-10: 分拆合计必须等于表单金额
      assertSplitAmount(input.splits!, input.amount)
    }

    // JE-09: 入口解析科目，绝不让 subjectId=0 的分录落库
    let subjectId = Number(raw.subjectId) || 0
    if (subjectId <= 0 && hasSplits) subjectId = input.splits![0].subjectId
    // 先按三级明细（= accounts.id）回推：投资买入/卖出、估值调整、资产处置、购置
    // 这类交易的科目本来就只能来自"选了哪个投资品/资产账户"，不能退到付款账户的科目 ——
    // 退到付款账户会让「买 ETF」记成「Dr 活期存款」，投资资产永远不增加（2026-12-05 桌面实测）。
    if (subjectId <= 0 && input.l3SubjectId) subjectId = await this.getAccountSubjectId(input.l3SubjectId)
    if (subjectId <= 0 && input.accountId) subjectId = await this.getAccountSubjectId(input.accountId)
    if (!(subjectId > 0)) throw new Error('科目不能为空：subjectId<=0 且无法从分拆/账户回推')
    input.subjectId = subjectId

    // 编辑时可折旧/可归集资产沿用原交易的资产账户，避免重复建账户（JE-07）
    if (!input.l3SubjectId && old?.l3SubjectId && old.txType === input.txType) {
      if (input.txType === 'asset_purchase' || input.txType === 'asset_dispose'
        || input.txType === 'investment_buy' || input.txType === 'investment_sell'
        || input.txType === 'valuation_adjust') {
        input.l3SubjectId = old.l3SubjectId
      }
    }

    return input
  }

  /**
   * JE-08: `transactions.amount` 存"该类型明确的语义金额"，
   * 而不是表单原值 —— 工资=税前 gross、分拆=分项合计、资产处置=实收 proceeds。
   */
  private semanticAmount(input: JournalInput): number {
    switch (input.txType) {
      case 'salary':
        return round2(input.grossAmount ?? input.amount)
      case 'expense':
        return input.splits && input.splits.length > 0
          ? round2(splitTotal(input.splits))
          : round2(input.amount)
      case 'asset_dispose':
        return round2(input.disposalProceeds ?? input.amount)
      case 'valuation_adjust':
        return round2(input.marketValue ?? input.amount)
      case 'loan_repay': {
        const plan = this.loanRepayPlan(input)
        return plan.total
      }
      default:
        return round2(input.amount)
    }
  }

  /** 空分录（估值无变化等）不允许建交易（JE-04） */
  private assertUsable(entries: BuiltEntry[], input: JournalInput): void {
    if (entries.length === 0) {
      if (input.txType === 'valuation_adjust') {
        throw new Error('估值未发生变化（目标市值 = 当前账面价值），无需调整')
      }
      throw new Error('未生成任何会计分录，交易未创建')
    }
  }

  // ================================================================
  // 路由
  // ================================================================

  /** 纯函数：只读库、只返回分录数组，绝不写库 */
  async buildEntries(input: JournalInput): Promise<BuiltEntry[]> {
    const entries = await this.route(input)
    for (const e of entries) {
      e.amount = round2(e.amount)
      if (e.accountId !== undefined) e.accountId = e.accountId ?? null
      if (e.l3SubjectId !== undefined) e.l3SubjectId = e.l3SubjectId ?? null
    }
    return entries.filter(e => e.amount > 0)
  }

  private async route(input: JournalInput): Promise<BuiltEntry[]> {
    switch (input.txType) {
      case 'income':            return this.buildIncome(input)
      case 'expense':           return this.buildExpense(input)
      case 'transfer':          return this.buildTransfer(input)
      case 'salary':            return this.buildSalary(input)
      case 'investment_buy':    return this.buildInvestmentBuy(input)
      case 'investment_sell':   return this.buildInvestmentSell(input)
      case 'valuation_adjust':  return this.buildValuationAdjust(input)
      case 'loan_receive':      return this.buildLoanReceive(input)
      case 'loan_repay':        return this.buildLoanRepay(input)
      case 'prepaid_amortize':  return this.buildPrepaidAmortize(input)
      case 'asset_purchase':    return this.buildAssetPurchase(input)
      case 'asset_dispose':     return this.buildAssetDispose(input)
      case 'credit_card_spend': return this.buildCreditCardSpend(input)
      case 'credit_card_repay': return this.buildCreditCardRepay(input)
      default: throw new Error(`未知交易类型：${(input as JournalInput).txType}`)
    }
  }

  // ================================================================
  // 分录模板
  // ================================================================

  // 收入: Dr 现金/存款 → Cr 收入科目
  private async buildIncome(input: JournalInput): Promise<BuiltEntry[]> {
    const accSub = await this.requireAccountSubject(input.accountId, '收入')
    const amount = round2(input.amount)
    return [
      dr(accSub, amount, input.accountId),
      cr(input.subjectId, amount, null, input.l3SubjectId),
    ]
  }

  // 支出 (支持分拆): Dr 费用科目(s) → Cr 现金/存款
  private async buildExpense(input: JournalInput): Promise<BuiltEntry[]> {
    const accSub = await this.requireAccountSubject(input.accountId, '支出')

    if (input.splits && input.splits.length > 0) {
      const entries: BuiltEntry[] = input.splits.map(s =>
        dr(s.subjectId, s.amount, null, s.l3SubjectId ?? null)
      )
      const total = splitTotal(input.splits)
      entries.push(cr(accSub, total, input.accountId))
      return entries
    }

    const amount = round2(input.amount)
    return [
      dr(input.subjectId, amount, null, input.l3SubjectId),
      cr(accSub, amount, input.accountId),
    ]
  }

  // 转账: Dr 目标账户 → Cr 来源账户
  private async buildTransfer(input: JournalInput): Promise<BuiltEntry[]> {
    const fromSub = await this.requireAccountSubject(input.accountId, '转账（转出）')
    const toSub = await this.requireAccountSubject(input.toAccountId, '转账（转入）')
    if (input.accountId === input.toAccountId) throw new Error('转出与转入不能是同一个账户')
    const amount = round2(input.amount)
    return [
      dr(toSub, amount, input.toAccountId),
      cr(fromSub, amount, input.accountId),
    ]
  }

  // 发工资: Dr 现金(实发) + 税费 + 社保 → Cr 工资收入(税前)
  private async buildSalary(input: JournalInput): Promise<BuiltEntry[]> {
    const gross = round2(input.grossAmount ?? input.amount)
    const tax = round2(input.taxAmount ?? 0)
    const social = round2(input.socialAmount ?? 0)
    if (tax < 0 || social < 0) throw new Error('税费/社保不能为负')
    if (tax + social > gross + BALANCE_TOLERANCE) {
      throw new Error(`工资拆分不自洽：税费 ${tax} + 社保 ${social} > 税前 ${gross}`)
    }
    const accSub = await this.requireAccountSubject(input.accountId, '工资')

    const entries: BuiltEntry[] = [
      dr(accSub, gross - tax - social, input.accountId),
      cr(input.subjectId, gross, null, input.l3SubjectId),
    ]
    if (tax > 0) entries.push(dr(await this.resolve.id('50803'), tax))
    if (social > 0) entries.push(dr(await this.resolve.id('50804'), social))
    return entries
  }

  // 投资买入: Dr 投资资产 → Cr 现金/存款
  private async buildInvestmentBuy(input: JournalInput): Promise<BuiltEntry[]> {
    const accSub = await this.requireAccountSubject(input.accountId, '投资买入')
    const amount = round2(input.amount)
    return [
      dr(input.subjectId, amount, null, input.l3SubjectId),
      cr(accSub, amount, input.accountId),
    ]
  }

  /**
   * 投资卖出。
   * JE-01: 估值储备回冲必须成对（dr 303 / cr 40201），两条都带 l3，
   * 否则 `getValuationReserve` 看不见、借贷差恒等于 revAmt、每次卖都重复冲。
   */
  private async buildInvestmentSell(input: JournalInput): Promise<BuiltEntry[]> {
    const l3 = input.l3SubjectId
    if (!l3) throw new Error('投资卖出必须指定投资账户（l3SubjectId）')

    const { totalCost, totalQty } = await this.getLotSummary(l3)
    if (!(totalQty > 0)) throw new Error('该投资没有可卖出的持仓（investment_lots 为空）')

    const sellQty = input.quantity && input.quantity > 0 ? round2(input.quantity) : totalQty
    if (sellQty > totalQty + BALANCE_TOLERANCE) {
      throw new Error(`卖出数量 ${sellQty} 超过持仓 ${totalQty}`)
    }

    const sellRatio = sellQty / totalQty
    const sellCost = round2(totalCost * sellRatio)
    const reserveShare = round2((await this.getValuationReserve(l3)) * sellRatio)
    const amount = round2(input.amount)
    const accSub = await this.requireAccountSubject(input.accountId, '投资卖出')

    const reserveId = await this.resolve.id('30300')
    const gainSub = await this.resolve.id('40201')
    const entries: BuiltEntry[] = []

    // 1) 储备回冲：成对写，且必须带 l3（否则下次卖出会重复回冲）
    if (reserveShare > 0) {
      entries.push(dr(reserveId, reserveShare, null, l3))
      entries.push(cr(gainSub, reserveShare, null, l3))
    } else if (reserveShare < 0) {
      entries.push(cr(reserveId, -reserveShare, null, l3))
      entries.push(dr(gainSub, -reserveShare, null, l3))
    }

    // 2) 现金流入 + 投资资产按"账面价值"转出（成本 + 该笔对应的估值储备）
    entries.push(dr(accSub, amount, input.accountId))
    entries.push(cr(input.subjectId, round2(sellCost + reserveShare), null, l3))

    // 3) 处置损益（相对账面价值）
    const gain = round2(amount - (sellCost + reserveShare))
    if (gain > 0) entries.push(cr(gainSub, gain, null, l3))
    else if (gain < 0) entries.push(dr(gainSub, -gain, null, l3))

    return entries
  }

  /**
   * 估值调整。
   * JE-04: 用「目标市值 − 当前账面价值（成本 + 已计提储备）」的**增量**，
   * 不是「市值 − 原始成本」的累计差；增量 0 就不建交易。
   */
  private async buildValuationAdjust(input: JournalInput): Promise<BuiltEntry[]> {
    const l3 = input.l3SubjectId
    if (!l3) throw new Error('估值调整必须指定投资账户（l3SubjectId）')

    const { totalCost } = await this.getLotSummary(l3)
    const reserve = await this.getValuationReserve(l3)
    const bookValue = round2(totalCost + reserve)
    const target = round2(input.marketValue ?? input.amount)
    const diff = round2(target - bookValue)
    if (Math.abs(diff) < BALANCE_TOLERANCE) return []

    const reserveId = await this.resolve.id('30300')
    return diff > 0
      ? [dr(input.subjectId, diff, null, l3), cr(reserveId, diff, null, l3)]
      : [dr(reserveId, -diff, null, l3), cr(input.subjectId, -diff, null, l3)]
  }

  // 借款: Dr 现金/存款 → Cr 负债科目
  private async buildLoanReceive(input: JournalInput): Promise<BuiltEntry[]> {
    const accSub = await this.requireAccountSubject(input.accountId, '借款')
    const amount = round2(input.amount)
    return [
      dr(accSub, amount, input.accountId),
      cr(input.subjectId, amount, null, input.l3SubjectId),
    ]
  }

  /**
   * 还贷: Dr 利息支出 + Dr 负债(本金) → Cr 现金/存款(本金+利息)
   * JE-05: 本金缺省 = 还款总额 − 利息；三者不自洽直接抛错。
   */
  private async buildLoanRepay(input: JournalInput): Promise<BuiltEntry[]> {
    const { principal, interest, total } = this.loanRepayPlan(input)
    const accSub = await this.requireAccountSubject(input.accountId, '还款')
    const entries: BuiltEntry[] = []
    if (interest > 0) entries.push(dr(await this.resolve.id('50801'), interest))
    entries.push(dr(input.subjectId, principal, null, input.l3SubjectId))
    entries.push(cr(accSub, total, input.accountId))
    return entries
  }

  private loanRepayPlan(input: JournalInput): { principal: number; interest: number; total: number } {
    const interest = round2(input.interestAmount ?? 0)
    if (interest < 0) throw new Error('利息不能为负')

    const formAmount = round2(input.amount)
    const explicitPrincipal = input.principalAmount != null && input.principalAmount > 0

    if (explicitPrincipal) {
      const principal = round2(input.principalAmount!)
      const total = round2(principal + interest)
      if (formAmount > 0 && Math.abs(formAmount - total) >= BALANCE_TOLERANCE) {
        throw new Error(`还款金额不自洽：本金 ${principal} + 利息 ${interest} ≠ 还款总额 ${formAmount}`)
      }
      return { principal, interest, total }
    }

    if (!(formAmount > 0)) throw new Error('还款金额必须大于 0')
    const principal = round2(formAmount - interest)
    if (principal <= 0) throw new Error(`利息 ${interest} 不小于还款总额 ${formAmount}`)
    return { principal, interest, total: formAmount }
  }

  // 预付摊提: Dr 当月费用 + 待摊费用 + 押金 → Cr 现金
  private async buildPrepaidAmortize(input: JournalInput): Promise<BuiltEntry[]> {
    const deposit = round2(input.depositAmount ?? 0)
    const prepaid = round2(input.prepaidAmount ?? 0)
    const total = round2(input.amount)
    const curExp = round2(total - deposit - prepaid)
    if (curExp < 0) {
      throw new Error(`预付摊提拆分不自洽：待摊 ${prepaid} + 押金 ${deposit} > 支付总额 ${total}`)
    }
    const accSub = await this.requireAccountSubject(input.accountId, '预付摊提')

    const entries: BuiltEntry[] = []
    if (curExp > 0) entries.push(dr(input.subjectId, curExp, null, input.l3SubjectId))
    if (prepaid > 0) entries.push(dr(await this.resolve.id('14100'), prepaid, null, input.l3SubjectId))
    if (deposit > 0) entries.push(dr(await this.resolve.id('14200'), deposit))
    entries.push(cr(accSub, total, input.accountId))
    return entries
  }

  // 购置固定资产: Dr 固定资产 → Cr 现金/存款（副作用见 persistAssetPurchaseSideEffects）
  private async buildAssetPurchase(input: JournalInput): Promise<BuiltEntry[]> {
    const accSub = await this.requireAccountSubject(input.accountId, '购置固定资产')
    const amount = round2(input.amount)
    return [
      dr(input.subjectId, amount, null, input.l3SubjectId),
      cr(accSub, amount, input.accountId),
    ]
  }

  /**
   * 资产处置: Dr 现金 + Dr 累计折旧 ± 损益 → Cr 固定资产原值
   * JE-12: 累计折旧只取该资产账户名下的分录（l3 = 资产账户 id），不是整个 151xx 科目。
   */
  private async buildAssetDispose(input: JournalInput): Promise<BuiltEntry[]> {
    const l3 = input.l3SubjectId
    if (!l3) throw new Error('资产处置必须指定资产账户（l3SubjectId）')

    const assetValue = round2(input.amount)
    if (!(assetValue > 0)) throw new Error('资产原值必须大于 0')

    const proceeds = round2(input.disposalProceeds ?? 0)
    if (proceeds < 0) throw new Error('处置收款不能为负')
    if (proceeds > 0 && !input.accountId) throw new Error('资产处置有收款时必须指定收款账户')

    const depSubjId = await this.getDepreciationSubjectId(l3)
    const depBalance = depSubjId ? await this.getAccumulatedDepreciation(depSubjId, l3) : 0
    if (depBalance > assetValue + BALANCE_TOLERANCE) {
      throw new Error(`该资产累计折旧 ${depBalance} 大于原值 ${assetValue}`)
    }

    const netBookValue = round2(assetValue - depBalance)
    const pnl = round2(proceeds - netBookValue) // >0 处置收益 / <0 处置损失

    const entries: BuiltEntry[] = []
    if (proceeds > 0 && input.accountId) {
      entries.push(dr(await this.getAccountSubjectId(input.accountId), proceeds, input.accountId))
    }
    if (depBalance > 0 && depSubjId) entries.push(dr(depSubjId, depBalance, null, l3))
    entries.push(cr(input.subjectId, assetValue, null, l3))

    const pnlSub = await this.resolve.id('50703')
    if (pnl > 0) entries.push(cr(pnlSub, pnl))
    else if (pnl < 0) entries.push(dr(pnlSub, -pnl))
    return entries
  }

  // 信用卡消费: Dr 费用 → Cr 信用卡负债
  private async buildCreditCardSpend(input: JournalInput): Promise<BuiltEntry[]> {
    const creditSub = await this.resolve.id('20100')
    const amount = round2(input.amount)
    return [
      dr(input.subjectId, amount, null, input.l3SubjectId),
      cr(creditSub, amount, input.accountId),
    ]
  }

  // 信用卡还款: Dr 信用卡负债 → Cr 现金/存款
  private async buildCreditCardRepay(input: JournalInput): Promise<BuiltEntry[]> {
    const creditSub = await this.resolve.id('20100')
    const accSub = await this.requireAccountSubject(input.toAccountId, '信用卡还款（付款账户）')
    const amount = round2(input.amount)
    return [
      dr(creditSub, amount, input.accountId),
      cr(accSub, amount, input.toAccountId),
    ]
  }

  // ================================================================
  // 持久化
  // ================================================================

  /**
   * JE-03: 事务包装。sql.js 不支持嵌套 BEGIN —— 已经在外层事务里时直接复用，
   * 由外层服务（recurring / setup）负责提交与回滚。
   */
  private async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const alreadyInTx = this.txDepth > 0 || (this.db as unknown as { inTransaction?: boolean }).inTransaction === true
    if (alreadyInTx) return fn()

    this.txDepth++
    try {
      return await this.db.transaction(fn)
    } finally {
      this.txDepth--
    }
  }

  private async saveTransaction(input: JournalInput): Promise<number> {
    return this.txRepo.create({
      txType: input.txType,
      txDate: assertFullDate(input.txDate),
      amount: this.semanticAmount(input),
      subjectId: input.subjectId,
      l3SubjectId: input.l3SubjectId ?? null,
      accountId: input.accountId ?? null,
      toAccountId: input.toAccountId ?? null,
      toSubjectId: input.toSubjectId ?? null,
      note: input.note ?? null,
    })
  }

  private async persistEntries(txId: number, entries: BuiltEntry[], entryDate: string): Promise<void> {
    const date = assertFullDate(assertFullDate(fullDate(entryDate)))
    for (const e of entries) {
      await this.txRepo.insertJournalEntry({
        transactionId: txId,
        accountId: e.accountId ?? null,
        subjectId: e.subjectId,
        l3SubjectId: e.l3SubjectId ?? null,
        direction: e.direction,
        amount: round2(e.amount),
        entryDate: date,
      })
    }
  }

  // ================================================================
  // Helpers (全部只读)
  // ================================================================

  private async requireAccountSubject(
    accountId: number | null | undefined,
    scene: string,
  ): Promise<number> {
    if (!accountId) throw new Error(`${scene}必须指定资金账户`)
    return this.getAccountSubjectId(accountId)
  }

  private async getAccountSubjectId(accountId: number): Promise<number> {
    const account = await this.accountRepo.findById(accountId)
    if (!account) throw new Error(`账户 ${accountId} 不存在`)
    return account.subjectId
  }

  /**
   * 估值储备（30300）余额，贷方为正（与分录方向一致）。
   * 必须排除已软删除的交易 —— 否则删掉「估值调整」后储备仍被算进去，
   * 卖出时会重复回冲，投资资产被冲成负数、收益虚增（审查 C 的 V1）。
   */
  private async getValuationReserve(l3SubjectId: number): Promise<number> {
    const reserveId = await this.resolve.id('30300')
    const result = await this.db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.subject_id = ? AND je.l3_subject_id = ?`,
      [reserveId, l3SubjectId]
    )
    return round2(result?.bal ?? 0)
  }

  private async getDepreciationSubjectId(assetAccountId: number): Promise<number | null> {
    const account = await this.accountRepo.findById(assetAccountId)
    if (!account) return null
    const subject = await this.subjectRepo.findById(account.subjectId)
    if (!subject) return null
    const depCode = DEPRECIATION_SUBJECT_BY_ASSET_CODE[subject.code]
    return depCode ? await this.resolve.id(depCode) : null
  }

  /**
   * JE-12: 按「累计折旧科目 + 该资产账户」聚合，而不是整个 151xx。
   * 审查 C 的 P0-2：这里必须与报表口径一致地排除软删除交易，否则删掉一期折旧凭证后
   * 处置资产会按"含已删凭证"的累计折旧去借 151xx → 累计折旧变借方、净值变负数、
   * 资产负债表直接不平。
   */
  private async getAccumulatedDepreciation(
    depreciationSubjectId: number,
    assetAccountId?: number | null,
  ): Promise<number> {
    const result = assetAccountId
      ? await this.db.queryOne<{ bal: number | null }>(
        `SELECT SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE -je.amount END) as bal
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
         WHERE je.subject_id = ? AND je.l3_subject_id = ?`,
        [depreciationSubjectId, assetAccountId]
      )
      : await this.db.queryOne<{ bal: number | null }>(
        `SELECT SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE -je.amount END) as bal
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
         WHERE je.subject_id = ?`,
        [depreciationSubjectId]
      )
    return round2(Math.abs(result?.bal ?? 0))
  }

  /**
   * 活跃持仓汇总。
   * 审查 C 的 P0-1：批次必须跟交易生命周期走 —— 买入交易被软删后，它的批次不能再算作持仓，
   * 否则用户能把"已经不存在的持仓"卖出去：现金凭空增加、投资资产被冲成负数、
   * 凭空多出一笔投资收益，而资产负债表仍然显示平衡。
   * 历史批次（v3 之前 `transaction_id IS NULL`）无处归属，按"有效"处理。
   */
  private static readonly ACTIVE_LOT = `(l.transaction_id IS NULL
     OR l.transaction_id IN (SELECT id FROM transactions WHERE is_deleted = 0))`

  /**
   * 只读：某投资账户的当前持仓（已把「已软删但还没落地」/「已恢复」的卖出算进来）。
   * 这是账面上的真实持仓口径；`investment_lots` 行只是延迟同步的缓存。
   */
  async getInvestPosition(l3SubjectId: number): Promise<{ totalCost: number; totalQty: number }> {
    return this.getLotSummary(l3SubjectId)
  }

  private async getLotSummary(l3SubjectId: number): Promise<{ totalCost: number; totalQty: number }> {
    const result = await this.db.queryOne<{ cost: number | null; qty: number | null }>(
      `SELECT SUM(l.remaining_cost) as cost, SUM(l.remaining_qty) as qty
       FROM investment_lots l
       WHERE l.l3_subject_id = ? AND l.remaining_qty > 0
         AND ${JournalEntryBuilder.ACTIVE_LOT}`,
      [l3SubjectId]
    )
    // C-2②：把"已软删但还没落地"的卖出虚拟回补回来（纯读，不改库）
    const adj = await this.lotMarkerAdjustment(l3SubjectId)
    return {
      totalCost: round2((result?.cost ?? 0) + adj.cost),
      totalQty: roundQty((result?.qty ?? 0) + adj.qty),
    }
  }

  private async reduceLots(l3SubjectId: number, sellQuantity?: number): Promise<void> {
    const { totalQty } = await this.getLotSummary(l3SubjectId)
    if (!(totalQty > 0)) return
    const sellQty = sellQuantity && sellQuantity > 0 ? Math.min(sellQuantity, totalQty) : totalQty
    const ratio = Math.min(1, sellQty / totalQty)

    // 只冲减"活跃"批次（属于未删除交易的批次 + 无归属的历史批次），别动已删交易的批次
    const scope = `l3_subject_id = ? AND remaining_qty > 0
       AND (transaction_id IS NULL
            OR transaction_id IN (SELECT id FROM transactions WHERE is_deleted = 0))`
    if (ratio >= 1) {
      await this.db.execute(
        `UPDATE investment_lots SET remaining_qty = 0, remaining_cost = 0 WHERE ${scope}`,
        [l3SubjectId]
      )
    } else {
      await this.db.execute(
        `UPDATE investment_lots SET remaining_qty = ROUND(remaining_qty * (1 - ?), 4),
         remaining_cost = ROUND(remaining_cost * (1 - ?), 2) WHERE ${scope}`,
        [ratio, ratio, l3SubjectId]
      )
    }
  }

  /** 摊提期数估算：按"当期费用"倒推剩余期数，上限 24 期 */
  private estimatePrepaidMonths(input: JournalInput): number {
    const prepaid = round2(input.prepaidAmount ?? 0)
    if (prepaid <= 0) return 0
    const curExp = round2(input.amount - (input.depositAmount ?? 0) - prepaid)
    if (curExp <= 0) return 12 // 只剩待摊、没有当期费用 → 默认按 12 期摊销
    const months = Math.round(prepaid / curExp)
    return Math.max(1, Math.min(months, 24))
  }

  /** 已存在的历史日期用宽松模式：能解析就收敛，解析不了原样保留（只读用途） */
  private safeDate(value: string | null | undefined): string {
    try { return fullDate(value) } catch { return String(value ?? '') }
  }
}
