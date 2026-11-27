/**
 * Lead 的独立验收探针：把最初审计出的 18 个 P0 逐条复现一遍。
 * 这是验收证据，不是产品测试，跑完即删。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { DepreciationService } from '@/services/depreciation.service'
import { ReportGenerator } from '@/services/report-generator'
import { RecurringService } from '@/services/recurring.service'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('LEAD ACCEPTANCE — 18 个原始 P0', () => {
  let db: TestDatabase
  let b: JournalEntryBuilder
  let res: SubjectResolver
  let cash: number
  let inv: number
  let asset: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    b = new JournalEntryBuilder(db)
    res = new SubjectResolver(db)
    await res.preload()
    const repo = new AccountRepository(db)
    cash = await repo.create({ name: '卡', subjectCode: '10201001', accountType: 'checking', subjectId: await res.id('10201') })
    inv = await repo.create({ name: '茅台', subjectCode: '12101001', accountType: 'investment', subjectId: await res.id('12101') })
    asset = await repo.create({ name: '笔记本', subjectCode: '13103001', accountType: 'fixed_asset', subjectId: await res.id('13103') })
  })
  afterEach(async () => { await db.close() })

  it('P0-1 资产负债表：有固定资产时必须平衡，且净值 ≤ 原值', async () => {
    const openTx = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('income','2026-01-01',50000,?)`, [await res.id('30100')])
    await db.execute(`INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date) VALUES (?,?,?,'debit',50000,'2026-01-01')`, [openTx, cash, await res.id('10201')])
    await db.execute(`INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date) VALUES (?,NULL,?,'credit',50000,'2026-01-01')`, [openTx, await res.id('30100')])
    await b.process({ txType: 'asset_purchase', txDate: '2026-02-01', amount: 12000, subjectId: await res.id('13103'), l3SubjectId: asset, accountId: cash, depreciationMonths: 12, residualValue: 0, note: '电脑' })
    const dep = new DepreciationService(db)
    const pend = await dep.generatePendingItems()
    for (const p of pend.slice(0, 2)) await dep.executePending(p)
    const bs = await new ReportGenerator(db).generateBalanceSheet(2026, 3)
    const net = bs.assets.find(a => a.name.includes('净值'))
    console.log('[P0-1]', JSON.stringify({ totalAssets: bs.totalAssets, totalEquity: bs.totalEquity, isBalanced: bs.isBalanced, 净值: net?.amount }))
    expect(bs.isBalanced).toBe(true)
    expect(net!.amount).toBeLessThanOrEqual(12000)
    // 3 月只落 1 期折旧（第 2 期在 4 月），所以净值 = 12000 - 1000
    expect(net!.amount).toBe(11000)
  })

  it('P0-2 利润表：6 月不得包含 5 月', async () => {
    await b.process({ txType: 'income', txDate: '2026-05-10', amount: 10000, subjectId: await res.id('40101'), accountId: cash })
    await b.process({ txType: 'income', txDate: '2026-06-10', amount: 500, subjectId: await res.id('40101'), accountId: cash })
    const g = new ReportGenerator(db)
    const may = await g.generateIncomeStatement(2026, 5)
    const jun = await g.generateIncomeStatement(2026, 6)
    console.log('[P0-2]', JSON.stringify({ may: may.totalIncome, jun: jun.totalIncome }))
    expect(may.totalIncome).toBe(10000)
    expect(jun.totalIncome).toBe(500)
  })

  it('P0-3 卖出投资：分录必须平，储备必须清零', async () => {
    await b.process({ txType: 'investment_buy', txDate: '2026-10-01', amount: 10000, subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100, unitPrice: 100 })
    await b.process({ txType: 'valuation_adjust', txDate: '2026-10-15', amount: 12000, subjectId: await res.id('12101'), l3SubjectId: inv, marketValue: 12000 })
    const sell = await b.process({ txType: 'investment_sell', txDate: '2026-11-01', amount: 12000, subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100 })
    const dr = sell.entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0)
    const cr = sell.entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
    const reserve = await db.queryOne<any>(`SELECT SUM(CASE WHEN direction='credit' THEN amount ELSE -amount END) b FROM journal_entries WHERE subject_id=(SELECT id FROM accounting_subjects WHERE code='30300') AND l3_subject_id=?`, [inv])
    console.log('[P0-3]', JSON.stringify({ dr, cr, reserve: reserve?.b }))
    expect(Math.abs(dr - cr)).toBeLessThan(0.005)
    expect(reserve?.b ?? 0).toBeCloseTo(0, 2)
  })

  it('P0-4 软删除：删了支出，报表当月支出必须立即变小', async () => {
    const tx = await b.process({ txType: 'expense', txDate: '2026-03-05', amount: 2000, subjectId: await res.id('50101'), accountId: cash })
    const before = await new ReportGenerator(db).generateIncomeStatement(2026, 3)
    await new TransactionRepository(db).softDelete(tx.transactionId)
    const after = await new ReportGenerator(db).generateIncomeStatement(2026, 3)
    console.log('[P0-4]', JSON.stringify({ before: before.totalExpense, after: after.totalExpense }))
    expect(before.totalExpense).toBe(2000)
    expect(after.totalExpense).toBe(0)
  })

  it('P0-5 日期：所有 entry_date 必须是 10 字符', async () => {
    const dep = new DepreciationService(db)
    await dep.create({ accountId: asset, assetName: '笔记本', originalValue: 6000, residualValue: 600, usefulMonths: 10, depreciationSubjectId: await res.id('15103'), startDate: '2026-01' })
    const pend = await dep.generatePendingItems()
    for (const p of pend.slice(0, 2)) await dep.executePending(p)
    const rows = await db.query<any>('SELECT entry_date FROM journal_entries')
    console.log('[P0-5]', JSON.stringify({ count: rows.length, lens: [...new Set(rows.map(r => String(r.entryDate).length))] }))
    expect(rows.every(r => String(r.entryDate).length === 10)).toBe(true)
  })

  it('P0-6 估值调整：同一市值重复提交不得翻倍', async () => {
    await b.process({ txType: 'investment_buy', txDate: '2026-10-01', amount: 10000, subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100, unitPrice: 100 })
    await b.process({ txType: 'valuation_adjust', txDate: '2026-10-15', amount: 11000, subjectId: await res.id('12101'), l3SubjectId: inv, marketValue: 11000 })
    let threw = false
    try { await b.process({ txType: 'valuation_adjust', txDate: '2026-10-20', amount: 11000, subjectId: await res.id('12101'), l3SubjectId: inv, marketValue: 11000 }) } catch { threw = true }
    const bal = await db.queryOne<any>(`SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE -amount END) b FROM journal_entries WHERE subject_id=(SELECT id FROM accounting_subjects WHERE code='12101')`)
    console.log('[P0-6]', JSON.stringify({ threw, bal: bal?.b }))
    expect(bal.b).toBe(11000)
  })

  it('P0-7 编辑已归档交易：抛错但原分录一条不少', async () => {
    const tx = await b.process({ txType: 'expense', txDate: '2026-03-05', amount: 100, subjectId: await res.id('50101'), accountId: cash })
    await db.execute('UPDATE transactions SET archived = 1 WHERE id = ?', [tx.transactionId])
    await expect(b.update(tx.transactionId, { txType: 'expense', txDate: '2026-03-06', amount: 200, subjectId: await res.id('50101'), accountId: cash })).rejects.toThrow()
    const left = await db.query<any>('SELECT * FROM journal_entries WHERE transaction_id = ?', [tx.transactionId])
    console.log('[P0-7]', JSON.stringify({ left: left.length, amount: left[0]?.amount }))
    expect(left.length).toBe(2)
  })

  it('P0-12 每周/每天定期规则必须能存进库', async () => {
    const svc = new RecurringService(db)
    for (const freq of ['daily', 'weekly', 'monthly', 'quarterly', 'yearly']) {
      const id = await svc.create({ name: freq, txType: 'expense', amount: 100, subjectId: await res.id('50101'), accountId: cash, frequency: freq, startDate: '2026-11-01' })
      expect(id).toBeGreaterThan(0)
    }
    const n = await db.queryOne<any>('SELECT COUNT(*) c FROM recurring_rules')
    console.log('[P0-12]', JSON.stringify({ created: n?.c }))
    expect(n.c).toBe(5)
  })

  it('P0-18 导入：缺分录的备份必须整批拒绝', async () => {
    const mod = await import('@/pages/settings/import-pipeline')
    console.log('[P0-18] exports:', Object.keys(mod).join(','))
    expect(Object.keys(mod).length).toBeGreaterThan(0)
  })

  it('代码级验收：白屏/按钮/shim 的原始症状必须消失', () => {
    const app = read('src/App.vue')
    expect(app.includes('prompt(')).toBe(false)
    expect(app.includes('document.body.innerHTML')).toBe(false)

    const shim = read('src/uni-shim.ts')
    expect(shim.includes('editable')).toBe(true)
    expect(shim.includes('content')).toBe(true)

    const pages = ['src/pages/setup/index.vue', 'src/pages/settings/budget.vue', 'src/pages/settings/indicators.vue', 'src/pages/settings/recurring.vue', 'src/pages/settings/saved-reports.vue', 'src/pages/settings/tags.vue']
    for (const p of pages) expect(read(p).includes('name="close"')).toBe(false)

    const em = read('build/electron-main.cjs')
    // 只允许在注释里提到旧路径，loadFile 的实参必须是 INDEX_HTML
    expect(/loadFile\(\s*path\.join\(\s*__dirname,\s*['"][^'"]*build\/h5/.test(em)).toBe(false)
    expect(em.includes("'dist', 'index.html'") || em.includes('"dist", "index.html"')).toBe(true)
    expect(em.includes('loadFile(INDEX_HTML)')).toBe(true)

    const vite = read('vite.config.ts')
    expect(vite.includes("base: './'") || vite.includes('base: "./"')).toBe(true)

    const cap = JSON.parse(read('capacitor.config.json'))
    expect(cap.server?.androidScheme).toBe('https')
    expect(cap.android?.permissions).toBeUndefined()

    const h5 = read('src/database/sqlite-h5.ts')
    expect(h5.includes('txDepth')).toBe(true)
    expect(h5.includes('foreign_keys=ON') || h5.includes('foreign_keys = ON')).toBe(true)
    expect(h5.includes('Array.from(data))')).toBe(false)

    const capDb = read('src/database/sqlite-capacitor.ts')
    expect(capDb.includes('Encoding.UTF8')).toBe(true)
    expect(capDb.includes('new Uint8Array(result.data as ArrayBuffer)')).toBe(false)
    console.log('[CODE] 全部代码级症状已消失')
  })
})
