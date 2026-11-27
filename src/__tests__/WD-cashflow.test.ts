import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { ReportGenerator } from '@/services/report-generator'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'

interface EntrySpec {
  direction: 'debit' | 'credit'
  subjectId: number
  amount: number
  accountId?: number | null
}

/**
 * REVIEW-C P1（C-3）：现金流量表的期末现金必须是**真实余额**，
 * 不能是 openingCash + 已分类净额。
 */
describe('WP-D 复审 C-3 — 现金流量表期初期末自洽', () => {
  let db: TestDatabase
  let gen: ReportGenerator
  let resolve: SubjectResolver
  let repo: AccountRepository
  let checkingId: number
  let cashId: number
  let cardId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    gen = new ReportGenerator(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    repo = new AccountRepository(db)

    checkingId = await repo.create({
      name: '招行', subjectCode: '10201901',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    cashId = await repo.create({
      name: '现金', subjectCode: '10100901',
      accountType: 'cash', subjectId: await resolve.id('10100'),
    })
    cardId = await repo.create({
      name: '招行信用卡', subjectCode: '20100901',
      accountType: 'credit_card', subjectId: await resolve.id('20100'),
    })
  })

  afterEach(async () => await db.close())

  async function addTx(
    txType: string, date: string, amount: number, subjectId: number,
    entries: EntrySpec[], accountId: number | null = null, toAccountId: number | null = null
  ): Promise<number> {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, to_account_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [txType, date, amount, subjectId, accountId, toAccountId]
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

  /** 2 月收入 100000 进招行 → 3 月初现金 = 100000 */
  async function seedOpening(): Promise<void> {
    const income = await resolve.id('40101')
    const bank = await resolve.id('10201')
    await addTx('income', '2026-02-10', 100000, income, [
      { direction: 'debit', subjectId: bank, amount: 100000, accountId: checkingId },
      { direction: 'credit', subjectId: income, amount: 100000 },
    ], checkingId)
  }

  /** 用「转账」还信用卡 400（UI 路径：add.vue 的转账目标可选负债账户） */
  async function transferToCard(amount: number, date = '2026-03-10'): Promise<void> {
    const bank = await resolve.id('10201')
    const cardSubject = await resolve.id('20100')
    await addTx('transfer', date, amount, bank, [
      { direction: 'credit', subjectId: bank, amount, accountId: checkingId },
      { direction: 'debit', subjectId: cardSubject, amount, accountId: cardId },
    ], checkingId, cardId)
  }

  // --- ① 转账还信用卡：期末现金 = 真实余额，且分类净额能解释差额 ----------
  it('转账还信用卡：closingCash 取真实余额，且 opening + netIncrease === closingCash', async () => {
    await seedOpening()
    await transferToCard(400)

    const cf = await gen.generateCashFlow(2026, 3)

    expect(cf.openingCash).toBe(100000)
    // 旧 bug：closing = opening + 0 = 100000，而真实余额是 99600
    expect(cf.closingCash).toBe(99600)
    // 转账到负债账户属筹资活动流出 → 分类净额也能解释这 400
    expect(cf.financingOutflows.reduce((s, i) => s + i.amount, 0)).toBe(400)
    expect(cf.financingNet).toBe(-400)
    expect(cf.netIncrease).toBe(-400)
    expect(cf.unclassifiedNet).toBe(0)
    // 自洽：期初 + 分类净额 === 期末
    expect(cf.openingCash + cf.netIncrease).toBe(cf.closingCash)
  })

  it('未进入任何分类的现金流动：closingCash 仍是真实余额，差额显式暴露为 unclassifiedNet', async () => {
    await seedOpening()
    // credit_card_spend 被 classifyCashFlow 判为 null（非现金流），却带着一条现金腿 —— 模拟"漏分类"
    const bank = await resolve.id('10201')
    const cardSubject = await resolve.id('20100')
    await addTx('credit_card_spend', '2026-03-05', 250, cardSubject, [
      { direction: 'credit', subjectId: bank, amount: 250, accountId: checkingId },
      { direction: 'debit', subjectId: cardSubject, amount: 250, accountId: cardId },
    ], checkingId, cardId)

    const cf = await gen.generateCashFlow(2026, 3)
    expect(cf.openingCash).toBe(100000)
    expect(cf.closingCash).toBe(99750)      // 真实余额，不随分类走
    expect(cf.netIncrease).toBe(0)          // 分类合计仍是 0
    expect(cf.unclassifiedNet).toBe(-250)   // 差额被显式说出来
    expect(cf.openingCash + cf.netIncrease + cf.unclassifiedNet).toBe(cf.closingCash)
  })

  it('现金 → 现金的内部转账：不计入任何活动，也不产生差额', async () => {
    await seedOpening()
    const bank = await resolve.id('10201')
    const cashSubject = await resolve.id('10100')
    await addTx('transfer', '2026-03-12', 500, bank, [
      { direction: 'credit', subjectId: bank, amount: 500, accountId: checkingId },
      { direction: 'debit', subjectId: cashSubject, amount: 500, accountId: cashId },
    ], checkingId, cashId)

    const cf = await gen.generateCashFlow(2026, 3)
    expect(cf.operatingNet).toBe(0)
    expect(cf.investingNet).toBe(0)
    expect(cf.financingNet).toBe(0)
    expect(cf.netIncrease).toBe(0)
    expect(cf.openingCash).toBe(100000)
    expect(cf.closingCash).toBe(100000)     // 内部搬运，现金总额不变
    expect(cf.unclassifiedNet).toBe(0)
  })

  // --- ② 相邻月份衔接：上月期末 === 本月期初 -----------------------------
  it('相邻月份衔接：3 月期末 === 4 月期初（含转账还卡与真实支出）', async () => {
    await seedOpening()
    await transferToCard(400, '2026-03-10')

    // 4 月再花 100 餐饮
    const expense = await resolve.id('50201')
    const bank = await resolve.id('10201')
    await addTx('expense', '2026-04-08', 100, expense, [
      { direction: 'debit', subjectId: expense, amount: 100 },
      { direction: 'credit', subjectId: bank, amount: 100, accountId: checkingId },
    ], checkingId)

    const march = await gen.generateCashFlow(2026, 3)
    const april = await gen.generateCashFlow(2026, 4)

    // 旧 bug：3 月 closing = 100000（推算），4 月 opening = 99600（真实）
    expect(march.closingCash).toBe(99600)
    expect(april.openingCash).toBe(99600)
    expect(april.openingCash).toBe(march.closingCash)

    // 每个月内部也自洽
    expect(march.openingCash + march.netIncrease + march.unclassifiedNet).toBe(march.closingCash)
    expect(april.openingCash + april.netIncrease + april.unclassifiedNet).toBe(april.closingCash)
    expect(april.closingCash).toBe(99500)
    expect(april.operatingNet).toBe(-100)
  })

  it('跨年边界：2026-12 期末 === 2027-01 期初', async () => {
    const income = await resolve.id('40101')
    const bank = await resolve.id('10201')
    await addTx('income', '2026-12-20', 777, income, [
      { direction: 'debit', subjectId: bank, amount: 777, accountId: checkingId },
      { direction: 'credit', subjectId: income, amount: 777 },
    ], checkingId)

    const dec = await gen.generateCashFlow(2026, 12)
    const jan = await gen.generateCashFlow(2027, 1)
    expect(dec.closingCash).toBe(777)
    expect(jan.openingCash).toBe(777)
    expect(jan.closingCash).toBe(777)
  })
})
