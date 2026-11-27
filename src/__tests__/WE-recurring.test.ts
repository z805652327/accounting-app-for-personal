/**
 * WP-E · 定期记账（DP-05 / DP-07 / DP-08）
 *
 * ① DP-07：分录必须成对（借贷相等），缺账户/科目或类型不支持时
 *    生成阶段跳过、执行阶段抛错 —— 不再写单边分录或空交易。
 * ② DP-08：从 lastGenerated 到今天的所有到期期次都要补齐（跨 5 个月 → 5 期）。
 * ③ DP-05：所有 dueDate / entry_date 都是 10 字符 `YYYY-MM-DD`。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { RecurringService, type RecurringRule } from '@/services/recurring.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import type { AccountType } from '@/types'
import { addMonths, localDateString } from '@/utils/format'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
const DATE10 = /^\d{4}-\d{2}-\d{2}$/

function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}
function daysAgo(n: number): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n))
}

describe('WP-E 定期记账', () => {
  let db: TestDatabase
  let svc: RecurringService
  let resolve: SubjectResolver
  let bankId: number
  let cashId: number
  let cardId: number
  let investAccountId: number
  let expenseSubjectId: number
  let incomeSubjectId: number
  let loanSubjectId: number
  let investSubjectId: number
  let assetSubjectId: number

  async function makeAccount(name: string, type: AccountType, subjectCode: string): Promise<number> {
    const repo = new AccountRepository(db)
    const suffix = String(Math.abs(hash(name)) % 100000).padStart(5, '0')
    return repo.create({
      name,
      subjectCode: `${subjectCode}${suffix}`.slice(0, 8),
      accountType: type,
      subjectId: await resolve.id(subjectCode),
    })
  }

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new RecurringService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    bankId = await makeAccount('招商银行', 'checking', '10201')
    cashId = await makeAccount('现金', 'cash', '10100')
    cardId = await makeAccount('信用卡', 'credit_card', '20100')
    investAccountId = await makeAccount('基金账户', 'investment', '12100')

    expenseSubjectId = await resolve.id('50101')
    incomeSubjectId = await resolve.id('40101')
    loanSubjectId = await resolve.id('21100')
    investSubjectId = await resolve.id('12100')
    assetSubjectId = await resolve.id('13103')
  })

  afterEach(async () => { await db.close() })

  async function rule(overrides: Partial<Parameters<RecurringService['create']>[0]> = {}) {
    return svc.create({
      name: '测试规则',
      txType: 'expense',
      amount: 1000,
      subjectId: expenseSubjectId,
      accountId: bankId,
      frequency: 'monthly',
      startDate: monthsAgo(1),
      ...overrides,
    })
  }

  function pendingFor(ruleId: number, dueDate: string) {
    return {
      id: 0, itemType: 'recurring' as const, referenceId: ruleId,
      description: '测试规则', amount: 1000, dueDate, isDone: false, createdAt: dueDate,
    }
  }

  // ── DP-08 ──────────────────────────────────────────────────
  it('DP-08: 跨 5 个月的月度规则一次补出 5 期', async () => {
    const start = monthsAgo(5, 1)
    const ruleId = await rule({ startDate: start })
    // 上一期已生成
    await db.execute('UPDATE recurring_rules SET last_generated = ? WHERE id = ?', [start, ruleId])

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === ruleId)
    expect(items.length, '隔 5 个月应补齐 5 期，而不是只补最近一期').toBe(5)

    const expected = [1, 2, 3, 4, 5].map(i => `${addMonths(start, i).slice(0, 7)}-01`)
    expect(items.map(i => i.dueDate)).toEqual(expected)

    for (const item of items) {
      expect(item.dueDate).toMatch(DATE10)
      expect(item.amount).toBe(1000)
    }
  })

  it('DP-08: 补完 5 期后 last_generated 前进到最后一期，不会重复生成', async () => {
    const start = monthsAgo(5, 1)
    const ruleId = await rule({ startDate: start })
    await db.execute('UPDATE recurring_rules SET last_generated = ? WHERE id = ?', [start, ruleId])

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === ruleId)
    expect(items.length).toBe(5)

    for (const item of items) {
      await svc.executePending(item)
    }

    const after = await svc.findById(ruleId)
    expect(after!.lastGenerated).toBe(items[items.length - 1].dueDate)
    expect((await svc.generatePendingItems()).filter(i => i.referenceId === ruleId).length).toBe(0)

    // 5 笔交易、每笔两行分录
    const entries = await db.query<any>(
      `SELECT je.* FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id
       WHERE t.note LIKE '%测试规则%'`
    )
    expect(entries.length).toBe(10)
    for (const e of entries) {
      expect(e.entryDate.length).toBe(10)
      expect(e.entryDate).toMatch(DATE10)
    }
  })

  it('DP-08: weekly 用本地日期步进，相邻两期正好 7 天', async () => {
    const start = daysAgo(28)
    const ruleId = await rule({ frequency: 'weekly', startDate: start })

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === ruleId)
    expect(items.length).toBe(5)   // 28/7 + 1

    for (let i = 1; i < items.length; i++) {
      const prev = new Date(`${items[i - 1].dueDate}T00:00:00`)
      const cur = new Date(`${items[i].dueDate}T00:00:00`)
      const diffDays = Math.round((cur.getTime() - prev.getTime()) / 86400000)
      expect(diffDays, `${items[i - 1].dueDate} → ${items[i].dueDate}`).toBe(7)
    }
    for (const item of items) expect(item.dueDate).toMatch(DATE10)
  })

  it('DP-08: daily 只补 last_generated 之后到期的那几天', async () => {
    const start = daysAgo(3)
    const ruleId = await rule({ frequency: 'daily', startDate: start })
    await db.execute('UPDATE recurring_rules SET last_generated = ? WHERE id = ?', [
      daysAgo(2), ruleId,
    ])

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === ruleId)
    expect(items.map(i => i.dueDate)).toEqual([daysAgo(1), daysAgo(0)])
  })

  // ── DP-07 ──────────────────────────────────────────────────
  it('DP-07: 缺账户的规则在生成阶段被跳过，执行阶段抛错', async () => {
    const ruleId = await rule({ name: '缺账户', accountId: null, startDate: monthsAgo(2) })

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === ruleId)
    expect(items.length, '缺账户的规则不应生成待办').toBe(0)

    await expect(
      svc.executePending(pendingFor(ruleId, monthsAgo(0)))
    ).rejects.toThrow('规则不完整')

    // 没留下空交易
    const txs = await db.query<any>(`SELECT * FROM transactions WHERE note LIKE '%缺账户%'`)
    expect(txs.length).toBe(0)
  })

  it('DP-07: 转账只填一个账户 → 跳过 + 抛错，绝不生成 0 条分录的交易', async () => {
    const ruleId = await rule({
      name: '单向转账', txType: 'transfer', accountId: bankId, toAccountId: null,
    })

    expect((await svc.generatePendingItems()).filter(i => i.referenceId === ruleId).length).toBe(0)
    await expect(
      svc.executePending(pendingFor(ruleId, monthsAgo(0)))
    ).rejects.toThrow('缺少转入账户')

    const txs = await db.query<any>(`SELECT * FROM transactions WHERE note LIKE '%单向转账%'`)
    expect(txs.length).toBe(0)
  })

  it('DP-07: 转出=转入同一个账户被拒绝', async () => {
    const ruleId = await rule({
      name: '自转账', txType: 'transfer', accountId: bankId, toAccountId: bankId,
    })
    expect((await svc.generatePendingItems()).filter(i => i.referenceId === ruleId).length).toBe(0)
    await expect(
      svc.executePending(pendingFor(ruleId, monthsAgo(0)))
    ).rejects.toThrow('不能是同一个账户')
  })

  it('DP-07: 金额为 0 的规则不生成待办（避免空交易）', async () => {
    const ruleId = await rule({ name: '零金额', amount: 0 })
    expect((await svc.generatePendingItems()).filter(i => i.referenceId === ruleId).length).toBe(0)
    await expect(
      svc.executePending(pendingFor(ruleId, monthsAgo(0)))
    ).rejects.toThrow('金额必须大于 0')
  })

  it('DP-07: 需要投资批次/摊销副作用的类型被明确拒绝（不再是空交易）', async () => {
    const ruleId = await rule({ name: '投资买入', txType: 'investment_buy', subjectId: investSubjectId })

    expect((await svc.generatePendingItems()).filter(i => i.referenceId === ruleId).length).toBe(0)
    await expect(
      svc.executePending(pendingFor(ruleId, monthsAgo(0)))
    ).rejects.toThrow('暂不支持')

    const txs = await db.query<any>(`SELECT * FROM transactions WHERE tx_type = 'investment_buy'`)
    expect(txs.length).toBe(0)
  })

  it('DP-07: 10 种受支持类型都能生成借贷平衡的完整分录', async () => {
    const cases: Array<{ txType: string; subjectId: number; accountId?: number | null; toAccountId?: number | null; l3SubjectId?: number | null }> = [
      { txType: 'income', subjectId: incomeSubjectId, accountId: bankId },
      { txType: 'salary', subjectId: incomeSubjectId, accountId: bankId },
      { txType: 'expense', subjectId: expenseSubjectId, accountId: bankId },
      { txType: 'transfer', subjectId: expenseSubjectId, accountId: bankId, toAccountId: cashId },
      { txType: 'loan_receive', subjectId: loanSubjectId, accountId: bankId },
      { txType: 'loan_repay', subjectId: loanSubjectId, accountId: bankId },
      { txType: 'credit_card_spend', subjectId: expenseSubjectId, accountId: cardId },
      { txType: 'credit_card_repay', subjectId: loanSubjectId, accountId: cardId, toAccountId: bankId },
      { txType: 'asset_purchase', subjectId: assetSubjectId, accountId: bankId },
      { txType: 'valuation_adjust', subjectId: investSubjectId, accountId: null, l3SubjectId: investAccountId },
    ]

    for (const c of cases) {
      const ruleId = await svc.create({
        name: `用例-${c.txType}`,
        txType: c.txType,
        amount: 1000,
        subjectId: c.subjectId,
        accountId: c.accountId ?? null,
        toAccountId: c.toAccountId ?? null,
        l3SubjectId: c.l3SubjectId ?? null,
        frequency: 'monthly',
        startDate: monthsAgo(1),
      })

      const dueDate = `${addMonths(monthsAgo(1), 1).slice(0, 7)}-01`
      await svc.executePending({
        id: 0, itemType: 'recurring', referenceId: ruleId,
        description: `用例-${c.txType}`, amount: 1000, dueDate,
        isDone: false, createdAt: dueDate,
      })

      const tx = await db.queryOne<any>(
        `SELECT * FROM transactions WHERE note LIKE ?`, [`%用例-${c.txType}%`]
      )
      expect(tx, `${c.txType}: 没有创建交易`).not.toBeNull()

      const entries = await db.query<any>(
        'SELECT * FROM journal_entries WHERE transaction_id = ?', [tx.id]
      )
      expect(entries.length, `${c.txType}: 分录不足两行`).toBeGreaterThanOrEqual(2)

      const debit = round2(entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0))
      const credit = round2(entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0))
      expect(debit, `${c.txType}: 借方合计`).toBe(1000)
      expect(credit, `${c.txType}: 贷方合计`).toBe(1000)
      expect(entries.some(e => e.direction === 'debit'), `${c.txType}: 缺借方`).toBe(true)
      expect(entries.some(e => e.direction === 'credit'), `${c.txType}: 缺贷方`).toBe(true)

      for (const e of entries) {
        expect(e.entryDate.length, `${c.txType}: entry_date 必须是 10 字符`).toBe(10)
        expect(e.entryDate).toMatch(DATE10)
      }
      expect(tx.txDate).toMatch(DATE10)
    }
  })

  it('DP-05: 7 字符 dueDate 落库前补全为 10 字符', async () => {
    const ruleId = await rule({ name: '日期补全' })
    await svc.executePending(pendingFor(ruleId, '2026-05'))

    const tx = await db.queryOne<any>(`SELECT * FROM transactions WHERE note LIKE '%日期补全%'`)
    expect(tx.txDate).toBe('2026-05-01')
    const entries = await db.query<any>(
      'SELECT entry_date FROM journal_entries WHERE transaction_id = ?', [tx.id]
    )
    for (const e of entries) expect(e.entryDate).toBe('2026-05-01')
  })

  it('DP-07: 频率只接受 5 个合法值', async () => {
    await expect(rule({ frequency: 'hourly' as any })).rejects.toThrow('不支持的频率')
    const ruleId = await rule({ frequency: 'quarterly' })
    const r = (await svc.findById(ruleId)) as RecurringRule
    expect(r.frequency).toBe('quarterly')
  })
})

/** 稳定的小哈希，只为生成唯一的 subject_code */
function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return h
}
