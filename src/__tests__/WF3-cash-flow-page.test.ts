/**
 * WP-F3 · 现金流量表页面跟新口径（WP-D 改了返回结构）
 *
 * 后端新增 `unclassifiedNet = closingCash − openingCash − netIncrease`，`closingCash` 改为真实余额，
 * `transfer` 按对方腿归类（现金 → 负债 = financing，行名「转账（招行信用卡）」）。
 * 页面必须：
 *   1. 在「现金净增加额」下面单独显示 `unclassifiedNet`（仅非 0 时），并有浅色说明；
 *   2. 三块（经营/投资/筹资）按返回数组渲染，能显示「转账（…）」这种行；
 *   3. 期末余额直接用后端 `closingCash`，不自己算 `期初 + 净增加额`。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TestDatabase } from './setup'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { ReportGenerator } from '@/services/report-generator'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const page = () => readFileSync(`${SRC}/pages/reports/cash-flow.vue`, 'utf8')

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

describe('现金流量表页面 · 未分类现金变动', () => {
  it('渲染 unclassifiedNet，且仅当 !== 0 时显示', () => {
    const text = page()
    expect(text).toContain('unclassifiedNet')
    expect(text).toMatch(/v-if="unclassifiedNet !== 0"/)
    expect(text).toContain('未分类现金变动')
  })

  it('带浅色说明（未归入经营/投资/筹资的现金变动）', () => {
    const text = page()
    expect(text).toContain('未归入经营/投资/筹资的现金变动')
    expect(text).toContain('cf-hint')
    // 说明文字用浅色
    const css = text.slice(text.indexOf('<style'))
    expect(css).toMatch(/\.cf-hint\s*\{[^}]*color:\s*#9E9790/)
  })

  it('未分类行排在「现金净增加额」之后、「期初现金余额」之前', () => {
    const text = page()
    const idxNet = text.indexOf('现金净增加额')
    const idxUnclassified = text.indexOf('未分类现金变动')
    const idxOpening = text.indexOf('期初现金余额')
    expect(idxNet).toBeGreaterThan(-1)
    expect(idxUnclassified).toBeGreaterThan(idxNet)
    expect(idxOpening).toBeGreaterThan(idxUnclassified)
  })

  it('正负号与配色分开处理（+绿 / −红）', () => {
    const text = page()
    expect(text).toMatch(/unclassifiedNet > 0 \? 'green' : 'red'/)
    expect(text).toMatch(/unclassifiedNet > 0 \? '\+' : '-'/)
    expect(text).toMatch(/Math\.abs\(unclassifiedNet\)/)
  })
})

describe('现金流量表页面 · 三块与期末余额口径', () => {
  it('经营/投资/筹资三块都按返回数组渲染 inflow/outflow 与净额', () => {
    const text = page()
    for (const key of [
      'operatingInflows', 'operatingOutflows', 'operatingNet',
      'investingInflows', 'investingOutflows', 'investingNet',
      'financingInflows', 'financingOutflows', 'financingNet',
    ]) {
      expect(text, `缺少 ${key} 的绑定`).toContain(`data?.${key}`)
    }
    // 行名直接用后端给的 name（这样「转账（招行信用卡）」才能显示出来）
    expect(text).toMatch(/v-for="item in data\?\.financingInflows/)
    expect(text).toMatch(/\{\{\s*item\.name\s*\}\}/)
  })

  it('期末余额直接用后端 closingCash，不自己算 期初 + 净增加额', () => {
    const text = page()
    expect(text).toContain('data?.closingCash')
    expect(text, '不要在前端重算期末余额').not.toMatch(/openingCash\s*\+/)
    expect(text).not.toMatch(/netIncrease\s*\+\s*.*openingCash/)
    expect(text).not.toMatch(/closingCash\s*=\s*/)
  })

  it('unclassifiedNet 做了数值兜底（旧数据缺字段时为 0，不会渲染成 NaN）', () => {
    const text = page()
    expect(text).toMatch(/Number\(data\.value\?\.unclassifiedNet \?\? 0\)/)
    expect(text).toMatch(/Number\.isFinite/)
  })
})

describe('现金流量表 · 新口径的真实数字（ReportGenerator 集成）', () => {
  let db: TestDatabase
  let resolve: SubjectResolver
  let cashId: number
  let cardId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    cashId = await repo.create({
      name: '招商银行', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    cardId = await repo.create({
      name: '招行信用卡', subjectCode: '20100999',
      accountType: 'credit_card', subjectId: await resolve.id('20100'),
    })
  })

  afterEach(async () => { await db.close() })

  /**
   * 2 月底期初 10000 —— 与 `SetupService` 完全同口径：
   * 每个账户一条单边交易（transfer/期初余额），再加一条 30100 的期初净资产对冲交易。
   */
  async function seedOpening() {
    const open = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES ('transfer', '2026-02-28', 10000, ?, ?, '期初余额')`,
      [await resolve.id('10201'), cashId]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'debit', 10000, '2026-02-28')`,
      [open, cashId, await resolve.id('10201')]
    )

    const equityTx = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
       VALUES ('transfer', '2026-02-28', 10000, ?, '期初净资产（自动计算）')`,
      [await resolve.id('30100')]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, 'credit', 10000, '2026-02-28')`,
      [equityTx, await resolve.id('30100')]
    )
  }

  it('转账到负债账户：financing 里出现「转账（招行信用卡）」，期末用真实余额', async () => {
    await seedOpening()

    const tr = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, to_account_id, note)
       VALUES ('transfer', '2026-03-10', 400, ?, ?, ?, '还款')`,
      [await resolve.id('20100'), cashId, cardId]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'debit', 400, '2026-03-10')`,
      [tr, cardId, await resolve.id('20100')]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'credit', 400, '2026-03-10')`,
      [tr, cashId, await resolve.id('10201')]
    )

    const cf = await new ReportGenerator(db).generateCashFlow(2026, 3)

    // 页面会渲染的行
    expect(cf.financingOutflows).toEqual([{ name: '转账（招行信用卡）', amount: 400 }])
    expect(cf.financingNet).toBe(-400)
    expect(cf.netIncrease).toBe(-400)
    expect(cf.openingCash).toBe(10000)
    expect(cf.closingCash, '期末是真实现金余额').toBe(9600)
    expect(cf.unclassifiedNet).toBe(0)

    // 三个数字互相自洽（页面把它们直接展示出来）
    expect(cf.closingCash).toBe(round2(cf.openingCash + cf.netIncrease + cf.unclassifiedNet))
  })

  it('期初建账当月：unclassifiedNet 非 0（页面才会显示那一行），且恒等式成立', async () => {
    await seedOpening()

    const cf = await new ReportGenerator(db).generateCashFlow(2026, 2)

    expect(cf.netIncrease).toBe(0)
    expect(cf.openingCash).toBe(0)
    expect(cf.closingCash, '期末沿用真实余额，不再被推算成 0').toBe(10000)
    expect(cf.unclassifiedNet, '期初建账属于未分类现金变动').toBe(10000)
    expect(cf.closingCash).toBe(round2(cf.openingCash + cf.netIncrease + cf.unclassifiedNet))

    // 下个月起归零 → 页面不再显示该行
    const next = await new ReportGenerator(db).generateCashFlow(2026, 3)
    expect(next.unclassifiedNet).toBe(0)
    expect(next.openingCash).toBe(10000)
    expect(next.closingCash).toBe(10000)
  })
})
