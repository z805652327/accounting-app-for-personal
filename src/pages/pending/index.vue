<template>
  <div class="page-pending">
    <div class="toolbar">
      <el-button type="primary" size="small" @click="doSelected" :disabled="selectedIds.length === 0">
        确认执行 ({{ selectedIds.length }})
      </el-button>
      <el-button type="warning" size="small" @click="generate">重新生成</el-button>
    </div>

    <div v-for="item in list" :key="item.id" class="card" @click="toggleSelect(item.id)">
      <div class="card-row">
        <div :class="['checkbox', selectedIds.includes(item.id) ? 'checked' : '']">
          <span v-if="selectedIds.includes(item.id)">✓</span>
        </div>
        <div class="cr-left">
          <span :class="['cr-badge', item.itemType]">{{ typeName(item.itemType) }}</span>
          <span class="cr-desc">{{ item.description }}</span>
        </div>
        <span class="cr-amount">¥{{ item.amount.toFixed(2) }}</span>
      </div>
      <div class="card-footer">
        <span class="cr-date">到期: {{ item.dueDate }}</span>
        <!-- R4：原来这里只有底部的「稍后提醒」，点了只弹 toast、一条都不消失。
             现在每条自带「忽略」，走 PendingService.dismiss()（is_done = -1，DP-09 三态）。 -->
        <span class="cr-dismiss" @click.stop="doDismiss(item.id)">忽略</span>
      </div>
    </div>

    <div v-if="list.length === 0" class="empty">
      <span class="empty-text">没有待处理事项</span>
    </div>

    <div v-if="list.length > 0" class="bottom-bar">
      <el-button type="default" size="small" :loading="dismissing" @click="doDismissAll">忽略全部</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { PendingService } from '@/services/pending.service'
import type { PendingItem } from '@/types'

const list = ref<PendingItem[]>([])
const selectedIds = ref<number[]>([])
const dismissing = ref(false)

function typeName(t: string): string {
  const map: Record<string, string> = { depreciation: '折旧', amortization: '摊销', recurring: '循环' }
  return map[t] || t
}

function toggleSelect(id: number) {
  const idx = selectedIds.value.indexOf(id)
  if (idx >= 0) {
    selectedIds.value.splice(idx, 1)
  } else {
    selectedIds.value.push(id)
  }
}

async function load() {
  const db = await getDatabase()
  const svc = new PendingService(db)
  list.value = await svc.getAll()
  selectedIds.value = []
}

async function generate() {
  const db = await getDatabase()
  const svc = new PendingService(db)
  await svc.generateAll()
  await load()
  uni.showToast({ title: '已重新生成' })
}

async function doSelected() {
  if (selectedIds.value.length === 0) return
  const db = await getDatabase()
  const svc = new PendingService(db)
  const items = list.value.filter(i => selectedIds.value.includes(i.id))
  if (items.length === 0) return
  try {
    // 整批一个事务：要么全成功，要么整批回滚（不会出现"前几条已入账、第 N 条失败"的半截）
    const res = await svc.executeBatch(items)
    await load()
    if (res.rolledBack || res.failed.length > 0) {
      uni.showToast({ title: `执行失败，已全部回滚：${res.failed[0]?.error ?? ''}`, icon: 'none' })
    } else {
      uni.showToast({ title: `已执行 ${res.executed} 项`, icon: 'success' })
    }
  } catch (e: any) {
    await load()
    uni.showToast({ title: e?.message || '执行失败', icon: 'none' })
  }
}

/**
 * 忽略一条（DP-09 三态：is_done = -1 = 已忽略）。
 * 语义与"稍后提醒"合并：不做第二套状态，UI 文案统一叫「忽略」。
 * generateAll() 用已处理行做去重依据，所以忽略过的条目不会被重新造出来。
 */
async function doDismiss(id: number) {
  if (dismissing.value) return
  dismissing.value = true
  try {
    const db = await getDatabase()
    const svc = new PendingService(db)
    await svc.dismiss(id)
    await load()
    uni.showToast({ title: '已忽略本条，可在生成规则里重新生成', icon: 'none', duration: 2500 })
  } catch (e: any) {
    uni.showToast({ title: '忽略失败: ' + (e?.message || '未知错误'), icon: 'none' })
  } finally {
    dismissing.value = false
  }
}

/** 忽略当前列表里的全部待办 */
async function doDismissAll() {
  if (dismissing.value || list.value.length === 0) return
  const ids = list.value.map(i => i.id)
  dismissing.value = true
  try {
    const db = await getDatabase()
    const svc = new PendingService(db)
    for (const id of ids) await svc.dismiss(id)
    await load()
    uni.showToast({ title: `已忽略 ${ids.length} 条`, icon: 'none', duration: 2500 })
  } catch (e: any) {
    await load()
    uni.showToast({ title: '忽略失败: ' + (e?.message || '未知错误'), icon: 'none' })
  } finally {
    dismissing.value = false
  }
}

onShow(() => load())
</script>

<style lang="scss" scoped>
.page-pending { padding: 10px; padding-bottom: 60px; }
.toolbar { display: flex; gap: 6px; margin-bottom: 10px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 5px; }
.card-row { display: flex; align-items: center; gap: 6px; }
.checkbox { width: 20px; height: 20px; border-radius: 4px; border: 1px solid #E0DBD3; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
.checkbox.checked { background: #C44536; border-color: #C44536; color: #fff; font-size: 11px; }
.cr-left { flex: 1; display: flex; align-items: center; gap: 5px; min-width: 0; }
.cr-badge { font-size: 10px; padding: 1px 5px; border-radius: 4px; color: #fff; }
.cr-badge.depreciation { background: #C44536; }
.cr-badge.amortization { background: #FF9500; }
.cr-badge.recurring { background: #2D7D7A; }
.cr-desc { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cr-amount { font-size: 14px; font-weight: 500; font-family: monospace; flex-shrink: 0; }
.card-footer { display: flex; justify-content: space-between; margin-top: 4px; padding-left: 26px; }
.cr-date { font-size: 11px; color: #9E9790; }
.cr-dismiss { font-size: 11px; color: #C44536; padding: 0 2px; }
.empty { text-align: center; padding: 40px 0; }
.empty-text { font-size: 14px; color: #9E9790; }
.bottom-bar { text-align: center; margin-top: 15px; }
</style>
