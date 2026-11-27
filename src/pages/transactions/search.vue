<template>
  <div class="page-search">
    <div class="filters">
      <div class="filter-row">
        <el-input v-model="filters.startDate" placeholder="开始日期" class="filter-input" />
        <span class="sep">-</span>
        <el-input v-model="filters.endDate" placeholder="结束日期" class="filter-input" />
      </div>
      <div class="filter-row">
        <el-input v-model="filters.subjectName" readonly placeholder="科目" @focus="pickSubject()" />
        <el-input v-model="filters.accountName" readonly placeholder="账户" @focus="pickAccount()" class="filter-input" />
        <el-button type="primary" size="small" @click="doSearch">搜索</el-button>
      </div>
      <div v-if="activeTxType" class="filter-row">
        <span class="type-chip" @click="clearTxType">
          类型：{{ txTypeLabel(activeTxType) }} ✕
        </span>
      </div>
    </div>

    <div class="section">
      <div class="section-title" v-if="results.length">共 {{ results.length }} 条结果<span v-if="activeTxType">（{{ txTypeLabel(activeTxType) }}）</span><span v-if="results.length >= 500">（已达 500 条上限，请追加筛选条件）</span></div>
      <div v-for="tx in results" :key="tx.id" class="tx-item" @click="viewTx(tx)">
        <div class="tx-left">
          <span class="tx-subject">{{ tx.subjectName }}</span>
          <span class="tx-meta">{{ tx.txDate }} {{ txTypeName(tx.txType) }}{{ tx.note ? ' - ' + tx.note : '' }}</span>
        </div>
        <span :class="['tx-amount', isOutTx(tx) ? 'red' : 'green']">
          {{ isOutTx(tx) ? '-' : '+' }}¥{{ Math.abs(tx.amount).toFixed(2) }}
        </span>
      </div>
      <div v-if="results.length === 0 && searched" class="empty">无匹配结果</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive } from 'vue'
import { onLoad, onShow } from '@/uni-shim'
import { useSubjectStore } from '@/stores/subjects'
import { useAccountStore } from '@/stores/accounts'
import { useTransactionStore } from '@/stores/transactions'
import { buildSearchQuery, parseTxTypeParam, txTypeLabel } from './search-filters'
import type { TransactionDetail } from '@/repositories/transaction-repo'

const subjectStore = useSubjectStore()
const accountStore = useAccountStore()
const txStore = useTransactionStore()

const searched = ref(false)
const results = ref<TransactionDetail[]>([])
/** 首页传进来的 `?type=`（income/expense/…），非法值保持 null */
const activeTxType = ref<string | null>(null)

const filters = reactive({
  startDate: '',
  endDate: '',
  subjectId: 0,
  subjectName: '',
  accountId: 0,
  accountName: '',
})

function txTypeName(t: string): string {
  const map: Record<string, string> = { income:'收入', expense:'支出', transfer:'转账', salary:'工资',
    investment_buy:'买入', investment_sell:'卖出', loan_receive:'借款', loan_repay:'还款',
    asset_purchase:'购置', credit_card_spend:'消费', credit_card_repay:'还款' }
  return map[t] || t
}

function isOutTx(tx: TransactionDetail): boolean {
  return ['expense','salary','asset_purchase','loan_repay','prepaid_amortize','credit_card_spend','investment_buy'].includes(tx.txType)
}

function pickSubject() {
  const items = subjectStore.subjects.filter(s => s.level === 2).map(s => `${s.code} ${s.name}`)
  uni.showActionSheet({ itemList: items, success: (res) => {
    if (res.tapIndex >= 0) {
      const sub = subjectStore.subjects.filter(s => s.level === 2)[res.tapIndex]
      filters.subjectId = sub.id
      filters.subjectName = items[res.tapIndex]
    }
  }})
}

function pickAccount() {
  const items = accountStore.accounts.map(a => `${a.name} (¥${a.balance.toFixed(0)})`)
  uni.showActionSheet({ itemList: items, success: (res) => {
    if (res.tapIndex >= 0) {
      const acc = accountStore.accounts[res.tapIndex]
      filters.accountId = acc.id
      filters.accountName = items[res.tapIndex]
    }
  }})
}

async function doSearch() {
  searched.value = true
  results.value = await txStore.search(buildSearchQuery(filters, activeTxType.value))
}

/** 清掉 URL 带来的类型筛选，回到全部类型 */
async function clearTxType() {
  activeTxType.value = null
  await doSearch()
}

function viewTx(tx: TransactionDetail) {
  uni.navigateTo({ url: `/pages/transactions/detail?id=${tx.id}` })
}

// UI-10：首页 `goPage('/pages/transactions/search?type=income')` 会带 type 参数，
// 这里必须读出来作为初始筛选条件；非法值忽略（不报错、不影响其它筛选）。
onLoad(async (opt) => {
  const parsed = parseTxTypeParam(opt?.type)
  if (!parsed) return
  activeTxType.value = parsed
  try {
    await Promise.all([subjectStore.load(), accountStore.load()])
  } catch { /* 列表名称为空也不影响按类型搜索 */ }
  await doSearch()
})

onShow(() => {
  subjectStore.load()
  accountStore.load()
})
</script>

<style lang="scss" scoped>
.page-search { padding: 10px; }
.filters {
  background: #FDFCF9; border-radius: 6px; padding: 10px;
  margin-bottom: 10px; border: 1px solid #EDE8E0;
}
.filter-row { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
.sep { color: #9E9790; font-size: 14px; }
.filter-input { flex: 1; }
.type-chip {
  font-size: 11px; color: #2D7D7A; background: #EDF6F5;
  padding: 3px 10px; border-radius: 10px; cursor: pointer;
}
.section-title { font-size: 12px; color: #6B6560; margin-bottom: 6px; font-weight: 500; }
.tx-item {
  display: flex; justify-content: space-between; align-items: center;
  background: #FDFCF9; border-radius: 6px; padding: 10px;
  margin-bottom: 4px; border: 1px solid #EDE8E0; cursor: pointer;
}
.tx-item:active { background: #F7F4EE; }
.tx-left { display: flex; flex-direction: column; gap: 2px; flex: 1; }
.tx-subject { font-size: 13px; color: #1C1915; font-weight: 500; }
.tx-meta { font-size: 11px; color: #9E9790; }
.tx-amount { font-family: 'DM Mono', monospace; font-size: 13px; font-weight: 500; }
.red { color: #C44536; }
.green { color: #2D7D7A; }
.empty { text-align: center; color: #9E9790; padding: 30px; font-size: 14px; }
</style>
