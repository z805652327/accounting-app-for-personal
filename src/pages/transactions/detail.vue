<template>
  <div class="page-tx-detail">
    <div v-if="tx" class="card">
      <div class="header-row">
        <span class="tx-type">{{ typeName }}</span>
        <span class="tx-date">{{ tx.txDate }}</span>
      </div>
      <div class="amount-row">
        <span :class="['amount', isExpense ? 'red' : 'green']">¥{{ Math.abs(tx.amount).toFixed(2) }}</span>
      </div>
      <div class="info-grid">
        <div class="info-item"><span class="label">科目</span><span class="val">{{ tx.subjectName }}</span></div>
        <div class="info-item" v-if="tx.accountName"><span class="label">账户</span><span class="val">{{ tx.accountName }}</span></div>
        <div class="info-item" v-if="tx.toAccountName"><span class="label">对方账户</span><span class="val">{{ tx.toAccountName }}</span></div>
        <div class="info-item" v-if="tx.note"><span class="label">备注</span><span class="val">{{ tx.note }}</span></div>
      </div>
      <div class="reconcile-row">
        <span class="rec-label">对账状态</span>
        <span :class="['rec-status', tx.isReconciled ? 'rec-yes' : 'rec-no']">
          {{ tx.isReconciled ? '已对账' : '未对账' }}
        </span>
        <el-button size="small" @click="toggleReconciled" :loading="recLoading">
          {{ tx.isReconciled ? '取消对账' : '标记已对账' }}
        </el-button>
      </div>
    </div>

    <div class="section" v-if="entries.length">
      <div class="section-title">会计分录</div>
      <div v-for="je in entries" :key="je.id" class="entry-row">
        <span :class="['dir', je.direction]">{{ je.direction === 'debit' ? '借' : '贷' }}</span>
        <span class="entry-subject">{{ entrySubjectName(je) }}</span>
        <span class="entry-amount">¥{{ je.amount.toFixed(2) }}</span>
      </div>
    </div>

    <div class="section" v-if="history.length">
      <div class="section-title">编辑历史</div>
      <!-- v6：分录级审计 —— 每条可展开看「分录前 → 分录后」摘要 -->
      <div v-for="h in history" :key="h.id" class="history-block">
        <div class="history-item" @click="toggleHistory(h)">
          <span class="h-time">{{ h.createdAt }}</span>
          <span :class="['h-reason', historyBadgeClass(h.changeReason)]">{{ historyReasonLabel(h.changeReason) }}</span>
        </div>
        <div v-if="expandedHistoryId === h.id" class="history-detail">
          <template v-if="historySnapshots(h).length">
            <div v-for="row in historySnapshots(h)" :key="row.label" class="snap-row">
              <span class="snap-label">{{ row.label }}</span>
              <span class="snap-value" :class="{ 'snap-empty': !row.value }">
                {{ row.value ? row.value.split('|').join(' | ') : row.emptyText }}
              </span>
            </div>
          </template>
          <div v-else class="snap-empty">这条历史产生于 v6 之前，没有分录摘要。</div>
        </div>
      </div>
    </div>

    <div class="action-bar">
      <template v-if="!isSystemVoucher">
        <el-button type="warning" @click="editTx">编辑</el-button>
        <el-button type="error" @click="deleteTx">删除</el-button>
      </template>
      <!-- v4：系统凭证（期初 / 年末结账）改了会让账本永久不平，仓储层已拒绝，
           这里把入口直接收起来并告诉用户该去哪儿改，别让他点了才看到报错。 -->
      <span v-else style="font-size:13px;color:#9E9790;line-height:1.6">{{ systemVoucherHint }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import {  onLoad  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import {
  TransactionRepository,
  type TransactionDetail,
  type JournalEntryWithSubject,
} from '@/repositories/transaction-repo'
import type { EditHistory } from '@/types'

/** `edit_history` 的 v6 新列不在 `src/types` 里（那边由别人维护），本地扩展 */
type HistoryRow = EditHistory & { beforeJson?: string | null; afterJson?: string | null }

const tx = ref<TransactionDetail | null>(null)
const entries = ref<JournalEntryWithSubject[]>([])
const history = ref<HistoryRow[]>([])

// === v6 分录级审计：历史行展开 ===
const expandedHistoryId = ref<number | null>(null)
function toggleHistory(h: HistoryRow) {
  expandedHistoryId.value = expandedHistoryId.value === h.id ? null : h.id
}
const HISTORY_LABELS: Record<string, string> = {
  create: '新建', user_edit: '用户编辑', user_delete: '用户删除',
  delete: '删除', restore: '恢复', permanent_delete: '彻底删除',
  year_end_close: '年末结账', opening_balance_repaired: '期初修复',
  side_effect_unresolved: '副作用未决',
}
function historyReasonLabel(reason: string): string {
  return HISTORY_LABELS[reason] ?? reason
}
function historyBadgeClass(reason: string): string {
  if (reason === 'delete' || reason === 'permanent_delete' || reason === 'user_delete') return 'h-danger'
  if (reason === 'restore' || reason === 'create') return 'h-ok'
  if (reason === 'side_effect_unresolved' || reason === 'opening_balance_repaired') return 'h-warn'
  return ''
}
/** 有任意一侧摘要就展示两行（另一侧显示"（无）"），便于肉眼对照 */
function historySnapshots(h: HistoryRow): Array<{ label: string; value: string | null; emptyText: string }> {
  if (h.beforeJson == null && h.afterJson == null) return []
  return [
    { label: '分录前', value: h.beforeJson ?? null, emptyText: '（无：此前不存在）' },
    { label: '分录后', value: h.afterJson ?? null, emptyText: '（无：已删除）' },
  ]
}

/**
 * v4 的 `transactions.source`：`manual` 以外的都是系统凭证（期初建账 / 年末结账 …）。
 * 这类凭证改一条腿就会让全库借贷不平，仓储层已拒绝改/删，这里同步把入口收起来。
 * `source` 由 `SELECT t.*` 带出来，但没进 `TransactionDetail` 类型，所以单独取。
 */
const isSystemVoucher = computed(() => {
  const s = (tx.value as unknown as { source?: string } | null)?.source
  return typeof s === 'string' && s.length > 0 && s !== 'manual'
})
const systemVoucherHint = computed(() => {
  const s = (tx.value as unknown as { source?: string } | null)?.source
  if (s === 'opening') return '这是「期初建账」凭证，不能在这里改或删；要调整请到「设置 → 资产初始化」'
  if (s === 'year_end_close') return '这是「年末结账」凭证，不能在这里改或删；要重做请到「设置 → 年末结账」'
  if (s === 'depreciation') return '这是系统自动生成的折旧凭证，不能在这里改或删；如需修正请到「设置 → 折旧管理」作废本期'
  if (s === 'amortization') return '这是系统自动生成的摊销凭证，不能在这里改或删；如需修正请到「设置 → 摊销管理」作废本期'
  if (s === 'recurring') return '这是「定期记账」自动生成的凭证，不能在这里改或删；请到「设置 → 定期记账」调整规则'
  if (s === 'transfer_between_accounts') return '这是系统生成的账户划转凭证，不能在这里改或删'
  if (s === 'depreciation_void' || s === 'amortization_void') return '这是「作废本期」生成的冲回凭证，不能在这里改或删'
  return '这是系统自动生成的凭证，不能在这里改或删'
})
/** 分录科目名：查不到时才退回 id，方便排查而不是静默显示内部编号 */
function entrySubjectName(je: JournalEntryWithSubject): string {
  if (!je.subjectId) return '—'
  if (je.subjectName) return je.subjectCode ? `${je.subjectCode} ${je.subjectName}` : je.subjectName
  return `科目#${je.subjectId}`
}
const recLoading = ref(false)
const isExpense = computed(() => ['expense','salary','asset_purchase','loan_repay','prepaid_amortize','credit_card_spend'].includes(tx.value?.txType || ''))
const typeName = computed(() => {
  const map: Record<string, string> = {
    income:'收入', expense:'支出', transfer:'转账', salary:'发工资',
    investment_buy:'投资买入', investment_sell:'投资卖出', valuation_adjust:'估值调整',
    loan_receive:'借款', loan_repay:'还款', prepaid_amortize:'预付摊提',
    asset_purchase:'购置固定资产', asset_dispose:'资产处置',
    credit_card_spend:'信用卡消费', credit_card_repay:'信用卡还款'
  }
  return map[tx.value?.txType || ''] || tx.value?.txType || ''
})

/**
 * 只取这一笔交易相关的数据（3 条 SQL、个位数行）。
 * 旧写法有两条浪费：① `findById` 拿到的行随后被 `findDetailById` 覆盖；
 * ② 为了分录里的 subject_id 把整张 `accounting_subjects`（120+ 行）拉回来，
 *    只为了 2 条分录的科目名。审查 D 实测：5 次 SQL / 1098 行 / 16.4ms。
 */
async function load(id: number) {
  const db = await getDatabase()
  const repo = new TransactionRepository(db)
  const detail = await repo.findDetailById(id)
  if (!detail) {
    tx.value = null
    entries.value = []
    history.value = []
    return
  }
  entries.value = await repo.getJournalEntriesWithSubject(id)
  history.value = await db.query<EditHistory>(
    'SELECT * FROM edit_history WHERE transaction_id = ? ORDER BY created_at DESC', [id]
  )
  tx.value = detail
}

function editTx() {
  if (!tx.value) return
  uni.navigateTo({ url: `/pages/transactions/add?type=${tx.value.txType}&id=${tx.value.id}` })
}

async function toggleReconciled() {
  if (!tx.value) return
  recLoading.value = true
  try {
    const db = await getDatabase()
    const newState = tx.value.isReconciled ? 0 : 1
    await db.execute('UPDATE transactions SET is_reconciled = ? WHERE id = ?', [newState, tx.value.id])
    tx.value.isReconciled = newState
    uni.showToast({ title: newState ? '已标记对账' : '已取消对账', icon: 'success' })
  } finally {
    recLoading.value = false
  }
}

function deleteTx() {
  if (!tx.value) return
  uni.showModal({ title: '确认删除', content: '删除后可在「最近删除」里恢复，确定？', success: async (r) => {
    if (r.confirm) {
      const db = await getDatabase()
      const repo = new TransactionRepository(db)
      // 只做软删除。分录必须保留 —— 报表是按 journal_entries JOIN transactions(is_deleted=0) 算的，
      // 这里若先把分录物理删掉，回收站里"恢复"回来的就是一条没有分录的空壳：
      // 列表能看到、金额和报表永远不认，账实分离且不可自愈。
      // 物理删除（含级联清分录）只走 TransactionRepository.permanentDelete。
      await repo.softDelete(tx.value!.id)
      // 不要再手动记一条 user_delete：`softDelete` 自己会写 reason='delete' + 分录摘要，
      // 这里再写一条会让一次删除产生两条历史（v6 起）。
      uni.showToast({ title: '已删除' })
      setTimeout(() => uni.navigateBack(), 1000)
    }
  }})
}

onLoad((opt) => {
  if (opt?.id) load(Number(opt.id))
})
</script>

<style lang="scss" scoped>
.page-tx-detail { padding: 10px; }
.card { background: #FDFCF9; border-radius: 8px; padding: 15px; margin-bottom: 10px; border: 1px solid #EDE8E0; }
.reconcile-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 1px solid #EDE8E0; }
.rec-label { font-size: 12px; color: #6B6560; }
.rec-status { font-size: 12px; font-weight: 500; }
.rec-yes { color: #2D7D7A; }
.rec-no { color: #E08900; }
.header-row { display: flex; justify-content: space-between; margin-bottom: 6px; }
.tx-type { font-size: 13px; color: #6B6560; font-weight: 500; }
.tx-date { font-size: 12px; color: #9E9790; }
.amount-row { text-align: center; margin: 10px 0; }
.amount { font-family: 'DM Mono', monospace; font-size: 22px; font-weight: 500; }
.red { color: #C44536; }
.green { color: #2D7D7A; }
.info-grid { margin-top: 10px; }
.info-item { display: flex; padding: 4px 0; border-bottom: 1px solid #EDE8E0; }
.label { width: 70px; font-size: 12px; color: #9E9790; }
.val { font-size: 13px; color: #1C1915; }
.section { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 8px; border: 1px solid #EDE8E0; }
.section-title { font-family: 'Noto Serif SC', serif; font-size: 13px; font-weight: 700; margin-bottom: 6px; color: #1C1915; }
.entry-row { display: flex; align-items: center; padding: 4px 0; font-size: 12px; }
.dir { width: 25px; font-weight: 600; }
.dir.debit { color: #C44536; }
.dir.credit { color: #2D7D7A; }
.entry-subject { flex: 1; color: #6B6560; }
.entry-amount { font-family: 'DM Mono', monospace; font-weight: 500; }
.history-item { display: flex; justify-content: space-between; padding: 3px 0; font-size: 11px; color: #9E9790; }
.h-ok { color: #2D7D7A; }
.h-danger { color: #C44536; }
.h-warn { color: #B7791F; }
.history-detail { padding: 2px 0 6px; }
.snap-row { display: flex; flex-direction: column; margin-bottom: 4px; }
.snap-label { font-size: 10px; color: #9E9790; }
.snap-value {
  font-family: 'DM Mono', 'Courier New', monospace;
  font-size: 11px;
  line-height: 1.5;
  color: #3A3531;
  word-break: break-all;
  background: #F6F2EC;
  border-radius: 4px;
  padding: 3px 5px;
}
.snap-empty { font-size: 11px; color: #9E9790; }
.action-bar { display: flex; gap: 8px; margin-top: 10px; }
</style>
