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
    <!-- 只有 ready 才挂载账本。显式走 shouldRenderLedger()（stores/security.ts 里的唯一判据），
         而不是裸 `v-else`：以后新增任何状态（例如 relocking）忘了登记，会落到下面那个空兜底分支，
         而不是静默地把 router-view 挂起来。 -->
    <template v-else-if="shouldRenderLedger(status)">
      <!-- 非 tab 页面（详情 / 搜索 / 报表 / 设置子页…）必须有返回入口。
           Android 有硬件返回键，但 **Electron 桌面端和浏览器里没有**：
           详情页进去以后只能点底部 tab 离开，当前位置直接丢掉。
           只在这类页面显示，4 个 tab 首页不显示（否则会和页内标题打架）。 -->
      <div v-if="showBackBar" class="back-bar">
        <span class="back-btn" @click="goBack">‹ 返回</span>
      </div>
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
    <!-- 兜底：未知状态一律不渲染账本（fail-closed） -->
    <div v-else class="boot-veil" data-gate="unknown"></div>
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
import {
  BACKGROUND_LOCK_DELAY_MS,
  createBackgroundLockController,
  refreshPinEnabledFlag,
  shouldRenderLedger,
  syncDbLockState,
  flushPendingPinMigration,
  markDbBootstrapComplete,
} from '@/stores/security'
import type { AppGateStatus } from '@/stores/security'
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

/**
 * 返回栏：只在「非 tab 顶层页」显示。
 *
 * 4 个 tab 页（首页/账户/报表/设置）由 `meta.tab` 标记；其余页面（交易详情、搜索、
 * 各张报表、设置子页…）在 Electron 桌面端**没有任何返回路径** —— 没有浏览器的后退按钮，
 * 也没有 Android 的硬件返回键，进去只能点 tab 离开、当前位置全丢。
 */
const showBackBar = computed(() => route.meta?.tab === undefined)

async function goBack() {
  const before = route.fullPath
  // 优先真的后退一步。**不要用 `history.state.back` 判断**：hash 路由下它经常是 null
  // （直接输地址进来、或从记事恢复），依赖它会让每次返回都退化成"回首页"—— 实测踩到。
  if (typeof window !== 'undefined' && window.history.length > 1) {
    router.back()
    // 给路由一拍时间：真的动了就结束；没动说明这条历史是入口页（没有上一页），退回首页
    await new Promise(r => setTimeout(r, 150))
    if (route.fullPath !== before) return
  }
  router.push(tabs[0].path)
}

/** 桌面端键盘：Esc / Alt+← 也能返回（输入框里按 Esc 时也允许，用户就是想退出编辑） */
function onKeydown(e: KeyboardEvent) {
  if (!showBackBar.value) return
  if (e.key === 'Escape' || (e.altKey && e.key === 'ArrowLeft')) {
    e.preventDefault()
    goBack()
  }
}

type BootStatus = AppGateStatus
const status = ref<BootStatus>('booting')
const bootError = ref('')
const saveFailed = ref(false)
/** 是否设置了应用密码 —— 没设就永远不重锁（需求 d） */
const pinEnabled = ref(false)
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
    pinEnabled.value = pinState.enabled
    if (pinState.enabled) {
      status.value = 'locked'
      // Electron：先让主进程进入只读模式（锁定期间拒绝一切写、业务表读取），
      // 再弹输入框 —— 顺序不能反，否则闸门显示到 setLockState 之间有一帧可读写窗口。
      await syncDbLockState(db, true)
      await nextTick()
      hideSplash()
      const unlocked = await requestPinUnlock()
      if (!unlocked) {
        status.value = 'locked-out'
        return
      }
      await syncDbLockState(db, false)
    }

    status.value = 'ready'
    // 解锁成功后再补做「PIN 哈希格式升级」（锁定期间守卫禁止写 app_pin_* ，
    // 校验时只能推迟，否则升级后的老库会解不开锁）
    void flushPendingPinMigration(db)
    await nextTick()
    hideSplash()

    await initAfterUnlock(db)
    // 首屏初始化完成 → 关掉主进程的 DDL 宽限窗口（WP-G 的 markBootstrapComplete 一直没有调用点）
    await markDbBootstrapComplete(db)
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

/**
 * 切后台超时重锁。
 * 走 `document.visibilitychange`：Electron 最小化 / Capacitor 切到后台都会让它变 hidden，
 * 不需要主进程通道。窗口失焦（blur/focus）也喂给同一个控制器，作为桌面端的补强。
 * 判定完全靠时间戳差（`BACKGROUND_LOCK_DELAY_MS`），不做任何轮询。
 */
const relock = createBackgroundLockController({
  thresholdMs: BACKGROUND_LOCK_DELAY_MS,
  isEnabled: () => pinEnabled.value,
  onLock: () => { void lockApp() },
})

/**
 * 回前台的**统一入口**（visibilitychange / focus / appStateChange 三路都走这里）。
 *
 * 顺序很重要：先刷新「PIN 是否启用」，再结算重锁周期。
 * 因为用户可能不重启就在设置页开了锁 —— 那时 `pinEnabled` 还是旧值 false，
 * 直接 noteVisible() 会按「没设密码」放行（漏锁）。
 */
async function handleVisible() {
  await refreshPinEnabled()
  relock.noteVisible()
}

/**
 * 重读 PIN 启用状态（只在 ready 时做：锁定态/引导态没有可用的业务上下文）。
 * 读失败保留旧值 —— 见 refreshPinEnabledFlag 的 fail-closed 说明。
 */
async function refreshPinEnabled() {
  if (status.value !== 'ready') return
  pinEnabled.value = await refreshPinEnabledFlag(dbRef, pinEnabled.value)
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'hidden') relock.noteHidden()
  else void handleVisible()
}

function onWindowBlur() { relock.noteHidden() }
function onWindowFocus() { void handleVisible() }

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', onVisibilityChange)
}
if (typeof window !== 'undefined') {
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('focus', onWindowFocus)
  // 桌面端返回：Esc / Alt+←（Electron 没有浏览器的后退按钮）
  window.addEventListener('keydown', onKeydown)
}
onUnmounted(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown)
})

// ---------------------------------------------------------------------------
// 原生壳的 appStateChange（Android WebView 有些 ROM 切后台根本不派发
// visibilitychange，这是唯一可靠的信号）。
//
// 关键约束：
//   1. 与 visibilitychange / blur / focus 共用**同一个** relock 控制器 ——
//      多路事件都只是 noteHidden/noteVisible，控制器内部幂等，不会出现两条独立计时；
//   2. 字面量 dynamic import（可被 Vite 打包）：包不存在时构建会直接报错，
//      而不是像「变量 specifier」那样在运行期静默解析失败；运行期拿不到则 catch 降级；
//   3. 只在真机上注册（H5 / Electron 的 Capacitor.isNativePlatform() 为假）。
// ---------------------------------------------------------------------------
type NativeListenerHandle = { remove?: () => Promise<void> | void }
let nativeAppPlugin: any = null
let nativeAppStateHandle: NativeListenerHandle | null = null

async function wireNativeAppState() {
  if (typeof window === 'undefined') return
  const capacitor = (window as any).Capacitor
  if (!capacitor || typeof capacitor.isNativePlatform !== 'function') return
  try {
    if (!capacitor.isNativePlatform()) return
  } catch {
    return
  }
  try {
    // 注意：这里必须是**能被 Vite 静态分析的字面量** dynamic import。
    // `@capacitor/app` 是 bare specifier，如果改用「变量 specifier + vite 忽略注释」的写法，
    // 模块不会被一起打包，浏览器运行期又没有 import map → 解析失败 → 整个监听静默失效
    // （恰恰是这个功能最不能出的问题）。依赖已声明在 package.json（8.1.2），构建期可解析；
    // 万一有人删掉依赖，WI2-relock 的守卫测试会红，不会退化成静默 no-op。
    const mod: any = await import('@capacitor/app')
    const nativeApp = mod?.App ?? mod?.default
    if (!nativeApp || typeof nativeApp.addListener !== 'function') return
    nativeAppPlugin = nativeApp
    nativeAppStateHandle = await nativeApp.addListener(
      'appStateChange',
      (state: { isActive?: boolean }) => {
        // 与 visibilitychange / focus 走**同一个入口**：内部幂等，双投递不会打乱阈值，
        // 刷新 PIN 启用状态也只有一份实现（别写第二份）
        if (state?.isActive === false) relock.noteHidden()
        else if (state?.isActive === true) void handleVisible()
      },
    )
  } catch {
    /* 运行时拿不到插件（H5 / Electron / 未 cap sync）：只靠 visibilitychange + blur/focus */
  }
}

async function unwireNativeAppState() {
  try {
    await nativeAppStateHandle?.remove?.()
  } catch { /* 已卸载 */ }
  nativeAppStateHandle = null
  try {
    await nativeAppPlugin?.removeAllListeners?.()
  } catch { /* 插件不可用 */ }
  nativeAppPlugin = null
}

void wireNativeAppState()

onUnmounted(() => {
  relock.reset()
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('blur', onWindowBlur)
    window.removeEventListener('focus', onWindowFocus)
  }
  void unwireNativeAppState()
})

/** 重新上锁：复用启动闸门那条路径（locked 分支不渲染 router-view）。 */
async function lockApp() {
  if (status.value !== 'ready') return
  status.value = 'locked'
  await syncDbLockState(dbRef, true)
  await nextTick()
  const unlocked = await requestPinUnlock()
  if (!unlocked) {
    status.value = 'locked-out'
    return
  }
  status.value = 'ready'
  await syncDbLockState(dbRef, false)
  if (dbRef) void flushPendingPinMigration(dbRef)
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
  await syncDbLockState(dbRef, false)
  try {
    await initAfterUnlock(dbRef)
    await markDbBootstrapComplete(dbRef)
  } catch (e) {
    console.error('Init error:', e)
  }
}

void bootstrap()
</script>

<style>
/* 非 tab 页的返回栏。刻意做得很薄：页面自己有标题区，这里只提供一个「回去」的出口。 */
.back-bar {
  display: flex; align-items: center; flex: 0 0 auto;
  padding: 6px 10px 4px;
  background: #F2EFE9;
}
.back-btn {
  display: inline-flex; align-items: center;
  padding: 4px 10px 4px 6px; border-radius: 8px;
  font-size: 13px; color: #1C1915; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.back-btn:active { background: rgba(28,25,21,0.07); }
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
