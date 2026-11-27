import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { TransactionRepository, localDateStr, daysAgoStr } from '@/repositories/transaction-repo'
import { SubjectRepository } from '@/repositories/subject-repo'
import { AccountRepository } from '@/repositories/account-repo'
import { SubjectResolver } from '@/services/subject-resolver'

describe('TransactionRepository — archive lock & soft delete', () => {
  let db: TestDatabase
  let repo: TransactionRepository
  let createdTxId: number
  // RP-08: 不再写死 '2026-05-15' 这类绝对日期（会随真实时间腐烂），
  // 一律相对「今天」生成，测试在任何一天跑都成立。
  let today: string

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)
    today = localDateStr()

    // Create a test account first
    const accountRepo = new AccountRepository(db)
    const resolve = new SubjectResolver(db)
    await resolve.preload()
    const checkingSubject = await resolve.id('10201')
    const code = await accountRepo.getNextSubjectCode(checkingSubject)
    await accountRepo.create({
      name: '测试账户',
      subjectCode: code,
      accountType: 'checking',
      subjectId: checkingSubject,
    })

    // Create a test transaction
    const expenseSubject = await resolve.id('50101')
    createdTxId = await repo.create({
      txType: 'expense',
      txDate: today,
      amount: 100,
      subjectId: expenseSubject,
      note: '测试交易',
    })
  })

  afterEach(async () => {
    await db.close()
  })

  // === Archive lock tests ===
  describe('archive lock', () => {
    it('should prevent updating an archived transaction', async () => {
      await db.execute(
        'UPDATE transactions SET archived = 1 WHERE id = ?',
        [createdTxId]
      )
      await expect(
        repo.update(createdTxId, { amount: 200 })
      ).rejects.toThrow('已归档的交易无法修改')
    })

    it('should prevent soft-deleting an archived transaction', async () => {
      await db.execute(
        'UPDATE transactions SET archived = 1 WHERE id = ?',
        [createdTxId]
      )
      await expect(
        repo.softDelete(createdTxId)
      ).rejects.toThrow('已归档的交易无法删除')
    })

    it('should allow updating a non-archived transaction', async () => {
      await repo.update(createdTxId, { amount: 200 })
      const tx = await repo.findById(createdTxId)
      expect(tx?.amount).toBe(200)
    })

    it('should prevent updating a soft-deleted transaction', async () => {
      await repo.softDelete(createdTxId)
      await expect(
        repo.update(createdTxId, { amount: 200 })
      ).rejects.toThrow('已删除的交易无法修改')
    })
  })

  // === Soft delete tests ===
  describe('soft delete', () => {
    it('should mark is_deleted = 1', async () => {
      await repo.softDelete(createdTxId)
      const tx = await repo.findById(createdTxId)
      expect(tx?.isDeleted).toBe(1)
    })

    it('should exclude deleted transactions from findDetails', async () => {
      await repo.softDelete(createdTxId)
      const results = await repo.findDetails({})
      expect(results.find(r => r.id === createdTxId)).toBeUndefined()
    })

    it('should prevent double soft-delete', async () => {
      await repo.softDelete(createdTxId)
      await expect(
        repo.softDelete(createdTxId)
      ).rejects.toThrow('交易已被删除')
    })

    it('should restore a soft-deleted transaction', async () => {
      await repo.softDelete(createdTxId)
      await repo.restore(createdTxId)
      const tx = await repo.findById(createdTxId)
      expect(tx?.isDeleted).toBe(0)

      const results = await repo.findDetails({})
      expect(results.find(r => r.id === createdTxId)).toBeDefined()
    })

    it('should show restored transactions in findDeleted result', async () => {
      await repo.softDelete(createdTxId)
      const deleted = await repo.findDeleted()
      expect(deleted.find(d => d.id === createdTxId)).toBeDefined()
    })

    it('should stamp deleted_at with today (local YYYY-MM-DD) on soft delete', async () => {
      await repo.softDelete(createdTxId)
      const tx = await repo.findById(createdTxId)
      expect(tx?.deletedAt).toBe(localDateStr())
      expect((tx?.deletedAt as string)).toHaveLength(10)
    })

    it('should clear deleted_at when restoring', async () => {
      await repo.softDelete(createdTxId)
      await repo.restore(createdTxId)
      const tx = await repo.findById(createdTxId)
      expect(tx?.deletedAt ?? null).toBeNull()
    })

    it('should throw when restoring a non-deleted transaction', async () => {
      await expect(
        repo.restore(createdTxId)
      ).rejects.toThrow('该交易未被删除')
    })
  })

  // === Permanent delete tests ===
  describe('permanent delete', () => {
    it('should physically remove the transaction', async () => {
      await repo.softDelete(createdTxId)
      await repo.permanentDelete(createdTxId)
      const tx = await repo.findById(createdTxId)
      expect(tx).toBeNull()
    })

    it('should refuse to hard-delete an active (not soft-deleted) transaction', async () => {
      await expect(repo.permanentDelete(createdTxId)).rejects.toThrow('活跃交易不能永久删除')
      const tx = await repo.findById(createdTxId)
      expect(tx).not.toBeNull()
      expect(tx?.isDeleted).toBe(0)
    })

    it('should cascade delete journal entries', async () => {
      // Insert mock journal entries
      await db.execute(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, 1, 'debit', 100, ?)`,
        [createdTxId, today]
      )
      // RP-02: 活跃交易不许硬删，先软删除再物理删除
      await repo.softDelete(createdTxId)
      await repo.permanentDelete(createdTxId)

      const entries = await db.query(
        'SELECT id FROM journal_entries WHERE transaction_id = ?',
        [createdTxId]
      )
      expect(entries.length).toBe(0)
    })

    it('should cascade delete all child rows atomically', async () => {
      await db.execute(
        `INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (?, 'test', '{}')`,
        [createdTxId]
      )
      await db.execute(
        `INSERT INTO split_transactions (transaction_id, subject_id, amount) VALUES (?, 1, 100)`,
        [createdTxId]
      )
      await db.execute(
        `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
         VALUES (?, 1, 1200, 12, 100, 12, ?)`,
        [createdTxId, today]
      )
      const scheduleId = (await db.queryOne<{id: number}>(
        'SELECT last_insert_rowid() as id'))!.id
      await db.execute(
        `INSERT INTO pending_items (item_type, reference_id, description, amount, due_date)
         VALUES ('amortization', ?, '测试摊销', 100, ?)`,
        [scheduleId, today]
      )

      await repo.softDelete(createdTxId)
      await repo.permanentDelete(createdTxId)

      for (const table of ['journal_entries', 'edit_history', 'split_transactions', 'amortization_schedules']) {
        const left = await db.query(`SELECT id FROM ${table} WHERE transaction_id = ?`, [createdTxId])
        expect(left.length, `${table} should be empty`).toBe(0)
      }
      const pendingLeft = await db.query(
        `SELECT id FROM pending_items WHERE item_type = 'amortization' AND reference_id = ?`,
        [scheduleId]
      )
      expect(pendingLeft.length).toBe(0)
      expect(await repo.findById(createdTxId)).toBeNull()
    })
  })

  // === Purge expired tests ===
  describe('purge expired', () => {
    it('should purge transactions deleted more than 30 days ago', async () => {
      // Create an old transaction and pretend it was deleted 40 days ago
      const oldTxId = await repo.create({
        txType: 'expense',
        txDate: daysAgoStr(40),
        amount: 50,
        subjectId: 1,
      })
      await repo.softDelete(oldTxId)
      // RP-01: 30 天窗口按 deleted_at 判定 —— 显式把删除时间回拨到 40 天前
      await db.execute('UPDATE transactions SET deleted_at = ? WHERE id = ?', [daysAgoStr(40), oldTxId])

      const purged = await repo.purgeExpired()
      expect(purged).toBe(1)
      expect(await repo.findById(oldTxId)).toBeNull()
    })

    it('should keep transactions deleted less than 30 days ago', async () => {
      await repo.softDelete(createdTxId) // deleted_at = today

      const purged = await repo.purgeExpired()
      expect(purged).toBe(0)
      expect(await repo.findById(createdTxId)).not.toBeNull()
    })

    it('should judge the 30-day window by deleted_at, not by tx_date', async () => {
      // 一年前的交易，但刚刚才删 → 仍在回收站，不能被清掉
      const oldTxId = await repo.create({
        txType: 'expense',
        txDate: daysAgoStr(365),
        amount: 10,
        subjectId: 1,
      })
      await repo.softDelete(oldTxId)

      expect(await repo.purgeExpired()).toBe(0)
      expect(await repo.findById(oldTxId)).not.toBeNull()
      const stillListed = await repo.findDeleted()
      expect(stillListed.find(d => d.id === oldTxId)).toBeDefined()
    })
  })

  // === Edge case: non-existent transaction ===
  describe('edge cases', () => {
    it('should throw when updating non-existent transaction', async () => {
      await expect(
        repo.update(99999, { amount: 200 })
      ).rejects.toThrow('交易不存在')
    })

    it('should throw when soft-deleting non-existent transaction', async () => {
      await expect(
        repo.softDelete(99999)
      ).rejects.toThrow('交易不存在')
    })

    it('should throw when restoring non-existent transaction', async () => {
      await expect(
        repo.restore(99999)
      ).rejects.toThrow('交易不存在')
    })
  })
})

describe('TransactionRepository — transaction operations', () => {
  let db: TestDatabase
  let repo: TransactionRepository

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)
  })

  afterEach(async () => {
    await db.close()
  })

  it('should create a transaction and return its ID', async () => {
    const id = await repo.create({
      txType: 'expense',
      txDate: '2026-05-20',
      amount: 50,
      subjectId: 1,
      note: '午餐',
    })
    expect(id).toBeGreaterThan(0)

    const tx = await repo.findById(id)
    expect(tx).not.toBeNull()
    expect(tx!.txType).toBe('expense')
    expect(tx!.amount).toBe(50)
  })

  it('should filter by date range', async () => {
    await repo.create({ txType: 'expense', txDate: '2026-01-01', amount: 10, subjectId: 1 })
    await repo.create({ txType: 'expense', txDate: '2026-06-01', amount: 20, subjectId: 1 })
    await repo.create({ txType: 'expense', txDate: '2026-12-01', amount: 30, subjectId: 1 })

    const results = await repo.findDetails({
      startDate: '2026-03-01',
      endDate: '2026-09-01',
    })
    expect(results.length).toBe(1)
    expect(results[0].amount).toBe(20)
  })

  it('should filter by transaction type', async () => {
    await repo.create({ txType: 'income', txDate: '2026-05-01', amount: 100, subjectId: 1 })
    await repo.create({ txType: 'expense', txDate: '2026-05-01', amount: 50, subjectId: 1 })
    await repo.create({ txType: 'expense', txDate: '2026-05-01', amount: 30, subjectId: 1 })

    const results = await repo.findDetails({ txType: 'expense' })
    expect(results.length).toBe(2)
  })
})
