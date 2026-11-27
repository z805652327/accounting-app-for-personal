<template>
  <div class="page-export">
    <!-- Transaction Export -->
    <div class="section">
      <div class="section-title">交易明细导出</div>
      <div class="card">
        <div class="form-row">
          <span class="label">开始日期</span>
          <el-input v-model="startDate" placeholder="YYYY-MM-DD" />
        </div>
        <div class="form-row">
          <span class="label">结束日期</span>
          <el-input v-model="endDate" placeholder="YYYY-MM-DD" />
        </div>
        <div class="form-row">
          <span class="label">格式</span>
          <div class="fmt-row">
            <span :class="['fmt-chip', fmt === 'csv' && 'active']" @click="fmt = 'csv'">CSV (≤10k行)</span>
            <span :class="['fmt-chip', fmt === 'xlsx' && 'active']" @click="fmt = 'xlsx'">Excel (≤65k行)</span>
            <span :class="['fmt-chip', fmt === 'json' && 'active']" @click="fmt = 'json'">JSON (全量备份)</span>
          </div>
        </div>
        <el-button type="primary" @click="doExportTx" :loading="loading">导出交易</el-button>
      </div>
    </div>

    <!-- Report Export -->
    <div class="section">
      <div class="section-title">报表导出 (Excel)</div>
      <div class="card">
        <div class="form-row">
          <span class="label">月份</span>
          <el-input v-model="rptMonth" placeholder="YYYY-MM" />
        </div>
        <div class="btn-stack">
          <el-button @click="doExportReport('balance')">资产负债表</el-button>
          <el-button @click="doExportReport('income')">利润表</el-button>
          <el-button @click="doExportReport('indicators')">财务指标</el-button>
        </div>
      </div>
    </div>

    <!-- Export location (Capacitor/Android only) -->
    <div class="section" v-if="isCapacitor">
      <div class="section-title">导出位置</div>
      <div class="card">
        <div class="form-row">
          <span class="label">保存位置</span>
          <span class="path-hint">应用文档目录（应用私有）</span>
          <span class="hint">
            Android 11+ 不再允许应用直接写 /Download（MANAGE_EXTERNAL_STORAGE 未授权）。
            导出完成后会弹出系统分享面板，您可以自己选择另存到「下载」或发送到其它应用。
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { uni } from '@/uni-shim'
import { ref, onMounted } from 'vue'
import { getDatabase } from '@/database/factory'
import { ExcelExportService } from '@/services/excel-export.service'
import { isPinEnabled, verifyPinFromDb, PIN_LENGTH } from '@/stores/security'
import {
  transactionExportName, reportExportName, saveExport,
  androidStoragePlan, shareResultToast,
} from './export-utils'

const isCapacitor = ref(false)

onMounted(() => {
  try { isCapacitor.value = !!(window as any).Capacitor?.isNativePlatform() }
  catch { isCapacitor.value = false }
})

/**
 * 调系统分享面板。
 *
 * 注意：这里必须是**字面量**动态 import。之前的写法把模块名放进变量、并加了
 * vite-ignore 注释让 Vite 跳过解析，于是 `@capacitor/share` 根本不会被打进产物；
 * 而 Android WebView 没有模块解析器，裸模块名在运行期必然失败 ——
 * 表现就是"插件装了但分享面板永远不弹"。
 * 字面量写法则会被 Vite 抽成独立 chunk 打进 APK，运行期才真的能加载。
 */
async function tryShareFile(uri: string, filename: string): Promise<boolean> {
  try {
    const mod: any = await import('@capacitor/share')
    const Share = mod?.Share ?? mod?.default
    if (!Share || typeof Share.share !== 'function') return false
    const can = await Share.canShare?.()
    if (can && can.value === false) return false
    await Share.share({ title: filename, url: uri, dialogTitle: '保存 / 分享导出文件' })
    return true
  } catch (e: any) {
    console.warn('[export] @capacitor/share 不可用（平台不支持或未安装）:', e?.message || e)
    return false
  }
}

async function checkPin(): Promise<boolean> {
  const db = await getDatabase()
  // UI-01 / WP-F1：应用锁迁移到加盐哈希后，明文 `app_pin` 行已被删除。
  // 用 `!row?.value` 判断会恒为 true → 导出等于没有密码校验（安全退化）。
  if (!await isPinEnabled(db)) return true
  return new Promise<boolean>((resolve) => {
    uni.showModal({
      title: '导出需要验证密码',
      content: '请输入您设置的应用锁密码以继续',
      editable: true,
      inputType: 'password',
      placeholderText: `${PIN_LENGTH}位数字密码`,
      maxlength: PIN_LENGTH,
      success: async (res: any) => {
        // verifyPinFromDb 同时兼容旧的明文 PIN（校验通过后自动升级为哈希）
        if (res.confirm && await verifyPinFromDb(db, String(res.content ?? ''))) {
          resolve(true)
        } else {
          uni.showToast({ title: '密码错误或已取消', icon: 'none' })
          resolve(false)
        }
      },
    })
  })
}

const startDate = ref('')
const endDate = ref('')
const rptMonth = ref('')
const fmt = ref('csv')
const loading = ref(false)

async function downloadBlob(data: Uint8Array | string, filename: string, mime: string) {
  // Capacitor/Android：写应用私有目录 + 系统分享面板（不再假装写 /Download）
  if (isCapacitor.value) {
    const content = typeof data === 'string' ? data : new Uint8Array(data)
    let savedLabel = ''
    let savedUri = ''
    try {
      const { Filesystem, Directory } = await import('@capacitor/filesystem')
      const dirMap: Record<string, any> = {
        Documents: (Directory as any).Documents,
        Data: Directory.Data,
      }
      let lastErr: any = null
      for (const step of androidStoragePlan()) {
        const dir = dirMap[step.directory]
        if (dir === undefined) continue
        try {
          await Filesystem.writeFile({ path: filename, data: content, directory: dir, recursive: true })
          savedLabel = step.label
          try {
            savedUri = (await Filesystem.getUri({ path: filename, directory: dir })).uri
          } catch { /* 拿不到 uri 就只提示路径 */ }
          break
        } catch (e) {
          lastErr = e
        }
      }
      if (!savedLabel) throw lastErr ?? new Error('写入失败')
    } catch (e: any) {
      uni.showToast({ title: '保存失败: ' + (e?.message || '未知错误'), icon: 'none' })
      return
    }

    const shared = savedUri ? await tryShareFile(savedUri, filename) : false
    uni.showToast({ title: shareResultToast(shared, savedLabel, filename), icon: 'none', duration: 3000 })
    return
  }
  // Desktop/Browser: download via blob
  const blob = typeof data === 'string'
    ? new Blob(['﻿' + data], { type: mime })
    : new Blob([data], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  // 让浏览器真正开始抓取后再回收 URL，否则大文件可能被截断（UI-09）
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  URL.revokeObjectURL(url)
}

async function doExportTx() {
  if (!await checkPin()) return
  // REVIEW-E P2：日期是自由文本输入，必须先过白名单（同时也会进文件名）
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
  if (startDate.value && !DATE_RE.test(startDate.value)) {
    uni.showToast({ title: '开始日期格式应为 YYYY-MM-DD', icon: 'none' })
    return
  }
  if (endDate.value && !DATE_RE.test(endDate.value)) {
    uni.showToast({ title: '结束日期格式应为 YYYY-MM-DD', icon: 'none' })
    return
  }
  loading.value = true
  try {
    const db = await getDatabase()
    const svc = new ExcelExportService(db)
    const opts = {
      format: fmt.value as 'csv' | 'xlsx',
      startDate: startDate.value || undefined,
      endDate: endDate.value || undefined,
    }

    if (fmt.value === 'json') {
      // Full JSON backup
      const subjects = await db.query('SELECT * FROM accounting_subjects')
      const accounts = await db.query('SELECT * FROM accounts')
      const transactions = await db.query(
        "SELECT * FROM transactions WHERE is_deleted = 0 ORDER BY tx_date"
      )
      const entries = await db.query('SELECT * FROM journal_entries ORDER BY entry_date')
      const amortization = await db.query('SELECT * FROM amortization_schedules')
      const depreciation = await db.query('SELECT * FROM depreciation_configs')
      const budgets = await db.query('SELECT * FROM budget_overall')
      const thresholds = await db.query('SELECT * FROM budget_thresholds')
      const indicators = await db.query('SELECT * FROM user_indicators')
      const savedReports = await db.query('SELECT * FROM saved_reports')

      // format/version 供导入端做版本校验（UI-07）
      const data = {
        format: 'finbook-backup',
        version: 2,
        exportedAt: new Date().toISOString(),
        subjects, accounts, transactions, journalEntries: entries,
        amortizationSchedules: amortization, depreciationConfigs: depreciation,
        budgets, budgetThresholds: thresholds,
        userIndicators: indicators, savedReports,
      }
      const filename = transactionExportName('json')
      // await：写盘完成前不宣布成功（UI-09）
      await saveExport({
        data: JSON.stringify(data, null, 2),
        filename,
        mime: 'application/json',
        downloadBlob,
      })
      uni.showToast({ title: '已导出 ' + filename, icon: 'success' })
    } else if (fmt.value === 'csv') {
      const csv = await svc.exportTransactionsCSV(opts)
      const filename = transactionExportName('csv', startDate.value)
      await saveExport({ data: csv, filename, mime: 'text/csv;charset=utf-8', downloadBlob })
      uni.showToast({ title: '已导出 ' + filename, icon: 'success' })
    } else {
      const xlsx = await svc.exportTransactionsXLSX(opts)
      const filename = transactionExportName('xlsx', startDate.value)
      await saveExport({ data: xlsx, filename, mime: 'application/vnd.ms-excel', downloadBlob })
      uni.showToast({ title: '已导出 ' + filename, icon: 'success' })
    }
  } catch (e: any) {
    uni.showToast({ title: '导出失败: ' + (e?.message || e), icon: 'none' })
  } finally {
    loading.value = false
  }
}

async function doExportReport(type: string) {
  if (!await checkPin()) return
  const month = rptMonth.value || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  const [y, m] = month.split('-').map(Number)
  if (!y || !m) {
    uni.showToast({ title: '请输入有效月份', icon: 'none' })
    return
  }

  loading.value = true
  try {
    const db = await getDatabase()
    const svc = new ExcelExportService(db)

    let data: Uint8Array
    let filename: string
    if (type === 'balance') {
      data = await svc.exportBalanceSheet(y, m)
      filename = reportExportName('balance', month)
    } else if (type === 'income') {
      data = await svc.exportIncomeStatement(y, m)
      filename = reportExportName('income', month)
    } else {
      data = await svc.exportIndicators(y, m)
      filename = reportExportName('indicators', month)
    }
    await saveExport({ data, filename, mime: 'application/vnd.ms-excel', downloadBlob })
    uni.showToast({ title: '已导出 ' + filename, icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: '导出失败: ' + (e?.message || e), icon: 'none' })
  } finally {
    loading.value = false
  }
}
</script>

<style lang="scss" scoped>
.page-export { padding: 15px; }
.section { margin-bottom: 15px; }
.section-title { font-size: 14px; font-weight: bold; margin-bottom: 6px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 15px; }
.form-row { margin-bottom: 12px; }
.label { font-size: 13px; color: #6B6560; margin-bottom: 4px; display: block; }
.fmt-row { display: flex; gap: 6px; flex-wrap: wrap; }
.fmt-chip {
  font-size: 12px; padding: 5px 12px; border-radius: 10px;
  background: #F2EFE9; color: #6B6560; transition: all 0.2s;
}
.fmt-chip.active { background: #C44536; color: #fff; }
.btn-stack { display: flex; flex-direction: column; gap: 6px; }
.hint { font-size: 11px; color: #9E9790; margin-top: 4px; display: block; }
.path-hint { font-size: 13px; color: #1C1915; display: block; }
</style>
