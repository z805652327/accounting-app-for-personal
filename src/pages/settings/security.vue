<template>
  <div class="page-security">
    <div class="card">
      <div class="card-title">应用锁</div>
      <div class="toggle-row">
        <span>启动时需要密码</span>
        <el-switch v-model="enabled" @change="toggle" />
      </div>
      <div v-if="enabled" class="pin-section">
        <el-input v-model="pin" type="password" :placeholder="hasPin ? '输入新密码（留空不变）' : '设置6位数字密码'" :maxlength="PIN_LENGTH" />
        <el-input v-model="pinConfirm" type="password" placeholder="再次输入密码确认" :maxlength="PIN_LENGTH" class="mt-12" />
        <el-button type="primary" size="small" @click="savePin" class="mt-12">保存密码</el-button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">数据备份</div>
      <div class="hint">
        导出与导入统一在「导出数据 / 导入数据」页面完成：支持 CSV / Excel / JSON。
        JSON 备份带 <code>format</code> + <code>version</code> 标记，可在另一台设备上导入恢复。
      </div>
      <div class="warn">
        安卓 11 及以上不再允许写入公共 /Download 目录，备份会落在应用私有目录，并通过系统分享面板另存。
      </div>
      <el-button type="warning" size="small" @click="goExport">去导出数据</el-button>
      <el-button type="info" size="small" @click="goImport" class="mt-12">去导入数据</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
// UI-01 / WP-F1：应用锁的存储层（加盐哈希）。绝不再直接读写明文 app_pin 行。
import { isPinEnabled, setPin, clearPin, PIN_LENGTH } from '@/stores/security'

const enabled = ref(false)
const hasPin = ref(false)
const pin = ref('')
const pinConfirm = ref('')

onShow(async () => {
  const db = await getDatabase()
  // 迁移后明文 app_pin 行已删除，只能通过存储层判断是否启用
  const on = await isPinEnabled(db)
  hasPin.value = on
  enabled.value = on
})

async function toggle(val: boolean) {
  const db = await getDatabase()
  if (!val) {
    // 必须走 clearPin：只删明文行会残留 app_pin_hash，关掉锁也仍然被锁
    await clearPin(db)
    pin.value = ''
    pinConfirm.value = ''
    hasPin.value = false
    enabled.value = false
    uni.showToast({ title: '已关闭应用锁' })
  }
}

async function savePin() {
  if (pin.value && !new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin.value)) {
    uni.showToast({ title: `密码需为${PIN_LENGTH}位数字`, icon: 'none' })
    return
  }
  if (pin.value && pin.value !== pinConfirm.value) {
    uni.showToast({ title: '两次输入密码不一致', icon: 'none' })
    return
  }
  if (!pin.value && hasPin.value) {
    uni.showToast({ title: '密码未修改' })
    return
  }
  const db = await getDatabase()
  await setPin(db, pin.value)
  hasPin.value = true
  pin.value = ''
  pinConfirm.value = ''
  uni.showToast({ title: '密码已保存' })
}

/** 统一走「导出数据」页：那里有 v2 备份格式、安全的落盘目录和系统分享。 */
function goExport() {
  uni.navigateTo({ url: '/pages/settings/export' })
}

function goImport() {
  uni.navigateTo({ url: '/pages/settings/import' })
}
</script>

<style lang="scss" scoped>
.page-security { padding: 10px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 8px; }
.card-title { font-size: 15px; font-weight: bold; margin-bottom: 8px; }
.toggle-row { display: flex; justify-content: space-between; align-items: center; }
.pin-section { margin-top: 8px; }
.mt-12 { margin-top: 6px; }
.hint { font-size: 12px; color: #6B6560; line-height: 1.7; margin-bottom: 6px; }
.warn { font-size: 12px; color: #C44536; line-height: 1.7; margin-bottom: 10px; }
code { font-family: monospace; background: #F2EFE9; padding: 0 3px; border-radius: 3px; }
</style>
