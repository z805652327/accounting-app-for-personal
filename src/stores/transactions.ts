import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getDatabase } from '@/database/factory'
import { TransactionRepository, type TransactionDetail } from '@/repositories/transaction-repo'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'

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
    const result = await builder.process(input)
    // Save tag associations
    if (input.tagIds && input.tagIds.length > 0) {
      for (const tagId of input.tagIds) {
        await db.execute(
          'INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
          [result.transactionId, tagId]
        )
      }
    }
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
    const { warnings } = await builder.update(id, input)
    // Update tags: delete old, insert new
    if (input.tagIds) {
      await db.execute('DELETE FROM transaction_tags WHERE transaction_id = ?', [id])
      for (const tagId of input.tagIds) {
        await db.execute(
          'INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
          [id, tagId]
        )
      }
    }
    await loadRecent()
    return warnings
  }

  async function search(filters: {
    startDate?: string
    endDate?: string
    subjectId?: number
    accountId?: number
    txType?: string
    /** 上限保护：搜索页原先不传 limit，1 万笔会渲染 5 万个 DOM 节点（审查 D 的 C3） */
    limit?: number
  }) {
    const db = await getDatabase()
    const repo = new TransactionRepository(db)
    return repo.findDetails({ limit: 500, ...filters })
  }

  async function softDelete(id: number) {
    const db = await getDatabase()
    const repo = new TransactionRepository(db)
    await repo.softDelete(id)
    await loadRecent()
  }

  return { recentTxns, loading, loadRecent, create, updateTx, search, softDelete }
})
