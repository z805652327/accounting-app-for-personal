<template>
  <div class="page-yec">
    <div class="card">
      <div class="card-title">年末结账</div>
      <span class="desc">把「尚未结转的累计损益」从本期结余（302）结转到 302 / 期初净资产（301），
        使报表里的「本期结余」归零，损益不再重复计入净资产。</span>
    </div>

    <div class="card">
      <div class="form-row">
        <span class="label">结转期间（YYYY-MM）</span>
        <el-input v-model="period" placeholder="如：2026-12" />
      </div>
      <el-button type="primary" size="small" @click="loadData">查询</el-button>
    </div>

    <div class="card" v-if="loaded">
      <div class="info-row"><span>期间</span><span>{{ period }}</span></div>
      <div class="info-row"><span>累计损益（收入 − 支出）</span><span>¥{{ cumulativePnl.toFixed(2) }}</span></div>
      <div class="info-row"><span>本期结余(302) 账面余额</span><span>¥{{ balance302.toFixed(2) }}</span></div>
      <div class="info-row"><span>已结转</span><span>¥{{ alreadyClosed.toFixed(2) }}</span></div>
      <div class="info-row highlight"><span>将要结转</span><span>¥{{ unclosed.toFixed(2) }}</span></div>
      <div class="info-row"><span>结转后 期初净资产(301)</span><span>¥{{ (balance301 + unclosed).toFixed(2) }}</span></div>
      <div class="info-row"><span>结转后 本期结余(302) 账面余额</span><span>¥{{ (balance302 - unclosed).toFixed(2) }}</span></div>
      <div class="info-row"><span>结转后 报表「本期结余」</span><span>¥0.00</span></div>
      <div v-if="lastClosed !== null" class="info-row done">
        <span>已结转</span><span>本轮结转 ¥{{ lastClosed.toFixed(2) }}</span>
      </div>
      <div v-if="alreadyExists" class="warn">该年度已存在年末结账记录，重复结账已阻止。</div>
    </div>

    <el-button type="warning" :loading="loading" :disabled="alreadyExists" @click="doClose" class="mt-20">
      执行年末结账
    </el-button>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {  onShow  } from '@/uni-shim'
import { getDatabase } from '@/database/factory'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { BalanceCalculator } from '@/services/balance-calculator'

const loading = ref(false)
const loaded = ref(false)
const period = ref(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`)

/** 累计损益（收入 − 支出，期末余额口径；结账不会清零损益科目，所以是累计值） */
const cumulativePnl = ref(0)
/** 301 / 302 的真实账面余额（权益类，贷方为正） */
const balance301 = ref(0)
const balance302 = ref(0)
/** 已结转 / 将要结转：报告口径 `本期结余 = 累计损益 + 302余额` ⇒ 未结转 = 该式 */
const alreadyClosed = ref(0)
const unclosed = ref(0)
/** 本年度是否已有结账记录（重复结账守卫） */
const alreadyExists = ref(false)
/** 本轮刚结转过多少钱（null = 本次会话还没结过） */
const lastClosed = ref<number | null>(null)

const round2 = (n: number): number => {
  const v = Math.round(n * 100) / 100
  return v === 0 ? 0 : v
}

/** 'YYYY-MM' → { y, m }；非法返回 null */
function parsePeriod(raw: string): { y: number; m: number } | null {
  const m = /^(\d{4})-(\d{1,2})$/.exec(String(raw).trim())
  if (!m) return null
  const y = Number(m[1])
  const month = Number(m[2])
  if (!(y >= 1900 && y <= 3000) || !(month >= 1 && month <= 12)) return null
  return { y, m: month }
}

/**
 * 期间末日的**本地**日期（YYYY-MM-DD）。
 * `new Date(y, m, 0)` = 第 m 月的最后一天（m 是 1-based，超出则进位到次年 1 月 0 日）。
 * 旧实现用「今天」当分录日期：12 月结账在 1 月点执行时会把凭证记进新年度。
 */
function periodEndDate(y: number, m: number): string {
  const d = new Date(y, m, 0)
  const yy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

/** 本年度已有的未删除结账交易（年末结账是年度动作，按年去重，兼容旧版错记到别的月份的凭证） */
async function findExistingClose(y: number): Promise<number | null> {
  const db = await getDatabase()
  const row = await db.queryOne<{ id: number }>(
    `SELECT id FROM transactions
      WHERE note = '年末结账' AND is_deleted = 0
        AND tx_date >= ? AND tx_date <= ?
      ORDER BY id DESC`,
    [`${y}-01-01`, `${y}-12-31`]
  )
  return row ? Number(row.id) : null
}

async function loadData() {
  const parsed = parsePeriod(period.value)
  if (!parsed) { uni.showToast({ title: '请输入有效月份（YYYY-MM）', icon: 'none' }); return }

  const db = await getDatabase()
  const calc = new BalanceCalculator(db)
  const balances = await calc.calculate(parsed.y, parsed.m)

  const income = balances.filter(b => b.subjectType === 'income').reduce((s, b) => s + b.closingBalance, 0)
  const expense = balances.filter(b => b.subjectType === 'expense').reduce((s, b) => s + b.closingBalance, 0)
  cumulativePnl.value = round2(income - expense)
  balance301.value = round2(balances.find(b => b.subjectCode === '30100')?.closingBalance ?? 0)
  balance302.value = round2(balances.find(b => b.subjectCode === '30200')?.closingBalance ?? 0)
  // 报表口径：本期结余 = 累计损益 + 302余额 ⇒ 尚未结转的部分就是这个和
  unclosed.value = round2(cumulativePnl.value + balance302.value)
  alreadyClosed.value = round2(cumulativePnl.value - unclosed.value)
  alreadyExists.value = (await findExistingClose(parsed.y)) !== null
  loaded.value = true
}

onShow(() => loadData())

async function doClose() {
  const parsed = parsePeriod(period.value)
  if (!parsed) { uni.showToast({ title: '请输入有效月份（YYYY-MM）', icon: 'none' }); return }
  if (!loaded.value) await loadData()

  if (Math.abs(unclosed.value) < 0.01) {
    uni.showToast({ title: '没有待结转的损益', icon: 'none' })
    return
  }
  // 重复结账守卫：同一 period（按年度）已有结账凭证就拦下，不靠 surplus===0 间接挡
  if (await findExistingClose(parsed.y)) {
    alreadyExists.value = true
    uni.showToast({ title: '该年度已结转，无需重复结账', icon: 'none' })
    return
  }

  loading.value = true
  try {
    const db = await getDatabase()
    const dateStr = periodEndDate(parsed.y, parsed.m)
    const amount = Math.abs(unclosed.value)
    const isProfit = unclosed.value > 0

    const subjectIds = await db.query<{ code: string; id: number }>(
      "SELECT code, id FROM accounting_subjects WHERE code IN ('30100','30200')"
    )
    const eq301Id = subjectIds.find(s => s.code === '30100')?.id
    const eq302Id = subjectIds.find(s => s.code === '30200')?.id
    if (!eq301Id || !eq302Id) throw new Error('缺少 30100 / 30200 科目，无法结转')

    // 整段（交易 + 两条分录 + 编辑历史）必须原子：中途失败不能留下单腿分录
    await db.transaction(async () => {
      const txId = await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note, source)
         VALUES ('transfer', ?, ?, ?, '年末结账', 'year_end_close')`,
        [dateStr, amount, eq302Id]
      )
      // 盈利年度：Dr 302（冲掉已结转的对手方）/ Cr 301（转入期初净资产）
      // 亏损年度：Dr 301 / Cr 302（方向相反，金额取绝对值）
      const debitSubject = isProfit ? eq302Id : eq301Id
      const creditSubject = isProfit ? eq301Id : eq302Id
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, 'debit', ?, ?)`,
        [txId, debitSubject, amount, dateStr]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, 'credit', ?, ?)`,
        [txId, creditSubject, amount, dateStr]
      )
      const repo = new TransactionRepository(db)
      await repo.recordEditHistory(txId, 'year_end_close', { yearEndClose: { old: false, new: true } })
    })

    lastClosed.value = round2(unclosed.value)
    uni.showToast({ title: `年末结账完成：结转 ¥${amount.toFixed(2)}` })
    // 结账后必须重新取数，否则页面还显示结转前的 301，用户会以为没生效
    await loadData()
  } finally {
    loading.value = false
  }
}
</script>

<style lang="scss" scoped>
.page-yec { padding: 10px; }
.card { background: #FDFCF9; border-radius: 6px; padding: 12px; margin-bottom: 8px; }
.card-title { font-size: 15px; font-weight: bold; margin-bottom: 6px; }
.desc { font-size: 13px; color: #6B6560; line-height: 1.6; }
.form-row { margin-bottom: 8px; }
.label { font-size: 13px; color: #6B6560; margin-bottom: 4px; display: block; }
.info-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 14px; border-bottom: 1px solid #EDE8E0; }
.info-row.highlight { color: #C44536; font-weight: 600; }
.info-row.done { color: #2D7D7A; font-weight: 600; }
.warn { margin-top: 8px; font-size: 12px; color: #C44536; }
.mt-20 { margin-top: 10px; }
</style>
