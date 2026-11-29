<template>
  <!-- UI-01: 替掉 window.prompt（Android WebView 里恒返回 null）。只在首屏闸门处渲染。 -->
  <div v-if="visible" class="pin-overlay">
    <div class="pin-card animate-zoom">
      <div class="pin-lock">🔒</div>
      <div class="pin-title">应用已锁定</div>
      <div class="pin-sub">请输入 {{ PIN_LENGTH }} 位数字应用密码</div>

      <!-- 输入框真实可见可点：隐藏/绝对定位的输入框在 WebView 里可能拿不到焦点，
           那样会把人锁死在这个界面上 -->
      <input
        ref="inputEl"
        class="pin-input"
        type="password"
        inputmode="numeric"
        autocomplete="off"
        :maxlength="PIN_LENGTH"
        :disabled="busy || locked"
        :value="input"
        @input="onInput"
        @keyup.enter="submit"
      />

      <!-- R5：失败退避。倒计时由 lockedUntil 驱动，输错期间显示剩余等待时间 -->
      <div v-if="locked" class="pin-lockout">
        尝试次数过多，请 <b>{{ countdownText }}</b> 后重试
      </div>

      <div class="pin-hint" :class="{ 'pin-hint-error': !!hint || !!error }">{{ hint || error }}</div>

      <div class="pin-actions">
        <button class="pin-btn" :disabled="busy || locked || input.length !== PIN_LENGTH" @click="submit">
          {{ busy ? '校验中…' : locked ? '请稍候' : '解锁' }}
        </button>
      </div>

      <!-- 逃生口：忘记密码 → 提示可清数据，绝不把人永久锁在白屏里 -->
      <div class="pin-forgot" @click="forgot">忘记密码？</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { getDatabase } from '@/database/factory'
import {
  PIN_LENGTH,
  FORGOT_PIN_HELP,
  pinGate,
  submitPinAttempt,
  cancelPinUnlock,
  hydratePinGateLockout,
  formatRetryAfter,
} from '@/stores/security'
import { showModal } from '@/stores/dialogs'

const visible = computed(() => pinGate.visible)
const busy = computed(() => pinGate.busy)
const error = computed(() => pinGate.error)

const input = ref('')
const hint = ref('')
const inputEl = ref<HTMLInputElement | null>(null)

// ---- 失败退避（R5）----
// 倒计时靠一个 1 秒 tick 驱动；只在"对话框可见且确实处于退避中"时才挂 interval，
// 其余时间不产生任何定时器。
const nowTick = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null

const remainingMs = computed(() => Math.max(0, (pinGate.lockedUntil || 0) - nowTick.value))
const locked = computed(() => remainingMs.value > 0)
const countdownText = computed(() => formatRetryAfter(remainingMs.value))

function stopTick() {
  if (tickTimer !== null) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

function syncTick() {
  nowTick.value = Date.now()
  const needTick = visible.value && (pinGate.lockedUntil || 0) > nowTick.value
  if (needTick && tickTimer === null) {
    tickTimer = setInterval(() => {
      nowTick.value = Date.now()
      if ((pinGate.lockedUntil || 0) <= nowTick.value) stopTick()
    }, 1000)
  } else if (!needTick) {
    stopTick()
  }
}

/** 打开输入框时把库里的退避状态读回来（重启后也立刻显示倒计时） */
async function hydrate() {
  try {
    const db = await getDatabase()
    await hydratePinGateLockout(db)
  } catch { /* 读不到就按未锁定处理，真正校验时还会再判断一次 */ }
  syncTick()
}

function onInput(e: Event) {
  const el = e.target as HTMLInputElement
  const digits = (el.value || '').replace(/\D/g, '').slice(0, PIN_LENGTH)
  input.value = digits
  if (el.value !== digits) el.value = digits
  hint.value = ''
  if (digits.length === PIN_LENGTH) void submit()
}

async function focusInput() {
  await nextTick()
  inputEl.value?.focus()
}

async function submit() {
  if (busy.value) return
  if (locked.value) {
    // 退避期间即使输入正确也不放行（后端也会拒），这里只做即时反馈
    syncTick()
    await focusInput()
    return
  }
  if (input.value.length !== PIN_LENGTH) {
    hint.value = `请输入 ${PIN_LENGTH} 位数字密码`
    await focusInput()
    return
  }
  try {
    const db = await getDatabase()
    const ok = await submitPinAttempt(db, input.value)
    if (!ok) {
      input.value = ''
      syncTick()
      await focusInput()
    }
  } catch (e: any) {
    hint.value = '校验失败：' + (e?.message || '未知错误')
  }
}

async function forgot() {
  const res = await showModal({
    title: '忘记密码',
    content: FORGOT_PIN_HELP,
    confirmText: '放弃解锁',
    cancelText: '返回输入',
  })
  if (res.confirm) {
    cancelPinUnlock()
  } else {
    await focusInput()
  }
}

onMounted(() => {
  void focusInput()
  void hydrate()
})
onUnmounted(stopTick)
watch(visible, (v) => {
  if (v) {
    input.value = ''
    hint.value = ''
    void hydrate()
    void focusInput()
  } else {
    stopTick()
  }
})
// 退避状态变化（例如刚输错触发退避）→ 立刻开始/停止 tick
watch(() => pinGate.lockedUntil, () => syncTick())
</script>

<style scoped>
.pin-overlay {
  position: fixed; inset: 0; z-index: 10002;
  background: #F2EFE9;
  display: flex; align-items: center; justify-content: center;
  padding: 24px; box-sizing: border-box;
}
.pin-card {
  width: 100%; max-width: 320px; background: #FDFCF9;
  border-radius: 18px; padding: 28px 22px 18px; box-sizing: border-box;
  text-align: center; box-shadow: 0 8px 32px rgba(28,25,21,0.08);
}
.pin-lock { font-size: 30px; line-height: 1; }
.pin-title {
  font-family: 'Noto Serif SC', serif;
  font-size: 17px; font-weight: 700; color: #1C1915; margin-top: 10px;
}
.pin-sub { font-size: 13px; color: #6B6560; margin-top: 6px; }
.pin-input {
  display: block; width: 100%; margin-top: 18px;
  padding: 12px 10px; box-sizing: border-box;
  border: 1px solid #E0DBD3; border-radius: 10px;
  background: #F2EFE9; color: #1C1915;
  font-size: 22px; letter-spacing: 10px; text-align: center;
  outline: none;
}
.pin-input:focus { border-color: #1C1915; background: #fff; }
.pin-hint { min-height: 18px; font-size: 12px; color: #9E9790; margin-top: 8px; }
.pin-hint-error { color: #C44536; }
.pin-lockout {
  margin-top: 8px; padding: 8px 10px;
  background: #FDF4F2; color: #C44536;
  border-radius: 8px; font-size: 12px; line-height: 1.6;
}
.pin-actions { margin-top: 10px; }
.pin-btn {
  width: 100%; padding: 13px; border: 0; border-radius: 10px;
  background: #1C1915; color: #FCFAF7; font-size: 15px; font-weight: 500;
  cursor: pointer;
}
.pin-btn:disabled { background: #C0BAB2; }
.pin-btn:active:not(:disabled) { opacity: 0.85; }
.pin-forgot {
  margin-top: 14px; padding: 8px; font-size: 13px;
  color: #6B6560; cursor: pointer; text-decoration: underline;
}
.pin-forgot:active { opacity: 0.7; }

@keyframes zoomIn {
  from { opacity: 0; transform: scale(0.94); }
  to { opacity: 1; transform: scale(1); }
}
.animate-zoom { animation: zoomIn 0.2s cubic-bezier(0.22, 1, 0.36, 1); }
</style>
