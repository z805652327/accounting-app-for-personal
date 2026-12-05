<template>
  <div class="page-list">
    <div v-for="s in list" :key="s.id" class="card" @click="openPeriods(s)">
      <div class="card-header">
        <span class="card-title">摊销计划 #{{ s.id }}</span>
        <span class="card-badge" v-if="!s.isActive">已完成</span>
      </div>
      <div class="card-body">
        <span>总额: ¥{{ s.totalAmount.toFixed(2) }}</span>
        <span>每期: ¥{{ s.amountPerPeriod.toFixed(2) }}</span>
        <span>剩余: {{ s.remainingPeriods }}/{{ s.periods }}期</span>
        <span>开始: {{ s.startDate }}</span>
        <span v-if="voidedCount(s) > 0">已作废 {{ voidedCount(s) }} 期</span>
      </div>
    </div>
    <div v-if="list.length === 0" class="empty">暂无摊销计划</div>
    <el-button type="primary" class="fab" @click="showAdd">+ 新增摊销</el-button>

    <!-- v5：作废某期 -->
    <el-dialog v-model="showPeriodsPopup" title="作废某一期" width="460px" :close-on-click-modal="false">
      <div style="font-size:12px;color:#9E9790;margin-bottom:10px">
        作废 = 冲回该期摊销 + 该期永久跳过。需要重提请调整计划后重新生成。
      </div>
      <div v-if="periods.length === 0" class="empty">暂无可作废的期次</div>
      <div v-for="p in periods" :key="p.key" class="period-row">
        <span class="period-key">{{ p.key }}</span>
        <span class="period-status">{{ periodStatusLabel(p.status) }}</span>
        <span class="period-amount">¥{{ p.amount.toFixed(2) }}</span>
        <el-button
          size="small"
          :disabled="p.status === 'voided' || p.status === 'future'"
          @click.stop="doVoidPeriod(p)"
        >{{ p.status === 'voided' ? '已作废' : '作废本期' }}</el-button>
      </div>
    </el-dialog>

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
const showPeriodsPopup = ref(false)
const periods = ref<Awaited<ReturnType<AmortizationService['listPeriods']>>>([])
const periodScheduleId = ref(0)
const form = ref<any>({})

/** 候选来源交易（摊销计划必须挂在一笔真实交易上：transaction_id 是 NOT NULL + FK） */
const txOptions = ref<{ id: number; label: string }[]>([])

async function load() {
  const db = await getDatabase()
  const svc = new AmortizationService(db)
  list.value = await svc.findAll()
}

/** 已作废期数 */
function voidedCount(s: AmortizationSchedule): number {
  const raw = String((s as unknown as { voidedPeriods?: string }).voidedPeriods ?? '').trim()
  if (!raw) return 0
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.length : 0
  } catch { return 0 }
}

function periodStatusLabel(status: string): string {
  if (status === 'voided') return '已作废'
  if (status === 'posted') return '已摊销'
  if (status === 'pending') return '待办未处理'
  if (status === 'future') return '未到期'
  return '未摊销'
}

async function openPeriods(s: AmortizationSchedule) {
  const db = await getDatabase()
  const svc = new AmortizationService(db)
  periodScheduleId.value = s.id
  try {
    periods.value = await svc.listPeriods(s.id)
    showPeriodsPopup.value = true
  } catch (e: any) {
    uni.showToast({ title: e?.message || '读取期次失败', icon: 'none' })
  }
}

async function doVoidPeriod(p: { key: string; amount: number }) {
  const res = await uni.showModal({
    title: '确认作废',
    content: `作废 ${p.key} 这一期：会冲回该期摊销 ¥${p.amount.toFixed(2)}，且该期不再生成。确认作废？`,
  })
  if (!res.confirm) return
  try {
    const db = await getDatabase()
    const svc = new AmortizationService(db)
    await svc.voidPeriod(periodScheduleId.value, p.key)
    periods.value = await svc.listPeriods(periodScheduleId.value)
    await load()
    uni.showToast({ title: '已作废', icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: e?.message || '作废失败', icon: 'none', duration: 3000 })
  }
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
.period-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-bottom: 1px solid #EDE8E0; font-size: 13px; }
.period-key { width: 76px; color: #1C1915; }
.period-status { flex: 1; color: #9E9790; font-size: 12px; }
.period-amount { width: 90px; text-align: right; color: #6B6560; }
.empty { text-align: center; color: #9E9790; padding: 30px; font-size: 14px; }
.fab { position: fixed; bottom: 70px; left: 15px; right: 15px; width: auto; }
</style>

