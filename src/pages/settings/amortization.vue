<template>
  <div class="page-list">
    <div v-for="s in list" :key="s.id" class="card">
      <div class="card-header">
        <span class="card-title">摊销计划 #{{ s.id }}</span>
        <span class="card-badge" v-if="!s.isActive">已完成</span>
      </div>
      <div class="card-body">
        <span>总额: ¥{{ s.totalAmount.toFixed(2) }}</span>
        <span>每期: ¥{{ s.amountPerPeriod.toFixed(2) }}</span>
        <span>剩余: {{ s.remainingPeriods }}/{{ s.periods }}期</span>
        <span>开始: {{ s.startDate }}</span>
      </div>
    </div>
    <div v-if="list.length === 0" class="empty">暂无摊销计划</div>
    <el-button type="primary" class="fab" @click="showAdd">+ 新增摊销</el-button>

    <el-dialog v-model="showAddPopup" title="新增摊销计划" width="400px" :close-on-click-modal="false">
      <el-form label-width="86px" size="default">
        <el-form-item label="来源交易">
          <el-input
            v-model="form.transactionLabel"
            readonly
            placeholder="点击选择（必选）"
            @focus="pickTransaction"
          />
        </el-form-item>
        <el-form-item label="归集账户">
          <el-input
            v-model="form.accountLabel"
            readonly
            placeholder="点击选择账户（可选）"
            @focus="pickAccount"
          />
        </el-form-item>
        <el-form-item label="总金额">
          <el-input v-model="form.totalAmount" type="number" placeholder="摊销总金额" />
        </el-form-item>
        <el-form-item label="期数">
          <el-input v-model="form.periods" type="number" placeholder="摊销期数" />
        </el-form-item>
        <el-form-item label="每期金额">
          <el-input v-model="form.amountPerPeriod" type="number" placeholder="留空=总额÷期数" />
        </el-form-item>
        <el-form-item label="开始日期">
          <el-input v-model="form.startDate" placeholder="YYYY-MM-DD（留空=今天）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAddPopup = false">取消</el-button>
        <el-button type="primary" @click="doAdd">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { onShow } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { AmortizationService } from '@/services/amortization.service'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { useAccountStore } from '@/stores/accounts'
import type { AmortizationSchedule } from '@/types'

const accountStore = useAccountStore()
const list = ref<AmortizationSchedule[]>([])
const showAddPopup = ref(false)
const form = ref<any>({})

/** 候选来源交易（摊销计划必须挂在一笔真实交易上：transaction_id 是 NOT NULL + FK） */
const txOptions = ref<{ id: number; label: string }[]>([])

async function load() {
  const db = await getDatabase()
  const svc = new AmortizationService(db)
  list.value = await svc.findAll()
}

async function loadTxOptions() {
  const db = await getDatabase()
  const repo = new TransactionRepository(db)
  const rows = await repo.findDetails({ limit: 80 })
  txOptions.value = rows.map(t => ({
    id: t.id,
    label: `#${t.id} ${t.txDate} ¥${Number(t.amount).toFixed(2)} ${t.subjectName || ''}`.trim(),
  }))
}

function pickTransaction() {
  if (txOptions.value.length === 0) {
    uni.showToast({ title: '暂无可选交易，请先记一笔预付/待摊支出', icon: 'none' })
    return
  }
  uni.showActionSheet({
    itemList: txOptions.value.map(t => t.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = txOptions.value[res.tapIndex]
        form.value.transactionId = item.id
        form.value.transactionLabel = item.label
      }
    },
  })
}

/** 归集账户必须是 accounts.id —— 以前这里选的是「科目」，写进去必炸外键/串账户 */
function pickAccount() {
  const items = accountStore.accounts.map(a => ({ label: a.name, value: a.id }))
  if (items.length === 0) {
    uni.showToast({ title: '暂无账户，请先在账户页添加', icon: 'none' })
    return
  }
  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const item = items[res.tapIndex]
        form.value.l3SubjectId = item.value
        form.value.accountLabel = item.label
      }
    },
  })
}

function showAdd() {
  form.value = {
    transactionId: 0, transactionLabel: '',
    l3SubjectId: 0, accountLabel: '',
    totalAmount: '', periods: '', amountPerPeriod: '', startDate: '',
  }
  showAddPopup.value = true
  loadTxOptions()
}

async function doAdd() {
  const db = await getDatabase()
  const svc = new AmortizationService(db)
  const total = Number(form.value.totalAmount)
  const periods = Number(form.value.periods)
  const perPeriod = form.value.amountPerPeriod === '' || form.value.amountPerPeriod === undefined
    ? null
    : Number(form.value.amountPerPeriod)

  try {
    // 校验全部落在 service 层（页面只负责收集输入 + 展示可读错误）
    await svc.create({
      transactionId: Number(form.value.transactionId) || 0,
      l3SubjectId: Number(form.value.l3SubjectId) || null,
      totalAmount: total,
      periods,
      amountPerPeriod: perPeriod,
      startDate: form.value.startDate || '',
    })
  } catch (e) {
    uni.showToast({ title: (e as Error).message || '创建失败', icon: 'none', duration: 3000 })
    return
  }

  showAddPopup.value = false
  await load()
  uni.showToast({ title: '创建成功' })
}

onShow(() => { accountStore.load(); load() })
</script>

<style lang="scss" scoped>
.page-list { padding: 10px; padding-bottom: 60px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 8px; }
.card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
.card-title { font-size: 15px; font-weight: bold; }
.card-badge { font-size: 11px; color: #9E9790; background: #E8E4DC; padding: 1px 8px; border-radius: 10px; }
.card-body { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: #6B6560; }
.empty { text-align: center; color: #9E9790; padding: 30px; font-size: 14px; }
.fab { position: fixed; bottom: 70px; left: 15px; right: 15px; width: auto; }
</style>
