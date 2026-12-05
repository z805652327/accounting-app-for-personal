<template>
  <div class="page-search">
    <div class="filters">
      <div class="filter-row">
        <el-input
          v-model="filters.keyword"
          placeholder="搜索备注 / 标签"
          clearable
          maxlength="100"
          class="keyword-input"
          @keyup.enter="doSearch"
          @clear="doSearch"
        />
        <el-button type="primary" size="small" @click="doSearch">搜索</el-button>
      </div>
      <div class="filter-row">
        <el-date-picker
          v-model="filters.startDate"
          type="date"
          value-format="YYYY-MM-DD"
          format="YYYY-MM-DD"
          placeholder="开始日期"
          clearable
          class="filter-input"
          @change="doSearch"
        />
        <span class="sep">-</span>
        <el-date-picker
          v-model="filters.endDate"
          type="date"
          value-format="YYYY-MM-DD"
          format="YYYY-MM-DD"
          placeholder="结束日期"
          clearable
          class="filter-input"
          @change="doSearch"
        />
      </div>
      <div class="filter-row">
        <el-input v-model="filters.subjectName" readonly placeholder="科目" @focus="pickSubject()" />
        <el-input v-model="filters.accountName" readonly placeholder="账户" @focus="pickAccount()" class="filter-input" />
      </div>
      <div v-if="activeTxType" class="filter-row">
        <span class="type-chip" @click="clearTxType">
          类型：{{ txTypeLabel(activeTxType) }} ✕
        </span>
      </div>
    </div>

    <div class="section">
      <div class="section-title" v-if="searched">
        共 {{ total }} 条结果<span v-if="activeTxType">（{{ txTypeLabel(activeTxType) }}）</span>
        <span v-if="results.length > 0 && results.length < total">（已显示 {{ results.length }} 条）</span>
      </div>
      <div v-if="searching" class="loading">搜索中...</div>
      <div v-for="tx in results" :key="tx.id" class="tx-item" @click="viewTx(tx)">
        <div class="tx-left">
          <span class="tx-subject">{{ tx.subjectName }}</span>
          <span class="tx-meta">{{ tx.txDate }} {{ txTypeName(tx.txType) }}{{ tx.note ? ' - ' + tx.note : '' }}</span>
        </div>
        <span :class="['tx-amount', isOutTx(tx) ? 'red' : 'green']">
          {{ isOutTx(tx) ? '-' : '+' }}¥{{ Math.abs(tx.amount).toFixed(2) }}
        </span>
      </div>
      <div v-if="hasMore" class="load-more">
        <el-button size="small" :loading="loadingMore" @click="loadMore">
          加载更多（还有 {{ total - results.length }} 条）
        </el-button>
      </div>
      <div v-if="results.length === 0 && searched && !searching" class="empty">无匹配结果</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive } from 'vue'
import { onLoad, onShow } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { useSubjectStore } from '@/stores/subjects'
import { useAccountStore } from '@/stores/accounts'
import { useTransactionStore } from '@/stores/transactions'
import { buildSearchQuery, parseTxTypeParam, txTypeLabel, type SearchQuery } from './search-filters'
import { normalizeDateInput, validateDateRange } from '@/utils/date-input'
import type { TransactionDetail } from '@/repositories/transaction-repo'

/** 每页条数：搜索页原先不传 limit，1 万笔会一次性铺 5 万个 DOM 节点（审查 D 的 P0） */
const PAGE_SIZE = 50

/** 带分页的查询参数（limit/offset 同时放进 query，老 store 靠展开 filters 也能分页） */
type SearchQueryWithPage = SearchQuery & { limit?: number; offset?: number }

/**
 * store 的分页契约：`search(filters, page?)` 由 wp-b-repos 并行改成透传。
 * 这里按新契约声明类型——参数更少的函数可以赋给参数更多的函数类型，
 * 所以老签名（`search(filters)`）与新签名都能通过类型检查。
 */
type StoreSearchFn = (
  filters: SearchQueryWithPage,
  page?: { limit?: number; offset?: number }
) => Promise<TransactionDetail[]>

const subjectStore = useSubjectStore()
const accountStore = useAccountStore()
const txStore = useTransactionStore()
const searchTx = txStore.search as StoreSearchFn

const searched = ref(false)
const searching = ref(false)
const loadingMore = ref(false)
const results = ref<TransactionDetail[]>([])
const total = ref(0)
const hasMore = ref(false)
/** 首页传进来的 `?type=`（income/expense/…），非法值保持 null */
const activeTxType = ref<string | null>(null)

const filters = reactive({
  keyword: '',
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

/** 命中总条数（只 COUNT，不取行）——用于「共 N 条」与「加载更多」的余量提示 */
async function countMatches(query: SearchQuery): Promise<number> {
  try {
    const db = await getDatabase()
    return await new TransactionRepository(db).countDetails(query)
  } catch {
    return 0
  }
}

/**
 * 日期归一化 + 区间校验（R4 的 D11）。
 * 选择器回传的已是 `YYYY-MM-DD`，但手打输入可能是 `2026-5-1`：
 * 归一化后再比较，非法格式 / 开始晚于结束 → toast 提示，**不静默 0 结果**。
 */
function normalizeFilterDates(): boolean {
  const range = validateDateRange(filters.startDate, filters.endDate)
  if (!range.ok) {
    uni.showToast({ title: range.message, icon: 'none' })
    return false
  }
  filters.startDate = range.start
  filters.endDate = range.end
  return true
}

async function doSearch() {
  if (!normalizeFilterDates()) return
  searched.value = true
  searching.value = true
  try {
    total.value = await countMatches(buildSearchQuery(filters, activeTxType.value))
    // 首屏：沿用既有的一参数调用形态；无论 store 回多少行，这里只铺第一页
    const rows = await txStore.search(buildSearchQuery(filters, activeTxType.value))
    results.value = rows.slice(0, PAGE_SIZE)
    hasMore.value = results.value.length < total.value && rows.length > 0
  } finally {
    searching.value = false
  }
}

/** 追加下一页（offset 翻页，仓库侧默认 50 条一页） */
async function loadMore() {
  if (loadingMore.value || !hasMore.value) return
  loadingMore.value = true
  try {
    const offset = results.value.length
    const query: SearchQueryWithPage = {
      ...buildSearchQuery(filters, activeTxType.value),
      limit: PAGE_SIZE,
      offset,
    }
    const next = await searchTx(query, { limit: PAGE_SIZE, offset })
    if (next.length > 0) results.value = [...results.value, ...next]
    hasMore.value = results.value.length < total.value && next.length > 0
  } finally {
    loadingMore.value = false
  }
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
.keyword-input { flex: 1; }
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
.loading { text-align: center; color: #9E9790; padding: 16px; font-size: 13px; }
.load-more { text-align: center; padding: 10px 0 4px; }
</style>
