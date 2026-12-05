/**
 * 审查 C 的 P0/P1 回归锁：软删除必须传导到「衍生数据」，聚合查询必须与报表口径一致。
 *
 * 根因（一整类）：软删除只回滚了「交易 + 分录」，但
 *   investment_lots / depreciation_configs / amortization_schedules
 * 三张衍生表完全不跟交易生命周期走，而累计折旧 / 估值储备的聚合查询也不过滤 is_deleted。
 * 后果全是"静默错账"：删掉买入还能卖出不存在的持仓（凭空造钱）、
 * 删掉一期折旧再处置资产会让资产负债表不平、删掉资产还继续计提。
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
import { AmortizationService } from '@/services/amortization.service'
import { ReportGenerator } from '@/services/report-generator'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('审查 C：软删除 → 衍生数据失效', () => {
  let db: TestDatabase
  let b: JournalEntryBuilder
  let res: SubjectResolver
  let repo: TransactionRepository
  let cash: number
  let inv: number
  let asset: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    b = new JournalEntryBuilder(db)
    res = new SubjectResolver(db)
    await res.preload()
    repo = new TransactionRepository(db)
    const accRepo = new AccountRepository(db)
    cash = await accRepo.create({ name: '卡', subjectCode: '10201001', accountType: 'checking', subjectId: await res.id('10201') })
    inv = await accRepo.create({ name: '茅台', subjectCode: '12101001', accountType: 'investment', subjectId: await res.id('12101') })
    asset = await accRepo.create({ name: '笔记本', subjectCode: '13103001', accountType: 'fixed_asset', subjectId: await res.id('13103') })
  })
  afterEach(async () => { await db.close() })

  it('C-P0-1 删掉买入后，不允许再卖出"不存在的持仓"', async () => {
    const buy = await b.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 10000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100, unitPrice: 100,
    })
    await repo.softDelete(buy.transactionId)

    // 修复前：卖出成功 → 现金凭空 +12000、投资资产 -10000、虚增收益 2000，且 isBalanced 仍 true
    await expect(b.process({
      txType: 'investment_sell', txDate: '2026-03-05', amount: 12000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100,
    })).rejects.toThrow(/没有可卖出的持仓/)

    const bal = await db.queryOne<{ b: number | null }>(
      `SELECT SUM(CASE WHEN je.direction='credit' THEN je.amount ELSE -je.amount END) b
       FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.subject_id = (SELECT id FROM accounting_subjects WHERE code='12101')`)
    expect(bal?.b ?? 0).toBe(0) // 投资资产没被冲成负数
  })

  it('C-P0-1b 永久删除买入后，批次必须一起消失', async () => {
    const buy = await b.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 10000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100, unitPrice: 100,
    })
    await repo.softDelete(buy.transactionId)
    await repo.permanentDelete(buy.transactionId)

    const lots = await db.query('SELECT id FROM investment_lots WHERE l3_subject_id = ?', [inv])
    expect(lots.length).toBe(0)
    await expect(b.process({
      txType: 'investment_sell', txDate: '2026-03-05', amount: 12000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100,
    })).rejects.toThrow(/没有可卖出的持仓/)
  })

  it('C-P0-2 删掉一期折旧凭证后处置资产，资产负债表必须仍然平衡', async () => {
    const purchase = await b.process({
      txType: 'asset_purchase', txDate: '2026-01-01', amount: 12000,
      subjectId: await res.id('13103'), l3SubjectId: asset, accountId: cash,
      depreciationMonths: 12, residualValue: 0, note: '笔记本',
    })
    expect(purchase.transactionId).toBeGreaterThan(0)

    const dep = new DepreciationService(db)
    const pending = await dep.generatePendingItems('2026-03-31')
    const depTxIds: number[] = []
    for (const item of pending) {
      await dep.executePending(item)
      const last = await db.queryOne<{ id: number }>(
        `SELECT id FROM transactions WHERE note LIKE '折旧%' ORDER BY id DESC LIMIT 1`)
      if (last?.id) depTxIds.push(last.id)
    }
    expect(depTxIds.length).toBeGreaterThanOrEqual(2)

    // 删掉一期（v4 打标后折旧凭证是 source='depreciation'，仓储层的 softDelete 会**正确拒绝**；
    // 本用例要验的是「报表口径要不要排除软删分录」，所以直接翻标志位模拟一条历史脏数据）
    await db.execute('UPDATE transactions SET is_deleted = 1, deleted_at = ? WHERE id = ?', ['2026-03-31', depTxIds[0]])

    await b.process({
      txType: 'asset_dispose', txDate: '2026-04-01', amount: 12000,
      subjectId: await res.id('13103'), l3SubjectId: asset, accountId: cash, disposalProceeds: 0,
    })

    const bs = await new ReportGenerator(db).generateBalanceSheet(2026, 4)
    expect(bs.isBalanced).toBe(true)
    const net = bs.assets.find(a => a.name.includes('净值'))
    expect(net!.amount).toBeGreaterThanOrEqual(0) // 不能是负的固定资产
  })

  it('C-P1 删掉购置交易后，不再给这台资产计提折旧', async () => {
    const purchase = await b.process({
      txType: 'asset_purchase', txDate: '2026-01-01', amount: 12000,
      subjectId: await res.id('13103'), l3SubjectId: asset, accountId: cash,
      depreciationMonths: 12, residualValue: 0, note: '笔记本',
    })
    await repo.softDelete(purchase.transactionId)

    const dep = new DepreciationService(db)
    expect(await dep.findAll()).toEqual([])
    expect(await dep.generatePendingItems('2026-03-31')).toEqual([])
  })

  it('C-P1 删掉预付摊提交易后，不再继续摊销', async () => {
    const prepaid = await b.process({
      txType: 'prepaid_amortize', txDate: '2026-01-01', amount: 12000,
      subjectId: await res.id('50101'), l3SubjectId: null, accountId: cash,
      depositAmount: 0, prepaidAmount: 12000,
    })
    const am = new AmortizationService(db)
    expect((await am.findAll()).length).toBe(1)

    await repo.softDelete(prepaid.transactionId)
    expect(await am.findAll()).toEqual([])
    expect(await am.generatePendingItems('2026-03-31')).toEqual([])
  })

  it('C-P1 删掉估值调整后卖出，储备不得被重复回冲', async () => {
    await b.process({
      txType: 'investment_buy', txDate: '2026-10-01', amount: 10000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100, unitPrice: 100,
    })
    const adj = await b.process({
      txType: 'valuation_adjust', txDate: '2026-10-15', amount: 12000,
      subjectId: await res.id('12101'), l3SubjectId: inv, marketValue: 12000,
    })
    await repo.softDelete(adj.transactionId)

    // 估值调整被删 → 账面回到 10000，按 10000 卖出：分录必须平、不能凭空多收益
    const sell = await b.process({
      txType: 'investment_sell', txDate: '2026-11-01', amount: 10000,
      subjectId: await res.id('12101'), l3SubjectId: inv, accountId: cash, quantity: 100,
    })
    const dr = sell.entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0)
    const cr = sell.entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
    expect(Math.abs(dr - cr)).toBeLessThan(0.005)
    // 没有收益科目分录（卖价 = 成本）
    const gainSubjectId = await res.id('40201')
    expect(sell.entries.some(e => e.subjectId === gainSubjectId)).toBe(false)
  })

  it('聚合查询源码：不得再有不过滤 is_deleted 的 journal_entries 聚合', () => {
    for (const f of ['src/services/journal-entry-builder.ts', 'src/services/depreciation.service.ts']) {
      const src = read(f)
      // 所有 SUM(CASE WHEN ... direction ...) 的聚合都要带 JOIN transactions
      const aggs = src.match(/SUM\(CASE WHEN[^)]*direction[^)]*\)[^`]*?FROM journal_entries[^`]*/g) || []
      for (const agg of aggs) {
        expect(agg).toMatch(/JOIN transactions t ON t\.id = je\.transaction_id AND t\.is_deleted = 0/)
      }
    }
  })
})
