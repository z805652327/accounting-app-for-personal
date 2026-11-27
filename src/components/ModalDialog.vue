<template>
  <teleport to="body">
    <div v-if="visible" class="modal-overlay">
      <div class="modal-card animate-scale">
        <div class="modal-header">
          <span class="modal-title">{{ title }}</span>
        </div>
        <div class="modal-body">
          <span v-if="content" class="modal-content">{{ content }}</span>
          <!-- UI-02: editable 时必须渲染输入框，否则调用方永远拿不到 content -->
          <input
            v-if="editable"
            ref="inputEl"
            class="modal-input"
            :type="inputType"
            :value="value"
            :placeholder="placeholderText || '请输入'"
            :maxlength="maxlength"
            @input="onInput"
            @keyup.enter="onConfirm"
          />
        </div>
        <div class="modal-actions">
          <div class="modal-btn modal-btn-cancel" @click="onCancel">
            {{ cancelText }}
          </div>
          <div class="modal-btn modal-btn-confirm" @click="onConfirm">
            {{ confirmText }}
          </div>
        </div>
      </div>
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { modalState, confirmModal, cancelModal, setModalValue } from '@/stores/dialogs'

const visible = computed(() => modalState.visible)
const title = computed(() => modalState.title)
const content = computed(() => modalState.content)
const confirmText = computed(() => modalState.confirmText)
const cancelText = computed(() => modalState.cancelText)
const editable = computed(() => modalState.editable)
const placeholderText = computed(() => modalState.placeholderText)
const inputType = computed(() => modalState.inputType)
const maxlength = computed(() => modalState.maxlength)
const value = computed(() => modalState.value)

const inputEl = ref<HTMLInputElement | null>(null)

function onInput(e: Event) {
  setModalValue((e.target as HTMLInputElement).value)
}

function onConfirm() {
  confirmModal()
}

function onCancel() {
  cancelModal()
}

// 有输入框时自动聚焦，省掉一次点击
watch(visible, async (v) => {
  if (v && modalState.editable) {
    await nextTick()
    inputEl.value?.focus()
  }
})
</script>

<style scoped>
.modal-overlay {
  position: fixed; inset: 0; background: rgba(0,0,0,0.45);
  z-index: 10001; display: flex; align-items: center; justify-content: center;
  padding: 24px;
}
.modal-card {
  width: 100%; max-width: 320px; background: #FDFCF9;
  border-radius: 16px; overflow: hidden;
}
.modal-header {
  padding: 24px 20px 8px; text-align: center;
}
.modal-title {
  font-family: 'Noto Serif SC', serif;
  font-size: 17px; font-weight: 700; color: #1C1915;
}
.modal-body {
  padding: 12px 20px 24px; text-align: center;
}
.modal-content {
  font-size: 14px; color: #6B6560; line-height: 1.6;
}
.modal-input {
  display: block; width: 100%; margin-top: 12px;
  padding: 10px 12px; font-size: 16px; color: #1C1915;
  background: #F2EFE9; border: 1px solid #E0DBD3; border-radius: 8px;
  outline: none; box-sizing: border-box; text-align: center;
}
.modal-input:focus { border-color: #1C1915; }
.modal-actions {
  display: flex; gap: 0;
}
.modal-btn {
  flex: 1; text-align: center; padding: 14px;
  font-size: 15px; font-weight: 500; cursor: pointer;
  transition: opacity 0.15s;
}
.modal-btn:active { opacity: 0.7; }
.modal-btn-cancel {
  background: #F2EFE9; color: #6B6560;
  border-top: 1px solid #EDE8E0;
}
.modal-btn-confirm {
  background: #C44536; color: #fff;
  border-top: 1px solid #EDE8E0;
}

@keyframes scaleIn {
  from { opacity: 0; transform: scale(0.9); }
  to { opacity: 1; transform: scale(1); }
}
.animate-scale { animation: scaleIn 0.2s cubic-bezier(0.22, 1, 0.36, 1); }
</style>
