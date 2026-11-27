/**
 * WK2 · 页面层性能（REVIEW-D #7 / #11）
 *
 * #7 辅助分析页：旧实现串行跑 12 张报表（43 条 SQL / 99.1ms）。现在 4 条 SQL 并行 + 本地复算，
 *    **必须是同样的数字** —— 本文件把旧实现冻结成 `legacyAuxiliaryData()` 参考实现，
 *    在 3000 笔数据的库上逐项对比，并把两份产物写到 `tmp-wk2/` 做快照。
 * #11 首页 onShow：加失效缓存（数据指纹 + store ref 版本，不用 TTL）。
 *    a) 连续两次只跑一轮重活；b) 记账后数字必须更新；c) 删除/恢复后必须更新。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'
import { TestDatabase } from './setup'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { ReportGenerator } from '@/services/report-generator'
import { BalanceCalculator } from '@/services/balance-calculator'
import { localDateString } from '@/utils/format'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const REPO = fileURLToPath(new URL('../..', import.meta.url))
const readSfc = (p: string) => readFileSync(`${SRC}/pages/${p}`, 'utf8')

// ────────────────────────────────────────────────────────────
// 从 SFC 里抠出「纯 JS 箭头函数」并求值
// ────────────────────────────────────────────────────────────
function sliceArrow(text: string, constName: string): string {
  const decl = text.indexOf(`const ${constName}`)
  expect(decl, `找不到 const ${constName}`).toBeGreaterThan(-1)
  const eqIdx = text.indexOf('= async (', decl)
  expect(eqIdx, `${constName} 不是 async 箭头`).toBeGreaterThan(-1)
  const arrowIdx = text.indexOf('=>', eqIdx)
  const braceStart = text.indexOf('{', arrowIdx)
  expect(braceStart).toBeGreaterThan(-1)

  let depth = 0
  let quote = ''
  for (let i = braceStart; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(eqIdx + 2, i + 1)
    }
  }
  throw new Error(`${constName} 花括号没配平`)
}

function evalArrow(text: string, constName: string): (...args: any[]) => Promise<any> {
  const src = sliceArrow(text, constName)
  // eslint-disable-next-line no-new-func
  return new Function(`return ${src}`)() as (...args: any[]) => Promise<any>
}

// ────────────────────────────────────────────────────────────
// SQL 计数/计时装饰器
// ────────────────────────────────────────────────────────────
interface SqlStats { sql: number; rows: number; ms: number }

function instrument(db: TestDatabase): SqlStats {
  const stats: SqlStats = { sql: 0, rows: 0, ms: 0 }
  const q = db.query.bind(db)
  const q1 = db.queryOne.bind(db)
  const ex = db.execute.bind(db)
  const ins = db.insert.bind(db)

  ;(db as any).query = async (sql: string, params?: any[]) => {
    const t0 = performance.now()
    const rows = await q(sql, params)
    stats.ms += performance.now() - t0
    stats.sql++
    stats.rows += rows.length
    return rows
  }
  ;(db as any).queryOne = async (sql: string, params?: any[]) => {
    const t0 = performance.now()
    const row = await q1(sql, params)
    stats.ms += performance.now() - t0
    stats.sql++
    stats.rows += row ? 1 : 0
    return row
  }
  ;(db as any).execute = async (sql: string, params?: any[]) => {
    const t0 = performance.now()
    await ex(sql, params)
    stats.ms += performance.now() - t0
    stats.sql++
  }
  ;(db as any).insert = async (sql: string, params?: any[]) => {
    const t0 = performance.now()
    const id = await ins(sql, params)
    stats.ms += performance.now() - t0
    stats.sql++
    return id
  }
  return stats
}

const resetStats = (s: SqlStats) => { s.sql = 0; s.rows = 0; s.ms = 0 }

// ============================================================
// 造数：3000 笔交易（跨越 8 个月，含 L3 科目与软删除数据）
// ============================================================
interface SeedCtx {
  bankId: number
  cashId: number
  subjects: { income: number[]; expense: number[]; expenseL3: number[] }
}

async function seed(db: TestDatabase): Promise<SeedCtx> {
  const resolve = new SubjectResolver(db)
  await resolve.preload()
  const repo = new AccountRepository(db)

  const bankId = await repo.create({
    name: '招商银行', subjectCode: '10201001',
    accountType: 'checking', subjectId: await resolve.id('10201'),
  })
  const cashId = await repo.create({
    name: '现金', subjectCode: '10100001',
    accountType: 'cash', subjectId: await resolve.id('10100'),
  })

  // 造两个 L3 支出科目，专门验证「L3 折叠进 L2」的口径
  const l2Rent = await resolve.id('50101')
  const l3Ids: number[] = []
  for (const [idx, name] of ['房租-主卧', '房租-次卧'].entries()) {
    l3Ids.push(await db.insert(
      `INSERT INTO accounting_subjects (code, name, level, parent_id, subject_type, expense_type, sort_order)
       VALUES (?, ?, 3, ?, 'expense', 'fixed', 900)`,
      [`50101${idx + 1}`, name, l2Rent]
    ))
  }
  const subjects = {
    income: [await resolve.id('40101'), await resolve.id('40102')],
    expense: [await resolve.id('50101'), await resolve.id('50201'), await resolve.id('50301')],
    expenseL3: l3Ids,
  }

  // 期初余额（窗口之前，避免影响期间发生额）
  const openingDate = '2025-12-31'
  const openTx = await db.insert(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
     VALUES ('transfer', ?, 100000, ?, ?, '期初余额')`,
    [openingDate, await resolve.id('10201'), bankId]
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, 'debit', 100000, ?)`,
    [openTx, bankId, await resolve.id('10201'), openingDate]
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, 'credit', 100000, ?)`,
    [openTx, await resolve.id('30100'), openingDate]
  )

  // 3000 笔：8 个月 × 25 天 × 15 笔
  let seq = 0
  const today = new Date()
  for (let mo = 7; mo >= 0; mo--) {
    const base = new Date(today.getFullYear(), today.getMonth() - mo, 1)
    for (let d = 0; d < 25; d++) {
      const date = localDateString(new Date(base.getFullYear(), base.getMonth(), d + 1))
      for (let k = 0; k < 15; k++) {
        seq++
        const kind = seq % 3
        let drSubject: number
        let crSubject: number
        let txType: string
        if (kind === 0) {
          drSubject = subjects.expense[seq % subjects.expense.length]
          crSubject = await resolve.id('10201')
          txType = 'expense'
        } else if (kind === 1) {
          drSubject = await resolve.id('10201')
          crSubject = subjects.income[seq % subjects.income.length]
          txType = 'income'
        } else {
          // L3 支出：验证 L3→L2 折叠
          drSubject = subjects.expenseL3[seq % subjects.expenseL3.length]
          crSubject = await resolve.id('10201')
          txType = 'expense'
        }
        const amount = ((seq * 37) % 900) + 100
        const deleted = seq % 97 === 0 ? 1 : 0   // 少量软删除
        const txId = await db.insert(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note, is_deleted)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [txType, date, amount, drSubject, bankId, `t${seq}`, deleted]
        )
        await db.insert(
          `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
           VALUES (?, ?, ?, 'debit', ?, ?)`,
          [txId, txKindIsIncome(kind) ? bankId : null, drSubject, amount, date]
        )
        await db.insert(
          `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
           VALUES (?, ?, ?, 'credit', ?, ?)`,
          [txId, txKindIsIncome(kind) ? null : bankId, crSubject, amount, date]
        )
      }
    }
  }

  // 负债 & 权益，保证资产负债表结构完整
  const loanTx = await db.insert(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
     VALUES ('loan_receive', '2026-01-15', 50000, ?, '借款')`,
    [await resolve.id('21100')]
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, 'debit', 50000, '2026-01-15')`,
    [loanTx, bankId, await resolve.id('10201')]
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, 'credit', 50000, '2026-01-15')`,
    [loanTx, await resolve.id('21100')]
  )

  return { bankId, cashId, subjects }
}

const txKindIsIncome = (kind: number) => kind === 1

// ============================================================
// 旧实现（改动前的 auxiliary.vue，冻结成参考实现）
// ============================================================
async function legacyAuxiliaryData(db: TestDatabase, y: number, m: number) {
  const gen = new ReportGenerator(db)

  const months: { period: string; net: number }[] = []
  for (let i = 5; i >= 0; i--) {
    let my = m - i
    let yy = y
    while (my < 1) { my += 12; yy-- }
    const bs = await gen.generateBalanceSheet(yy, my)
    months.push({ period: `${yy}-${String(my).padStart(2, '0')}`, net: bs.totalEquity })
  }
  const maxNet = Math.max(...months.map(x => Math.abs(x.net)), 1)
  const netAssetTrend = months.map(x => ({
    ...x,
    amount: x.net,
    barH: Math.round(Math.abs(x.net) / maxNet * 100),
  }))

  const yoy: { period: string; income: number; expense: number; surplus: number; mom: number }[] = []
  for (let i = 5; i >= 0; i--) {
    let my = m - i
    let yy = y
    while (my < 1) { my += 12; yy-- }
    const stmt = await gen.generateIncomeStatement(yy, my)
    const prev = yoy.length > 0 ? yoy[yoy.length - 1] : null
    yoy.push({
      period: `${yy}-${String(my).padStart(2, '0')}`,
      income: stmt.totalIncome,
      expense: stmt.totalExpense,
      surplus: stmt.netSurplus,
      mom: prev && prev.surplus !== 0
        ? Math.round((stmt.netSurplus - prev.surplus) / Math.abs(prev.surplus) * 100)
        : 0,
    })
  }

  const accounts = await db.query<any>(
    'SELECT a.name, SUM(CASE WHEN je.direction="debit" THEN je.amount ELSE -je.amount END) as balance FROM accounts a LEFT JOIN journal_entries je ON a.id = je.account_id WHERE a.is_active = 1 GROUP BY a.id'
  )
  const absTotal = accounts.reduce((s: number, a: any) => s + Math.abs(a.balance || 0), 0)
  const colors = ['#007AFF', '#34C759', '#FF9500', '#DC2626', '#5856D6', '#FF2D55', '#AF52DE', '#5AC8FA']
  const accountDist = accounts
    .filter((a: any) => Math.abs(a.balance || 0) > 0)
    .map((a: any, i: number) => ({
      name: a.name,
      balance: Math.round((a.balance || 0) * 100) / 100,
      pct: absTotal > 0 ? Math.round(Math.abs(a.balance || 0) / absTotal * 100) : 0,
      color: colors[i % colors.length],
    }))

  return { netAssetTrend, yoyData: yoy, accountDist }
}

/** 递归 diff，只用来在失败时打印人读的差异（断言仍是 toEqual） */
function diffDeep(a: any, b: any, path: string, out: string[]): void {
  const ta = Object.prototype.toString.call(a)
  const tb = Object.prototype.toString.call(b)
  if (ta !== tb) { out.push(`${path}: type ${ta} vs ${tb} (${JSON.stringify(a)} vs ${JSON.stringify(b)})`); return }
  if (Array.isArray(a)) {
    if (a.length !== b.length) out.push(`${path}: length ${a.length} vs ${b.length}`)
    for (let i = 0; i < Math.min(a.length, b.length); i++) diffDeep(a[i], b[i], `${path}[${i}]`, out)
    return
  }
  if (a && typeof a === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const k of keys) diffDeep(a[k], b[k], `${path}.${k}`, out)
    return
  }
  if (a !== b) out.push(`${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
}

// ============================================================
// #7 辅助分析页
// ============================================================
describe('REVIEW-D #7 · 辅助分析页一次取数', () => {
  let db: TestDatabase
  let stats: SqlStats

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    await seed(db)
    stats = instrument(db)
  })

  afterEach(async () => { await db.close() })

  it(`3000 笔数据：SQL 从 43 条降到个位数，产物与旧实现逐项一致`, async () => {
    const now = new Date()
    const y = now.getFullYear()
    const m = now.getMonth() + 1
    const buildAuxiliaryData = evalArrow(readSfc('reports/auxiliary.vue'), 'buildAuxiliaryData')

    // ---- 旧实现 ----
    resetStats(stats)
    const legacy = await legacyAuxiliaryData(db, y, m)
    const before = { sql: stats.sql, rows: stats.rows, ms: Math.round(stats.ms * 10) / 10 }

    // ---- 新实现 ----
    resetStats(stats)
    const fresh = await buildAuxiliaryData(db, y, m)
    const after = { sql: stats.sql, rows: stats.rows, ms: Math.round(stats.ms * 10) / 10 }

    // 快照持久化（改造前 / 改造后）
    const dir = `${REPO}/tmp-wk2`
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${dir}/aux-before.json`, JSON.stringify({ metrics: before, data: legacy }, null, 2))
    writeFileSync(`${dir}/aux-after.json`, JSON.stringify({ metrics: after, data: fresh }, null, 2))

    // 1) 数字必须逐项一致
    const diffs: string[] = []
    diffDeep(legacy, fresh, 'aux', diffs)
    if (diffs.length > 0) console.log('[WK2 #7] DIFF', diffs.slice(0, 20))
    expect(fresh).toEqual(legacy)

    // 2) SQL 条数显著下降
    expect(before.sql, '旧实现至少几十条').toBeGreaterThanOrEqual(30)
    expect(after.sql, '新实现应该是 4 条左右').toBeLessThanOrEqual(6)
    expect(after.sql).toBeLessThan(before.sql / 4)

    // 3) 返回行数/耗时也下降（耗时是环境相关的，只做宽松断言）
    expect(after.rows).toBeLessThan(before.rows)
    expect(after.ms).toBeLessThanOrEqual(before.ms)

    // 明细打印，方便写汇报
    // eslint-disable-next-line no-console
    console.log(
      `[WK2 #7] legacy: ${before.sql} SQL / ${before.rows} rows / ${before.ms}ms | ` +
      `now: ${after.sql} SQL / ${after.rows} rows / ${after.ms}ms`
    )
  })

  it('净资产/收入/支出都真的是"算出来的"，不是全 0 空壳', async () => {
    const now = new Date()
    const buildAuxiliaryData = evalArrow(readSfc('reports/auxiliary.vue'), 'buildAuxiliaryData')
    const data = await buildAuxiliaryData(db, now.getFullYear(), now.getMonth() + 1)

    expect(data.netAssetTrend.length).toBe(6)
    expect(data.yoyData.length).toBe(6)
    expect(data.netAssetTrend.some((t: any) => t.amount !== 0)).toBe(true)
    expect(data.yoyData.some((d: any) => d.income !== 0 || d.expense !== 0)).toBe(true)
    expect(data.accountDist.length).toBeGreaterThan(0)
    // 图表高度在 0..100 之间
    for (const t of data.netAssetTrend) {
      expect(t.barH).toBeGreaterThanOrEqual(0)
      expect(t.barH).toBeLessThanOrEqual(100)
    }
  })

  it('页面源码里不再有 12 次串行报表调用', () => {
    const text = readSfc('reports/auxiliary.vue')
    // 不再 import / 调用 ReportGenerator（注释里提到旧实现不算）
    expect(text).not.toContain("from '@/services/report-generator'")
    expect(text).not.toMatch(/await\s+gen\.generate/)
    expect(text).toContain('Promise.all')
    // 一条 GROUP BY 把 6 个月一次取回
    expect(text).toMatch(/GROUP BY ym, je\.subject_id/)
  })
})

// ============================================================
// #11 首页 onShow 失效缓存
// ============================================================
let sharedDb: TestDatabase | null = null

vi.mock('@/database/factory', () => ({
  getDatabase: async () => sharedDb,
  closeDatabase: async () => { /* noop */ },
}))

describe('REVIEW-D #11 · 首页 onShow 失效缓存', () => {
  let db: TestDatabase
  let stats: SqlStats
  let refreshDashboard: (...args: any[]) => Promise<any>
  let state: any
  let deps: any
  let accountId: number
  let expenseSubjectId: number
  let incomeSubjectId: number
  let txStore: any
  let accountStore: any
  let subjectStore: any

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    sharedDb = db
    setActivePinia(createPinia())

    const resolve = new SubjectResolver(db)
    await resolve.preload()
    accountId = await new AccountRepository(db).create({
      name: '招商银行', subjectCode: '10201002',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    expenseSubjectId = await resolve.id('50101')
    incomeSubjectId = await resolve.id('40101')

    // 真实 store（走真实 load/loadRecent/create/softDelete）
    const { useTransactionStore } = await import('@/stores/transactions')
    const { useAccountStore } = await import('@/stores/accounts')
    const { useSubjectStore } = await import('@/stores/subjects')
    txStore = useTransactionStore()
    accountStore = useAccountStore()
    subjectStore = useSubjectStore()

    stats = instrument(db)
    refreshDashboard = evalArrow(readSfc('index/index.vue'), 'refreshDashboard')
    state = { cache: null }
    const now = new Date()
    deps = {
      db, year: now.getFullYear(), month: now.getMonth() + 1,
      txStore, accountStore, subjectStore, BalanceCalculator,
    }
  })

  afterEach(async () => {
    sharedDb = null
    await db.close()
  })

  const sumBy = (balances: any[], type: string) =>
    Math.round(balances
      .filter((b: any) => b.subjectType === type)
      .reduce((s: number, b: any) => s + b.closingBalance, 0) * 100) / 100

  it('a) 连续两次 onShow：每次都只有第一轮跑重活（SQL 计数断言）', async () => {
    const spyRecent = vi.spyOn(txStore, 'loadRecent')
    const spyAcc = vi.spyOn(accountStore, 'load')
    const spySub = vi.spyOn(subjectStore, 'load')

    resetStats(stats)
    const first = await refreshDashboard(deps, state)
    const firstRound = { ...stats }
    expect(first.skipped).toBe(false)
    expect(firstRound.sql, '第一轮应跑完整取数').toBeGreaterThanOrEqual(8)
    expect(spyRecent).toHaveBeenCalledTimes(1)
    expect(spyAcc).toHaveBeenCalledTimes(1)
    expect(spySub).toHaveBeenCalledTimes(1)

    resetStats(stats)
    const second = await refreshDashboard(deps, state)
    const secondRound = { ...stats }

    expect(second.skipped, '数据没变，第二次必须跳过').toBe(true)
    // 只剩 1 条指纹查询
    expect(secondRound.sql, `第二次只应有 1 条指纹 SQL，实际 ${secondRound.sql}`).toBe(1)
    expect(secondRound.rows).toBeLessThanOrEqual(1)
    // 重活一次都没再跑
    expect(spyRecent).toHaveBeenCalledTimes(1)
    expect(spyAcc).toHaveBeenCalledTimes(1)
    expect(spySub).toHaveBeenCalledTimes(1)

    // eslint-disable-next-line no-console
    console.log(`[WK2 #11] 第 1 次 onShow: ${firstRound.sql} SQL / ${firstRound.rows} rows；第 2 次: ${secondRound.sql} SQL`)
  })

  it('b) 记账后返回首页：数字必须更新（正确性红线）', async () => {
    const initial = await refreshDashboard(deps, state)
    expect(initial.skipped).toBe(false)
    const cached = await refreshDashboard(deps, state)
    expect(cached.skipped).toBe(true)

    // 真实记账路径：txStore.create → JournalEntryBuilder → loadRecent()
    const today = localDateString(new Date())
    await txStore.create({
      txType: 'expense',
      txDate: today,
      amount: 123.45,
      subjectId: expenseSubjectId,
      accountId,
    })

    const after = await refreshDashboard(deps, state)
    expect(after.skipped, '记账后必须重算，不能吃缓存').toBe(false)
    expect(sumBy(after.balances, 'expense')).toBe(123.45)
    expect(sumBy(initial.balances, 'expense')).toBe(0)
  })

  it('c) 删除后更新；恢复后同样更新', async () => {
    const today = localDateString(new Date())
    const created = await txStore.create({
      txType: 'income',
      txDate: today,
      amount: 500,
      subjectId: incomeSubjectId,
      accountId,
    })

    const withIncome = await refreshDashboard(deps, state)
    expect(sumBy(withIncome.balances, 'income')).toBe(500)

    // 删除（真实路径：txStore.softDelete → repo.softDelete + loadRecent）
    await txStore.softDelete(created.transactionId ?? created.transaction?.id ?? created)
    const afterDelete = await refreshDashboard(deps, state)
    expect(afterDelete.skipped, '删除后必须重算').toBe(false)
    expect(sumBy(afterDelete.balances, 'income')).toBe(0)

    // 恢复（回收站页走 repo.restore + 重新 loadRecent；soft delete 不改条数，靠 store ref 失效）
    const id = created.transactionId ?? created.transaction?.id ?? created
    const repo = new TransactionRepository(db)
    await repo.restore(Number(id))
    await txStore.loadRecent()
    const afterRestore = await refreshDashboard(deps, state)
    expect(afterRestore.skipped, '恢复后必须重算').toBe(false)
    expect(sumBy(afterRestore.balances, 'income')).toBe(500)
  })

  it('跨月/期间变化也会失效（不是固定 TTL，而是 key 里带期间）', async () => {
    await refreshDashboard(deps, state)
    const sameMonth = await refreshDashboard({ ...deps }, state)
    expect(sameMonth.skipped).toBe(true)

    // 换一个月份再打开首页（例如跨月后第一次进入）
    const other = { ...deps, month: deps.month === 1 ? 2 : 1 }
    const newPeriod = await refreshDashboard(other, state)
    expect(newPeriod.skipped, '期间变了必须重算').toBe(false)
  })

  it('页面源码：仍是"先 await loadRecent 再遍历"，且新增了缓存判定', () => {
    const text = readSfc('index/index.vue')
    expect(text).toMatch(/await\s+txStore\.loadRecent\(\)/)
    expect(text.indexOf('await txStore.loadRecent()'))
      .toBeLessThan(text.indexOf('for (const tx of txStore.recentTxns)'))
    expect(text).toContain('refreshDashboard')
    expect(text).toContain('skipped')
    // 不允许出现基于时间的 TTL 缓存
    expect(text).not.toMatch(/Date\.now\(\) - .*lastLoad/i)
    expect(text).not.toMatch(/setTimeout\([^)]*refresh/i)
  })
})
