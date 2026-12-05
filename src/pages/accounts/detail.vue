<template>
  <div class="page-detail">
    <div class="summary-card">
      <div class="title">{{ account?.name || '账户详情' }}</div>
      <div :class="['balance', (account?.balance ?? 0) >= 0 ? 'positive' : 'negative']">
        ¥{{ formatAmount(account?.balance ?? 0) }}
      </div>
      <div class="meta">类型：{{ typeName(account?.accountType || '') }}</div>
      <div v-if="warnings.length > 0" class="warnings">
        <div v-for="w in warnings" :key="w" class="warn-item">{{ w }}</div>
      </div>
    </div>

    <div class="edit-bar">
      <el-button size="small" @click="openEdit">编辑账户</el-button>
    </div>

    <div class="section">
      <div class="section-title">交易记录</div>
      <div v-for="tx in transactions" :key="tx.id" class="tx-item" @click="viewTx(tx)">
        <div class="tx-left">
          <span class="tx-subject">{{ tx.subjectName }}</span>
          <span class="tx-type-tag">{{ txTypeName(tx.txType) }}</span>
        </div>
        <span :class="['tx-amount', isOutTx(tx) ? 'red' : 'green']">
          {{ isOutTx(tx) ? '-' : '+' }}¥{{ Math.abs(tx.amount).toFixed(2) }}
        </span>
      </div>
      <div v-if="transactions.length === 0" class="empty">暂无交易</div>
    </div>

    <div class="delete-bar">
      <el-button type="error" plain @click="confirmDelete">删除账户</el-button>
    </div>

    <!-- Edit dialog（改名 / 改类型 / 改额度） -->
    <el-dialog v-model="showEdit" title="编辑账户" width="400px" :close-on-click-modal="false">
      <el-form label-width="80px" size="default">
        <el-form-item label="名称">
          <el-input v-model="editForm.name" :maxlength="MAX_ACCOUNT_NAME_LENGTH" />
        </el-form-item>
        <el-form-item label="类型">
          <el-select v-model="editForm.accountType" style="width:100%" :disabled="editEntryCount > 0">
            <el-option v-for="(label, t) in typeLabels" :key="t" :label="label" :value="t" />
          </el-select>
          <div v-if="editEntryCount > 0" class="edit-hint">
            该账户已有 {{ editEntryCount }} 笔分录，不能改类型（会让历史分录与报表归类矛盾）。
            请新建一个正确类型的账户并把余额转过去。
          </div>
        </el-form-item>
        <el-form-item v-if="canEditLimit" label="额度">
          <el-input v-model="editForm.creditLimit" type="number" placeholder="留空 = 未设置" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showEdit = false">取消</el-button>
        <el-button type="primary" :loading="editSaving" :disabled="editSaving" @click="saveEdit">保存</el-button>
      </template>
    </el-dialog>

    <!-- Transfer picker popup -->
    <el-dialog v-model="showTransferPicker" @close="showTransferPicker = false">
      <div class="popup-content">
        <div class="popup-title">选择余额转入账户</div>
        <div class="popup-hint">账户 {{ account?.name }} 当前余额 ¥{{ formatAmount(account?.balance ?? 0) }}，请选择转入目标</div>
        <div class="target-list">
          <div
            v-for="acc in transferTargets"
            :key="acc.id"
            class="target-item"
            @click="doDelete(acc.id)"
          >
            <div class="target-left">
              <span class="target-name">{{ acc.name }}</span>
              <span class="target-type">{{ typeName(acc.accountType) }}</span>
            </div>
            <span :class="['target-balance', acc.balance >= 0 ? 'positive' : 'negative']">
              ¥{{ formatAmount(acc.balance) }}
            </span>
          </div>
        </div>
        <div class="popup-actions">
          <el-button @click="showTransferPicker = false">取消</el-button>
          <el-button type="warning" @click="doDelete()">不转移，直接删除</el-button>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import {  onLoad  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { TransactionRepository, type TransactionDetail } from '@/repositories/transaction-repo'
import {
  useAccountStore, MAX_ACCOUNT_NAME_LENGTH, LIMIT_ACCOUNT_TYPES,
} from '@/stores/accounts'

const accountStore = useAccountStore()
const account = ref<any>(null)
const transactions = ref<TransactionDetail[]>([])
const showTransferPicker = ref(false)

const typeLabels: Record<string, string> = {
  cash: '现金', checking: '活期账户', fixed_deposit: '定期存款',
  money_market: '货币基金', receivable: '应收款', investment: '投资资产',
  fixed_asset: '固定资产', prepaid: '待摊费用', deposit: '押金/保证金',
  credit_card: '信用卡', payable: '应付款', loan: '借款'
}

function typeName(t: string) { return typeLabels[t] || t }

const warnings = computed(() => {
  const w: string[] = []
  if (!account.value) return w
  const bal = account.value.balance ?? 0
  if (account.value.accountType === 'credit_card' && account.value.creditLimit && Math.abs(bal) > account.value.creditLimit) {
    w.push(`信用卡额度 ¥${account.value.creditLimit}，当前欠款 ¥${Math.abs(bal).toFixed(0)}，已超额 ¥${(Math.abs(bal) - account.value.creditLimit).toFixed(0)}`)
  }
  if (['cash','checking'].includes(account.value.accountType) && bal < 0) {
    w.push('现金/存款账户余额为负，请核对账目')
  }
  return w
})
function formatAmount(n: number) { return Math.abs(n).toFixed(2) }

function txTypeName(t: string): string {
  const map: Record<string, string> = { income:'收入', expense:'支出', transfer:'转账', salary:'工资',
    investment_buy:'买入', investment_sell:'卖出', loan_receive:'借款', loan_repay:'还款',
    asset_purchase:'购置', credit_card_spend:'消费', credit_card_repay:'还款' }
  return map[t] || t
}

function isOutTx(tx: TransactionDetail): boolean {
  return ['expense','salary','asset_purchase','loan_repay','prepaid_amortize','credit_card_spend','investment_buy'].includes(tx.txType)
}

// ---- 编辑账户（改名 / 改类型 / 改额度）----
const showEdit = ref(false)
const editSaving = ref(false)
const editEntryCount = ref(0)
const editForm = ref({
  name: '',
  accountType: 'cash' as any,
  creditLimit: '' as string | number,
})
const canEditLimit = computed(() =>
  LIMIT_ACCOUNT_TYPES.includes(editForm.value.accountType as string)
)

async function openEdit() {
  if (!account.value || editSaving.value) return
  editForm.value = {
    name: account.value.name,
    accountType: account.value.accountType,
    creditLimit: account.value.creditLimit ?? '',
  }
  editEntryCount.value = await accountStore.countAccountEntries(account.value.id)
  showEdit.value = true
}

async function saveEdit() {
  if (!account.value || editSaving.value) return
  editSaving.value = true
  try {
    const id = account.value.id
    const originalType = account.value.accountType
    await accountStore.renameAccount(id, editForm.value.name)
    if (editForm.value.accountType !== originalType) {
      await accountStore.changeAccountType(id, editForm.value.accountType)
    }
    if (canEditLimit.value) {
      await accountStore.setCreditLimit(id, editForm.value.creditLimit)
    }
    account.value = accountStore.accounts.find(a => a.id === id) ?? account.value
    showEdit.value = false
    uni.showToast({ title: '已保存', icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: e?.message || '保存失败', icon: 'none', duration: 3000 })
    try { editEntryCount.value = await accountStore.countAccountEntries(account.value.id) } catch {}
  } finally {
    editSaving.value = false
  }
}

function viewTx(tx: TransactionDetail) {
  uni.navigateTo({ url: `/pages/transactions/detail?id=${tx.id}` })
}

// Accounts eligible for balance transfer (same type category, excluding self)
const transferTargets = computed(() => {
  if (!account.value) return []
  const isAsset = !['credit_card','payable','loan'].includes(account.value.accountType)
  return accountStore.accounts.filter(a =>
    a.id !== account.value.id &&
    a.isActive &&
    (isAsset ? !['credit_card','payable','loan'].includes(a.accountType)
            : ['credit_card','payable','loan'].includes(a.accountType))
  )
})

function confirmDelete() {
  const bal = account.value?.balance ?? 0
  const name = account.value?.name || ''
  if (bal !== 0) {
    // Has balance — show transfer picker
    if (transferTargets.value.length === 0) {
      uni.showModal({
        title: '删除账户',
        content: `账户「${name}」当前余额 ¥${formatAmount(bal)}，但无其他同类型账户可转入。确定直接删除吗？余额将清零。`,
        success: (res) => { if (res.confirm) doDelete() }
      })
    } else {
      showTransferPicker.value = true
    }
  } else {
    // No balance — simple confirm
    uni.showModal({
      title: '删除账户',
      content: `确定要删除账户「${name}」吗？`,
      success: (res) => { if (res.confirm) doDelete() }
    })
  }
}

async function doDelete(transferToId?: number) {
  if (!account.value) {
    uni.showToast({ title: '账户不存在或已删除', icon: 'none' })
    showTransferPicker.value = false
    return
  }
  try {
    uni.showLoading({ title: '处理中...' })
    await accountStore.deleteAccount(account.value.id, transferToId)
    uni.hideLoading()
    uni.showToast({ title: '删除成功', icon: 'success' })
    setTimeout(() => uni.navigateBack(), 1000)
  } catch (e: any) {
    uni.hideLoading()
    uni.showToast({ title: '删除失败: ' + (e.message || '未知错误'), icon: 'none' })
  }
}

onLoad(async (opt) => {
  const id = Number(opt?.id)
  if (!id) return
  try {
    // UI-13: 必须先 load()，否则 accounts 为空时 getById 返回 undefined → 页面空白
    await accountStore.load()
    account.value = accountStore.getById(id) ?? null
    if (!account.value) {
      uni.showToast({ title: '账户不存在或已删除', icon: 'none' })
      setTimeout(() => uni.navigateBack(), 800)
      return
    }
    const db = await getDatabase()
    const repo = new TransactionRepository(db)
    transactions.value = await repo.findDetails({ accountId: id, limit: 50 })
  } catch (e: any) {
    console.error('Account detail load error:', e)
    uni.showToast({ title: '加载失败: ' + (e?.message || '未知错误'), icon: 'none' })
  }
})
</script>

<style lang="scss" scoped>
.page-detail { padding: 10px; }
.summary-card {
  background: #FDFCF9; border-radius: 8px; padding: 20px;
  text-align: center; margin-bottom: 10px; border: 1px solid #EDE8E0;
  .title { font-size: 14px; color: #6B6560; font-weight: 500; }
  .balance { font-family: 'DM Mono', monospace; font-size: 24px; font-weight: 500; margin: 8px 0; }
  .positive { color: #2D7D7A; }
  .negative { color: #C44536; }
  .meta { font-size: 12px; color: #9E9790; }
}
.section { background: #FDFCF9; border-radius: 6px; padding: 12px; border: 1px solid #EDE8E0; }
.section-title {
  font-family: 'Noto Serif SC', serif;
  font-size: 13px; font-weight: 700; color: #1C1915; margin-bottom: 6px;
}
.tx-item {
  display: flex; justify-content: space-between; align-items: center;
  padding: 8px 0; border-bottom: 1px solid #EDE8E0; cursor: pointer;
}
.tx-item:last-child { border-bottom: none; }
.tx-left { display: flex; flex-direction: column; gap: 2px; }
.tx-subject { font-size: 13px; color: #1C1915; font-weight: 500; }
.tx-type-tag { font-size: 10px; color: #9E9790; }
.tx-amount { font-family: 'DM Mono', monospace; font-size: 13px; font-weight: 500; }
.red { color: #C44536; }
.green { color: #2D7D7A; }
.empty { text-align: center; color: #9E9790; padding: 20px; font-size: 13px; }
.warnings { margin-top: 6px; }
.warn-item { font-size: 11px; color: #C44536; background: #FDF4F2; padding: 5px 8px; border-radius: 4px; margin-bottom: 3px; }
.delete-bar { margin-top: 20px; padding-bottom: 20px; }
.edit-bar { margin: 8px 0 10px; display: flex; justify-content: flex-end; }
.edit-hint { font-size: 11px; color: #C44536; line-height: 1.5; margin-top: 4px; }

/* Transfer picker popup */
.popup-content { padding: 15px; }
.popup-title { font-family: 'Noto Serif SC', serif; font-size: 16px; font-weight: 700; margin-bottom: 8px; text-align: center; color: #1C1915; }
.popup-hint { font-size: 12px; color: #9E9790; margin-bottom: 12px; text-align: center; }
.target-list { max-height: 250px; overflow-y: auto; }
.target-item {
  display: flex; justify-content: space-between; align-items: center;
  background: #F7F4EE; border-radius: 6px; padding: 12px; margin-bottom: 4px; cursor: pointer;
}
.target-item:active { background: #EDE8E0; }
.target-left { display: flex; flex-direction: column; }
.target-name { font-size: 14px; font-weight: 600; color: #1C1915; }
.target-type { font-size: 10px; color: #9E9790; margin-top: 2px; }
.target-balance { font-family: 'DM Mono', monospace; font-size: 13px; font-weight: 500; }
.positive { color: #2D7D7A; }
.negative { color: #C44536; }
.popup-actions { display: flex; gap: 8px; margin-top: 15px; }
</style>
