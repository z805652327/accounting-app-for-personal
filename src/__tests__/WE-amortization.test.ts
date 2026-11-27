/**
 * WP-E · 摊销（DP-05 / DP-06）
 *
 * DP-06：`amortization_schedules.l3_subject_id` 是 **accounts.id**（v2 语义），
 *        旧实现拿它去查 `accounting_subjects` → 恒失败 → 摊销永远记 50101。
 *        现在：摊销费用科目优先 50702，归集账户从 `accounts.subject_id` 取。
 * DP-05：`dueDate` / `entry_date` 必须是 10 字符 `YYYY-MM-DD`。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { AmortizationService } from '@/services/amortization.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { localDateString } from '@/utils/format'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100
const DATE10 = /^\d{4}-\d{2}-\d{2}$/

function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}

describe('WP-E 摊销', () => {
  let db: TestDatabase
  let svc: AmortizationService
  let resolve: SubjectResolver
  let accountId: number
  let dummyTxId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const repo = new AccountRepository(db)
    accountId = await repo.create({
      name: '预付年费',
      subjectCode: '14100901',
      accountType: 'prepaid',
      subjectId: await resolve.id('14100'),
    })

    dummyTxId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id)
       VALUES ('expense', '2026-01-01', 1, ?)`,
      [await resolve.id('50101')]
    )
  })

  afterEach(async () => { await db.close() })

  async function makeSchedule(periods: number, amountPerPeriod = 1000, startDate = monthsAgo(2)) {
    return svc.create({
      transactionId: dummyTxId,
      l3SubjectId: accountId,
      totalAmount: round2(periods * amountPerPeriod),
      periods,
      amountPerPeriod,
      startDate,
    })
  }

  it('DP-06: 借方落 50702（不是 50101），归集账户 l3 是 accounts.id', async () => {
    const scheduleId = await makeSchedule(3, 1000)
    const item = (await svc.generatePendingItems())
      .find(i => i.referenceId === scheduleId)!
    expect(item).toBeDefined()

    await svc.executePending(item)

    const entries = await db.query<any>(
      'SELECT * FROM journal_entries WHERE transaction_id IN (SELECT id FROM transactions WHERE note = ?)',
      [item.description]
    )
    expect(entries.length).toBe(2)
    const debit = entries.find(e => e.direction === 'debit')!
    const credit = entries.find(e => e.direction === 'credit')!

    expect(debit.subjectId, 'DP-06: 摊销费用科目应为 50702').toBe(await resolve.id('50702'))
    expect(debit.subjectId).not.toBe(await resolve.id('50101'))
    expect(credit.subjectId).toBe(await resolve.id('14100'))          // 待摊费用
    expect(debit.l3SubjectId).toBe(accountId)
    expect(credit.l3SubjectId).toBe(accountId)
    expect(debit.amount).toBe(credit.amount)
    expect(debit.amount).toBe(1000)

    const tx = await db.queryOne<any>('SELECT * FROM transactions WHERE id = ?', [debit.transactionId])
    expect(tx.subjectId).toBe(await resolve.id('50702'))
    expect(tx.accountId).toBe(accountId)

    // 分录日期 10 字符
    for (const e of entries) {
      expect(e.entryDate.length).toBe(10)
      expect(e.entryDate).toMatch(DATE10)
    }
  })

  it('DP-05: 待办 dueDate 全部是 10 字符，且落在 startDate 之后逐月推进', async () => {
    const start = monthsAgo(3, 1)
    const scheduleId = await makeSchedule(6, 500, start)

    const items = (await svc.generatePendingItems()).filter(i => i.referenceId === scheduleId)
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) {
      expect(item.dueDate).toMatch(DATE10)
      expect(item.dueDate.length).toBe(10)
      expect(item.amount).toBe(500)
    }
    const dates = items.map(i => i.dueDate)
    const sorted = [...dates].sort()
    expect(dates).toEqual(sorted)
  })

  it('DP-05: 执行时把 7 字符 dueDate 补全成 10 字符再落 entry_date', async () => {
    const scheduleId = await makeSchedule(1, 2000, '2026-05-01')

    await svc.executePending({
      id: 0, itemType: 'amortization', referenceId: scheduleId,
      description: '日期补全', amount: 2000,
      dueDate: '2026-05', isDone: false, createdAt: '2026-05',
    })

    const entries = await db.query<any>('SELECT entry_date FROM journal_entries')
    expect(entries.length).toBe(2)
    for (const e of entries) {
      expect(e.entryDate).toBe('2026-05-01')
      expect(e.entryDate.length).toBe(10)
    }
  })

  it('摊销执行完毕后 remaining_periods 归零且不再生成待办', async () => {
    const scheduleId = await makeSchedule(2, 700, monthsAgo(5, 1))

    let items = (await svc.generatePendingItems()).filter(i => i.referenceId === scheduleId)
    expect(items.length).toBe(2)

    for (const item of items) {
      await svc.executePending(item)
    }

    const schedule = await db.queryOne<any>(
      'SELECT remaining_periods, is_active FROM amortization_schedules WHERE id = ?', [scheduleId]
    )
    expect(schedule.remainingPeriods).toBe(0)
    expect(schedule.isActive).toBe(0)

    items = (await svc.generatePendingItems()).filter(i => i.referenceId === scheduleId)
    expect(items.length, '摊销完毕后不应再生成待办').toBe(0)
  })

  it('已终止的摊销计划拒绝继续执行', async () => {
    const scheduleId = await makeSchedule(1, 100, monthsAgo(1))
    await db.execute('UPDATE amortization_schedules SET is_active = 0 WHERE id = ?', [scheduleId])

    await expect(
      svc.executePending({
        id: 0, itemType: 'amortization', referenceId: scheduleId,
        description: '已终止', amount: 100,
        dueDate: monthsAgo(0), isDone: false, createdAt: monthsAgo(0),
      })
    ).rejects.toThrow('摊销计划已终止')
  })
})
