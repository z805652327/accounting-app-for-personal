<template>
  <div class="page-report">
    <div class="rpt-header">
      <span class="rpt-title">资产负债表</span>
      <span class="rpt-date">{{ data?.date || '加载中...' }}</span>
    </div>

    <div class="rpt-section">
      <div class="rpt-section-title">资产</div>
      <template v-for="(item, idx) in data?.assets || []" :key="item.name + '-' + idx">
        <!-- 分组标题行不能显示金额：旧实现把 isGroup 行也当普通行渲染，
             于是「投资资产 ¥0.00」「减：累计折旧 ¥0.00」看起来像资产被清零了。 -->
        <div v-if="item.isGroup" class="rpt-group-title">{{ item.name }}</div>
        <div v-else class="rpt-row">
          <span class="rpt-label">{{ item.name }}</span>
          <span class="rpt-amount">{{ formatAmount(item.amount) }}</span>
        </div>
      </template>
      <div class="rpt-total">
        <span class="rpt-label">资产合计</span>
        <span class="rpt-amount">{{ formatAmount(data?.totalAssets || 0) }}</span>
      </div>
    </div>

    <div class="rpt-section">
      <div class="rpt-section-title">负债</div>
      <template v-for="(item, idx) in data?.liabilities || []" :key="item.name + '-' + idx">
        <div v-if="item.isGroup" class="rpt-group-title">{{ item.name }}</div>
        <div v-else class="rpt-row">
          <span class="rpt-label">{{ item.name }}</span>
          <span class="rpt-amount">{{ formatAmount(item.amount) }}</span>
        </div>
      </template>
      <div class="rpt-total">
        <span class="rpt-label">负债合计</span>
        <span class="rpt-amount">{{ formatAmount(data?.totalLiabilities || 0) }}</span>
      </div>
    </div>

    <div class="rpt-section">
      <div class="rpt-section-title">净资产</div>
      <div v-for="item in data?.equity || []" :key="item.name" class="rpt-row">
        <span class="rpt-label">{{ item.name }}</span>
        <span class="rpt-amount">{{ formatAmount(item.amount) }}</span>
      </div>
      <div class="rpt-total">
        <span class="rpt-label">净资产合计</span>
        <span class="rpt-amount">{{ formatAmount(data?.totalEquity || 0) }}</span>
      </div>
    </div>

    <div class="rpt-check">
      <span :class="['check-icon', data?.isBalanced ? 'balanced' : 'unbalanced']">
        {{ data?.isBalanced ? '✓' : '✗' }}
      </span>
      <span>资产 = 负债 + 净资产</span>
    </div>

    <div class="rpt-notes">
      <span class="notes-title">注释</span>
      <span>※ 期末总资产 = 期初净资产 + 本期累计结余</span>
      <span>※ 固定资产以净值列示（原值 - 累计折旧）</span>
      <span>※ 如果期初净资产为 0，说明未进行资产初始化</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onLoad, onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { ReportGenerator } from '@/services/report-generator'

const data = ref<any>(null)
let initPeriod = ''
let rendered = false

/** 'YYYY-MM' / 'YYYY-M' / 'YYYYMM' / 'YYYY-MM-DD' → 'YYYY-MM'；非法返回 '' */
function normalizePeriod(raw?: string | null): string {
  if (!raw) return ''
  const m = String(raw).trim().match(/^(\d{4})[-/.]?(\d{1,2})/)
  if (!m) return ''
  const y = Number(m[1])
  const mo = Number(m[2])
  if (!(y >= 1900 && y <= 3000) || !(mo >= 1 && mo <= 12)) return ''
  return `${y}-${String(mo).padStart(2, '0')}`
}

function currentPeriod(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

async function refresh() {
  if (!initPeriod) initPeriod = currentPeriod()
  try {
    const [y, m] = initPeriod.split('-').map(Number)
    const db = await getDatabase()
    const gen = new ReportGenerator(db)
    data.value = await gen.generateBalanceSheet(y, m)
  } catch (e: any) {
    console.error('Balance sheet error:', e)
    uni.showToast({ title: '生成报表失败', icon: 'none' })
  }
}

// UI-10: 首页/报表首页会带 ?period=YYYY-MM 进来，必须应用它
onLoad((opt?: any) => {
  const period = normalizePeriod(opt?.period)
  if (!period) return
  initPeriod = period
  // 若 onShow 已经先跑过（默认期间），这里补一次按传入期间的刷新
  if (rendered) refresh()
})

onShow(async () => {
  rendered = true
  await refresh()
})

function formatAmount(n: number): string {
  return '¥' + (n || 0).toFixed(2)
}
</script>

<style lang="scss" scoped>
.page-report { padding: 10px; }
.rpt-header { text-align: center; margin-bottom: 15px; }
.rpt-title { font-size: 18px; font-weight: bold; }
.rpt-date { font-size: 13px; color: #6B6560; display: block; margin-top: 4px; }
.rpt-section { margin-bottom: 12px; }
.rpt-section-title {
  font-size: 14px; font-weight: bold; color: #C44536;
  padding: 8px 0; border-bottom: 1px solid #007AFF; margin-bottom: 4px;
}
.rpt-row { display: flex; justify-content: space-between; padding: 6px 0; font-size: 14px; }
.rpt-group-title {
  font-size: 12px; font-weight: 600; color: #9E9790; letter-spacing: 0.5px;
  padding: 10px 0 2px; margin-top: 2px;
}
.rpt-total {
  display: flex; justify-content: space-between; padding: 8px 0;
  font-size: 15px; font-weight: bold; border-top: 1px solid #ddd; margin-top: 4px;
}
.rpt-amount { font-family: monospace; }
.rpt-notes { background: #FDFCF9; border-radius: 6px; padding: 10px; font-size: 11px; color: #9E9790; line-height: 1.8; }
.notes-title { font-size: 12px; font-weight: bold; color: #6B6560; display: block; margin-bottom: 4px; }
.rpt-check {
  text-align: center; padding: 10px; font-size: 12px; color: #6B6560;
  .check-icon { font-size: 14px; margin-right: 4px; }
  .balanced { color: #2D7D7A; }
  .unbalanced { color: #C44536; }
}
</style>
