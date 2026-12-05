<template>
  <div class="page-add">
    <div class="page-header">
      <span class="page-title">{{ formName }}</span>
      <span v-if="isEdit" class="page-subtitle">编辑交易 #{{ editId }}</span>
    </div>

    <div class="form-card">
    <el-form label-width="160">
      <el-form-item label="日期">
        <el-input v-model="form.txDate" type="text" placeholder="YYYY-MM-DD" />
      </el-form-item>

      <!-- Type-specific fields -->
      <!-- Income fields -->
      <template v-if="type === 'income'">
        <el-form-item label="收入分类">
          <el-input v-model="form.subjectName" readonly placeholder="选择收入科目" @focus="pickSubject('income')" />
        </el-form-item>
        <el-form-item label="到账账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="金额">
          <el-input v-model="form.amount" type="number" placeholder="请输入金额" />
        </el-form-item>
      </template>

      <!-- Expense fields -->
      <template v-if="type === 'expense'">
        <el-form-item label="付款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="分拆">
          <el-switch v-model="splitMode" active-color="#007AFF" />
        </el-form-item>

        <!-- Single mode -->
        <template v-if="!splitMode">
          <el-form-item label="支出分类">
            <el-input v-model="form.subjectName" readonly placeholder="选择支出科目" @focus="pickSubject('expense')" />
          </el-form-item>
          <el-form-item label="金额">
            <el-input v-model="form.amount" type="number" placeholder="请输入金额" />
          </el-form-item>
        </template>

        <!-- Split mode -->
        <template v-else>
          <div v-for="(s, i) in form.splits" :key="i" class="split-row">
            <el-form-item :label="'分类 ' + (i + 1)">
              <el-input v-model="s.subjectName" readonly :placeholder="'选择科目'" @focus="pickSplitSubject(i)" />
            </el-form-item>
            <el-form-item label="金额">
              <el-input v-model="s.amount" type="number" placeholder="金额" />
            </el-form-item>
            <span v-if="form.splits.length > 2" class="split-del" @click="removeSplit(i)">✕</span>
          </div>
          <div v-if="form.splits.length < 10" class="split-add-row">
            <span class="split-add" @click="addSplit">+ 添加分项</span>
          </div>
        </template>
      </template>

      <!-- Transfer -->
      <template v-if="type === 'transfer'">
        <el-form-item label="转出账户">
          <el-input v-model="form.accountName" readonly placeholder="选择转出账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="转入账户">
          <el-input v-model="form.toAccountName" readonly placeholder="选择转入账户" @focus="pickToAccount()" />
        </el-form-item>
        <el-form-item label="金额">
          <el-input v-model="form.amount" type="number" placeholder="请输入金额" />
        </el-form-item>
      </template>

      <!-- Salary -->
      <template v-if="type === 'salary'">
        <el-form-item label="工资分类">
          <el-input v-model="form.subjectName" readonly placeholder="工资薪金" @focus="pickSubject('income')" />
        </el-form-item>
        <el-form-item label="到账账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="税前总额">
          <el-input v-model="form.grossAmount" type="number" placeholder="税前工资总额" />
        </el-form-item>
        <el-form-item label="个税">
          <el-input v-model="form.taxAmount" type="number" placeholder="代扣个税" />
        </el-form-item>
        <el-form-item label="社保公积金">
          <el-input v-model="form.socialAmount" type="number" placeholder="社保+公积金" />
        </el-form-item>
      </template>

      <!-- Investment Buy -->
      <template v-if="type === 'investment_buy'">
        <el-form-item label="投资品">
          <el-input v-model="form.l3SubjectName" readonly placeholder="选择或输入名称" @focus="pickL3Subject('investment')" />
        </el-form-item>
        <el-form-item label="付款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="名称">
          <el-input v-model="form.l3SubjectName" placeholder="投资品名称，代码可写后面" />
        </el-form-item>
        <el-form-item label="单价">
          <el-input v-model="form.unitPrice" type="number" placeholder="单价" />
        </el-form-item>
        <el-form-item label="总金额">
          <el-input v-model="form.amount" type="number" placeholder="买入总金额" />
        </el-form-item>
      </template>

      <!-- Investment Sell -->
      <template v-if="type === 'investment_sell'">
        <el-form-item label="投资品">
          <el-input v-model="form.l3SubjectName" readonly placeholder="选择投资品" @focus="pickL3Subject('investment')" />
        </el-form-item>
        <el-form-item label="到账账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="卖出金额">
          <el-input v-model="form.amount" type="number" placeholder="卖出总金额" />
        </el-form-item>
        <el-form-item label="卖出数量">
          <el-input v-model="form.quantity" type="number" placeholder="卖出数量(留空=全部)" />
        </el-form-item>
        <el-form-item label="卖出单价">
          <el-input v-model="form.unitPrice" type="number" placeholder="卖出单价" />
        </el-form-item>
      </template>

      <!-- Loan Repay -->
      <template v-if="type === 'loan_repay'">
        <el-form-item label="还款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择付款账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="还哪笔负债">
          <el-input v-model="form.subjectName" readonly placeholder="选择负债科目" @focus="pickSubject('liability')" />
        </el-form-item>
        <el-form-item label="还款总额">
          <el-input v-model="form.amount" type="number" placeholder="还款总额" />
        </el-form-item>
        <el-form-item label="其中利息">
          <el-input v-model="form.interestAmount" type="number" placeholder="利息部分" />
        </el-form-item>
        <el-form-item label="其中本金">
          <el-input v-model="form.principalAmount" type="number" placeholder="本金部分" />
        </el-form-item>
      </template>

      <!-- Prepaid Amortize -->
      <template v-if="type === 'prepaid_amortize'">
        <el-form-item label="费用科目">
          <el-input v-model="form.subjectName" readonly placeholder="选择费用科目" @focus="pickSubject('expense')" />
        </el-form-item>
        <el-form-item label="付款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="付款总额">
          <el-input v-model="form.amount" type="number" placeholder="支付总额" />
        </el-form-item>
        <el-form-item label="押金(可退)">
          <el-input v-model="form.depositAmount" type="number" placeholder="押金金额" />
        </el-form-item>
        <el-form-item label="预付金额">
          <el-input v-model="form.prepaidAmount" type="number" placeholder="待摊金额" />
        </el-form-item>
      </template>

      <!-- Asset Purchase -->
      <template v-if="type === 'asset_purchase'">
        <el-form-item label="资产分类">
          <el-input v-model="form.subjectName" readonly placeholder="选择资产分类" @focus="pickSubject('asset', true)" />
        </el-form-item>
        <el-form-item label="资产名称">
          <el-input v-model="form.l3SubjectName" placeholder="如：联想笔记本" />
        </el-form-item>
        <el-form-item label="付款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="购买金额">
          <el-input v-model="form.amount" type="number" placeholder="购买金额" />
        </el-form-item>
        <el-form-item label="折旧年限">
          <el-input v-model="form.depreciationMonths" type="number" placeholder="使用月数" />
        </el-form-item>
        <el-form-item label="残值">
          <el-input v-model="form.residualValue" type="number" placeholder="预计残值" />
        </el-form-item>
      </template>

      <!-- Credit Card Spend -->
      <template v-if="type === 'credit_card_spend'">
        <el-form-item label="支出分类">
          <el-input v-model="form.subjectName" readonly placeholder="选择支出科目" @focus="pickSubject('expense')" />
        </el-form-item>
        <el-form-item label="信用卡">
          <el-input v-model="form.accountName" readonly placeholder="选择信用卡" @focus="pickAccount('credit_card')" />
        </el-form-item>
        <el-form-item label="金额">
          <el-input v-model="form.amount" type="number" placeholder="消费金额" />
        </el-form-item>
      </template>

      <!-- Credit Card Repay -->
      <template v-if="type === 'credit_card_repay'">
        <el-form-item label="信用卡">
          <el-input v-model="form.accountName" readonly placeholder="选择信用卡" @focus="pickAccount('credit_card')" />
        </el-form-item>
        <el-form-item label="还款账户">
          <el-input v-model="form.toAccountName" readonly placeholder="选择付款账户" @focus="pickToAccount()" />
        </el-form-item>
        <el-form-item label="还款金额">
          <el-input v-model="form.amount" type="number" placeholder="还款金额" />
        </el-form-item>
      </template>

      <!-- Valuation Adjust -->
      <template v-if="type === 'valuation_adjust'">
        <el-form-item label="投资品">
          <el-input v-model="form.l3SubjectName" readonly placeholder="选择投资品" @focus="pickL3Subject('investment')" />
        </el-form-item>
        <el-form-item label="原值(成本)">
          <el-input v-model="form.originalCost" type="number" placeholder="买入成本" />
        </el-form-item>
        <el-form-item label="最新市值">
          <el-input v-model="form.marketValue" type="number" placeholder="当前市值" />
        </el-form-item>
      </template>

      <!-- Loan Receive -->
      <template v-if="type === 'loan_receive'">
        <el-form-item label="借款分类">
          <el-input v-model="form.subjectName" readonly placeholder="选择负债科目" @focus="pickSubject('liability')" />
        </el-form-item>
        <el-form-item label="到账账户">
          <el-input v-model="form.accountName" readonly placeholder="选择收款账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="借款金额">
          <el-input v-model="form.amount" type="number" placeholder="借款金额" />
        </el-form-item>
      </template>

      <!-- Asset Dispose -->
      <template v-if="type === 'asset_dispose'">
        <el-form-item label="资产">
          <el-input v-model="form.l3SubjectName" readonly placeholder="选择资产" @focus="pickL3Subject('fixed_asset')" />
        </el-form-item>
        <el-form-item label="收款账户">
          <el-input v-model="form.accountName" readonly placeholder="选择收款账户" @focus="pickAccount()" />
        </el-form-item>
        <el-form-item label="处置收入">
          <el-input v-model="form.disposalProceeds" type="number" placeholder="卖出/回收金额" />
        </el-form-item>
        <el-form-item label="资产原值">
          <el-input v-model="form.amount" type="number" placeholder="资产原值" />
        </el-form-item>
        <el-form-item label="处置原因">
          <el-input v-model="form.disposalReason" placeholder="出售/报废/其他" />
        </el-form-item>
      </template>

      <!-- Notes (common) -->
      <el-form-item label="备注">
        <el-input v-model="form.note" type="text" placeholder="选填" />
      </el-form-item>

      <!-- Tags -->
      <el-form-item label="标签">
        <div class="tag-area">
          <div v-for="tagId in form.tagIds" :key="tagId" class="tag-chip" @click="removeTag(tagId)">
            <span>{{ getTagName(tagId) }} ✕</span>
          </div>
          <span class="tag-add" @click="pickTag">+ 添加标签</span>
        </div>
      </el-form-item>
    </el-form>
    </div>

    <div class="btn-bar">
      <el-button type="primary" @click="save" :loading="saving" block>保存</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import {  onLoad  } from '@/uni-shim'
import { useSubjectStore } from '@/stores/subjects'
import { useAccountStore } from '@/stores/accounts'
import { useTransactionStore } from '@/stores/transactions'
import { getDatabase } from '@/database/factory'
import { TransactionRepository } from '@/repositories/transaction-repo'
import {
  submitTransactionForm, buildPayload, buildEditFormState, defaultTxDate,
} from './add-form'
import type { AccountingSubject } from '@/types'
import type { SideEffectWarning } from '@/services/journal-entry-builder'

const subjectStore = useSubjectStore()
const accountStore = useAccountStore()
const txStore = useTransactionStore()

// Tags — loaded directly
const tags = ref<{ id: number; name: string; color: string }[]>([])
async function loadTags() {
  const db = await getDatabase()
  tags.value = await db.query<{ id: number; name: string; color: string }>('SELECT id, name, color FROM tags')
}

const saving = ref(false)
const type = ref('expense')
const editId = ref(0)
const splitMode = ref(false)
const isEdit = computed(() => editId.value > 0)

const txTypeNames: Record<string, string> = {
  income: '收入', expense: '支出', transfer: '转账',
  salary: '发工资', investment_buy: '投资买入', investment_sell: '投资卖出',
  valuation_adjust: '估值调整', loan_receive: '借款', loan_repay: '还款',
  prepaid_amortize: '预付摊提', asset_purchase: '购置固定资产',
  asset_dispose: '资产处置', credit_card_spend: '信用卡消费',
  credit_card_repay: '信用卡还款',
}

const formName = computed(() => txTypeNames[type.value] || type.value)

const form = ref({
  txDate: defaultTxDate(),
  amount: '',
  subjectId: 0 as number,
  subjectName: '',
  l3SubjectId: null as number | null,
  l3SubjectName: '',
  accountId: null as number | null,
  accountName: '',
  toAccountId: null as number | null,
  toAccountName: '',
  note: '',
  // Type-specific
  grossAmount: '',
  taxAmount: '',
  socialAmount: '',
  quantity: '',
  unitPrice: '',
  interestAmount: '',
  principalAmount: '',
  originalCost: '',
  marketValue: '',
  depreciationMonths: '',
  residualValue: '',
  depositAmount: '',
  prepaidAmount: '',
  disposalProceeds: '',
  disposalReason: '',
  tagIds: [] as number[],
  splits: [] as { subjectId: number; subjectName: string; amount: string }[],
})

/**
 * 分拆模式下 `form.amount` 必须是分项合计。
 *
 * 分拆表单里**没有**金额输入框（只有每项金额），但编辑一笔已有的分拆支出时
 * `buildEditFormState` 会把主表金额 200 回填进 form.amount；
 * 用户把某一项从 120 改成 130 之后，校验会报「分拆合计 ¥210 与金额 ¥200 不一致」，
 * 而界面上根本没有可以改这个 200 的地方 → 分拆交易改不动（2026-12-05 桌面实测）。
 * 所以这里把表头金额跟着分项合计走。
 *
 * 注意：必须放在 `form` 声明**之后** —— watch 的 getter 会立即求值，
 * 提前引用 form 会直接抛 "Cannot access 'form' before initialization"（TDZ）。
 */
watch(
  () => [splitMode.value, form.value.splits.map(s => s.amount)],
  () => {
    if (!splitMode.value) return
    const sum = form.value.splits.reduce((n, s) => n + (Number(s.amount) || 0), 0)
    form.value.amount = sum > 0 ? String(Math.round(sum * 100) / 100) : ''
  },
  { deep: true },
)

/** 校验/提交共用同一个上下文（科目/账户白名单） */
function formContext() {
  return {
    subjectIds: new Set(subjectStore.subjects.map(s => s.id)),
    accountIds: new Set(accountStore.accounts.map(a => a.id)),
  }
}

/** 打开编辑页时的 payload 快照：用于「没改就不发请求」（R4） */
const originalPayload = ref<any>(undefined)

onLoad(async (opt) => {
  try {
    await Promise.all([subjectStore.load(), accountStore.load()])
  } catch (e) {
    console.error('加载科目/账户失败:', e)
  }
  loadTags()
  if (opt?.type) type.value = opt.type
  if (!opt?.id) return

  editId.value = Number(opt.id)
  const db = await getDatabase()
  const repo = new TransactionRepository(db)
  const tx = await repo.findById(editId.value)
  if (!tx) return

  // R4 P1：编辑态必须把**所有**业务字段回填，否则工资/估值/处置/还款等类型
  // 会按空值重建，静默把原交易覆盖成错的。
  const txId = editId.value
  const entries = await repo.getJournalEntries(txId)
  const splits = await db.query<{ subjectId: number; amount: number; l3SubjectId: number | null }>(
    `SELECT subject_id AS subjectId, amount, l3_subject_id AS l3SubjectId
       FROM split_transactions WHERE transaction_id = ? ORDER BY sort_order`,
    [txId]
  )
  const tagRows = await db.query<{ tagId: number }>(
    'SELECT tag_id AS tagId FROM transaction_tags WHERE transaction_id = ?', [txId]
  )

  let lot: { quantity: number; unitCost: number } | null = null
  if (tx.txType === 'investment_buy') {
    lot = await db.queryOne<{ quantity: number; unitCost: number }>(
      'SELECT quantity, unit_cost AS unitCost FROM investment_lots WHERE transaction_id = ? LIMIT 1',
      [txId]
    )
  }
  let depreciationConfig: { usefulMonths: number; residualValue: number } | null = null
  if (tx.txType === 'asset_purchase') {
    // builder 会把「资产账户」回填到 transactions.l3_subject_id（JE-12），折旧配置按它挂；
    // 老数据可能只挂在 accountId 上，所以两个都试。
    const targetAccountId = tx.l3SubjectId ?? tx.accountId
    if (targetAccountId) {
      try {
        depreciationConfig = await db.queryOne<{ usefulMonths: number; residualValue: number }>(
          'SELECT useful_months AS usefulMonths, residual_value AS residualValue FROM depreciation_configs WHERE account_id = ?',
          [targetAccountId]
        )
      } catch { depreciationConfig = null }
    }
  }

  const state = buildEditFormState({
    tx: tx as any,
    entries: entries as any,
    splits,
    tagIds: tagRows.map(r => Number(r.tagId)),
    lot,
    depreciationConfig,
    subjectCodes: new Map(subjectStore.subjects.map(s => [s.id, s.code])),
    subjectLabels: new Map(subjectStore.subjects.map(s => [s.id, `${s.code} ${s.name}`])),
    accountNames: new Map(accountStore.accounts.map(a => [a.id, a.name])),
  })

  // 类型以库里的为准（URL 上的 type 可能是错的/缺的）
  type.value = state.type
  splitMode.value = state.splitMode
  form.value = { ...form.value, ...state.form } as typeof form.value

  try {
    originalPayload.value = buildPayload({
      form: form.value as any,
      type: type.value,
      splitMode: splitMode.value,
      ctx: formContext(),
    })
  } catch {
    // 历史脏数据（例如科目已被删）→ 不回填快照，照常允许用户修正后保存
    originalPayload.value = undefined
  }
})

/**
 * 科目选择器。
 * @param filter 一级科目的 subjectType 过滤（asset/expense/income/liability）
 * @param skipL3 选完二级就结束，不再往下问「三级明细/已有账户」。
 *   资产购置必须传 true：否则一旦该资产分类下已经有账户，选择器就只允许「选已有账户」，
 *   表单里那个「资产名称」输入框写了也没用；更糟的是选了已有账户后
 *   `persistAssetPurchaseSideEffects` 会按 account_id **覆盖**上一台设备的折旧配置
 *   （原值/期数被新值替换），账面直接错（2026-12-05 桌面实测：买第二台设备会吃掉第一台）。
 */
function pickSubject(filter?: string, skipL3 = false) {
  // Step 1: pick L1 subject
  const l1Items = subjectStore.subjects
    .filter(s => s.level === 1 && (!filter || s.subjectType === filter))
    .map(s => ({ label: `${s.code} ${s.name}`, value: s.id }))

  if (l1Items.length === 0) {
    uni.showToast({ title: '暂无科目，请先初始化数据' })
    return
  }

  uni.showActionSheet({
    itemList: l1Items.map(i => i.label),
    title: '选择一级科目',
    success: (res1) => {
      if (res1.tapIndex < 0) return
      const l1Choice = l1Items[res1.tapIndex]

      // Step 2: pick L2 under selected L1
      const l2Items = subjectStore.subjects
        .filter(s => s.level === 2 && s.parentId === l1Choice.value)
        .map(s => ({ label: `${s.code} ${s.name}`, value: s.id }))

      if (l2Items.length === 0) {
        // 一级科目下没有二级（20100 信用卡欠款 / 21100 短期借款 / 10100 现金 / 14100 待摊费用 …）。
        // 这些一级科目本身就是可直接记账的末级科目（分录模板里 resolve.id('50803') 也是这么用的），
        // 旧实现这里弹「该一级科目下无二级科目」直接 return → 借款记账根本选不出负债科目。
        form.value.subjectId = l1Choice.value
        form.value.subjectName = l1Choice.label
        return
      }

      uni.showActionSheet({
        itemList: l2Items.map(i => i.label),
        title: l1Choice.label + ' → 选择二级科目',
        success: (res2) => {
          if (res2.tapIndex < 0) return
          const l2Choice = l2Items[res2.tapIndex]

          // Step 3: check for L3 children (subjects + accounts)
          // 资产购置只到二级：资产这一台/那一台由表单的「资产名称」决定，见 pickSubject 注释
          if (skipL3) {
            form.value.subjectId = l2Choice.value
            form.value.subjectName = l2Choice.label
            form.value.l3SubjectId = null
            form.value.l3SubjectName = ''
            return
          }
          const l3Subjects = subjectStore.subjects
            .filter(s => s.level === 3 && s.parentId === l2Choice.value && s.code && s.name && s.isActive)
            .map(s => ({ label: `${s.code} ${s.name}`, value: s.id }))
          // Also include container-type L3 accounts under this L2
          const l3Accounts = accountStore.accounts
            .filter(a => a.subjectId === l2Choice.value)
            .map(a => ({ label: `账户: ${a.name}`, value: -a.id })) // negative ID = account
          const l3Items = [...l3Subjects, ...l3Accounts]

          if (l3Items.length === 0) {
            form.value.subjectId = l2Choice.value
            form.value.subjectName = l2Choice.label
            return
          }

          uni.showActionSheet({
            itemList: l3Items.map(i => i.label),
            title: l2Choice.label + ' → 选择三级',
            success: (res3) => {
              if (res3.tapIndex >= 0) {
                const choice = l3Items[res3.tapIndex]
                if (choice.value < 0) {
                  // Account type L3: set l3SubjectId, and resolve subject from account
                  const acc = accountStore.accounts.find(a => a.id === -choice.value)
                  form.value.l3SubjectId = acc?.id ?? null
                  form.value.subjectId = l2Choice.value
                  form.value.subjectName = choice.label.replace('账户: ', '')
                } else {
                  form.value.subjectId = choice.value
                  form.value.subjectName = choice.label
                }
              }
            }
          })
        }
      })
    }
  })
}

function pickL3Subject(filter?: string) {
  const items = accountStore.accounts
    .filter(a => !filter || a.accountType === filter)
    .map(a => ({ label: `${a.name}`, value: a.id }))

  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = items[res.tapIndex]
        form.value.l3SubjectId = item.value
        form.value.l3SubjectName = item.label
      }
    }
  })
}

function pickAccount(typeFilter?: string) {
  const items = accountStore.accounts
    .filter(a => !typeFilter || a.accountType === typeFilter)
    .map(a => ({ label: a.name + '  ¥' + Math.abs(a.balance).toFixed(0), value: a.id }))

  if (items.length === 0) {
    uni.showToast({ title: '暂无账户（已加载' + accountStore.accounts.length + '个），请在账户页面添加' })
    return
  }

  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = items[res.tapIndex]
        form.value.accountId = item.value
        form.value.accountName = item.label
      }
    }
  })
}

function getTagName(id: number): string {
  return tags.value.find(t => t.id === id)?.name || `#${id}`
}

function pickTag() {
  if (tags.value.length === 0) {
    uni.showToast({ title: '请先在设置中创建标签', icon: 'none' })
    return
  }
  const available = tags.value.filter(t => !form.value.tagIds.includes(t.id))
  if (available.length === 0) return
  uni.showActionSheet({
    itemList: available.map(t => t.name),
    success: (res) => {
      if (res.tapIndex >= 0) {
        form.value.tagIds.push(available[res.tapIndex].id)
      }
    }
  })
}

function removeTag(tagId: number) {
  form.value.tagIds = form.value.tagIds.filter((id: number) => id !== tagId)
}

function addSplit() {
  if (form.value.splits.length >= 10) return
  form.value.splits.push({ subjectId: 0, subjectName: '', amount: '' })
}

function removeSplit(idx: number) {
  form.value.splits.splice(idx, 1)
}

function pickSplitSubject(idx: number) {
  const items = subjectStore.subjects
    .filter(s => s.level === 2 && s.subjectType === 'expense')
    .map(s => ({ label: `${s.code} ${s.name}`, value: s.id }))
  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = items[res.tapIndex]
        form.value.splits[idx].subjectId = item.value
        form.value.splits[idx].subjectName = item.label
      }
    }
  })
}

function pickToAccount() {
  const items = accountStore.accounts
    .filter(a => a.id !== form.value.accountId)
    .map(a => ({ label: `${a.name}`, value: a.id }))

  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = items[res.tapIndex]
        form.value.toAccountId = item.value
        form.value.toAccountName = item.label
      }
    }
  })
}

// Type-specific numeric fields are parsed inside `add-form.ts` (buildPayload)

// 提交入口：校验 + 重复提交守卫都在 `add-form.ts`（UI-04..UI-06）。
// saving 在成功后**不复位**，直到导航发生（navigated），避免 1 秒内双击记两笔。
const navigated = ref(false)

async function save() {
  if (saving.value || navigated.value) return

  // 编辑时 builder 可能返回"批次无法唯一归属"之类的告警（同时在 edit_history 留痕）。
  // 必须让用户看见，否则不确定性只沉淀在日志里。
  // 告警是结构化对象 { code, message }，不是中文句子 —— 别按文案做子串匹配。
  let sideEffectWarnings: SideEffectWarning[] = []

  const res = await submitTransactionForm({
    form: form.value as any,
    type: type.value,
    splitMode: splitMode.value,
    ctx: formContext(),
    // 编辑态：与打开时快照一致 → 不发请求（避免重建分录 / 「估值未发生变化」假错误）
    originalPayload: isEdit.value ? originalPayload.value : undefined,
    isSaving: () => saving.value,
    setSaving: (v: boolean) => { saving.value = v },
    submit: async (payload: any) => {
      if (isEdit.value) {
        const warnings = await txStore.updateTx(editId.value, payload)
        sideEffectWarnings = warnings ?? []
      } else {
        sideEffectWarnings = []
        await txStore.create(payload)
      }
    },
  })

  if (res.status === 'busy') return

  if (res.status === 'unchanged') {
    uni.showToast({ title: '未做任何修改', icon: 'none' })
    return
  }

  if (res.status === 'invalid') {
    const errs = res.errors || []
    const title = errs.length > 1 ? `${errs[0]}（另有 ${errs.length - 1} 项）` : (errs[0] || '请检查表单')
    uni.showToast({ title, icon: 'none' })
    return
  }

  if (res.status === 'error') {
    // WP-C 在 builder 层主动抛的业务错（科目为空 / 分拆合计不一致 / 估值未变化 /
    // 已归档不可改 / 卖出超持仓）必须原样展示，不能吞成通用文案。
    const msg = String(res.message ?? '').trim() || '未知错误'
    uni.showToast({ title: msg, icon: 'none', duration: 3000 })
    return
  }

  // saved —— 保持 saving=true，直到导航完成才解锁
  if (sideEffectWarnings.length > 0) {
    // toast 空间有限，只给条数；完整内容进控制台 + 编辑历史
    console.warn('[FinBook] 编辑后的待人工核对项：', sideEffectWarnings)
    uni.showToast({
      title: `已保存，但 ${sideEffectWarnings.length} 处投资批次需人工核对（见编辑历史）`,
      icon: 'none',
      duration: 4000,
    })
  } else {
    uni.showToast({ title: isEdit.value ? '修改成功' : '保存成功', icon: 'success' })
  }
  setTimeout(() => {
    navigated.value = true
    uni.navigateBack()
  }, 1000)
}
</script>

<style lang="scss" scoped>
.page-add { padding: 18px; padding-bottom: 60px; }
.page-header { margin-bottom: 18px; }
.page-title { font-family: 'Noto Serif SC', serif; font-size: 22px; font-weight: 700; color: #1C1915; display: block; }
.page-subtitle { font-size: 13px; color: #9E9790; margin-top: 2px; display: block; }
.form-card { background: #FDFCF9; border-radius: 12px; padding: 20px; border: 1px solid #EDE8E0; box-shadow: 0 1px 4px rgba(28,25,21,0.04); }
.btn-bar { margin-top: 24px; padding-bottom: 40px; }
.tag-area { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.tag-chip {
  background: #EDF6F5; color: #2D7D7A; font-size: 11px;
  padding: 3px 8px; border-radius: 10px; cursor: pointer;
}
.tag-add { font-size: 11px; color: #C44536; cursor: pointer; }
.split-row { position: relative; }
.split-del { position: absolute; right: 5px; top: 5px; font-size: 12px; color: #C44536; cursor: pointer; }
.split-add-row { text-align: center; padding: 5px 0; }
.split-add { font-size: 12px; color: #2D7D7A; cursor: pointer; }
</style>
