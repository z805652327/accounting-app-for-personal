<template>
  <div class="page-history">
    <div v-for="h in list" :key="h.id" class="card">
      <div class="card-row" @click="toggle(h)">
        <span :class="['h-badge', badgeClass(h.changeReason)]">{{ reasonLabel(h.changeReason) }}</span>
        <span class="h-time">{{ h.createdAt }}</span>
      </div>
      <span class="h-txid">
        {{ h.transactionId == null ? '交易已彻底删除（审计行保留）' : '交易 #' + h.transactionId }}
      </span>

      <!-- v6：分录级审计 —— 展开看「分录前 → 分录后」两行摘要（等宽字体，`|` 分段） -->
      <div v-if="expandedId === h.id" class="detail-box">
        <template v-if="hasSnapshots(h)">
          <div class="snap-title">分录前（before）</div>
          <div class="snap-line" :class="{ 'snap-empty': !h.beforeJson }">
            {{ h.beforeJson ? h.beforeJson.split('|').join(' | ') : '（无：新建前不存在）' }}
          </div>
          <div class="snap-title">分录后（after）</div>
          <div class="snap-line" :class="{ 'snap-empty': !h.afterJson }">
            {{ h.afterJson ? h.afterJson.split('|').join(' | ') : '（无：已删除）' }}
          </div>
        </template>
        <div v-else class="snap-empty">这条历史产生于 v6 之前，没有分录摘要（只保留字段级 diff）。</div>

        <template v-if="changeEntries(h).length">
          <div class="snap-title">字段变更</div>
          <div v-for="([k, v]) in changeEntries(h)" :key="k" class="change-item">
            <span class="change-field">{{ k }}</span>
            <span class="change-old">旧: {{ v.old }}</span>
            <span class="change-new">新: {{ v.new }}</span>
          </div>
        </template>
      </div>
    </div>
    <div v-if="list.length === 0" class="empty">暂无编辑历史</div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import type { EditHistory } from '@/types'

/** v6 起 edit_history 多了分录摘要列（`src/types` 由别人维护，这里本地扩展类型） */
type HistoryRow = EditHistory & {
  beforeJson?: string | null
  afterJson?: string | null
  transactionId?: number | null
}

const list = ref<HistoryRow[]>([])
const expandedId = ref<number | null>(null)

onShow(async () => {
  const db = await getDatabase()
  list.value = await db.query<HistoryRow>(
    'SELECT * FROM edit_history ORDER BY created_at DESC, id DESC LIMIT 100'
  )
})

function toggle(h: HistoryRow) {
  expandedId.value = expandedId.value === h.id ? null : h.id
}

const REASON_LABELS: Record<string, string> = {
  create: '新建',
  user_edit: '用户编辑',
  user_delete: '用户删除',
  delete: '删除',
  restore: '恢复',
  permanent_delete: '彻底删除',
  year_end_close: '年末结账',
  opening_balance_repaired: '期初修复',
  side_effect_unresolved: '副作用未决',
}
function reasonLabel(reason: string): string {
  return REASON_LABELS[reason] ?? reason
}
function badgeClass(reason: string): string {
  if (reason === 'delete' || reason === 'permanent_delete' || reason === 'user_delete') return 'badge-danger'
  if (reason === 'restore' || reason === 'create') return 'badge-ok'
  if (reason === 'side_effect_unresolved' || reason === 'opening_balance_repaired') return 'badge-warn'
  return 'badge-normal'
}
function hasSnapshots(h: HistoryRow): boolean {
  return h.beforeJson != null || h.afterJson != null
}
function changeEntries(h: HistoryRow): Array<[string, any]> {
  try {
    const parsed = JSON.parse(h.changes || '{}')
    if (!parsed || typeof parsed !== 'object') return []
    return Object.entries(parsed) as Array<[string, any]>
  } catch {
    return []
  }
}
</script>

<style lang="scss" scoped>
.page-history { padding: 10px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 10px; margin-bottom: 5px; }
.card-row { display: flex; justify-content: space-between; align-items: center; }
.h-badge { font-size: 12px; padding: 1px 6px; border-radius: 8px; border: 1px solid transparent; }
.badge-normal { color: #6B6560; border-color: #D9D3CB; }
.badge-ok { color: #2D7D7A; border-color: #A8D5D2; }
.badge-danger { color: #C44536; border-color: #E5B5AE; }
.badge-warn { color: #B7791F; border-color: #E8CFA0; }
.h-time { font-size: 11px; color: #9E9790; }
.h-txid { font-size: 11px; color: #C44536; margin-top: 3px; display: block; }
.empty { text-align: center; color: #9E9790; padding: 30px; font-size: 14px; }
.detail-box { margin-top: 8px; padding-top: 8px; border-top: 1px dashed #EDE8E0; }
.snap-title { font-size: 11px; color: #9E9790; margin: 6px 0 2px; }
.snap-line {
  font-family: 'DM Mono', 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.5;
  color: #3A3531;
  word-break: break-all;
  background: #F6F2EC;
  border-radius: 4px;
  padding: 4px 6px;
}
.snap-empty { font-size: 12px; color: #9E9790; padding: 2px 0; }
.change-item { display: flex; flex-direction: column; padding: 4px 0; border-bottom: 1px solid #EDE8E0; }
.change-field { font-size: 13px; font-weight: bold; color: #C44536; }
.change-old { font-size: 12px; color: #C44536; }
.change-new { font-size: 12px; color: #2D7D7A; }
</style>
