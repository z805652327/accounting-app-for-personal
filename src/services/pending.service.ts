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
  /** true = 整批已回滚（原子模式下中途失败），此时 executed 必然是 0 */
  rolledBack?: boolean
}

type TxAware = IDatabase & { inTransaction?: boolean }

/**
 * 事务嵌套不可用：sql.js 上再 BEGIN 会抛
 * `cannot start a transaction within a transaction`。
 *
 * h5 / capacitor / app / electron 都实现了 `inTransaction`（由 txDepth 驱动），
 * 内层服务（dep / amor / rec 的 `withTransaction`）靠它降级；
 * 但测试替身 `TestDatabase` 既没有这个标记、`transaction()` 也没有嵌套守卫，
 * 所以这里临时补一个只读标记，让整条调用链在同一事务里"降级执行"而不是再 BEGIN。
 * 真实端 `'inTransaction' in db === true`，直接返回 noop，不碰对象。
 */
function markInTransaction(db: TxAware): () => void {
  if ('inTransaction' in db) return () => {}
  Object.defineProperty(db, 'inTransaction', { configurable: true, get: () => true })
  return () => { delete db.inTransaction }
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

  /**
   * 单事务包装：外层已开事务时降级为裸执行（并并入外层）。
   * 一次批量操作只允许一次 BEGIN / COMMIT —— 否则 N 条待办就是 N 次落盘。
   */
  private async inOneTransaction<T>(fn: () => Promise<T>): Promise<T> {
    const db = this.db as TxAware
    if (db.inTransaction === true) return fn()

    const unmark = markInTransaction(db)
    try {
      return await this.db.transaction(fn)
    } finally {
      unmark()
    }
  }

  /**
   * 生成全部待办（折旧 / 摊销 / 定期），保留已执行与已忽略的记录。
   * 清空 + 去重查询 + 全部 INSERT + 回读 收敛在**一个事务**里：
   * 中途失败不会留下"删掉了但没重建"的空列表。
   */
  async generateAll(): Promise<PendingItem[]> {
    await this.inOneTransaction(async () => {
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
    })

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

  /**
   * 批量确认执行（页面「确认执行」走这里）：**原子**语义。
   *
   * - 整批一个事务：20 条待办只产生 1 次落盘，而不是每条 1 次；
   * - 中途任意一条抛错 → 整批回滚，`executed` 归零、`rolledBack = true`，
   *   不会出现"前 7 条已入账、第 8 条失败"的半截状态。
   *
   * 注意与 `executeAll()` 的区别：后者是 fail-soft（单条失败不阻断其余），
   * 供"启动时顺手处理"这种无人工介入的场景使用。
   */
  async executeBatch(items: PendingItem[]): Promise<ExecuteAllResult> {
    const result: ExecuteAllResult = { executed: 0, failed: [], rolledBack: false }
    if (!items || items.length === 0) return result

    let current: PendingItem | null = null
    try {
      await this.inOneTransaction(async () => {
        for (const item of items) {
          current = item
          await this.execute(item)
          result.executed++
        }
      })
      return result
    } catch (e: any) {
      // 事务已回滚 —— 把计数清零，否则调用方会以为落了几条
      result.executed = 0
      result.rolledBack = true
      result.failed.push({ item: current ?? items[0], error: e?.message || String(e) })
      return result
    }
  }

  /**
   * 逐条执行全部待办；**单条失败不阻断其余**（fail-soft，返回失败明细而不是静默吞掉）。
   *
   * 性能：整批仍然只有一次 BEGIN/COMMIT（1 次落盘），单条失败用 SAVEPOINT
   * 局部回滚，所以既不会把好的一条拖下水，也不会每条待办各落一次盘。
   */
  async executeAll(): Promise<ExecuteAllResult> {
    const items = await this.getAll()
    const result: ExecuteAllResult = { executed: 0, failed: [], rolledBack: false }
    if (items.length === 0) return result

    let current: PendingItem | null = null
    try {
      await this.inOneTransaction(async () => {
        for (const item of items) {
          current = item
          const savepoint = `pending_item_${item.id}`
          await this.db.execute(`SAVEPOINT ${savepoint}`)
          try {
            await this.execute(item)
            await this.db.execute(`RELEASE ${savepoint}`)
            result.executed++
          } catch (e: any) {
            // 只回滚这一条，前面的成功项留在事务里
            await this.db.execute(`ROLLBACK TO ${savepoint}`)
            await this.db.execute(`RELEASE ${savepoint}`)
            result.failed.push({ item, error: e?.message || String(e) })
          }
        }
      })
    } catch (e: any) {
      // 事务级失败（BEGIN/COMMIT/SAVEPOINT 本身出错）：整批已经没落盘
      result.executed = 0
      result.rolledBack = true
      result.failed.push({ item: current ?? items[0], error: e?.message || String(e) })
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
