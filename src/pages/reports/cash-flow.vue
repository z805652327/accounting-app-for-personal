<template>
  <div class="page-report">
    <div class="rpt-header">
      <span class="rpt-title">现金流量表</span>
      <span class="rpt-date">{{ data?.period || '加载中...' }}</span>
    </div>

    <div class="cf-section">
      <div class="cf-title">一、经营活动现金流</div>
      <div v-for="item in data?.operatingInflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="green">+{{ formatAmount(item.amount) }}</span>
      </div>
      <div v-for="item in data?.operatingOutflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="red">-{{ formatAmount(item.amount) }}</span>
      </div>
      <div class="cf-total"><span>经营活动净额</span><span>{{ formatAmount(data?.operatingNet || 0) }}</span></div>
    </div>

    <div class="cf-section">
      <div class="cf-title">二、投资活动现金流</div>
      <div v-for="item in data?.investingInflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="green">+{{ formatAmount(item.amount) }}</span>
      </div>
      <div v-for="item in data?.investingOutflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="red">-{{ formatAmount(item.amount) }}</span>
      </div>
      <div class="cf-total"><span>投资活动净额</span><span>{{ formatAmount(data?.investingNet || 0) }}</span></div>
    </div>

    <div class="cf-section">
      <div class="cf-title">三、筹资活动现金流</div>
      <div v-for="item in data?.financingInflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="green">+{{ formatAmount(item.amount) }}</span>
      </div>
      <div v-for="item in data?.financingOutflows || []" :key="item.name" class="cf-row">
        <span>{{ item.name }}</span><span class="red">-{{ formatAmount(item.amount) }}</span>
      </div>
      <div class="cf-total"><span>筹资活动净额</span><span>{{ formatAmount(data?.financingNet || 0) }}</span></div>
    </div>

    <div class="cf-summary">
      <div class="cf-row"><span>现金净增加额</span><span>{{ formatAmount(data?.netIncrease || 0) }}</span></div>
      <!--
        未分类现金变动：closingCash − openingCash − netIncrease。
        正常为 0；非 0 说明有现金流动没进任何一类（例如期初建账、转账到负债账户），
        必须单独列出，否则「净增加额 0 但期末余额变了」会自相矛盾。
      -->
      <div v-if="unclassifiedNet !== 0" class="cf-row cf-unclassified">
        <span>未分类现金变动</span>
        <span :class="unclassifiedNet > 0 ? 'green' : 'red'">
          {{ unclassifiedNet > 0 ? '+' : '-' }}{{ formatAmount(Math.abs(unclassifiedNet)) }}
        </span>
      </div>
      <div v-if="unclassifiedNet !== 0" class="cf-hint">
        （未归入经营/投资/筹资的现金变动，通常是期初建账、转账到负债账户等）
      </div>
      <div class="cf-row"><span>期初现金余额</span><span>{{ formatAmount(data?.openingCash || 0) }}</span></div>
      <!-- 期末余额直接用后端返回的真实余额，不再自己算 期初 + 净增加额（否则会与净增加额矛盾） -->
      <div class="cf-row total"><span>期末现金余额</span><span>{{ formatAmount(data?.closingCash || 0) }}</span></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import {  onLoad  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { ReportGenerator } from '@/services/report-generator'

const data = ref<any>(null)

/** 未进入经营/投资/筹资的现金净变动（后端已保证 = 期末 − 期初 − 净增加额） */
const unclassifiedNet = computed(() => {
  const v = Number(data.value?.unclassifiedNet ?? 0)
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0
})

onLoad(async (opt) => {
  const period = opt?.period || ''
  const [y, m] = period.split('-').map(Number)
  const year = y || new Date().getFullYear()
  const month = m || new Date().getMonth() + 1
  try {
    const db = await getDatabase()
    const gen = new ReportGenerator(db)
    data.value = await gen.generateCashFlow(year, month)
  } catch (e: any) {
    uni.showToast({ title: '生成报表失败', icon: 'none' })
  }
})

function formatAmount(n: number): string { return '¥' + (n || 0).toFixed(2) }
</script>

<style lang="scss" scoped>
.page-report { padding: 10px; }
.rpt-header { text-align: center; margin-bottom: 15px; }
.rpt-title { font-size: 18px; font-weight: bold; }
.rpt-date { font-size: 13px; color: #6B6560; display: block; margin-top: 4px; }
.cf-section { margin-bottom: 12px; background: #FDFCF9; border-radius: 6px; padding: 10px; }
.cf-title { font-size: 14px; font-weight: bold; color: #C44536; margin-bottom: 6px; }
.cf-row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 13px; }
.cf-total { display: flex; justify-content: space-between; padding: 6px 0; font-size: 14px; font-weight: bold; border-top: 1px solid #ddd; margin-top: 4px; }
.cf-summary { background: #FDFCF9; border-radius: 6px; padding: 10px; }
.cf-unclassified { color: #E08900; }
.cf-hint { font-size: 11px; color: #9E9790; line-height: 1.6; padding: 0 0 6px; }
.total { font-size: 15px; font-weight: bold; color: #C44536; border-top: 1px solid #007AFF; margin-top: 4px; padding-top: 8px; }
.green { color: #2D7D7A; }
.red { color: #C44536; }
</style>
