<template>
  <div class="page-rpt">
    <div
      v-for="rpt in reports"
      :key="rpt.id"
      :class="['card', broken[rpt.id] ? 'card-broken' : '']"
      @click="openReport(rpt)"
    >
      <div class="card-hd">
        <div class="hd-left">
          <span v-if="rpt.isPinned" class="pin-badge">置顶</span>
          <span class="card-name">{{ rpt.name }}</span>
        </div>
        <div class="hd-actions">
          <span class="act act-view" @click.stop="openReport(rpt)">查看</span>
          <span class="act" @click.stop="doTogglePin(rpt)">{{ rpt.isPinned ? '取消置顶' : '置顶' }}</span>
          <span class="del-btn" role="button" aria-label="删除报表" @click.stop="doDelete(rpt.id)">✕</span>
        </div>
      </div>
      <div class="card-meta">
        <span class="meta-item">排序: {{ rpt.sortField }}</span>
        <span class="meta-item">字段: {{ fmtFields(rpt) }}</span>
      </div>
      <div v-if="broken[rpt.id]" class="card-broken-hint">
        条件已损坏（{{ broken[rpt.id] }}）：点「查看」会给出提示，请重新保存或删除
      </div>
      <div v-else class="card-filters">{{ descriptions[rpt.id] || '无筛选条件' }}</div>
    </div>
    <div v-if="reports.length === 0" class="empty">暂无自定义报表</div>

    <el-button type="primary" class="fab" @click="showAdd = true">+ 保存当前筛选为报表</el-button>

    <el-dialog v-model="showAdd" title="保存自定义报表" width="420px" :close-on-click-modal="false">
      <el-form label-width="70px" size="default">
        <el-form-item label="名称">
          <el-input v-model="form.name" placeholder="如：本月旅游开销" />
        </el-form-item>
        <el-form-item label="类型">
          <el-select v-model="form.txType" style="width:100%">
            <el-option label="支出" value="expense" />
            <el-option label="收入" value="income" />
            <el-option label="全部" value="" />
          </el-select>
        </el-form-item>
        <el-form-item label="科目">
          <div class="tag-picker">
            <span v-for="(code, idx) in form.subjectCodes" :key="idx" class="tag-chip" @click="removeSubject(idx)">
              {{ getSubjectLabel(code) }} ✕
            </span>
            <el-button size="small" @click="pickSubjects">+ 选择科目</el-button>
          </div>
        </el-form-item>
        <el-form-item label="排序">
          <el-select v-model="form.sortField" style="width:100%">
            <el-option label="日期降序" value="tx_date DESC" />
            <el-option label="日期升序" value="tx_date ASC" />
            <el-option label="金额降序" value="amount DESC" />
            <el-option label="金额升序" value="amount ASC" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAdd = false">取消</el-button>
        <el-button type="primary" @click="doAdd" :loading="saving">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import {
  SavedReportService,
  buildSearchUrl,
  type SavedReportFilters,
} from '@/services/saved-report.service'
import { useSubjectStore } from '@/stores/subjects'
import type { SavedReport } from '@/types'

const subjectStore = useSubjectStore()
const reports = ref<SavedReport[]>([])
/** id → 损坏原因（只有解析失败的报表才进这里） */
const broken = ref<Record<number, string>>({})
/** id → 条件摘要文案（正常报表） */
const descriptions = ref<Record<number, string>>({})
const showAdd = ref(false)
const saving = ref(false)
const form = ref({ name: '', subjectCodes: [] as string[], txType: 'expense', sortField: 'tx_date DESC' })

function describeFilters(f: SavedReportFilters): string {
  const parts: string[] = []
  if (f.keyword) parts.push('关键词: ' + f.keyword)
  if (f.subjects?.length) parts.push('科目: ' + f.subjects.join(','))
  else if (f.subjectIds?.length) parts.push('科目 id: ' + f.subjectIds.join(','))
  else if (f.subjectId) parts.push('科目 id: ' + f.subjectId)
  if (f.accountId) parts.push('账户 id: ' + f.accountId)
  const type = f.txType ?? f.type
  if (type) parts.push('类型: ' + type)
  if (f.startDate || f.endDate) parts.push(`日期: ${f.startDate || '…'} ~ ${f.endDate || '…'}`)
  else if (f.dateRange) parts.push('日期: ' + f.dateRange)
  return parts.join(' · ') || '无筛选条件'
}

function getSubjectLabel(code: string): string {
  const sub = subjectStore.subjects.find(s => s.code === code)
  return sub ? `${sub.code} ${sub.name}` : code
}

function pickSubjects() {
  const items = subjectStore.subjects
    .filter(s => s.level === 2)
    .map(s => ({ label: `${s.code} ${s.name}`, value: s.code }))
  uni.showActionSheet({
    itemList: items.map(i => i.label),
    title: '选择科目（可多次添加）',
    success: (res) => {
      if (res.tapIndex >= 0) {
        const code = items[res.tapIndex].value
        if (!form.value.subjectCodes.includes(code)) {
          form.value.subjectCodes.push(code)
        }
      }
    }
  })
}

function removeSubject(idx: number) {
  form.value.subjectCodes.splice(idx, 1)
}

const EMPTY_ROW = () => ({ name: '', subjectCodes: [] as string[], txType: 'expense', sortField: 'tx_date DESC' })

async function load() {
  const db = await getDatabase()
  const svc = new SavedReportService(db)
  reports.value = await svc.findAll()

  // 一次性把"能解析的描述"和"损坏原因"算出来，模板里不再各自 JSON.parse
  const brokenMap: Record<number, string> = {}
  const descMap: Record<number, string> = {}
  for (const rpt of reports.value) {
    const parsed = svc.parseFilters(rpt)
    if (parsed.ok) descMap[rpt.id] = describeFilters(parsed)
    else brokenMap[rpt.id] = parsed.error || '未知原因'
  }
  broken.value = brokenMap
  descriptions.value = descMap
}

/** 「查看」：把存下来的条件解析成搜索页 URL 并跳过去 */
async function openReport(rpt: SavedReport) {
  const db = await getDatabase()
  const svc = new SavedReportService(db)
  const parsed = svc.parseFilters(rpt)
  if (!parsed.ok) {
    // 不能崩、也不能静默：说清楚哪条坏了、建议怎么办（删除入口就在卡片上）
    uni.showToast({
      title: `「${rpt.name}」的筛选条件已损坏：${parsed.error}。请重新保存或删除`,
      icon: 'none',
      duration: 3500,
    })
    return
  }

  const codeToId = new Map(subjectStore.subjects.map(s => [String(s.code), s.id]))
  const built = buildSearchUrl(parsed, { subjectCodeToId: codeToId, now: new Date() })
  if (!built.ok) {
    uni.showToast({ title: built.error || '无法打开该报表', icon: 'none' })
    return
  }
  if (built.dropped.length > 0) {
    uni.showToast({
      title: `已打开，部分条件没能带过去：${built.dropped[0]}`,
      icon: 'none',
      duration: 3000,
    })
  }
  uni.navigateTo({ url: built.url })
}

async function doDelete(id: number) {
  const db = await getDatabase()
  const svc = new SavedReportService(db)
  await svc.delete(id)
  await load()
}

async function doTogglePin(rpt: SavedReport) {
  const db = await getDatabase()
  const svc = new SavedReportService(db)
  await svc.togglePin(rpt.id)
  await load()
}

function fmtFields(rpt: SavedReport): string {
  try {
    const parsed = JSON.parse(rpt.displayFields)
    return Array.isArray(parsed) ? parsed.join(', ') : '—'
  } catch { return '—' }
}


async function doAdd() {
  if (!form.value.name) { uni.showToast({ title: '请输入报表名称' }); return }
  saving.value = true
  try {
    const db = await getDatabase()
    const svc = new SavedReportService(db)
    await svc.create({
      name: form.value.name,
      filters: {
        subjects: form.value.subjectCodes,
        dateRange: 'thisMonth',
        type: form.value.txType || '',
      },
      sortField: form.value.sortField || 'tx_date DESC',
    })
    uni.showToast({ title: '已保存', icon: 'success' })
    showAdd.value = false
    form.value = EMPTY_ROW()
    await load()
  } finally { saving.value = false }
}

onShow(() => { subjectStore.load(); load() })
</script>

<style lang="scss" scoped>
.page-rpt { padding: 10px; padding-bottom: 60px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 6px; cursor: pointer; }
.card:active { background: #F7F4EE; }
.card-broken { border: 1px solid #C44536; background: #FDF4F2; }
.card-broken-hint { font-size: 11px; color: #C44536; margin-top: 3px; line-height: 1.5; }
.card-hd { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
.hd-left { display: flex; align-items: center; gap: 5px; }
.pin-badge { font-size: 10px; background: #FFF3E0; color: #FF9500; padding: 1px 6px; border-radius: 10px; }
.card-name { font-size: 14px; font-weight: bold; }
.hd-actions { display: flex; align-items: center; gap: 10px; }
.act { font-size: 12px; color: #C44536; }
/* 「查看」是主操作，用主题色而不是危险色 */
.act-view { color: #1C1915; font-weight: 600; }
/* 可点击删除热区（替代不存在的 uni-icons） */
.del-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border-radius: 6px;
  color: #C44536;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  user-select: none;

  &:active { background: #FDF4F2; }
}
.card-meta { display: flex; gap: 10px; font-size: 11px; color: #9E9790; margin-bottom: 2px; }
.meta-item { font-family: monospace; }
.card-filters { font-size: 12px; color: #6B6560; margin-top: 3px; }
.empty { text-align: center; color: #9E9790; padding: 30px; }
.fab { margin-top: 10px; width: 100%; }
.tag-picker { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.tag-chip { display: inline-block; background: #EDF6F5; color: #2D7D7A; font-size: 12px; padding: 4px 10px; border-radius: 14px; cursor: pointer; }
.tag-chip:hover { background: #d0e8e6; }
</style>

