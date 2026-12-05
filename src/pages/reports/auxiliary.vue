<template>
  <div class="page-report">
    <!-- 期间：与其余 7 张报表一致，读 ?period=YYYY-MM；切换后回写 URL（R6） -->
    <div class="rpt-header">
      <span class="rpt-title">辅助分析</span>
      <span class="rpt-date">{{ periodStr }}</span>
    </div>
    <div class="period-bar">
      <picker mode="date" :value="periodStr" fields="month" @change="onPeriodChange">
        <div class="period-btn">会计期间 {{ periodStr }}</div>
      </picker>
    </div>

    <!-- Net Asset Trend -->
    <div class="section" v-if="netAssetTrend.length > 0">
      <div class="section-title">净资产趋势（近6月）</div>
      <div class="trend-chart">
        <div v-for="t in netAssetTrend" :key="t.period" class="tc-col">
          <div class="tc-bar-wrap">
            <div class="tc-bar" :style="{ height: t.barH + '%' }"></div>
          </div>
          <span class="tc-label">{{ t.period.slice(5) }}</span>
          <span class="tc-val">¥{{ t.amount.toFixed(0) }}</span>
        </div>
      </div>
    </div>

    <!-- Month-over-Month / Year-over-Year -->
    <div class="section" v-if="yoyData.length > 0">
      <div class="section-title">环比/同比分析</div>
      <div class="yoy-grid">
        <div class="yoy-header">
          <span class="yoy-period">月份</span>
          <span class="yoy-val">收入</span>
          <span class="yoy-val">支出</span>
          <span class="yoy-val">结余</span>
          <span class="yoy-chg">环比</span>
        </div>
        <div v-for="d in yoyData" :key="d.period" class="yoy-row">
          <span class="yoy-period">{{ d.period.slice(5) }}</span>
          <span class="yoy-val">¥{{ d.income.toFixed(0) }}</span>
          <span class="yoy-val">¥{{ d.expense.toFixed(0) }}</span>
          <span :class="['yoy-val', d.surplus >= 0 ? 'green' : 'red']">¥{{ d.surplus.toFixed(0) }}</span>
          <span :class="['yoy-chg', d.mom >= 0 ? 'green' : 'red']">{{ d.mom >= 0 ? '+' : '' }}{{ d.mom }}%</span>
        </div>
      </div>
    </div>

    <!-- Account Balance Distribution -->
    <div class="section" v-if="accountDist.length > 0">
      <div class="section-title">账户余额分布</div>
      <div v-for="a in accountDist" :key="a.name" class="dist-item">
        <span class="dist-name">{{ a.name }}</span>
        <div class="dist-bar-outer">
          <div class="dist-bar-inner" :style="{ width: a.pct + '%', background: a.color }"></div>
        </div>
        <span class="dist-val">¥{{ a.balance.toFixed(0) }} ({{ a.pct }}%)</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onLoad  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import router from '@/router'

interface AuxiliaryData {
  netAssetTrend: { period: string; amount: number; barH: number }[]
  yoyData: { period: string; income: number; expense: number; surplus: number; mom: number }[]
  accountDist: { name: string; balance: number; pct: number; color: string }[]
}

const netAssetTrend = ref<{ period: string; amount: number; barH: number }[]>([])
const yoyData = ref<{ period: string; income: number; expense: number; surplus: number; mom: number }[]>([])
const accountDist = ref<{ name: string; balance: number; pct: number; color: string }[]>([])

/**
 * `'YYYY-MM' / 'YYYY-M' / 'YYYYMM' / 'YYYY-MM-DD'` → `'YYYY-MM'`；非法返回 `''`。
 * 纯函数（无 Vue 依赖），测试从 SFC 里抠出来直接跑。
 */
const normalizePeriod: (raw: any) => string = (raw) => {
  if (raw === null || raw === undefined) return ''
  const m = String(raw).trim().match(/^(\d{4})[-/.]?(\d{1,2})/)
  if (!m) return ''
  const y = Number(m[1])
  const mo = Number(m[2])
  if (!(y >= 1900 && y <= 3000)) return ''
  if (!(mo >= 1 && mo <= 12)) return ''
  return y + '-' + String(mo).padStart(2, '0')
}

/**
 * 路由参数 → `{ period, year, month }`；缺省/非法 → 当月。
 * 纯函数，测试可直连（不依赖路由）。
 */
const resolvePeriod: (raw: any) => { period: string; year: number; month: number } = (raw) => {
  const normalized = normalizePeriod(raw)
  if (normalized) {
    return {
      period: normalized,
      year: Number(normalized.slice(0, 4)),
      month: Number(normalized.slice(5, 7)),
    }
  }
  const now = new Date()
  const year = now.getFullYear()
  const month = now.getMonth() + 1
  return { period: year + '-' + String(month).padStart(2, '0'), year: year, month: month }
}

/** 页面上的"当前月"（`YYYY-MM`）—— 6 个月窗口以它为终点，不再是固定的"今天往前 6 个月" */
const periodStr = ref(resolvePeriod('').period)
/** 已经算过的期间，避免同一期间重复取数 */
let loadedPeriod = ''

/**
 * 一次取数，本地算 6 个月 —— 性能修复（REVIEW-D #7）。
 *
 * 旧实现串行调 `generateBalanceSheet` × 6 + `generateIncomeStatement` × 6（每张表各跑
 * 2 条聚合 + 1 条科目表），实测 **43 条 SQL / 99.1ms**。
 * 现在只跑 **4 条**（全部并行）：
 *   ① 科目表；② 窗口内按 (月份, 科目) 的借/贷汇总；
 *   ③ 窗口前的期初汇总；④ 账户余额分布（口径与旧代码逐字一致）。
 * 其余（净资产、收入/支出、结余）在本地用与 `ReportGenerator` / `BalanceCalculator`
 * 完全相同的口径复算：期初符号按科目方向归一、L3 向 L2 折叠、末级只累加一次。
 *
 * 注意：函数体保持**纯 JS**（无类型标注/cast），测试会把它从 SFC 里抠出来直接跑，
 * 用于和旧实现（ReportGenerator ×12）做逐项数值对比。
 */
const buildAuxiliaryData: (db: any, year: number, month: number) => Promise<AuxiliaryData> = async (db, year, month) => {
  // ── 1. 6 个月窗口 ────────────────────────────────────────────
  const months = new Array()
  for (let i = 5; i >= 0; i--) {
    let my = month - i
    let yy = year
    while (my < 1) { my += 12; yy-- }
    months.push({ period: yy + '-' + String(my).padStart(2, '0'), year: yy, month: my })
  }
  let nextMonth = month + 1
  let nextYear = year
  if (nextMonth > 12) { nextMonth = 1; nextYear++ }
  const windowStart = months[0].year + '-' + String(months[0].month).padStart(2, '0') + '-01'
  const windowEnd = nextYear + '-' + String(nextMonth).padStart(2, '0') + '-01'

  // ── 2. 4 条 SQL 并行取数 ─────────────────────────────────────
  const results = await Promise.all([
    // ① 科目表（净资产口径不过滤 is_active，利润表口径过滤 → 一并取回）
    db.query(
      `SELECT id, code, name, level, parent_id, subject_type, expense_type, is_active
         FROM accounting_subjects
        ORDER BY sort_order, code`
    ),
    // ② 窗口内按 (月份, 科目) 汇总借贷（排除软删除，与 BalanceCalculator 一致）
    db.query(
      `SELECT substr(je.entry_date, 1, 7) AS ym, je.subject_id AS subject_id,
              SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) AS dr,
              SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) AS cr
         FROM journal_entries je
        WHERE EXISTS (
                SELECT 1 FROM transactions t
                 WHERE t.id = je.transaction_id AND t.is_deleted = 0)
          AND je.entry_date >= ? AND je.entry_date < ?
        GROUP BY ym, je.subject_id`,
      [windowStart, windowEnd]
    ),
    // ③ 窗口前的期初（借方为正的原始口径，符号在本地按科目方向归一）
    db.query(
      `SELECT je.subject_id AS subject_id,
              SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) AS bal
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
        WHERE t.is_deleted = 0
          AND je.entry_date < ?
        GROUP BY je.subject_id`,
      [windowStart]
    ),
    // ④ 账户余额分布（沿用旧口径：不过滤软删除，与改动前逐字一致）
    db.query(
      'SELECT a.name, SUM(CASE WHEN je.direction="debit" THEN je.amount ELSE -je.amount END) as balance FROM accounts a LEFT JOIN journal_entries je ON a.id = je.account_id WHERE a.is_active = 1 GROUP BY a.id'
    ),
  ])
  const subjectRows = results[0]
  const periodRows = results[1]
  const openingRows = results[2]
  const accountRows = results[3]

  // ── 3. 索引 ─────────────────────────────────────────────────
  const subjById = new Map()
  const childrenOf = new Map()
  for (const s of subjectRows) {
    subjById.set(s.id, s)
    if (s.parentId) {
      const arr = childrenOf.get(s.parentId) || []
      arr.push(s.id)
      childrenOf.set(s.parentId, arr)
    }
  }
  // 深 → 浅，保证「先算子再累加到父」
  const byLevelDesc = subjectRows.slice().sort((a, b) => b.level - a.level)

  const periodBy = new Map()
  for (const r of periodRows) {
    periodBy.set(r.ym + ':' + r.subjectId, { dr: r.dr || 0, cr: r.cr || 0 })
  }
  const running = new Map()
  for (const r of openingRows) running.set(r.subjectId, r.bal || 0)

  // ── 4. 逐月复算 ─────────────────────────────────────────────
  const trend = new Array()
  const statements = new Array()

  for (const mo of months) {
    const ym = mo.period
    const drOf = new Map()
    const crOf = new Map()
    for (const s of subjectRows) {
      const act = periodBy.get(ym + ':' + s.id)
      drOf.set(s.id, act ? act.dr : 0)
      crOf.set(s.id, act ? act.cr : 0)
    }

    // 4.1 期末余额（复刻 BalanceCalculator：期初符号按科目方向归一 + L3 折叠）
    const closingOf = new Map()
    for (const s of subjectRows) {
      const rawOpening = running.get(s.id) || 0
      const debitNormal = s.subjectType === 'asset' || s.subjectType === 'expense'
      const normalOpening = debitNormal ? rawOpening : -rawOpening
      const dr = drOf.get(s.id)
      const cr = crOf.get(s.id)
      const closing = debitNormal ? normalOpening + dr - cr : normalOpening - dr + cr
      closingOf.set(s.id, Math.round(closing * 100) / 100)
    }

    // 4.2 子树汇总（= ReportGenerator 的 getRolledUpBalance）
    const rollup = new Map()
    for (const s of subjectRows) rollup.set(s.id, closingOf.get(s.id))
    for (const s of byLevelDesc) {
      if (s.parentId && rollup.has(s.parentId)) {
        rollup.set(s.parentId, Math.round((rollup.get(s.parentId) + rollup.get(s.id)) * 100) / 100)
      }
    }

    // 4.3 净资产 = 权益类子树合计 + 本期结余（收入 − 支出）；30200「本期结余」被覆盖
    let equitySum = 0
    let incomeSum = 0
    let expenseSum = 0
    for (const s of subjectRows) {
      if (s.level !== 1) continue
      if (s.subjectType === 'equity' && s.name !== '本期结余') equitySum += rollup.get(s.id)
      if (s.subjectType === 'income') incomeSum += rollup.get(s.id)
      if (s.subjectType === 'expense') expenseSum += rollup.get(s.id)
    }
    incomeSum = Math.round(incomeSum * 100) / 100
    expenseSum = Math.round(expenseSum * 100) / 100
    const equityTotal = Math.round((equitySum + (incomeSum - expenseSum)) * 100) / 100

    // 4.4 期间发生额子树汇总（利润表口径：只用本期借贷，过滤 is_active = 1）
    const drTree = new Map()
    const crTree = new Map()
    for (const s of subjectRows) {
      drTree.set(s.id, drOf.get(s.id))
      crTree.set(s.id, crOf.get(s.id))
    }
    for (const s of byLevelDesc) {
      if (s.parentId && drTree.has(s.parentId)) {
        drTree.set(s.parentId, Math.round((drTree.get(s.parentId) + drTree.get(s.id)) * 100) / 100)
        crTree.set(s.parentId, Math.round((crTree.get(s.parentId) + crTree.get(s.id)) * 100) / 100)
      }
    }

    let totalIncome = 0
    let totalExpense = 0
    for (const l1 of subjectRows) {
      if (l1.level !== 1) continue
      if (l1.isActive !== 1) continue
      if (l1.subjectType !== 'income' && l1.subjectType !== 'expense') continue
      const isIncome = l1.subjectType === 'income'
      const kids = childrenOf.get(l1.id) || []
      const l2s = new Array()
      for (const kid of kids) {
        const child = subjById.get(kid)
        if (child && child.level === 2) l2s.push(kid)
      }
      if (l2s.length > 0) {
        // 有 L2 明细：只累加 L2（L3 已折叠进 L2），L1 自身发生额仅展示
        for (const l2 of l2s) {
          const amt = isIncome ? (crTree.get(l2) - drTree.get(l2)) : (drTree.get(l2) - crTree.get(l2))
          const v = Math.round(amt * 100) / 100
          if (isIncome) totalIncome += v
          else totalExpense += v
        }
      } else {
        const amt = isIncome ? (crTree.get(l1.id) - drTree.get(l1.id)) : (drTree.get(l1.id) - crTree.get(l1.id))
        const v = Math.round(amt * 100) / 100
        if (isIncome) totalIncome += v
        else totalExpense += v
      }
    }
    totalIncome = Math.round(totalIncome * 100) / 100
    totalExpense = Math.round(totalExpense * 100) / 100

    trend.push({ period: ym, net: equityTotal })
    statements.push({
      period: ym,
      income: totalIncome,
      expense: totalExpense,
      surplus: Math.round((totalIncome - totalExpense) * 100) / 100,
    })

    // 4.5 推进「下个月月初」的累计（原始借方 − 贷方）
    for (const s of subjectRows) {
      const dr = drOf.get(s.id)
      const cr = crOf.get(s.id)
      if (dr || cr) running.set(s.id, (running.get(s.id) || 0) + dr - cr)
    }
  }

  // ── 5. 输出整形（与改动前的页面逻辑逐字一致）─────────────────
  let maxNet = 1
  for (const m of trend) {
    const abs = Math.abs(m.net)
    if (abs > maxNet) maxNet = abs
  }
  const netAssetTrendOut = new Array()
  for (const m of trend) {
    netAssetTrendOut.push({
      period: m.period,
      net: m.net,           // 与改动前的产物保持同一形状（模板只用到 amount/barH/period）
      amount: m.net,
      barH: Math.round(Math.abs(m.net) / maxNet * 100),
    })
  }

  const yoyDataOut = new Array()
  let prev = null
  for (const st of statements) {
    yoyDataOut.push({
      period: st.period,
      income: st.income,
      expense: st.expense,
      surplus: st.surplus,
      mom: prev && prev.surplus !== 0
        ? Math.round((st.surplus - prev.surplus) / Math.abs(prev.surplus) * 100)
        : 0,
    })
    prev = st
  }

  let absTotal = 0
  for (const a of accountRows) absTotal += Math.abs(a.balance || 0)
  const colors = ['#007AFF', '#34C759', '#FF9500', '#DC2626', '#5856D6', '#FF2D55', '#AF52DE', '#5AC8FA']
  const accountDistOut = new Array()
  let colorIdx = 0
  for (const a of accountRows) {
    if (!(Math.abs(a.balance || 0) > 0)) continue
    accountDistOut.push({
      name: a.name,
      balance: Math.round((a.balance || 0) * 100) / 100,
      pct: absTotal > 0 ? Math.round(Math.abs(a.balance || 0) / absTotal * 100) : 0,
      color: colors[colorIdx % colors.length],
    })
    colorIdx++
  }

  return { netAssetTrend: netAssetTrendOut, yoyData: yoyDataOut, accountDist: accountDistOut }
}

/** 按当前 `periodStr` 取数；同一期间不重复算（除非 force） */
async function load(force?: boolean) {
  const target = resolvePeriod(periodStr.value)
  periodStr.value = target.period
  if (!force && loadedPeriod === target.period) return
  try {
    const db = await getDatabase()
    const data = await buildAuxiliaryData(db, target.year, target.month)
    netAssetTrend.value = data.netAssetTrend
    yoyData.value = data.yoyData
    accountDist.value = data.accountDist
    loadedPeriod = target.period
  } catch (e: any) {
    console.error('Auxiliary report error:', e)
    uni.showToast({ title: '加载失败', icon: 'none' })
  }
}

/**
 * 切换会计期间：
 * ① 归一化后作为新的"当前月"，6 个月窗口跟着走到这里；
 * ② `router.replace` 回写 `?period=` —— 用 replace 不新增历史记录，所以「返回」仍回到报表首页，
 *    再次进来时参数还在，选中的月份不丢。
 */
function onPeriodChange(e: any) {
  const detail = e && e.detail ? e.detail.value : ''
  const next = normalizePeriod(detail)
  if (!next || next === periodStr.value) return
  periodStr.value = next
  try {
    const current = router.currentRoute.value
    const query = { ...(current.query as Record<string, string>), period: next }
    void router.replace({ path: current.path, query })
  } catch (err) {
    console.error('回写期间参数失败:', err)
  }
  void load(true)
}

onLoad((opt?: any) => {
  // ?period=YYYY-MM（报表首页会传）；非法/缺省 → 当月
  periodStr.value = resolvePeriod(opt ? opt.period : '').period
  void load()
})
</script>

<style lang="scss" scoped>
.page-report { padding: 10px; }
.rpt-header { text-align: center; margin-bottom: 6px; }
.rpt-title { font-size: 18px; font-weight: bold; }
.rpt-date { font-size: 13px; color: #6B6560; display: block; margin-top: 4px; }
.period-bar { margin-bottom: 10px; text-align: center; }
.period-btn { display: inline-block; background: #C44536; color: #fff; padding: 4px 16px; border-radius: 20px; font-size: 14px; }
.section { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 8px; }
.section-title { font-size: 14px; font-weight: bold; margin-bottom: 7px; }
.trend-chart { display: flex; gap: 6px; align-items: flex-end; height: 100px; }
.tc-col { flex: 1; display: flex; flex-direction: column; align-items: center; }
.tc-bar-wrap { flex: 1; width: 100%; display: flex; align-items: flex-end; justify-content: center; }
.tc-bar { width: 60%; min-height: 2px; background: #C44536; border-radius: 2px 2px 0 0; transition: height 0.6s; }
.tc-label { font-size: 9px; color: #9E9790; margin-top: 2px; }
.tc-val { font-size: 8px; color: #6B6560; font-family: monospace; }
.yoy-grid { margin-top: 3px; }
.yoy-header, .yoy-row { display: flex; gap: 4px; padding: 3px 0; font-size: 11px; border-bottom: 1px solid #EDE8E0; }
.yoy-header { color: #9E9790; font-size: 10px; }
.yoy-period, .yoy-val, .yoy-chg { flex: 1; text-align: right; font-family: monospace; }
.yoy-period { text-align: left; }
.green { color: #2D7D7A; }
.red { color: #C44536; }
.dist-item { display: flex; align-items: center; gap: 5px; padding: 5px 0; border-bottom: 1px solid #EDE8E0; }
.dist-name { width: 70px; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dist-bar-outer { flex: 1; height: 8px; background: #EDE8E0; border-radius: 4px; overflow: hidden; }
.dist-bar-inner { height: 100%; border-radius: 4px; transition: width 0.6s; }
.dist-val { font-size: 10px; font-family: monospace; color: #6B6560; }
</style>
