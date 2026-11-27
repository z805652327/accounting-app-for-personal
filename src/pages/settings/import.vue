<template>
  <div class="page-import">
    <div class="card">
      <span class="desc">
        选择 JSON 备份文件导入。导入前会做全量预校验（格式版本、必填字段、科目/账户外键、分录完整性、借贷平衡），
        <b>任一条不通过则一条都不写入</b>；重复交易将列出供您选择保留或跳过。
      </span>
      <el-button type="primary" @click="pickFile" :loading="loading">选择文件并导入</el-button>
    </div>

    <!-- Progress -->
    <div v-if="progress.total > 0" class="progress-card">
      <span class="progress-text">正在导入：{{ progress.current }} / {{ progress.total }} 笔</span>
      <div class="progress-bar-outer">
        <div class="progress-bar-inner" :style="{ width: progressPct + '%' }"></div>
      </div>
    </div>

    <!-- Import Report -->
    <div v-if="report" class="report-card">
      <div class="report-title">
        导入报告
        <span v-if="!report.ok" class="r-red">（已拒绝，未写入任何数据）</span>
      </div>
      <div class="report-row"><span>新增交易</span><span class="r-green">{{ report.added }}</span></div>
      <div class="report-row">
        <span>跳过（库内已存在）</span><span class="r-yellow">{{ report.skipped }}</span>
        <span class="row-hint">同一天同金额同备注的多笔交易是合法独立交易，只按「库内已有条数」抵扣</span>
      </div>
      <div class="report-row"><span>失败</span><span class="r-red">{{ report.failed }}</span></div>
      <div v-if="report.issues.length > 0" class="dup-section">
        <span class="dup-title">拒绝原因（逐条）：</span>
        <div v-for="(issue, i) in report.issues.slice(0, 50)" :key="i" class="dup-item r-red">
          {{ issue.row >= 0 ? `#${issue.row + 1} ` : '' }}{{ issue.message }}
        </div>
        <div v-if="report.issues.length > 50" class="dup-item">…及其他 {{ report.issues.length - 50 }} 处问题</div>
      </div>
      <div v-if="report.createdSubjects > 0 || report.createdAccounts > 0" class="report-row">
        <span>跨设备补齐依赖</span>
        <span class="r-green">科目 {{ report.createdSubjects }} · 账户 {{ report.createdAccounts }}</span>
      </div>
      <div v-if="report.duplicates.length > 0" class="dup-section">
        <span class="dup-title">库内已存在（按指纹计数抵扣，未重复写入）：</span>
        <div v-for="(dup, i) in report.duplicates" :key="i" class="dup-item">
          {{ dup.txDate }} · ¥{{ dup.amount.toFixed(2) }} · {{ dup.note || '—' }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { uni, readPickedFileText } from '@/uni-shim'
import { ref, computed } from 'vue'
import { getDatabase } from '@/database/factory'
import { importBackup, chooseFileWithTimeout, type ImportIssue } from './import-pipeline'

const loading = ref(false)
const progress = ref({ current: 0, total: 0 })
const progressPct = computed(() => progress.value.total > 0 ? Math.round(progress.value.current / progress.value.total * 100) : 0)
const report = ref<{
  ok: boolean
  added: number; skipped: number; failed: number;
  duplicates: { txDate: string; amount: number; note: string }[]
  issues: ImportIssue[]
  createdSubjects: number; createdAccounts: number
} | null>(null)

/** 选文件：取消/超时都会 resolve，loading 不会卡死（UI-08，兜底逻辑在 import-pipeline.ts） */
async function pickFile() {
  if (loading.value) return
  loading.value = true
  try {
    const picked = await chooseFileWithTimeout(
      (opts) => uni.chooseFile(opts as any),
      { accept: '.json,application/json', timeoutMs: 120_000 }
    )
    if (picked.reason === 'timeout') {
      uni.showToast({ title: '未选择文件（等待超时）', icon: 'none' })
      return
    }
    const file = picked.paths[0]
    if (!file) {
      uni.showToast({ title: '未选择文件', icon: 'none' })
      return
    }

    // BF-12：不能用裸 fetch 读 blob:，Electron 的 CSP connect-src 不含 blob: 时会被
    // 直接拦成 Failed to fetch，用户点「导入」什么都不会发生。
    // readPickedFileText 优先读内存里的原始 File（不经过网络栈），读不到才回落 fetch。
    const text = await readPickedFileText(file)
    const data = JSON.parse(text)

    const total = Array.isArray(data?.transactions) ? data.transactions.length : 0
    progress.value = { current: 0, total }

    const db = await getDatabase()
    const result = await importBackup(db, data)

    progress.value = { current: total, total }

    report.value = {
      ok: result.ok,
      added: result.counts.added,
      skipped: result.counts.skipped,
      failed: result.counts.failed,
      duplicates: result.duplicates,
      issues: result.issues,
      createdSubjects: result.createdSubjects,
      createdAccounts: result.createdAccounts,
    }

    if (!result.ok) {
      uni.showToast({ title: `导入被拒绝：${result.issues.length} 处问题，未写入数据`, icon: 'none', duration: 3000 })
      return
    }
    uni.showToast({ title: `新增 ${result.counts.added}，跳过 ${result.counts.skipped}`, icon: 'success' })
  } catch (e: any) {
    uni.showToast({ title: '导入失败: ' + (e?.message || e), icon: 'none' })
  } finally {
    loading.value = false
  }
}
</script>

<style lang="scss" scoped>
.page-import { padding: 15px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 15px; margin-bottom: 10px; }
.desc { font-size: 13px; color: #6B6560; margin-bottom: 12px; line-height: 1.6; display: block; }
.report-card { background: #FDFCF9; border-radius: 6px; padding: 15px; }
.report-title { font-size: 15px; font-weight: bold; margin-bottom: 8px; }
.report-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 13px; border-bottom: 1px solid #EDE8E0; flex-wrap: wrap; }
.row-hint { flex-basis: 100%; font-size: 11px; color: #9E9790; }
.r-green { color: #2D7D7A; }
.r-yellow { color: #FF9500; }
.r-red { color: #C44536; }
.dup-section { margin-top: 8px; }
.dup-title { font-size: 12px; color: #9E9790; }
.dup-item { font-size: 11px; color: #9E9790; padding: 3px 0; }
.progress-card { background: #FDFCF9; border-radius: 6px; padding: 10px 15px; margin-bottom: 10px; }
.progress-text { font-size: 12px; color: #6B6560; margin-bottom: 5px; display: block; }
.progress-bar-outer { height: 4px; background: #EDE8E0; border-radius: 2px; overflow: hidden; }
.progress-bar-inner { height: 100%; background: #C44536; border-radius: 2px; transition: width 0.3s; }
</style>
