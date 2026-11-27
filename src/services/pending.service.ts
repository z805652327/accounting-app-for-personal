import type { IDatabase } from '@/database'
import type { PendingItem } from '@/types'
import { localDateString } from '@/utils/format'
import { DepreciationService } from './depreciation.service'
import { AmortizationService } from './amortization.service'
import { RecurringService } from './recurring.service'

/**
 * DP-09: `is_done` 的三种状态（沿用现有列，不改 schema）
 *   0  = 待处理
 *   1  = 已执行
 *   -1 = 已忽略（dismissed）
 *
 * 旧实现 `dismiss()` 直接 DELETE，`generateAll()` 又把所有未完成项删光重建 →
 * 忽略过的待办每次刷新都回来。现在忽略写 -1，重建时按
 * `(item_type, reference_id, due_date)` 跳过已忽略 / 已执行的行。
 */
const DONE_PENDING = 0
const DONE_EXECUTED = 1
const DONE_DISMISSED = -1

const itemKey = (itemType: string, referenceId: number, dueDate: string) =>
  `${itemType}|${referenceId}|${localDateString(dueDate)}`

export interface ExecuteAllResult {
  executed: number
  failed: { item: PendingItem; error: string }[]
}

export class PendingService {
  private depService: DepreciationService
  private amorService: AmortizationService
  private recService: RecurringService

  constructor(private db: IDatabase) {
    this.depService = new DepreciationService(db)
    this.amorService = new AmortizationService(db)
    this.recService = new RecurringService(db)
  }

  /** 生成全部待办（折旧 / 摊销 / 定期），保留已执行与已忽略的记录 */
  async generateAll(): Promise<PendingItem[]> {
    // 只清理「尚未处理」的待办，已执行(1)/已忽略(-1)的行保留下来作为去重依据
    await this.db.execute('DELETE FROM pending_items WHERE is_done = ?', [DONE_PENDING])

    const handled = await this.db.query<{ itemType: string; referenceId: number; dueDate: string }>(
      `SELECT item_type as itemType, reference_id as referenceId, due_date as dueDate
       FROM pending_items WHERE is_done <> ?`,
      [DONE_PENDING]
    )
    const skip = new Set(handled.map(h => itemKey(h.itemType, h.referenceId, h.dueDate)))

    const depItems = await this.depService.generatePendingItems()
    const amorItems = await this.amorService.generatePendingItems()
    const recItems = await this.recService.generatePendingItems()

    for (const item of [...depItems, ...amorItems, ...recItems]) {
      const key = itemKey(item.itemType, item.referenceId, item.dueDate)
      if (skip.has(key)) continue
      skip.add(key)

      await this.db.insert(
        `INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [item.itemType, item.referenceId, item.description, item.amount,
         localDateString(item.dueDate), DONE_PENDING]
      )
    }

    return this.getAll()
  }

  async getAll(): Promise<PendingItem[]> {
    return this.db.query<PendingItem>(
      'SELECT * FROM pending_items WHERE is_done = ? ORDER BY due_date',
      [DONE_PENDING]
    )
  }

  /**
   * 执行一条待办。
   * 审查 A/P2-2：入口先校验该行的状态 —— 已执行(1) / 已忽略(-1) / 不存在的待办都不能再入账，
   * 否则"忽略"只是从列表里消失，仍能通过旧引用重复扣钱。
   */
  async execute(item: PendingItem): Promise<void> {
    if (item.id) {
      const row = await this.db.queryOne<{ isDone: number }>(
        'SELECT is_done as isDone FROM pending_items WHERE id = ?', [item.id]
      )
      if (!row) throw new Error('待办不存在（可能已被清理）')
      const state = Number(row.isDone)
      if (state === DONE_DISMISSED) throw new Error('待办已忽略，不能执行')
      if (state !== DONE_PENDING) throw new Error('待办已执行过，不能重复入账')
    }

    switch (item.itemType) {
      case 'depreciation':
        await this.depService.executePending(item)
        break
      case 'amortization':
        await this.amorService.executePending(item)
        break
      case 'recurring':
        await this.recService.executePending(item)
        break
      default:
        throw new Error(`未知待办类型：${item.itemType}`)
    }
    await this.db.execute(
      'UPDATE pending_items SET is_done = ? WHERE id = ? AND is_done = ?',
      [DONE_EXECUTED, item.id, DONE_PENDING]
    )
  }

  /** 逐条执行；单条失败不阻断其余（返回失败的明细，方便上报而不是静默吞掉） */
  async executeAll(): Promise<ExecuteAllResult> {
    const items = await this.getAll()
    const result: ExecuteAllResult = { executed: 0, failed: [] }
    for (const item of items) {
      try {
        await this.execute(item)
        result.executed++
      } catch (e: any) {
        result.failed.push({ item, error: e?.message || String(e) })
      }
    }
    return result
  }

  /** DP-09: 忽略 = 打标记（-1），不删行 —— 否则下次 generateAll 会把它重新造出来 */
  async dismiss(id: number): Promise<void> {
    await this.db.execute(
      'UPDATE pending_items SET is_done = ? WHERE id = ? AND is_done = ?',
      [DONE_DISMISSED, id, DONE_PENDING]
    )
  }
}
