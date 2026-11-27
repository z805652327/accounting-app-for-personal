<template>
  <div style="height:100%;display:flex;flex-direction:column;">
    <!-- 审查 E 的 P0-2：落盘失败必须让用户看见。
         否则用户继续记账（内存里有、磁盘上没），刷新/被杀进程即全丢，且毫无提示。 -->
    <div v-if="saveFailed" class="save-banner">
      <span class="save-banner-text">本地保存失败，最近的修改可能不会保留（存储空间或权限问题）</span>
      <span class="save-banner-x" @click="saveFailed = false">✕</span>
    </div>

    <!-- UI-01 启动闸门。
         审查 E 的 P0-1：这里必须是「只有 ready 才挂载 router-view」。
         之前 locked 状态落进 `v-else`，账目会先渲染进 DOM —— 应用锁只是一层遮罩，
         截图 / 最近任务缩略图 / 无障碍工具都能读到金额与备注。 -->
    <div v-if="status === 'booting'" class="boot-veil">
      <span class="boot-text">正在启动…</span>
    </div>
    <div v-else-if="status === 'locked'" class="boot-veil">
      <span class="boot-text">请输入密码解锁</span>
    </div>
    <div v-else-if="status === 'locked-out'" class="boot-veil">
      <div class="boot-card">
        <div class="boot-title">应用已锁定</div>
        <div class="boot-desc">{{ FORGOT_PIN_HELP }}</div>
        <div class="boot-btn" @click="retryUnlock">重新输入密码</div>
      </div>
    </div>
    <div v-else-if="status === 'error'" class="boot-veil">
      <div class="boot-card">
        <div class="boot-title">无法打开账本</div>
        <div class="boot-desc">{{ bootError }}</div>
        <div class="boot-btn" @click="retryBoot">重试</div>
      </div>
    </div>
    <template v-else>
      <div style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding-bottom:60px;">
        <router-view />
      </div>
      <div class="tabbar">
        <div
          v-for="(tab, i) in tabs"
          :key="i"
          :class="['tabbar-item', { active: activeTab === i }]"
          @click="switchTab(i)"
        >
          <span class="tabbar-icon">{{ tab.icon }}</span>
          <span class="tabbar-label">{{ tab.label }}</span>
        </div>
      </div>
    </template>
    <PinDialog />
    <ActionSheet />
    <ModalDialog />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onUnmounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useSubjectStore } from '@/stores/subjects'
import { useAccountStore } from '@/stores/accounts'
import ActionSheet from '@/components/ActionSheet.vue'
import ModalDialog from '@/components/ModalDialog.vue'
import PinDialog from '@/components/PinDialog.vue'
import { readPinState, requestPinUnlock, FORGOT_PIN_HELP } from '@/stores/security'
import type { IDatabase } from '@/database'

const router = useRouter()
const route = useRoute()

const tabs = [
  { icon: '◉', label: '首页', path: '/pages/index/index' },
  { icon: '◎', label: '账户', path: '/pages/accounts/index' },
  { icon: '◒', label: '报表', path: '/pages/reports/index' },
  { icon: '⊙', label: '设置', path: '/pages/settings/index' },
]

const activeTab = computed(() => {
  const metaTab = route.meta?.tab as number | undefined
  return metaTab ?? tabs.findIndex(t => route.path.startsWith(t.path.split('/').slice(0, -1).join('/')))
})

function switchTab(i: number) {
  router.push(tabs[i].path)
}

type BootStatus = 'booting' | 'locked' | 'locked-out' | 'ready' | 'error'
const status = ref<BootStatus>('booting')
const bootError = ref('')
const saveFailed = ref(false)
let dbRef: IDatabase | null = null

// 落盘失败事件由 sqlite-h5 / sqlite-capacitor 在写失败时派发（配额溢出、序列化失败等）。
// 必须有人真的接住它，否则失败就是完全静默的。
const onSaveFailed = () => { saveFailed.value = true }
if (typeof window !== 'undefined') {
  window.addEventListener('finbook:save-failed', onSaveFailed)
}
onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('finbook:save-failed', onSaveFailed)
  }
})

function hideSplash() {
  try { (window as any).__hideSplash?.() } catch { /* noop */ }
}

/** 解锁之后才允许跑：数据维护 + store 预加载 */
async function initAfterUnlock(db: IDatabase) {
  const subjectStore = useSubjectStore()
  const accountStore = useAccountStore()
  await subjectStore.load()
  await accountStore.load()

  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - 60)
  const cutoffStr = cutoff.toISOString().slice(0, 10)
  await db.execute(
    'UPDATE transactions SET archived = 1 WHERE tx_date < ? AND archived = 0',
    [cutoffStr]
  )

  const { TransactionRepository } = await import('@/repositories/transaction-repo')
  const txRepo = new TransactionRepository(db)
  await txRepo.purgeExpired()

  try {
    const { PendingService } = await import('@/services/pending.service')
    const pendingSvc = new PendingService(db)
    await pendingSvc.generateAll()
  } catch { /* best-effort */ }
}

/**
 * 启动流程。在 setup 里同步发起（不是 onMounted），保证首屏时闸门状态已经确定。
 * 顺序：开库 → 读 PIN 状态 → 需要则弹 PinDialog 并 await 解锁 → 才渲染页面 / 加载数据。
 */
async function bootstrap() {
  try {
    const { getDatabase } = await import('@/database/factory')
    const db = await getDatabase()
    dbRef = db

    // ---- UI-01 闸门：先于任何页面渲染与数据加载 ----
    const pinState = await readPinState(db)
    if (pinState.enabled) {
      status.value = 'locked'
      await nextTick()
      hideSplash()
      const unlocked = await requestPinUnlock()
      if (!unlocked) {
        status.value = 'locked-out'
        return
      }
    }

    status.value = 'ready'
    await nextTick()
    hideSplash()

    await initAfterUnlock(db)
  } catch (e: any) {
    // 审查 E 的 P2：快照损坏时 init() 抛的是"已停止启动以免覆盖原数据"，
    // 这里若吞掉并进 ready，用户会看到一个空账本、还以为数据没了（更糟的是下一次写入会覆盖原文件）。
    // 现在停在显式错误页，把原因摆出来，并允许重试。
    console.error('Init error:', e)
    bootError.value = String(e?.message || e)
    status.value = 'error'
    hideSplash()
  }
}

async function retryBoot() {
  status.value = 'booting'
  bootError.value = ''
  await bootstrap()
}

async function retryUnlock() {
  if (!dbRef) return
  status.value = 'locked'
  const unlocked = await requestPinUnlock()
  if (!unlocked) {
    status.value = 'locked-out'
    return
  }
  status.value = 'ready'
  try {
    await initAfterUnlock(dbRef)
  } catch (e) {
    console.error('Init error:', e)
  }
}

void bootstrap()
</script>

<style>
.save-banner {
  display: flex; align-items: center; gap: 8px;
  background: #C44536; color: #FCFAF7;
  padding: 8px 12px; font-size: 12px; line-height: 1.5;
  font-family: system-ui, sans-serif;
}
.save-banner-text { flex: 1; }
.save-banner-x { padding: 0 4px; cursor: pointer; opacity: .85; }
.boot-veil {
  flex: 1; display: flex; align-items: center; justify-content: center;
  background: #F2EFE9; padding: 24px;
}
.boot-text { font-size: 14px; color: #6B6560; font-family: system-ui, sans-serif; }
.boot-card { max-width: 320px; text-align: center; }
.boot-title {
  font-family: 'Noto Serif SC', serif; font-size: 17px; font-weight: 700; color: #1C1915;
}
.boot-desc { font-size: 13px; color: #6B6560; line-height: 1.7; margin-top: 10px; }
.boot-btn {
  display: inline-block; margin-top: 18px; padding: 11px 22px;
  background: #1C1915; color: #FCFAF7; border-radius: 10px;
  font-size: 14px; cursor: pointer;
}
</style>

<style lang="scss">
/* All base styles moved to app-theme.css */
</style>
