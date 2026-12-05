<template>
  <div class="page-list">
    <div v-for="cfg in list" :key="cfg.id" class="card" @click="showActions(cfg)">
      <div class="card-header">
        <span class="card-title">{{ cfg.assetName }}</span>
        <span class="card-badge" v-if="!cfg.isActive">已终止</span>
      </div>
      <div class="card-body">
        <span>原值: ¥{{ cfg.originalValue.toFixed(2) }}</span>
        <span>残值: ¥{{ cfg.residualValue.toFixed(2) }}</span>
        <span>期限: {{ cfg.usefulMonths }}月</span>
        <span>开始: {{ cfg.startDate }}</span>
        <span v-if="accumulated[cfg.id] !== undefined">累计: ¥{{ accumulated[cfg.id].toFixed(2) }}</span>
        <span v-if="voidedCount(cfg) > 0">已作废 {{ voidedCount(cfg) }} 期</span>
      </div>
    </div>
    <div v-if="list.length === 0" class="empty">暂无折旧配置</div>
    <el-button type="primary" class="fab" @click="showAdd">+ 新增折旧</el-button>

    <!-- v5：作废某期——列出每一期状态，二次确认后冲回该期费用并永久跳过 -->
    <el-dialog v-model="showPeriodsPopup" title="作废某一期" width="460px" :close-on-click-modal="false">
      <div style="font-size:12px;color:#9E9790;margin-bottom:10px">
        作废 = 冲回该期费用 + 该期永久跳过。需要重提请改折旧参数后重新生成。
      </div>
      <div v-if="periods.length === 0" class="empty">暂无可作废的期次</div>
      <div v-for="p in periods" :key="p.key" class="period-row">
        <span class="period-key">{{ p.key }}</span>
        <span class="period-status">{{ periodStatusLabel(p.status) }}</span>
        <span class="period-amount">¥{{ p.amount.toFixed(2) }}</span>
        <el-button
          size="small"
          :disabled="p.status === 'voided' || p.status === 'future'"
          @click="doVoidPeriod(p)"
        >{{ p.status === 'voided' ? '已作废' : '作废本期' }}</el-button>
      </div>
    </el-dialog>

    <el-dialog v-model="showAddPopup" title="新增折旧配置" width="420px" :close-on-click-modal="false">
      <el-form label-width="80px" size="default">
        <el-form-item label="资产账户">
          <el-input v-model="form.assetAccountName" readonly placeholder="点击选择固定资产账户" @focus="pickAssetAccount" />
        </el-form-item>
        <el-form-item label="资产名称">
          <el-input v-model="form.assetName" placeholder="如：联想笔记本" />
        </el-form-item>
        <el-form-item label="原值">
          <el-input v-model="form.originalValue" type="number" placeholder="购买价格" />
        </el-form-item>
        <el-form-item label="残值">
          <el-input v-model="form.residualValue" type="number" placeholder="预计残值" />
        </el-form-item>
        <el-form-item label="使用月数">
          <el-input v-model="form.usefulMonths" type="number" placeholder="如：36" />
        </el-form-item>
        <el-form-item label="开始日期">
          <el-input v-model="form.startDate" placeholder="YYYY-MM" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAddPopup = false">取消</el-button>
        <el-button type="primary" @click="doAdd">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="showEditPopup" title="修改折旧配置" width="380px" :close-on-click-modal="false">
      <div style="font-size:12px;color:#9E9790;margin-bottom:10px">修改仅影响剩余期间，不追溯已提折旧</div>
      <el-form label-width="80px" size="default">
        <el-form-item label="新残值">
          <el-input v-model="editForm.residualValue" type="number" placeholder="新残值" />
        </el-form-item>
        <el-form-item label="新月数">
          <el-input v-model="editForm.usefulMonths" type="number" placeholder="新使用月数" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showEditPopup = false">取消</el-button>
        <el-button type="primary" @click="doEdit" :loading="editing">保存修改</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { uni } from '@/uni-shim'
import { ref, onMounted } from 'vue'
import { getDatabase } from '@/database/factory'
import { DepreciationService } from '@/services/depreciation.service'
import { useAccountStore } from '@/stores/accounts'
import { useSubjectStore } from '@/stores/subjects'
import type { DepreciationConfig } from '@/types'

const accountStore = useAccountStore()
const subjectStore = useSubjectStore()
const list = ref<DepreciationConfig[]>([])
/** 每个配置的累计折旧（v5：作废后要立刻看到回落） */
const accumulated = ref<Record<number, number>>({})
const showPeriodsPopup = ref(false)
const periods = ref<Awaited<ReturnType<DepreciationService['listPeriods']>>>([])
const periodCfgId = ref(0)
const showAddPopup = ref(false)
const showEditPopup = ref(false)
const editing = ref(false)
const form = ref<any>({})
const editForm = ref<any>({})
const editingCfgId = ref(0)

async function load() {
  try {
    const db = await getDatabase()
    const svc = new DepreciationService(db)
    list.value = await svc.findAll()
    const acc: Record<number, number> = {}
    for (const cfg of list.value) {
      acc[cfg.id] = await svc.getAccumulatedDepreciation(cfg.accountId)
    }
    accumulated.value = acc
  } catch (e) {
    console.error('Depreciation load error:', e)
  }
}

/** 已作废期数（配置里的 voided_periods 是 JSON 数组串） */
function voidedCount(cfg: DepreciationConfig): number {
  const raw = String((cfg as unknown as { voidedPeriods?: string }).voidedPeriods ?? '').trim()
  if (!raw) return 0
  try {
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? arr.length : 0
  } catch { return 0 }
}

function periodStatusLabel(status: string): string {
  if (status === 'voided') return '已作废'
  if (status === 'posted') return '已计提'
  if (status === 'pending') return '待办未处理'
  if (status === 'future') return '未到期'
  return '未计提'
}

async function openPeriods(cfg: DepreciationConfig) {
  const db = await getDatabase()
  const svc = new DepreciationService(db)
  periodCfgId.value = cfg.id
  try {
    periods.value = await svc.listPeriods(cfg.id)
    showPeriodsPopup.value = true
  } catch (e: any) {
    uni.showToast({ title: e?.message || '读取期次失败', icon: 'none' })
  }
}

async function doVoidPeriod(p: { key: string; amount: number; status: string }) {
  const res = await uni.showModal({
    title: '确认作废',
    content: `作废 ${p.key} 这一期：会冲回该期费用 ¥${p.amount.toFixed(2)}，且该期不再生成。`
      + `如需重提，请修改折旧参数后重新生成。确认作废？`,
  })
  if (!res.confirm) return
  try {
    const db = await getDatabase()
    const svc = new DepreciationService(db)
    await svc.voidPeriod(periodCfgId.value, p.key)
    periods.value = await svc.listPeriods(periodCfgId.value)
    await load()
    uni.showToast({ title: '已作废', icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: e?.message || '作废失败', icon: 'none', duration: 3000 })
  }
}

async function showActions(cfg: DepreciationConfig) {
  const actions = ['修改', '终止', '作废某期']
  if (!cfg.isActive) return
  uni.showActionSheet({ itemList: actions, success: async (res) => {
    if (res.tapIndex === 0) {
      editingCfgId.value = cfg.id
      editForm.value = {
        residualValue: String(cfg.residualValue),
        usefulMonths: String(cfg.usefulMonths),
      }
      showEditPopup.value = true
    } else if (res.tapIndex === 1) {
      uni.showModal({ title: '确认', content: `终止 ${cfg.assetName} 的折旧？`, success: async (r) => {
        if (r.confirm) {
          const db = await getDatabase()
          const svc = new DepreciationService(db)
          await svc.terminate(cfg.id)
          await load()
          uni.showToast({ title: '已终止' })
        }
      }})
    } else if (res.tapIndex === 2) {
      await openPeriods(cfg)
    }
  }})
}

function pickAssetAccount() {
  const items = accountStore.accounts
    .filter(a => a.accountType === 'fixed_asset')
    .map(a => ({ label: `${a.name}`, value: a.id }))
  if (items.length === 0) {
    uni.showToast({ title: '暂无固定资产账户，请先在账户页面添加' })
    return
  }
  uni.showActionSheet({
    itemList: items.map(i => i.label),
    success: (res) => {
      if (res.tapIndex >= 0) {
        const acc = items[res.tapIndex]
        form.value.accountId = acc.value
        form.value.assetAccountName = acc.label
        form.value.assetName = acc.label
      }
    }
  })
}

function showAdd() {
  form.value = { accountId: 0, assetAccountName: '', assetName: '', originalValue: '0', residualValue: '0', usefulMonths: '36', startDate: '', depreciationSubjectId: 0 }
  showAddPopup.value = true
}

async function doAdd() {
  if (!form.value.accountId) { uni.showToast({ title: '请先选择资产账户' }); return }
  const db = await getDatabase()
  const svc = new DepreciationService(db)
  // Auto-resolve depreciation subject: find the matching 累计折旧 subject under 151xx
  const acc = accountStore.accounts.find(a => a.id === form.value.accountId)
  let depSubId = 0
  if (acc) {
    // Map account type subject code → depreciation subject code
    // 131 (fixed_asset) → 151 (累计折旧)
    const depCodeMap: Record<string, string> = { '131': '151', '13101': '15101', '13102': '15102', '13103': '15103', '13104': '15104' }
    const sub = subjectStore.subjects.find(s => s.id === acc.subjectId)
    if (sub) {
      const prefix = sub.code.substring(0, 3)
      const depPrefix = depCodeMap[prefix] || '151'
      const depSub = subjectStore.subjects.find(s => s.code.startsWith(depPrefix) && s.level === 2)
      if (depSub) depSubId = depSub.id
    }
  }
  await svc.create({
    accountId: Number(form.value.accountId),
    assetName: form.value.assetName || form.value.assetAccountName,
    originalValue: Number(form.value.originalValue) || 0,
    residualValue: Number(form.value.residualValue) || 0,
    usefulMonths: Number(form.value.usefulMonths) || 36,
    depreciationSubjectId: depSubId,
    startDate: form.value.startDate || new Date().toISOString().slice(0, 7),
  })
  showAddPopup.value = false
  await load()
  uni.showToast({ title: '创建成功' })
}

async function doEdit() {
  const res = await uni.showModal({
    title: '确认修改',
    content: `已提折旧不受影响，剩余期间按新的剩余可折旧额平均分摊（不会超过 原值 − 残值）。确认修改？`,
  })
  if (!res.confirm) return
  editing.value = true
  try {
    const db = await getDatabase()
    const svc = new DepreciationService(db)
    await svc.update(editingCfgId.value, {
      residualValue: editForm.value.residualValue ? Number(editForm.value.residualValue) : undefined,
      usefulMonths: editForm.value.usefulMonths ? parseInt(editForm.value.usefulMonths) : undefined,
    })
    showEditPopup.value = false
    await load()
    uni.showToast({ title: '修改成功', icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: e.message || '修改失败', icon: 'none' })
  } finally {
    editing.value = false
  }
}


import {  onShow  } from '@/uni-shim'
onShow(() => { accountStore.load(); subjectStore.load(); load() })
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
.popup-form { padding: 15px; width: 300px; }
.pf-title { font-size: 16px; font-weight: bold; margin-bottom: 10px; text-align: center; }
.pf-hint { font-size: 11px; color: #9E9790; display: block; margin-bottom: 8px; }
.popup-form :deep(.u-input) { margin-bottom: 8px; }
</style>

