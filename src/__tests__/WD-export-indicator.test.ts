import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { IndicatorService } from '@/services/indicator.service'
import { ReportGenerator } from '@/services/report-generator'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import {
  ExcelExportService,
  incomeStatementRows,
  balanceSheetRows,
} from '@/services/excel-export.service'

interface EntrySpec {
  direction: 'debit' | 'credit'
  subjectId: number
  amount: number
  accountId?: number | null
}

describe('WP-D 复审 P2 — 指标口径 & Excel 行结构', () => {
  let db: TestDatabase
  let resolve: SubjectResolver
  let repo: AccountRepository
  let checkingId: number
  let fixedAssetAccountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    resolve = new SubjectResolver(db)
    await resolve.preload()
    repo = new AccountRepository(db)
    checkingId = await repo.create({
      name: '招行', subjectCode: '10201901',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    fixedAssetAccountId = await repo.create({
      name: 'MacBook', subjectCode: '13103901',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => await db.close())

  async function addTx(
    txType: string, date: string, amount: number, subjectId: number,
    entries: EntrySpec[], accountId: number | null = null
  ): Promise<number> {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
       VALUES (?, ?, ?, ?, ?)`,
      [txType, date, amount, subjectId, accountId]
    )
    for (const e of entries) {
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [txId, e.accountId ?? null, e.subjectId, e.direction, e.amount, date]
      )
    }
    return txId
  }

  async function income(date: string, amount: number, subjectCode = '40101'): Promise<void> {
    const sub = await resolve.id(subjectCode)
    const bank = await resolve.id('10201')
    await addTx('income', date, amount, sub, [
      { direction: 'debit', subjectId: bank, amount, accountId: checkingId },
      { direction: 'credit', subjectId: sub, amount },
    ], checkingId)
  }

  async function expense(date: string, amount: number, subjectCode = '50201'): Promise<void> {
    const sub = await resolve.id(subjectCode)
    const bank = await resolve.id('10201')
    await addTx('expense', date, amount, sub, [
      { direction: 'debit', subjectId: sub, amount },
      { direction: 'credit', subjectId: bank, amount, accountId: checkingId },
    ], checkingId)
  }

  // --- P2-1: 指标用期间发生额，不再被跨月累计污染 -------------------------
  describe('P2-1 IndicatorService 期间口径', () => {
    it('6 月 TOTAL_INCOME 只含 6 月（5 月 10000 / 6 月 500 → 500）', async () => {
      await income('2026-05-10', 10000)
      await income('2026-06-12', 500)

      const svc = new IndicatorService(db)
      const totalIncomeId = await svc.create({ name: '总收入-期间', formula: 'TOTAL_INCOME' })
      expect(totalIncomeId).toBeGreaterThan(0)

      const may = await svc.evaluate(2026, 5)
      const june = await svc.evaluate(2026, 6)

      expect(may.find(r => r.indicator.name === '总收入-期间')!.value).toBe(10000)
      // 关键断言：不是 10500
      expect(june.find(r => r.indicator.name === '总收入-期间')!.value).toBe(500)
    })

    it('支出 SUM(code) 也是期间口径，存量 SUM(code) 仍是期末余额', async () => {
      await income('2026-05-10', 10000)
      await expense('2026-05-20', 800, '50101')   // 5 月房租 800
      await income('2026-06-12', 500)
      await expense('2026-06-20', 300, '50201')   // 6 月餐饮 300

      const svc = new IndicatorService(db)
      await svc.create({ name: '房租-期间', formula: 'SUM(501)' })
      await svc.create({ name: '支出-期间', formula: 'SUM(5) ' })
      await svc.create({ name: '银行存款-期末', formula: 'SUM(102)' })

      const june = await svc.evaluate(2026, 6)
      // 5 月的 800 不该出现在 6 月的费用类指标里
      expect(june.find(r => r.indicator.name === '房租-期间')!.value).toBe(0)
      // 6 月费用合计 = 300（不是 1100）
      expect(june.find(r => r.indicator.name === '支出-期间')!.value).toBe(300)
      // 存量类仍用期末余额：10000 + 500 − 800 − 300 = 9400
      expect(june.find(r => r.indicator.name === '银行存款-期末')!.value).toBe(9400)
    })

    it('软删除仍然生效（审查员确认过的行为不能回退）', async () => {
      await expense('2026-06-20', 300, '50101')
      const svc = new IndicatorService(db)
      await svc.create({ name: '软删-房租', formula: 'SUM(501)' })

      expect((await svc.evaluate(2026, 6)).find(r => r.indicator.name === '软删-房租')!.value).toBe(300)
      await db.execute('UPDATE transactions SET is_deleted = 1')
      expect((await svc.evaluate(2026, 6)).find(r => r.indicator.name === '软删-房租')!.value).toBe(0)
    })
  })

  // --- P2-2: Excel 导出行相加 === 合计 -----------------------------------
  /** 取某个段落（起止标签之间）金额列求和 */
  function sectionSum(rows: any[][], startLabel: string, endLabel: string): number {
    const start = rows.findIndex(r => r[0] === startLabel)
    const end = rows.findIndex(r => r[0] === endLabel)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    let sum = 0
    for (let i = start + 1; i < end; i++) {
      const v = rows[i][1]
      if (typeof v === 'number') sum += v
    }
    return Math.round(sum * 100) / 100
  }

  describe('P2-2 导出行结构', () => {
    it('利润表：L1 表头不进金额列，明细列相加 === 合计', async () => {
      await income('2026-05-10', 1000, '40101')
      await income('2026-05-11', 200, '40301')
      await expense('2026-05-20', 300, '50101')
      await expense('2026-05-21', 150, '50201')

      const gen = new ReportGenerator(db)
      const stmt = await gen.generateIncomeStatement(2026, 5)
      const rows = incomeStatementRows(stmt)

      // 旧 bug：L1 表头（50100=300）与 L2 明细（50101=300）都带金额 → 相加 600 ≠ 合计 300
      expect(sectionSum(rows, '支出项目', '支出合计')).toBe(stmt.totalExpense)
      expect(sectionSum(rows, '收入项目', '收入合计')).toBe(stmt.totalIncome)
      expect(stmt.totalExpense).toBe(450)
      expect(stmt.totalIncome).toBe(1200)

      // 表头行只剩标题，金额列留空
      const headerRow = rows.find(r => r[0] === '固定居住支出')
      expect(headerRow).toBeDefined()
      expect(headerRow![1]).toBe('')
      // 明细行带金额
      const detailRow = rows.find(r => r[0] === '房租')
      expect(detailRow![1]).toBe(300)
      // 合计行本身不出现在段落求和里
      expect(rows.some(r => r[0] === '支出合计' && r[1] === 450)).toBe(true)
    })

    it('资产负债表：L2 明细（原值/累计折旧）不进金额列，L1 相加 === 合计', async () => {
      const bank = await resolve.id('10201')
      const equity = await resolve.id('30100')
      const fixed = await resolve.id('13103')
      const dep = await resolve.id('15103')
      const depExpense = await resolve.id('50701')

      await addTx('income', '2026-04-01', 50000, equity, [
        { direction: 'debit', subjectId: bank, amount: 50000, accountId: checkingId },
        { direction: 'credit', subjectId: equity, amount: 50000 },
      ], checkingId)
      await addTx('asset_purchase', '2026-05-02', 12000, fixed, [
        { direction: 'debit', subjectId: fixed, amount: 12000, accountId: fixedAssetAccountId },
        { direction: 'credit', subjectId: bank, amount: 12000, accountId: checkingId },
      ], fixedAssetAccountId)
      await addTx('expense', '2026-05-31', 2000, depExpense, [
        { direction: 'debit', subjectId: depExpense, amount: 2000 },
        { direction: 'credit', subjectId: dep, amount: 2000 },
      ])

      const gen = new ReportGenerator(db)
      const bs = await gen.generateBalanceSheet(2026, 5)
      const rows = balanceSheetRows(bs)

      expect(sectionSum(rows, '资产', '资产合计')).toBe(bs.totalAssets)
      expect(sectionSum(rows, '负债', '负债合计')).toBe(bs.totalLiabilities)
      expect(sectionSum(rows, '净资产', '净资产合计')).toBe(bs.totalEquity)
      expect(bs.totalAssets).toBe(48000)
      expect(bs.isBalanced).toBe(true)

      // 原值明细 / 累计折旧明细只出现在"明细"列
      const originalRow = rows.find(r => r[0] === '电子设备')!
      expect(originalRow[1]).toBe('')
      expect(originalRow[2]).toBe(12000)
      const depRow = rows.find(r => r[0] === '设备累计折旧')!
      expect(depRow[1]).toBe('')
      expect(depRow[2]).toBe(-2000)
      // 净值行 L1：进金额列
      const netRow = rows.find(r => r[0] === '固定资产（净值）')!
      expect(netRow[1]).toBe(10000)
    })

    it('exportIncomeStatement / exportBalanceSheet 真的用上了新行结构', async () => {
      await expense('2026-05-20', 300, '50101')
      const svc = new ExcelExportService(db)

      const incBuf = await svc.exportIncomeStatement(2026, 5)
      const incXml = new TextDecoder().decode(incBuf)
      expect(incXml).toContain('利润表')
      expect(incXml).toContain('支出合计')
      expect(incXml).toContain('房租')

      const bsBuf = await svc.exportBalanceSheet(2026, 5)
      const bsXml = new TextDecoder().decode(bsBuf)
      expect(bsXml).toContain('资产负债表')
      expect(bsXml).toContain('资产合计')
      expect(bsXml).toContain('固定资产（净值）')
    })
  })
})
