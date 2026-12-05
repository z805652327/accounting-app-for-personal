import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { IDatabase } from '@/database'
import { getDatabase } from '@/database/factory'
import { TransactionRepository, type TransactionDetail } from '@/repositories/transaction-repo'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'

type TxAware = IDatabase & { inTransaction?: boolean }

/**
 * 事务嵌套不可用（sql.js 再 BEGIN 会抛 can't start a transaction within a transaction）。
 * h5 / capacitor / app / electron 都有 `inTransaction` getter，builder 的 `withTransaction`
 * 靠它降级；测试替身 `TestDatabase` 没有，这里临时补一个只读标记。
 */
function markInTransaction(db: TxAware): () => void {
  if ('inTransaction' in db) return () => {}
  Object.defineProperty(db, 'inTransaction', { configurable: true, get: () => true })
  return () => { delete db.inTransaction }
}

/** 把「写交易 + 写分录 + 写 tag」收进一个事务（外层已开事务时降级并入） */
async function atomic<T>(db: IDatabase, fn: () => Promise<T>): Promise<T> {
  const aware = db as TxAware
  if (aware.inTransaction === true) return fn()

  const unmark = markInTransaction(aware)
  try {
    return await db.transaction(fn)
  } finally {
    unmark()
  }
}

export const useTransactionStore = defineStore('transactions', () => {
  const recentTxns = ref<TransactionDetail[]>([])
  const loading = ref(false)

  async function loadRecent(limit = 20) {
    loading.value = true
    try {
      const db = await getDatabase()
      const repo = new TransactionRepository(db)
      recentTxns.value = await repo.findDetails({ limit })
    } finally {
      loading.value = false
    }
  }

  async function create(input: Parameters<JournalEntryBuilder['process']>[0] & { tagIds?: number[] }) {
    const db = await getDatabase()
    const builder = new JournalEntryBuilder(db)
    // 交易 + 分录 + tag 是一个原子单元：tag 写失败不能让交易孤零零落库
    const result = await atomic(db, async () => {
      const created = await builder.process(input)
      if (input.tagIds && input.tagIds.length > 0) {
        for (const tagId of input.tagIds) {
          await db.execute(
            'INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
            [created.transactionId, tagId]
          )
        }
      }
      return created
    })
    await loadRecent()
    return result
  }

  /**
   * 编辑交易。返回 builder 的 warnings —— 编辑投资买入时若历史批次无法唯一归属，
   * builder 会保留全部旧行并给出告警（同时在 edit_history 落 side_effect_unresolved）。
   * 调用方必须把它透出给用户，否则不确定性只留在日志里。
   */
  async function updateTx(id: number, input: Parameters<JournalEntryBuilder['process']>[0] & { tagIds?: number[] }) {
    const db = await getDatabase()
    const builder = new JournalEntryBuilder(db)
    // 分录重建 + tag 重写同样必须原子：先删 tag 再插，中途失败会丢标签
    const { warnings } = await atomic(db, async () => {
      const updated = await builder.update(id, input)
      // D5：只有**显式传了** tagIds 才重写标签。
      // 「未传」= 调用方不关心标签（如某些批量入口）→ 保持原样；
      // 「传空数组」= 用户清空了标签 → DELETE 后不再插入。
      // 旧实现用 `if (input.tagIds)`，配合编辑页没回填 tagIds 的 bug，会把已有标签全删掉。
      if (input.tagIds !== undefined) {
        await db.execute('DELETE FROM transaction_tags WHERE transaction_id = ?', [id])
        for (const tagId of input.tagIds) {
          await db.execute(
            'INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
            [id, tagId]
          )
        }
      }
      return updated
    })
    await loadRecent()
    return warnings
  }

  /**
   * 搜索（分页）。
   * `page` 透传给 `repo.findDetails(filters, page)`；同时把 limit/offset 合进 filters，
   * 这样在 wp-d-reports 落地双参签名之前行为也完全等价（老实现只读 filters 里的 limit/offset）。
   */
  async function search(
    filters: {
      startDate?: string
      endDate?: string
      subjectId?: number
      accountId?: number
      txType?: string
      /** 关键词：备注 / 标签名（仓库侧已转义 `%` `_` `\` 并参数化） */
      keyword?: string
      /** 上限保护：搜索页原先不传 limit，1 万笔会渲染 5 万个 DOM 节点（审查 D 的 C3） */
      limit?: number
      offset?: number
    },
    page?: { limit?: number; offset?: number }
  ) {
    const db = await getDatabase()
    const repo = new TransactionRepository(db)
    const merged = {
      limit: 500,
      ...filters,
      ...(page?.limit !== undefined ? { limit: page.limit } : {}),
      ...(page?.offset !== undefined ? { offset: page.offset } : {}),
    }
    // 直调实例方法。不要写成 `const f = repo.findDetails; f(...)` —— 脱离实例后 this 就没了
    // （wp-d-reports 实测 `Cannot read properties of undefined (reading 'buildDetailWhere')`）。
    return repo.findDetails(merged, page)
  }

  async function softDelete(id: number) {
    const db = await getDatabase()
    const repo = new TransactionRepository(db)
    await repo.softDelete(id)
    await loadRecent()
  }

  return { recentTxns, loading, loadRecent, create, updateTx, search, softDelete }
})
