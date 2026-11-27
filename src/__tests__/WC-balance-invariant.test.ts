import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { JournalEntryBuilder, round2, fullDate, assertBalanced } from '@/services/journal-entry-builder'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'

/**
 * WP-C 验收测试：分录构建层的会计恒等式与硬约束。
 * 对应 docs/BUGS.md §3.3 / §3.7 与 JE-01..JE-12。
 */

const debitOf = (entries: { direction: string; amount: number }[]) =>
  round2(entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0))
const creditOf = (entries: { direction: string; amount: number }[]) =>
  round2(entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0))

const ALL_TX_TYPES = [
  'income', 'expense', 'transfer', 'salary',
  'investment_buy', 'investment_sell', 'valuation_adjust',
  'loan_receive', 'loan_repay',
  'prepaid_amortize', 'asset_purchase', 'asset_dispose',
  'credit_card_spend', 'credit_card_repay',
] as const

describe('WP-C 借贷平衡不变量', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let resolve: SubjectResolver
  let accountRepo: AccountRepository
  let txRepo: TransactionRepository

  let checkingId: number
  let cashId: number
  let creditCardId: number
  let investAccountId: number
  let assetAccountId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    accountRepo = new AccountRepository(db)
    txRepo = new TransactionRepository(db)

    checkingId = await accountRepo.create({
      name: '招商银行', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    cashId = await accountRepo.create({
      name: '现金', subjectCode: '10100001',
      accountType: 'cash', subjectId: await resolve.id('10100'),
    })
    creditCardId = await accountRepo.create({
      name: '招商信用卡', subjectCode: '20100001',
      accountType: 'credit_card', subjectId: await resolve.id('20100'),
    })
    investAccountId = await accountRepo.create({
      name: '贵州茅台', subjectCode: '12101001',
      accountType: 'investment', subjectId: await resolve.id('12101'),
    })
    assetAccountId = await accountRepo.create({
      name: '联想笔记本', subjectCode: '13103001',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => {
    await db.close()
  })

  // ----------------------------------------------------------------
  // JE-07（批次）：编辑投资买入不重复建 lot
  // ----------------------------------------------------------------
  it('JE-07 编辑投资买入：investment_lots 只有 1 条，且成本随编辑更新', async () => {
    const investSubject = await resolve.id('12101')
    const { transactionId } = await builder.process({
      txType: 'investment_buy', txDate: '2026-01-15', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })

    for (const [qty, amount] of [[100, 12000], [200, 24000]] as const) {
      await builder.update(transactionId, {
        txType: 'investment_buy', txDate: '2026-01-15', amount,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: qty, unitPrice: amount / qty,
      })
    }

    const lots = await db.query<{ quantity: number; remainingCost: number }>(
      'SELECT quantity, remaining_cost as remainingCost FROM investment_lots WHERE l3_subject_id = ?',
      [investAccountId]
    )
    expect(lots.length).toBe(1)
    expect(round2(lots[0].remainingCost)).toBe(24000)
    expect(round2(lots[0].quantity)).toBe(200)
  })

  // ----------------------------------------------------------------
  // A-18b：同一账户同日两笔买入 —— 编辑第一笔不得吃掉第二笔的 lot
  // ----------------------------------------------------------------
  it('A-18b 同日同账户两笔买入，编辑第一笔只替换自己的 lot，合计成本正确', async () => {
    const investSubject = await resolve.id('12101')
    const lotRows = async () => db.query<{ id: number; remainingCost: number; transactionId?: number }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ? ORDER BY id', [investAccountId]
    )

    const first = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })
    const second = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 2000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 20, unitPrice: 100,
    })

    const before = await lotRows()
    expect(before.length).toBe(2)
    expect(before.map(l => round2(l.remainingCost)).sort((a, b) => a - b)).toEqual([1000, 2000])

    // 编辑第一笔：1000 → 1500
    await builder.update(first.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1500,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 15, unitPrice: 100,
    })

    const after = await lotRows()
    expect(after.length).toBe(2) // 不新增、不吞并：仍是 2 条
    expect(after.map(l => round2(l.remainingCost)).sort((a, b) => a - b)).toEqual([1500, 2000])

    // 合计成本 3500，且第二笔的 lot 原样保留（id 未变）
    const total = await db.queryOne<{ cost: number }>(
      `SELECT SUM(remaining_cost) as cost FROM investment_lots
       WHERE l3_subject_id = ? AND remaining_qty > 0`, [investAccountId]
    )
    expect(round2(total?.cost ?? 0)).toBe(3500)

    const secondLotSurvived = after.some(l => l.id === before[1].id && round2(l.remainingCost) === 2000)
    expect(secondLotSurvived).toBe(true)

    // schema v3 已补 investment_lots.transaction_id：lot 必须精确归属到产生它的交易
    const cols = await db.query<{ name: string }>('PRAGMA table_info(investment_lots)')
    expect(cols.some(c => c.name === 'transaction_id')).toBe(true)
    const firstLot = after.find(l => l.transactionId === first.transactionId)!
    expect(firstLot).toBeDefined()
    expect(round2(firstLot.remainingCost)).toBe(1500)
    expect(after.filter(l => l.transactionId === second.transactionId).length).toBe(1)

    // 后续卖出成本按 3500 计算，不再被吞掉
    const sell = await builder.process({
      txType: 'investment_sell', txDate: '2026-04-01', amount: 4000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 35,
    })
    expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)
    const assetOut = sell.entries.find(e => e.direction === 'credit' && e.subjectId === investSubject)!
    expect(round2(assetOut.amount)).toBe(3500)
  })

  it('A-18b 迁移前的老 lot（transaction_id IS NULL）也能被精确清掉，不误伤另一笔', async () => {
    const investSubject = await resolve.id('12101')
    const first = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })
    await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 2000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 20, unitPrice: 100,
    })

    // 模拟 v3 迁移之前入库的脏行：两条都没有 transaction_id
    await db.execute('UPDATE investment_lots SET transaction_id = NULL')

    await builder.update(first.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1500,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 15, unitPrice: 100,
    })

    const after = await db.query<{ remainingCost: number; transactionId: number | null }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ? ORDER BY id', [investAccountId]
    )
    expect(after.length).toBe(2)
    expect(after.map(l => round2(l.remainingCost)).sort((a, b) => a - b)).toEqual([1500, 2000])
    // 被编辑的那笔留下了带 tx id 的新 lot，另一笔仍是老脏行（NULL）
    expect(after.filter(l => l.transactionId === first.transactionId).length).toBe(1)
    expect(after.filter(l => l.transactionId === null).length).toBe(1)
  })

  it('A-18b 精确删除不会顺带吃掉另一笔老交易的同日同成本批次', async () => {
    const investSubject = await resolve.id('12101')
    // 老脏行：v3 之前入库，没有 transaction_id，同日同成本 1000
    await db.insert(
      `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (?, '2026-03-01', 10, 100, 10, 1000)`,
      [investAccountId]
    )
    // 新交易：同样是 2026-03-01 / 1000，但批次带 txId
    const tx = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })

    await builder.update(tx.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1200,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 12, unitPrice: 100,
    })

    const after = await db.query<{ remainingCost: number; transactionId: number | null }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ? ORDER BY id', [investAccountId]
    )
    // 老脏行必须活着（1000），新交易换成 1200 → 合计 2200
    expect(after.length).toBe(2)
    expect(after.filter(l => l.transactionId === null).length).toBe(1)
    expect(round2(after.find(l => l.transactionId === null)!.remainingCost)).toBe(1000)
    expect(round2(after.filter(l => l.transactionId === tx.transactionId)
      .reduce((s, l) => s + l.remainingCost, 0))).toBe(1200)
  })

  it('A-18b 老批次仓位动过且候选唯一 → 精确删掉那一条，无告警', async () => {
    const investSubject = await resolve.id('12101')
    const tx = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })
    // 模拟"迁移前入库 + 已部分卖出 400"的老批次：签名（cost=1000）必然对不上
    await db.execute(
      `UPDATE investment_lots SET transaction_id = NULL, remaining_qty = 6, remaining_cost = 600
       WHERE l3_subject_id = ?`, [investAccountId]
    )

    const res = await builder.update(tx.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })

    expect(res.warnings).toEqual([])
    const after = await db.query<{ remainingCost: number; transactionId: number | null }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ?', [investAccountId]
    )
    expect(after.length).toBe(1) // 旧行被删，只剩本交易的新批次
    expect(after[0].transactionId).toBe(tx.transactionId)
    // C-2①：模拟里已卖掉 4 股（10 → remaining 6），编辑后这 4 股不能被"复活"
    expect(round2(after[0].remainingCost)).toBe(600)
  })

  it('A-18b 老批次仓位动过且候选不唯一 → 一行都不删，返回告警并留审计痕迹', async () => {
    const investSubject = await resolve.id('12101')
    const tx = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })
    // 本交易的批次变成"老行 + 已卖出"（签名失配）
    await db.execute(
      `UPDATE investment_lots SET transaction_id = NULL, remaining_qty = 6, remaining_cost = 600
       WHERE l3_subject_id = ?`, [investAccountId]
    )
    // 同日同账户还有另一笔无法归属的老批次 → 无法判断哪条属于本交易
    await db.insert(
      `INSERT INTO investment_lots (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
       VALUES (?, '2026-03-01', 7, 100, 7, 700)`,
      [investAccountId]
    )

    const res = await builder.update(tx.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })

    // 不能猜：两条老行都留着，本交易新建一条并带 txId
    expect(res.warnings.length).toBe(1)
    // 机器契约认 code，不拿中文文案当断言契约
    expect(res.warnings[0].code).toBe('LOT_AMBIGUOUS')
    expect(res.warnings[0].message.length).toBeGreaterThan(0)

    const after = await db.query<{ remainingCost: number; transactionId: number | null }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ? ORDER BY id', [investAccountId]
    )
    expect(after.length).toBe(3)
    expect(after.map(l => round2(l.remainingCost))).toEqual([600, 700, 1000])
    expect(after.filter(l => l.transactionId === tx.transactionId).length).toBe(1)

    // 审计痕迹：edit_history 有一条 side_effect_unresolved
    const history = await db.query<{ changeReason: string; changes: string }>(
      'SELECT change_reason as changeReason, changes FROM edit_history WHERE transaction_id = ?',
      [tx.transactionId]
    )
    const unresolved = history.filter(h => h.changeReason === 'side_effect_unresolved')
    expect(unresolved.length).toBe(1)
    expect(unresolved[0].changes).toMatch(/manual_check_required/)
    expect(unresolved[0].changes).toContain('LOT_AMBIGUOUS') // 审计里也带 code，便于批量排查
  })

  it('库未升级到 v3（无 transaction_id 列）时不静默降级：编辑返回迁移告警且仍安全匹配', async () => {
    // 造一个 v2 形态的库：去掉索引和列
    await db.execute('DROP INDEX IF EXISTS idx_lots_tx')
    await db.execute('ALTER TABLE investment_lots DROP COLUMN transaction_id')

    const investSubject = await resolve.id('12101')
    const tx = await builder.process({
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 10, unitPrice: 100,
    })

    const res = await builder.update(tx.transactionId, {
      txType: 'investment_buy', txDate: '2026-03-01', amount: 1500,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 15, unitPrice: 100,
    })

    // 不能静默降级：必须告诉调用方"库没迁移"（认 code，不认文案）
    expect(res.warnings.some(w => w.code === 'SCHEMA_V3_PENDING')).toBe(true)

    // 降级路径也只用可证明的匹配：旧批次按成本签名删掉，不留重复
    const lots = await db.query<{ remainingCost: number }>(
      'SELECT remaining_cost as remainingCost FROM investment_lots WHERE l3_subject_id = ?',
      [investAccountId]
    )
    expect(lots.length).toBe(1)
    expect(round2(lots[0].remainingCost)).toBe(1500)
  })

  // ----------------------------------------------------------------
  // assertBalanced 闸门：借贷不平必须抛错且不落库
  // ----------------------------------------------------------------
  it('借贷不平的模板：process 抛错，一行都不落库', async () => {
    const before = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    const jeBefore = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM journal_entries')

    const realRoute = (builder as any).route.bind(builder)
    ;(builder as any).route = async (input: any) => [
      { direction: 'debit', subjectId: await resolve.id('50201'), accountId: null, l3SubjectId: null, amount: 100 },
      { direction: 'credit', subjectId: await resolve.id('10201'), accountId: checkingId, l3SubjectId: null, amount: 90 },
    ]

    try {
      await expect(builder.process({
        txType: 'expense', txDate: '2026-05-20', amount: 100,
        subjectId: await resolve.id('50201'), accountId: checkingId,
      })).rejects.toThrow(/借贷不平/)
    } finally {
      ;(builder as any).route = realRoute
    }

    expect((await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions'))?.c)
      .toBe(before?.c)
    expect((await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM journal_entries'))?.c)
      .toBe(jeBefore?.c)
  })

  it('借贷不平的模板：update 抛错，旧分录原样保留', async () => {
    const expenseSubject = await resolve.id('50201')
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 100,
      subjectId: expenseSubject, accountId: checkingId,
    })

    const realRoute = (builder as any).route.bind(builder)
    ;(builder as any).route = async (input: any) => [
      { direction: 'debit', subjectId: expenseSubject, accountId: null, l3SubjectId: null, amount: 100 },
      { direction: 'credit', subjectId: await resolve.id('10201'), accountId: checkingId, l3SubjectId: null, amount: 99 },
    ]

    try {
      await expect(builder.update(transactionId, {
        txType: 'expense', txDate: '2026-05-20', amount: 100,
        subjectId: expenseSubject, accountId: checkingId,
      })).rejects.toThrow(/借贷不平/)
    } finally {
      ;(builder as any).route = realRoute
    }

    const entries = await txRepo.getJournalEntries(transactionId)
    expect(entries.length).toBe(2)
    expect(entries.every(e => round2(e.amount) === 100)).toBe(true)
  })

  it('assertBalanced 容差：0.004 通过，0.01 与 10×0.001 抛出', () => {
    const mk = (d: number, c: number) => ([
      { direction: 'debit' as const, subjectId: 1, accountId: null, l3SubjectId: null, amount: d },
      { direction: 'credit' as const, subjectId: 1, accountId: null, l3SubjectId: null, amount: c },
    ])
    expect(() => assertBalanced(mk(100.004, 100))).not.toThrow()
    expect(() => assertBalanced(mk(100.01, 100))).toThrow(/借贷不平/)
    // 十条 0.001 累积成 0.009 的差额也必须被抓住（不能因为单笔小于容差就放过）
    expect(() => assertBalanced([
      ...Array.from({ length: 10 }, () => (
        { direction: 'debit' as const, subjectId: 1, accountId: null, l3SubjectId: null, amount: 0.001 }
      )),
      { direction: 'credit' as const, subjectId: 1, accountId: null, l3SubjectId: null, amount: 0.001 },
    ])).toThrow(/借贷不平/)
  })

  // ----------------------------------------------------------------
  // §3.3 全部 14 种 txType 的会计恒等式
  // ----------------------------------------------------------------
  it('14 种 txType 各建一笔，Σdebit === Σcredit（误差 < 0.005），entry_date 全是 10 字符', async () => {
    const steps: { txType: string; run: () => Promise<{ transactionId: number; entries: any[] }> }[] = [
      {
        txType: 'income',
        run: async () => builder.process({
          txType: 'income', txDate: '2026-05-01', amount: 1000,
          subjectId: await resolve.id('40101'), accountId: checkingId,
        }),
      },
      {
        txType: 'expense',
        run: async () => builder.process({
          txType: 'expense', txDate: '2026-05-02', amount: 50,
          subjectId: await resolve.id('50201'), accountId: checkingId,
        }),
      },
      {
        txType: 'transfer',
        run: async () => builder.process({
          txType: 'transfer', txDate: '2026-05-03', amount: 500,
          subjectId: await resolve.id('10201'), accountId: checkingId, toAccountId: cashId,
        }),
      },
      {
        txType: 'salary',
        run: async () => builder.process({
          txType: 'salary', txDate: '2026-05-05', amount: 7660,
          subjectId: await resolve.id('40101'), accountId: checkingId,
          grossAmount: 10000, taxAmount: 90, socialAmount: 2250,
        }),
      },
      {
        txType: 'investment_buy',
        run: async () => builder.process({
          txType: 'investment_buy', txDate: '2026-05-06', amount: 10000,
          subjectId: await resolve.id('12101'), accountId: checkingId,
          l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
        }),
      },
      {
        txType: 'investment_sell',
        run: async () => builder.process({
          txType: 'investment_sell', txDate: '2026-05-07', amount: 6000,
          subjectId: await resolve.id('12101'), accountId: checkingId,
          l3SubjectId: investAccountId, quantity: 50,
        }),
      },
      {
        txType: 'valuation_adjust',
        run: async () => builder.process({
          txType: 'valuation_adjust', txDate: '2026-05-08', amount: 6000,
          subjectId: await resolve.id('12101'),
          l3SubjectId: investAccountId, marketValue: 6000,
        }),
      },
      {
        txType: 'loan_receive',
        run: async () => builder.process({
          txType: 'loan_receive', txDate: '2026-05-09', amount: 20000,
          subjectId: await resolve.id('22101'), accountId: checkingId,
        }),
      },
      {
        txType: 'loan_repay',
        run: async () => builder.process({
          txType: 'loan_repay', txDate: '2026-05-10', amount: 1050,
          subjectId: await resolve.id('22101'), accountId: checkingId,
          interestAmount: 50,
        }),
      },
      {
        txType: 'prepaid_amortize',
        run: async () => builder.process({
          txType: 'prepaid_amortize', txDate: '2026-05-11', amount: 8000,
          subjectId: await resolve.id('50101'), accountId: checkingId,
          depositAmount: 2000, prepaidAmount: 4000,
        }),
      },
      {
        txType: 'asset_purchase',
        run: async () => builder.process({
          txType: 'asset_purchase', txDate: '2026-05-12', amount: 10000,
          subjectId: await resolve.id('13103'), accountId: checkingId,
          l3SubjectId: assetAccountId, depreciationMonths: 36, residualValue: 1000,
          note: '联想笔记本',
        }),
      },
      {
        txType: 'asset_dispose',
        run: async () => builder.process({
          txType: 'asset_dispose', txDate: '2026-05-13', amount: 10000,
          subjectId: await resolve.id('13103'), accountId: checkingId,
          l3SubjectId: assetAccountId, disposalProceeds: 8000,
        }),
      },
      {
        txType: 'credit_card_spend',
        run: async () => builder.process({
          txType: 'credit_card_spend', txDate: '2026-05-14', amount: 200,
          subjectId: await resolve.id('50201'), accountId: creditCardId,
        }),
      },
      {
        txType: 'credit_card_repay',
        run: async () => builder.process({
          txType: 'credit_card_repay', txDate: '2026-05-15', amount: 200,
          subjectId: await resolve.id('20100'),
          accountId: creditCardId, toAccountId: checkingId,
        }),
      },
    ]

    const seen = new Set<string>()
    for (const step of steps) {
      const { transactionId, entries } = await step.run()
      seen.add(step.txType)

      expect(transactionId).toBeGreaterThan(0)
      expect(entries.length).toBeGreaterThanOrEqual(2)
      expect(Math.abs(debitOf(entries) - creditOf(entries))).toBeLessThan(0.005)

      // 落库的行必须与返回的分录一致，且 entry_date 必须是 10 字符
      const rows = await db.query<{ direction: string; amount: number; entryDate: string }>(
        'SELECT direction, amount, entry_date as entryDate FROM journal_entries WHERE transaction_id = ?',
        [transactionId]
      )
      expect(rows.length).toBe(entries.length)
      expect(Math.abs(debitOf(rows) - creditOf(rows))).toBeLessThan(0.005)
      for (const r of rows) {
        expect(r.entryDate.length).toBe(10)
        expect(r.entryDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      }
      for (const e of entries) {
        expect(e.amount).toBeGreaterThan(0)
        expect(e.subjectId).toBeGreaterThan(0)
        expect(round2(e.amount)).toBe(e.amount)
      }
    }

    // 14 种类型全部覆盖，一个不漏
    expect(seen.size).toBe(ALL_TX_TYPES.length)
    expect([...seen].sort()).toEqual([...ALL_TX_TYPES].sort())
  })

  // ----------------------------------------------------------------
  // JE-01：先估值后卖出 —— 分录平 + 30300 储备清零
  // ----------------------------------------------------------------
  it('JE-01 先估值 12000 再全额卖出 15000：分录平、30300 储备清零、投资资产清零', async () => {
    const investSubject = await resolve.id('12101')
    const reserveSubject = await resolve.id('30300')

    await builder.process({
      txType: 'investment_buy', txDate: '2026-01-15', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })
    await builder.process({
      txType: 'valuation_adjust', txDate: '2026-02-15', amount: 12000,
      subjectId: investSubject, l3SubjectId: investAccountId, marketValue: 12000,
    })

    const sell = await builder.process({
      txType: 'investment_sell', txDate: '2026-03-15', amount: 15000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100,
    })

    // 借贷平（旧代码此处恒差 revAmt = 2000）
    expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)
    expect(debitOf(sell.entries)).toBe(17000)
    expect(creditOf(sell.entries)).toBe(17000)

    // 回冲必须成对出现且带 l3：dr 30300 储备 / cr 40201 收益（旧代码只有单边，且不带 l3）
    const reserveLines = sell.entries.filter(e => e.subjectId === reserveSubject)
    expect(reserveLines.length).toBe(1)
    expect(reserveLines[0].direction).toBe('debit')
    expect(reserveLines[0].l3SubjectId).toBe(investAccountId)
    expect(round2(reserveLines[0].amount)).toBe(2000)

    const gainSubject = await resolve.id('40201')
    const gainCredits = sell.entries.filter(e => e.direction === 'credit' && e.subjectId === gainSubject)
    expect(gainCredits.length).toBe(2) // 储备释放 2000 + 处置收益 3000
    for (const line of gainCredits) expect(line.l3SubjectId).toBe(investAccountId)
    expect(round2(gainCredits.reduce((s, e) => s + e.amount, 0))).toBe(5000) // 15000 - 10000 真实收益

    // 30300 该投资下清零
    const reserve = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) as bal
       FROM journal_entries WHERE subject_id = ? AND l3_subject_id = ?`,
      [reserveSubject, investAccountId]
    )
    expect(round2(reserve?.bal ?? 0)).toBe(0)

    // 投资资产账面清零
    const asset = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) as bal
       FROM journal_entries WHERE subject_id = ? AND l3_subject_id = ?`,
      [investSubject, investAccountId]
    )
    expect(round2(asset?.bal ?? 0)).toBe(0)

    // 卖出数量超过持仓必须抛错
    await expect(builder.process({
      txType: 'investment_sell', txDate: '2026-03-16', amount: 100,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 1,
    })).rejects.toThrow(/没有可卖出的持仓/)
  })

  // ----------------------------------------------------------------
  // JE-02：编辑已归档交易 —— 抛错且原分录一条不少
  // ----------------------------------------------------------------
  it('JE-02 编辑已归档交易：抛错，原分录一条不少', async () => {
    const expenseSubject = await resolve.id('50201')
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 100,
      subjectId: expenseSubject, accountId: checkingId,
    })
    const before = await txRepo.getJournalEntries(transactionId)
    expect(before.length).toBe(2)

    await db.execute('UPDATE transactions SET archived = 1 WHERE id = ?', [transactionId])

    await expect(builder.update(transactionId, {
      txType: 'expense', txDate: '2026-05-20', amount: 999,
      subjectId: expenseSubject, accountId: checkingId,
    })).rejects.toThrow(/归档/)

    const after = await txRepo.getJournalEntries(transactionId)
    expect(after.length).toBe(before.length)
    expect(after.map(e => round2(e.amount)).sort()).toEqual([100, 100])
  })

  it('JE-02 编辑时 buildEntries 失败：旧分录保持原样（不先删后建）', async () => {
    const expenseSubject = await resolve.id('50201')
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 100,
      subjectId: expenseSubject, accountId: checkingId,
    })

    // 分拆合计与金额不符 → build 之前的校验抛错
    await expect(builder.update(transactionId, {
      txType: 'expense', txDate: '2026-05-20', amount: 200,
      subjectId: 0, accountId: checkingId,
      splits: [
        { subjectId: await resolve.id('50201'), amount: 100 },
        { subjectId: await resolve.id('50301'), amount: 50 },
      ],
    })).rejects.toThrow(/分拆合计/)

    const after = await txRepo.getJournalEntries(transactionId)
    expect(after.length).toBe(2)
    expect(after.every(e => round2(e.amount) === 100)).toBe(true)
  })

  // ----------------------------------------------------------------
  // JE-04：估值调整用增量，重复提交同一市值不重复入账
  // ----------------------------------------------------------------
  it('JE-04 同一市值提交两次：第二次拒绝，资产仍为 12000（不是 14000）', async () => {
    const investSubject = await resolve.id('12101')
    await builder.process({
      txType: 'investment_buy', txDate: '2026-01-15', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })
    const first = await builder.process({
      txType: 'valuation_adjust', txDate: '2026-02-15', amount: 12000,
      subjectId: investSubject, l3SubjectId: investAccountId, marketValue: 12000,
    })
    expect(first.entries.length).toBe(2)

    const countBefore = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')

    await expect(builder.process({
      txType: 'valuation_adjust', txDate: '2026-02-16', amount: 12000,
      subjectId: investSubject, l3SubjectId: investAccountId, marketValue: 12000,
    })).rejects.toThrow(/估值未发生变化/)

    // 为 0 时不建交易
    const countAfter = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    expect(countAfter?.c).toBe(countBefore?.c)

    const asset = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) as bal
       FROM journal_entries WHERE subject_id = ? AND l3_subject_id = ?`,
      [investSubject, investAccountId]
    )
    expect(round2(asset?.bal ?? 0)).toBe(12000)

    // 反向调整也算增量
    const down = await builder.process({
      txType: 'valuation_adjust', txDate: '2026-03-15', amount: 9000,
      subjectId: investSubject, l3SubjectId: investAccountId, marketValue: 9000,
    })
    expect(Math.abs(debitOf(down.entries) - creditOf(down.entries))).toBeLessThan(0.005)
    const after = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) as bal
       FROM journal_entries WHERE subject_id = ? AND l3_subject_id = ?`,
      [investSubject, investAccountId]
    )
    expect(round2(after?.bal ?? 0)).toBe(9000)
  })

  // ----------------------------------------------------------------
  // JE-05：还贷本金缺省 = 总额 − 利息
  // ----------------------------------------------------------------
  it('JE-05 还 1050 / 息 50：现金只扣 1050，本金 1000，利息 50', async () => {
    const loanSubject = await resolve.id('22101')
    const interestSubject = await resolve.id('50801')

    const res = await builder.process({
      txType: 'loan_repay', txDate: '2026-05-20', amount: 1050,
      subjectId: loanSubject, accountId: checkingId, interestAmount: 50,
    })

    expect(Math.abs(debitOf(res.entries) - creditOf(res.entries))).toBeLessThan(0.005)

    const cashCr = res.entries.find(e => e.direction === 'credit' && e.accountId === checkingId)!
    expect(round2(cashCr.amount)).toBe(1050) // 旧代码 1100

    const principalDr = res.entries.find(e => e.direction === 'debit' && e.subjectId === loanSubject)!
    expect(round2(principalDr.amount)).toBe(1000)

    const interestDr = res.entries.find(e => e.direction === 'debit' && e.subjectId === interestSubject)!
    expect(round2(interestDr.amount)).toBe(50)

    // 三者不自洽 → 抛错，且不落任何交易
    const countBefore = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    await expect(builder.process({
      txType: 'loan_repay', txDate: '2026-05-21', amount: 1200,
      subjectId: loanSubject, accountId: checkingId,
      interestAmount: 50, principalAmount: 1000,
    })).rejects.toThrow(/不自洽/)
    const countAfter = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    expect(countAfter?.c).toBe(countBefore?.c)
  })

  // ----------------------------------------------------------------
  // JE-06：摊提计划写真实 txId，日期 10 字符
  // ----------------------------------------------------------------
  it('JE-06 摊提计划 transaction_id 为真实 txId（不是 0），start_date 10 字符', async () => {
    const res = await builder.process({
      txType: 'prepaid_amortize', txDate: '2026-05-20', amount: 8000,
      subjectId: await resolve.id('50101'), accountId: checkingId,
      depositAmount: 2000, prepaidAmount: 4000,
    })

    const schedule = await db.queryOne<{
      transactionId: number; l3SubjectId: number; startDate: string
      totalAmount: number; periods: number
    }>('SELECT * FROM amortization_schedules')

    expect(schedule).not.toBeNull()
    expect(schedule!.transactionId).toBe(res.transactionId)
    expect(schedule!.transactionId).toBeGreaterThan(0)
    expect(schedule!.startDate.length).toBe(10)
    expect(round2(schedule!.totalAmount)).toBe(4000)
    expect(schedule!.periods).toBeGreaterThan(0)
    expect(schedule!.l3SubjectId).toBeGreaterThan(0)
  })

  // ----------------------------------------------------------------
  // JE-07：编辑固定资产不重复建账户 / 折旧配置
  // ----------------------------------------------------------------
  it('JE-07 编辑购置固定资产：账户与折旧配置各只有 1 份', async () => {
    const assetSubject = await resolve.id('13103')
    const { transactionId } = await builder.process({
      txType: 'asset_purchase', txDate: '2026-05-20', amount: 10000,
      subjectId: assetSubject, accountId: checkingId,
      depreciationMonths: 36, residualValue: 1000, note: '联想笔记本',
    })

    const accountsAfterCreate = await db.query<{ id: number }>(
      'SELECT id FROM accounts WHERE subject_id = ?', [assetSubject]
    )
    // 自动建了 1 个固定资产账户
    expect(accountsAfterCreate.length).toBe(2) // assetAccountId(测试预置) + 自动新建 1 个

    for (const amount of [12000, 15000]) {
      await builder.update(transactionId, {
        txType: 'asset_purchase', txDate: '2026-05-20', amount,
        subjectId: assetSubject, accountId: checkingId,
        depreciationMonths: 36, residualValue: 1000, note: '联想笔记本',
      })
    }

    const accountsAfterEdits = await db.query<{ id: number }>(
      'SELECT id FROM accounts WHERE subject_id = ?', [assetSubject]
    )
    expect(accountsAfterEdits.length).toBe(2) // 编辑不再新增账户

    const configs = await db.query<{ accountId: number; originalValue: number }>(
      'SELECT account_id as accountId, original_value as originalValue FROM depreciation_configs'
    )
    expect(configs.length).toBe(1)
    expect(round2(configs[0].originalValue)).toBe(15000)

    const tx = await txRepo.findById(transactionId)
    expect(tx!.l3SubjectId).toBe(configs[0].accountId)
    expect(round2(tx!.amount)).toBe(15000)

    const entries = await txRepo.getJournalEntries(transactionId)
    expect(entries.length).toBe(2)
    expect(Math.abs(debitOf(entries) - creditOf(entries))).toBeLessThan(0.005)
    // 购置分录带上资产账户，WP-E 才能按 l3 归集累计折旧
    const assetDr = entries.find(e => e.direction === 'debit')!
    expect(assetDr.l3SubjectId).toBe(configs[0].accountId)
  })

  // ----------------------------------------------------------------
  // JE-08：transactions.amount 存语义金额
  // ----------------------------------------------------------------
  it('JE-08 amount 语义：工资=税前 / 分拆=合计 / 处置=实收', async () => {
    const salary = await builder.process({
      txType: 'salary', txDate: '2026-05-20', amount: 7660,
      subjectId: await resolve.id('40101'), accountId: checkingId,
      grossAmount: 10000, taxAmount: 90, socialAmount: 2250,
    })
    expect(round2((await txRepo.findById(salary.transactionId))!.amount)).toBe(10000)

    const split = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 200,
      subjectId: 0, accountId: checkingId,
      splits: [
        { subjectId: await resolve.id('50201'), amount: 150 },
        { subjectId: await resolve.id('50301'), amount: 50 },
      ],
    })
    expect(round2((await txRepo.findById(split.transactionId))!.amount)).toBe(200)

    const investSubject = await resolve.id('12101')
    await builder.process({
      txType: 'investment_buy', txDate: '2026-01-15', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })
    const dispose = await builder.process({
      txType: 'asset_dispose', txDate: '2026-05-20', amount: 10000,
      subjectId: await resolve.id('13103'), accountId: checkingId,
      l3SubjectId: assetAccountId, disposalProceeds: 8000,
    })
    expect(round2((await txRepo.findById(dispose.transactionId))!.amount)).toBe(8000)
  })

  // ----------------------------------------------------------------
  // JE-09 / JE-10：科目与分拆校验
  // ----------------------------------------------------------------
  it('JE-09 subjectId<=0 且无法回推时抛错，不产生任何行', async () => {
    const countTxBefore = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    await expect(builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 100,
      subjectId: 0,
    })).rejects.toThrow(/科目/)
    const countTxAfter = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    expect(countTxAfter?.c).toBe(countTxBefore?.c)
  })

  it('JE-10 分拆合计 ≠ 表单金额 时抛错，不产生任何行', async () => {
    const countTxBefore = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    await expect(builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 200,
      subjectId: 0, accountId: checkingId,
      splits: [
        { subjectId: await resolve.id('50201'), amount: 100 },
        { subjectId: await resolve.id('50301'), amount: 50 },
      ],
    })).rejects.toThrow(/分拆合计/)
    const countTxAfter = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    expect(countTxAfter?.c).toBe(countTxBefore?.c)
  })

  // ----------------------------------------------------------------
  // JE-12：累计折旧按具体资产聚合
  // ----------------------------------------------------------------
  it('JE-12 处置时累计折旧只取该资产名下（另一个资产的折旧不得混入）', async () => {
    const assetSubject = await resolve.id('13103')
    const depSubjId = await resolve.id('15103')
    const depExpenseId = await resolve.id('50701')

    const otherAssetId = await accountRepo.create({
      name: '台式机', subjectCode: '13103002',
      accountType: 'fixed_asset', subjectId: assetSubject,
    })

    // 给 assetAccountId 计提 2000 折旧（模拟 WP-E 的计提分录：贷方带 l3=资产账户）
    const depTxId = await txRepo.create({
      txType: 'expense', txDate: '2026-04-30', amount: 2000,
      subjectId: depExpenseId, l3SubjectId: assetAccountId,
    })
    await txRepo.insertJournalEntry({
      transactionId: depTxId, subjectId: depExpenseId, l3SubjectId: assetAccountId,
      direction: 'debit', amount: 2000, entryDate: '2026-04-30',
    })
    await txRepo.insertJournalEntry({
      transactionId: depTxId, subjectId: depSubjId, l3SubjectId: assetAccountId,
      direction: 'credit', amount: 2000, entryDate: '2026-04-30',
    })

    // 处置没有折旧的 otherAsset：不应出现任何 15103 借方
    const otherDispose = await builder.process({
      txType: 'asset_dispose', txDate: '2026-05-20', amount: 5000,
      subjectId: assetSubject, accountId: checkingId,
      l3SubjectId: otherAssetId, disposalProceeds: 4000,
    })
    expect(otherDispose.entries.some(e => e.subjectId === depSubjId)).toBe(false)
    expect(Math.abs(debitOf(otherDispose.entries) - creditOf(otherDispose.entries))).toBeLessThan(0.005)

    // 处置有折旧的 asset：借方出现 15103 2000，损失 = 原值 - 折旧 - 收款
    const dispose = await builder.process({
      txType: 'asset_dispose', txDate: '2026-05-20', amount: 10000,
      subjectId: assetSubject, accountId: checkingId,
      l3SubjectId: assetAccountId, disposalProceeds: 7000,
    })
    expect(Math.abs(debitOf(dispose.entries) - creditOf(dispose.entries))).toBeLessThan(0.005)

    const depDr = dispose.entries.find(e => e.direction === 'debit' && e.subjectId === depSubjId)!
    expect(round2(depDr.amount)).toBe(2000)
    expect(depDr.l3SubjectId).toBe(assetAccountId)

    const pnlId = await resolve.id('50703')
    const lossDr = dispose.entries.find(e => e.direction === 'debit' && e.subjectId === pnlId)!
    expect(round2(lossDr.amount)).toBe(1000) // 10000 - 2000 - 7000

    // 处置后折旧配置停用
    const cfg = await db.queryOne<{ isActive: number }>(
      'SELECT is_active as isActive FROM depreciation_configs WHERE account_id = ?',
      [assetAccountId]
    )
    if (cfg) expect(Number(cfg.isActive)).toBe(0)
  })

  // ----------------------------------------------------------------
  // 硬约束：buildEntries 是纯函数
  // ----------------------------------------------------------------
  it('硬约束 buildEntries() 不写库：只返回分录，副作用在 persistSideEffects', async () => {
    const investSubject = await resolve.id('12101')
    const assetSubject = await resolve.id('13103')

    const countOf = async (sql: string) => (await db.queryOne<{ c: number }>(sql))?.c ?? 0

    const txBefore = await countOf('SELECT COUNT(*) as c FROM transactions')
    const jeBefore = await countOf('SELECT COUNT(*) as c FROM journal_entries')
    const lotBefore = await countOf('SELECT COUNT(*) as c FROM investment_lots')
    const depBefore = await countOf('SELECT COUNT(*) as c FROM depreciation_configs')
    const amortBefore = await countOf('SELECT COUNT(*) as c FROM amortization_schedules')

    const buyEntries = await builder.buildEntries({
      txType: 'investment_buy', txDate: '2026-05-20', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })
    expect(buyEntries.length).toBe(2)

    const purchaseEntries = await builder.buildEntries({
      txType: 'asset_purchase', txDate: '2026-05-20', amount: 10000,
      subjectId: assetSubject, accountId: checkingId,
      l3SubjectId: assetAccountId, depreciationMonths: 36,
    })
    expect(purchaseEntries.length).toBe(2)

    const amortEntries = await builder.buildEntries({
      txType: 'prepaid_amortize', txDate: '2026-05-20', amount: 8000,
      subjectId: await resolve.id('50101'), accountId: checkingId,
      depositAmount: 2000, prepaidAmount: 4000,
    })
    expect(amortEntries.length).toBe(4)

    // 一行都不许写
    expect(await countOf('SELECT COUNT(*) as c FROM transactions')).toBe(txBefore)
    expect(await countOf('SELECT COUNT(*) as c FROM journal_entries')).toBe(jeBefore)
    expect(await countOf('SELECT COUNT(*) as c FROM investment_lots')).toBe(lotBefore)
    expect(await countOf('SELECT COUNT(*) as c FROM depreciation_configs')).toBe(depBefore)
    expect(await countOf('SELECT COUNT(*) as c FROM amortization_schedules')).toBe(amortBefore)
  })

  // ----------------------------------------------------------------
  // 日期收口
  // ----------------------------------------------------------------
  it('fullDate()：YYYY / YYYY-MM / YYYYMMDD 一律收敛为 10 字符', () => {
    expect(fullDate('2026-05')).toBe('2026-05-01')
    expect(fullDate('2026')).toBe('2026-01-01')
    expect(fullDate('20260520')).toBe('2026-05-20')
    expect(fullDate('2026-5-6')).toBe('2026-05-06')
    expect(fullDate('2026-05-20').length).toBe(10)
    expect(() => fullDate('2026-02-31')).toThrow()
    expect(() => fullDate('')).toThrow()
  })

  it('逐月重复提交同一个估值：资产只涨一次（JE-04 主症状回归）', async () => {
    const investSubject = await resolve.id('12101')
    const exp = await resolve.id('50201')
    // 先造一笔费用，确保"资产 10000"不是全局唯一余额
    await builder.process({
      txType: 'expense', txDate: '2026-01-01', amount: 300,
      subjectId: exp, accountId: checkingId,
    })
    await builder.process({
      txType: 'investment_buy', txDate: '2026-01-15', amount: 10000,
      subjectId: investSubject, accountId: checkingId,
      l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
    })
    for (let i = 0; i < 3; i++) {
      try {
        await builder.process({
          txType: 'valuation_adjust', txDate: `2026-0${i + 2}-15`, amount: 12000,
          subjectId: investSubject, l3SubjectId: investAccountId, marketValue: 12000,
        })
      } catch (e) {
        expect((e as Error).message).toMatch(/估值未发生变化/)
      }
    }
    const asset = await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) as bal
       FROM journal_entries WHERE subject_id = ? AND l3_subject_id = ?`,
      [investSubject, investAccountId]
    )
    expect(round2(asset?.bal ?? 0)).toBe(12000)
  })

  // ================================================================
  // REVIEW-C C-2①：编辑一笔「已部分卖出」的买入，卖掉的股份不能复活
  // ================================================================
  describe('C-2① 编辑已部分卖出的买入', () => {
    const lotRows = async () => db.query<{ quantity: number; remainingQty: number; remainingCost: number }>(
      'SELECT * FROM investment_lots WHERE l3_subject_id = ? AND remaining_qty > 0 ORDER BY id',
      [investAccountId]
    )
    const assetBalance = async () => round2((await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.subject_id = ? AND je.l3_subject_id = ?`,
      [await resolve.id('12101'), investAccountId]
    ))?.bal ?? 0)

    it('买 100 → 卖 40 → 编辑买入 10000→12000：只剩 60 股，卖完后投资资产清零', async () => {
      const investSubject = await resolve.id('12101')
      const buy = await builder.process({
        txType: 'investment_buy', txDate: '2026-03-01', amount: 10000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
      })
      await builder.process({
        txType: 'investment_sell', txDate: '2026-03-02', amount: 4000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 40,
      })
      expect((await lotRows())[0].remainingQty).toBe(60)

      await builder.update(buy.transactionId, {
        txType: 'investment_buy', txDate: '2026-03-01', amount: 12000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 100, unitPrice: 120,
      })

      const lots = await lotRows()
      expect(lots.length).toBe(1)
      expect(lots[0].quantity).toBe(100)
      expect(lots[0].remainingQty).toBe(60)      // 旧代码复位成 100（40 股复活）
      // 成本守恒：新金额 12000 − 已结转成本 4000 = 8000
      // （按比例折算成 7200 会正好留下审查 C 抱怨的那 800，剩余股份卖完后永远挂在账上）
      expect(round2(lots[0].remainingCost)).toBe(8000)

      // 把剩下 60 股卖掉：结转成本 8000，收益 6000-8000 = -2000（亏损）
      const sell = await builder.process({
        txType: 'investment_sell', txDate: '2026-04-01', amount: 6000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 60,
      })
      expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)
      expect(await assetBalance()).toBe(0) // 旧代码残留 800
      // 整仓累计损益 = 实收 10000 − 实付 12000 = -2000
      const gainSubject = await resolve.id('40201')
      const pnl = await db.queryOne<{ net: number | null }>(
        `SELECT SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE -je.amount END) as net
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
         WHERE je.subject_id = ? AND je.l3_subject_id = ?`, [gainSubject, investAccountId])
      expect(round2(pnl?.net ?? 0)).toBe(-2000)

      const rest = await db.queryOne<{ q: number }>(
        `SELECT SUM(remaining_qty) as q FROM investment_lots
         WHERE l3_subject_id = ? AND remaining_qty > 0`, [investAccountId])
      expect(round2(rest?.q ?? 0)).toBe(0)
    })

    it('新数量小于已卖数量时抛错，且不落库', async () => {
      const investSubject = await resolve.id('12101')
      const buy = await builder.process({
        txType: 'investment_buy', txDate: '2026-03-01', amount: 10000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
      })
      await builder.process({
        txType: 'investment_sell', txDate: '2026-03-02', amount: 4000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 40,
      })

      const beforeLots = await lotRows()
      await expect(builder.update(buy.transactionId, {
        txType: 'investment_buy', txDate: '2026-03-01', amount: 3000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 30, unitPrice: 100,
      })).rejects.toThrow(/小于已卖出数量/)

      // 事务回滚：批次保持原样
      const afterLots = await lotRows()
      expect(afterLots.map(l => round2(l.remainingCost))).toEqual(beforeLots.map(l => round2(l.remainingCost)))
    })
  })

  // ================================================================
  // REVIEW-C C-2②：软删/恢复「投资卖出」→ 批次回补
  // ================================================================
  describe('C-2② 软删卖出后批次回补', () => {
    // 账面持仓走 builder 的口径（把软删/恢复的卖出算进去）；物理行是延迟同步的缓存
    const held = async () => builder.getInvestPosition(investAccountId)
    const assetBalance = async () => round2((await db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0
       WHERE je.subject_id = ? AND je.l3_subject_id = ?`,
      [await resolve.id('12101'), investAccountId]
    ))?.bal ?? 0)

    async function seed(): Promise<{ buyId: number; sellId: number }> {
      const investSubject = await resolve.id('12101')
      const buy = await builder.process({
        txType: 'investment_buy', txDate: '2026-03-01', amount: 10000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 100, unitPrice: 100,
      })
      const sell = await builder.process({
        txType: 'investment_sell', txDate: '2026-03-02', amount: 4000,
        subjectId: investSubject, accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 40,
      })
      return { buyId: buy.transactionId, sellId: sell.transactionId }
    }

    it('删掉卖出后可以卖出全部真实持仓（旧代码被拦「超过持仓」）', async () => {
      const { sellId } = await seed()
      expect((await held()).totalQty).toBe(60)

      await txRepo.softDelete(sellId)

      const sell = await builder.process({
        txType: 'investment_sell', txDate: '2026-03-05', amount: 12000,
        subjectId: await resolve.id('12101'), accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 100,
      })
      expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)
      // 结转成本 = 10000（不是 6000），收益 2000
      const investSubj = await resolve.id('12101')
      const assetOut = sell.entries.find(e => e.direction === 'credit' && e.subjectId === investSubj)!
      expect(round2(assetOut.amount)).toBe(10000)

      expect(await assetBalance()).toBe(0)   // 不残留
      expect((await held()).totalQty).toBe(0)
    })

    it('删掉卖出后部分卖出：持仓量/成本都按真实剩余算（落地补偿不留漂移）', async () => {
      const { sellId } = await seed()
      await txRepo.softDelete(sellId)

      // 账面回到 100 股 / 10000；再卖 30 股 → 剩 70 股 / 7000
      const sell = await builder.process({
        txType: 'investment_sell', txDate: '2026-03-06', amount: 3000,
        subjectId: await resolve.id('12101'), accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 30,
      })
      expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)

      const left = await held()
      expect(left.totalQty).toBe(70)
      expect(left.totalCost).toBe(7000)
      expect(await assetBalance()).toBe(7000)
    })

    it('删除后恢复卖出：持仓回到 60，且再卖 60 股能正常结转', async () => {
      const { sellId } = await seed()
      await txRepo.softDelete(sellId)
      await txRepo.restore(sellId)

      expect((await held()).totalQty).toBe(60)

      const sell = await builder.process({
        txType: 'investment_sell', txDate: '2026-03-07', amount: 6000,
        subjectId: await resolve.id('12101'), accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 60,
      })
      expect(Math.abs(debitOf(sell.entries) - creditOf(sell.entries))).toBeLessThan(0.005)
      expect(await assetBalance()).toBe(0)
      expect((await held()).totalQty).toBe(0)
    })

    it('软删 → 部分卖出 → 恢复卖出（跨过落地补偿的完整状态机）仍然自洽', async () => {
      const { sellId } = await seed()
      await txRepo.softDelete(sellId)
      await builder.process({
        txType: 'investment_sell', txDate: '2026-03-08', amount: 6000,
        subjectId: await resolve.id('12101'), accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 60,
      })
      // 此时持仓 40 股 / 4000
      expect((await held()).totalQty).toBe(40)

      // 恢复最初那笔 40 股卖出 → 持仓应扣回 40 → 0
      await txRepo.restore(sellId)
      const left = await held()
      expect(left.totalQty).toBe(0)
      expect(left.totalCost).toBe(0)
      expect(await assetBalance()).toBe(0)

      // 再卖 1 股必须被拦（账面确实没有持仓了）
      await expect(builder.process({
        txType: 'investment_sell', txDate: '2026-03-09', amount: 1,
        subjectId: await resolve.id('12101'), accountId: checkingId,
        l3SubjectId: investAccountId, quantity: 1,
      })).rejects.toThrow(/没有可卖出的持仓/)
    })
  })
})
