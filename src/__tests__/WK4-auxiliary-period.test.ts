/**
 * R6 · 辅助报表读 `?period=YYYY-MM`（8 张报表里唯一漏掉的那个）
 *
 * 覆盖：
 *  ① 期间归一化 / 非法与缺省兜底（`normalizePeriod` / `resolvePeriod`，从 SFC 里原样抠出来跑）；
 *  ② 6 个月窗口以传入月份为**终点**（`?period=2026-03` → 2025-10 … 2026-03）；
 *  ③ 切月份后数字真的跟着变，且与 `buildAuxiliaryData(db, y, m)` 直调结果逐字段相等；
 *  ④ 源码层：onLoad 读 opt.period、月份选择器回写 URL（router.replace）、把解析结果传进取数函数。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TestDatabase } from './setup'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { localDateString } from '@/utils/format'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const page = () => readFileSync(`${SRC}/pages/reports/auxiliary.vue`, 'utf8')

// ────────────────────────────────────────────────────────────
// 从 SFC 里抠出「纯 JS 箭头函数」（支持 async 与同步两种）
// ────────────────────────────────────────────────────────────
function sliceArrow(text: string, name: string): string {
  const decl = text.indexOf(`const ${name}`)
  expect(decl, `找不到 const ${name}`).toBeGreaterThan(-1)

  // 先定位「赋值」的起点：`= async (` 或 `= (`
  // 注意不能直接找 `=> {`：类型标注 `(raw: any) => { period: string … }` 里也有 `=> {`。
  const asyncStart = text.indexOf('= async (', decl)
  const syncStart = text.indexOf('= (', decl)
  const paramsStart =
    asyncStart !== -1 && (syncStart === -1 || asyncStart < syncStart) ? asyncStart : syncStart
  expect(paramsStart, `${name} 找不到 "= (" / "= async ("`).toBeGreaterThan(-1)

  const arrowStart = text.indexOf('=> {', paramsStart)
  expect(arrowStart, `${name} 不是 "=> {" 形式的箭头`).toBeGreaterThan(-1)

  // 从 body 的 `{` 开始做花括号配平（跳过字符串/模板串）
  let depth = 0
  let quote = ''
  for (let i = arrowStart + 3; i < text.length; i++) {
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
      if (depth === 0) return text.slice(paramsStart + 2, i + 1)
    }
  }
  throw new Error(`${name} 花括号没配平`)
}

/** 求值一个抽出箭头；scope 里的键会作为形参注入（例如 resolvePeriod 依赖 normalizePeriod） */
function evalArrow(text: string, name: string, scope: Record<string, any> = {}): any {
  const params = Object.keys(scope)
  const values = params.map(k => scope[k])
  // eslint-disable-next-line no-new-func
  return new Function(...params, `return ${sliceArrow(text, name)}`)(...values)
}

/** 便捷：同时拿到 normalizePeriod 与注入了它的 resolvePeriod */
function evalPeriodHelpers(text: string) {
  const normalizePeriod = evalArrow(text, 'normalizePeriod')
  const resolvePeriod = evalArrow(text, 'resolvePeriod', { normalizePeriod })
  return { normalizePeriod, resolvePeriod }
}

const currentPeriod = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

const trendPeriods = (data: any) => data.netAssetTrend.map((t: any) => t.period)

// ────────────────────────────────────────────────────────────
// ① 期间归一化 / 兜底
// ────────────────────────────────────────────────────────────
describe('R6 · normalizePeriod / resolvePeriod', () => {
  it('常见写法都归一成 YYYY-MM', () => {
    const normalizePeriod = evalArrow(page(), 'normalizePeriod')
    expect(normalizePeriod('2026-03')).toBe('2026-03')
    expect(normalizePeriod('2026-3')).toBe('2026-03')
    expect(normalizePeriod('202603')).toBe('2026-03')
    expect(normalizePeriod('2026-03-15')).toBe('2026-03')
    expect(normalizePeriod(' 2026-12 ')).toBe('2026-12')
  })

  it('非法输入返回空串（不抛错、不瞎猜）', () => {
    const normalizePeriod = evalArrow(page(), 'normalizePeriod')
    for (const bad of ['2026-13', '2026-00', 'abc', '', '   ', '999-01', '2026']) {
      expect(normalizePeriod(bad), `应拒绝 ${JSON.stringify(bad)}`).toBe('')
    }
    expect(normalizePeriod(null)).toBe('')
    expect(normalizePeriod(undefined)).toBe('')
  })

  it('resolvePeriod：合法参数 → 精确的 y/m，窗口终点就是它', () => {
    const resolvePeriod = evalPeriodHelpers(page()).resolvePeriod
    expect(resolvePeriod('2026-03')).toEqual({ period: '2026-03', year: 2026, month: 3 })
    expect(resolvePeriod('2025-12')).toEqual({ period: '2025-12', year: 2025, month: 12 })
  })

  it('resolvePeriod：非法/缺省 → 当月（且不报错）', () => {
    const resolvePeriod = evalPeriodHelpers(page()).resolvePeriod
    const expected = currentPeriod()
    for (const bad of ['2026-13', 'abc', '', undefined, null]) {
      const r = resolvePeriod(bad)
      expect(r.period, `输入 ${JSON.stringify(bad)} 应落回当月`).toBe(expected)
      expect(r.year).toBe(Number(expected.slice(0, 4)))
      expect(r.month).toBe(Number(expected.slice(5, 7)))
    }
  })
})

// ────────────────────────────────────────────────────────────
// ② 6 个月窗口以传入月为终点
// ────────────────────────────────────────────────────────────
describe('R6 · 6 个月窗口的终点是选定月份', () => {
  let db: TestDatabase
  let build: (...args: any[]) => Promise<any>

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    build = evalArrow(page(), 'buildAuxiliaryData')
  })
  afterEach(async () => { await db.close() })

  it('?period=2026-03 → 2025-10 … 2026-03（末月是 2026-03，不是"今天"）', async () => {
    const data = await build(db, 2026, 3)
    expect(trendPeriods(data)).toEqual([
      '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03',
    ])
    // 利润表口径的 6 个月同窗口
    expect(data.yoyData.map((d: any) => d.period)).toEqual(trendPeriods(data))
  })

  it('跨年窗口正确（1 月往前数 6 个月要跨年）', async () => {
    const data = await build(db, 2026, 1)
    expect(trendPeriods(data)).toEqual([
      '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01',
    ])
  })

  it('resolvePeriod 与 buildAuxiliaryData 串起来，窗口终点 == 路由参数', async () => {
    const resolvePeriod = evalPeriodHelpers(page()).resolvePeriod
    const { period, year, month } = resolvePeriod('2026-03')
    const data = await build(db, year, month)
    expect(trendPeriods(data)[5]).toBe(period)
  })
})

// ────────────────────────────────────────────────────────────
// ③ 切月份后数字跟着变，且与直调一致
// ────────────────────────────────────────────────────────────
describe('R6 · 换个月份，数字跟着变（且与直调逐字段相等）', () => {
  let db: TestDatabase
  let build: (...args: any[]) => Promise<any>
  let resolvePeriod: (raw: any) => { period: string; year: number; month: number }

  /** 2026-03 与 2026-04 各记一笔收入 + 一笔支出 */
  async function seedTwoMonths() {
    const resolve = new SubjectResolver(db)
    await resolve.preload()
    const bankId = await new AccountRepository(db).create({
      name: '招商银行', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    const incomeSubject = await resolve.id('40101')
    const expenseSubject = await resolve.id('50101')

    const add = async (date: string, txType: string, amount: number, drSubject: number, crSubject: number) => {
      const txId = await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [txType, date, amount, drSubject, bankId, `${txType}-${date}`]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, 'debit', ?, ?)`,
        [txId, drSubject === await resolve.id('10201') ? bankId : null, drSubject, amount, date]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, 'credit', ?, ?)`,
        [txId, crSubject === await resolve.id('10201') ? bankId : null, crSubject, amount, date]
      )
      return txId
    }

    const bankSubject = await resolve.id('10201')
    // 2026-03：收入 1000 / 支出 300
    await add('2026-03-10', 'income', 1000, bankSubject, incomeSubject)
    await add('2026-03-20', 'expense', 300, expenseSubject, bankSubject)
    // 2026-04：收入 2000 / 支出 500
    await add('2026-04-10', 'income', 2000, bankSubject, incomeSubject)
    await add('2026-04-20', 'expense', 500, expenseSubject, bankSubject)
    return { bankId }
  }

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    await seedTwoMonths()
    build = evalArrow(page(), 'buildAuxiliaryData')
    resolvePeriod = evalPeriodHelpers(page()).resolvePeriod
  })
  afterEach(async () => { await db.close() })

  it('3 月与 4 月两个视图：窗口不同、数字不同', async () => {
    const mar = await build(db, 2026, 3)
    const apr = await build(db, 2026, 4)

    expect(trendPeriods(mar)).toEqual(['2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03'])
    expect(trendPeriods(apr)).toEqual(['2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04'])

    // 3 月视图不能看见 4 月的账
    const marLast = mar.yoyData[mar.yoyData.length - 1]
    expect(marLast.period).toBe('2026-03')
    expect(marLast.income).toBe(1000)
    expect(marLast.expense).toBe(300)

    const aprLast = apr.yoyData[apr.yoyData.length - 1]
    expect(aprLast.period).toBe('2026-04')
    expect(aprLast.income).toBe(2000)
    expect(aprLast.expense).toBe(500)

    // 净资产趋势末值也不同（3 月：700；4 月：700 + 1500 = 2200 的累计权益口径）
    expect(mar.netAssetTrend[5].amount).not.toBe(apr.netAssetTrend[5].amount)
  })

  it('「路由参数 → resolvePeriod → build」与「直接 build」逐字段相等', async () => {
    for (const period of ['2026-03', '2026-04']) {
      const r = resolvePeriod(period)
      const viaRoute = await build(db, r.year, r.month)
      const direct = await build(db, Number(period.slice(0, 4)), Number(period.slice(5, 7)))
      expect(viaRoute).toEqual(direct)
      expect(trendPeriods(viaRoute)[5]).toBe(period)
    }
  })

  it('非法参数落回当月：不抛错，且与"当月直调"结果一致', async () => {
    const r = resolvePeriod('2026-13')
    const data = await build(db, r.year, r.month)
    const now = new Date()
    const direct = await build(db, now.getFullYear(), now.getMonth() + 1)
    expect(data).toEqual(direct)
    expect(trendPeriods(data)[5]).toBe(currentPeriod())
  })
})

// ────────────────────────────────────────────────────────────
// ④ 源码层：读参数 / 回写 URL / 传参正确
// ────────────────────────────────────────────────────────────
describe('R6 · 页面源码接线', () => {
  it('onLoad 读 opt.period，并经 resolvePeriod 归一', () => {
    const text = page()
    expect(text).toMatch(/onLoad\(/)
    expect(text).toMatch(/opt \? opt\.period : ''|opt\?\.period/)
    expect(text).toMatch(/resolvePeriod\(/)
  })

  it('月份选择器切换后 router.replace 回写 ?period', () => {
    const text = page()
    expect(text).toMatch(/<picker[^>]*fields="month"/)
    expect(text).toMatch(/@change="onPeriodChange"/)
    expect(text).toMatch(/router\.replace\(/)
    expect(text).toMatch(/period: next/)
    // 必须用 replace（不新增历史）而不是 push
    expect(text).not.toMatch(/router\.push\(\s*\{\s*path: current\.path/)
  })

  it('取数用的是解析出来的 y/m，不是固定"今天"', () => {
    const text = page()
    expect(text).toMatch(/buildAuxiliaryData\(db,\s*target\.year,\s*target\.month\)/)
    // 页面里不应再有「new Date() 直接喂给 buildAuxiliaryData」的老写法
    expect(text).not.toMatch(/buildAuxiliaryData\(db,\s*now\.getFullYear\(\)/)
  })

  it('同一期间不重复取数（loadedPeriod 守卫）', () => {
    const text = page()
    expect(text).toContain('loadedPeriod')
    expect(text).toMatch(/loadedPeriod === target\.period/)
  })
})
