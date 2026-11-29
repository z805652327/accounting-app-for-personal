/**
 * WA2-P1 —— R3-F1：期初建账必须产出「一张平衡凭证」，且不能被普通交易路径改/删。
 *
 * 复现口径：`docs/RELEASE-REVIEW/R3-accounting.md` §2 F1
 *   修复前：`setup.service.postOpening` 每账户一条单腿 + 净资产一条单腿 → 4/4 凭证借贷不等；
 *          软删/改写任意一条 → 全库借贷差 5000、资产负债表永久不平。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { SetupService } from '@/services/setup.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { ReportGenerator } from '@/services/report-generator'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

describe('WA2-P1 期初建账：一张平衡凭证 + 系统凭证守卫', () => {
  let db: TestDatabase
  let svc: SetupService
  let resolve: SubjectResolver
  let repo: TransactionRepository

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new SetupService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    repo = new TransactionRepository(db)
  })

  afterEach(async () => { await db.close() })

  async function ledgerTotals() {
    const row = await db.queryOne<any>(
      `SELECT SUM(CASE WHEN direction='debit' THEN amount ELSE 0 END) AS dr,
              SUM(CASE WHEN direction='credit' THEN amount ELSE 0 END) AS cr
         FROM journal_entries`
    )
    return { dr: round2(row.dr), cr: round2(row.cr), diff: round2(row.dr - row.cr) }
  }

  async function perTxBalance() {
    return db.query<any>(
      `SELECT t.id, t.tx_type AS type, t.source AS source,
              SUM(CASE WHEN je.direction='debit' THEN je.amount ELSE 0 END) AS dr,
              SUM(CASE WHEN je.direction='credit' THEN je.amount ELSE 0 END) AS cr
         FROM transactions t JOIN journal_entries je ON je.transaction_id = t.id
        GROUP BY t.id ORDER BY t.id`
    )
  }

  it('3 个账户 → 1 张凭证、逐笔借贷相等、source=opening、tx_type=opening', async () => {
    await svc.execute({
      accounts: [
        { name: '招行活期', accountType: 'checking', subjectId: await resolve.id('10201'), balance: 5000 },
        { name: '钱包', accountType: 'cash', subjectId: await resolve.id('10100'), balance: 200 },
      ],
      liabilities: [
        { name: '信用卡', accountType: 'credit_card', subjectId: await resolve.id('20100'), balance: 2000 },
      ],
    })

    const txs = await perTxBalance()
    // eslint-disable-next-line no-console
    console.log('[WA2-P1] 凭证 =', JSON.stringify(txs))
    expect(txs).toHaveLength(1)
    expect(round2(txs[0].dr)).toBe(round2(txs[0].cr))
    expect(txs[0].source).toBe('opening')
    expect(txs[0].type).toBe('opening')

    const totals = await ledgerTotals()
    expect(totals.diff).toBe(0)

    // 301 只应有 1 条腿（净资产 3200），不是"每账户一条"
    const equity = await db.query<any>(
      `SELECT direction, amount FROM journal_entries WHERE subject_id = ?`,
      [await resolve.id('30100')]
    )
    expect(equity).toHaveLength(1)
    expect(equity[0].direction).toBe('credit')
    expect(round2(equity[0].amount)).toBe(3200)
  })

  it('资产负债表平衡，且期初不进任何现金流分类（只影响 openingCash）', async () => {
    await svc.execute({
      accounts: [
        { name: '招行活期', accountType: 'checking', subjectId: await resolve.id('10201'), balance: 5000 },
      ],
      liabilities: [],
    })
    const gen = new ReportGenerator(db)
    const now = new Date()
    const Y = now.getFullYear()
    const M = now.getMonth() + 1
    const bs = await gen.generateBalanceSheet(Y, M)
    const cf = await gen.generateCashFlow(Y, M)
    // eslint-disable-next-line no-console
    console.log(`[WA2-P1] BS 资产 ${bs.totalAssets} 负债 ${bs.totalLiabilities} 权益 ${bs.totalEquity} 平=${bs.isBalanced}`
      + ` | CF 经营流入 ${cf.operatingInflows.length} 投资 ${cf.investingInflows.length} 筹资 ${cf.financingInflows.length}`
      + ` netIncrease ${cf.netIncrease} openingCash ${cf.openingCash}`)

    expect(bs.isBalanced).toBe(true)
    expect(round2(bs.totalAssets)).toBe(5000)
    expect(cf.operatingInflows).toEqual([])
    expect(cf.investingInflows).toEqual([])
    expect(cf.financingInflows).toEqual([])
    expect(cf.netIncrease).toBe(0)
    expect(cf.openingCash).toBe(5000)
  })

  it('负资产 / 负负债：方向正确且仍然是一张平衡凭证', async () => {
    await svc.execute({
      accounts: [{ name: '透支现金', accountType: 'cash', subjectId: await resolve.id('10100'), balance: -1000 }],
      liabilities: [{ name: '信用卡', accountType: 'credit_card', subjectId: await resolve.id('20100'), balance: -1200 }],
    })
    const txs = await perTxBalance()
    const totals = await ledgerTotals()
    const entries = await db.query<any>(
      `SELECT s.code AS code, je.direction AS dir, je.amount AS amt
         FROM journal_entries je JOIN accounting_subjects s ON s.id = je.subject_id ORDER BY je.id`
    )
    // eslint-disable-next-line no-console
    console.log('[WA2-P1 负余额] 凭证 =', JSON.stringify(txs), '分录 =', JSON.stringify(entries))
    expect(txs).toHaveLength(1)
    expect(totals.diff).toBe(0)
    // 负资产 → 贷 资产科目；负负债 → 借 负债科目
    expect(entries.find((e: any) => e.code === '10100')).toMatchObject({ dir: 'credit', amt: 1000 })
    expect(entries.find((e: any) => e.code === '20100')).toMatchObject({ dir: 'debit', amt: 1200 })
    // 净资产腿：A − L = (−1000) − (−1200) = +200 → 贷 301 200（借贷两侧都是 1200）
    expect(entries.find((e: any) => e.code === '30100')).toMatchObject({ dir: 'credit', amt: 200 })
  })

  it('期初凭证不能被当普通交易软删/修改（仓储层守卫）；手工交易不受影响', async () => {
    await svc.execute({
      accounts: [{ name: '招行活期', accountType: 'checking', subjectId: await resolve.id('10201'), balance: 5000 }],
      liabilities: [],
    })
    const opening = await db.queryOne<any>("SELECT id FROM transactions WHERE source = 'opening'")
    expect(opening).toBeTruthy()

    let errSoft = ''
    try { await repo.softDelete(opening!.id) } catch (e: any) { errSoft = e.message }
    let errUpdate = ''
    try {
      await repo.update(opening!.id, { amount: 1 })
    } catch (e: any) { errUpdate = e.message }
    // eslint-disable-next-line no-console
    console.log(`[WA2-P1 守卫] softDelete → ${errSoft} ｜ update → ${errUpdate}`)

    expect(errSoft).toContain('期初')
    expect(errUpdate).toContain('期初')
    // 数据没被改动
    const totals = await ledgerTotals()
    expect(totals.diff).toBe(0)
    const still = await db.queryOne<any>('SELECT is_deleted AS d, amount AS a FROM transactions WHERE id = ?', [opening!.id])
    expect(Number(still.d)).toBe(0)
    expect(round2(still.a)).toBe(5000)

    // 对照：手工交易仍可改/删（守卫只拦系统凭证）
    const builder = new JournalEntryBuilder(db)
    const manual = await builder.process({
      txType: 'expense', txDate: '2026-01-05', amount: 100,
      subjectId: await resolve.id('50201'), accountId: 1,
    })
    await repo.softDelete(manual.transactionId)
    const manualRow = await db.queryOne<any>('SELECT is_deleted AS d FROM transactions WHERE id = ?', [manual.transactionId])
    expect(Number(manualRow.d)).toBe(1)
  })

  it('getLedgerBalance / findUnbalanced 能定位账本不平（供页面主动提示）', async () => {
    await svc.execute({
      accounts: [{ name: '招行活期', accountType: 'checking', subjectId: await resolve.id('10201'), balance: 5000 }],
      liabilities: [],
    })
    const ok = await repo.getLedgerBalance()
    expect(ok.balanced).toBe(true)
    expect(await repo.findUnbalanced()).toEqual([])

    // 人为制造一条单腿凭证（模拟老数据/坏数据）
    const badId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note, source)
       VALUES ('transfer', '2026-01-09', 300, ?, '坏腿', 'manual')`,
      [await resolve.id('50201')]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, 'debit', 300, '2026-01-09')`, [badId, await resolve.id('50201')]
    )
    const bad = await repo.getLedgerBalance()
    const list = await repo.findUnbalanced()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P1 定位] 平衡=${bad.balanced} 差额=${bad.balance}；不平凭证=${JSON.stringify(list)}`)
    expect(bad.balanced).toBe(false)
    expect(round2(bad.balance)).toBe(300) // debit − credit
    expect(list).toHaveLength(1)
    expect(list[0].id).toBe(badId)
    expect(list[0].diff).toBe(300)
  })
})
