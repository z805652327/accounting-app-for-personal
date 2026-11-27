import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { DepreciationService } from '@/services/depreciation.service'
import { AmortizationService } from '@/services/amortization.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'

/**
 * 第四轮（C 审查剩余数字正确性）回归锁：
 *  ① 软删/恢复/永久删「资产处置」后，折旧配置必须能恢复可折旧（且幂等、不重复折旧）
 *  ② 编辑分拆交易后 split_transactions 不能残留
 *  ③ 设置页「新增摊销计划」的创建路径必须可用（来源交易 / 账户语义 / 金额校验）
 */

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

describe('WH 折旧配置随处置交易生命周期', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let dep: DepreciationService
  let resolve: SubjectResolver
  let txRepo: TransactionRepository

  let cashId: number
  let assetId: number
  let disposeTxId: number

  const findAllIds = async () => (await dep.findAll()).map(c => c.accountId)

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    dep = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    txRepo = new TransactionRepository(db)

    const accRepo = new AccountRepository(db)
    cashId = await accRepo.create({
      name: '储蓄卡', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
    assetId = await accRepo.create({
      name: '笔记本', subjectCode: '13103001',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
  })

  afterEach(async () => { await db.close() })

  /** 建资产 → 提 2 期 → 处置 */
  async function seedPurchasedAndDisposed(): Promise<void> {
    await builder.process({
      txType: 'asset_purchase', txDate: '2026-01-01', amount: 12000,
      subjectId: await resolve.id('13103'), l3SubjectId: assetId, accountId: cashId,
      depreciationMonths: 12, residualValue: 0, note: '笔记本',
    })
    const pending = await dep.generatePendingItems('2026-03-31')
    expect(pending.length).toBe(2)
    for (const item of pending) await dep.executePending(item)
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(2000)

    const dispose = await builder.process({
      txType: 'asset_dispose', txDate: '2026-03-10', amount: 12000,
      subjectId: await resolve.id('13103'), l3SubjectId: assetId, accountId: cashId,
      disposalProceeds: 0,
    })
    disposeTxId = dispose.transactionId
  }

  it('处置后停用 → 软删处置恢复可折旧 → 恢复处置重新终止（幂等）→ 永久删也恢复', async () => {
    await seedPurchasedAndDisposed()

    // 处置生效：配置从 findAll 消失
    expect(await findAllIds()).toEqual([])

    // 软删处置 → 重新可折旧，累计折旧不含被删的处置冲销（回到 2000）
    await txRepo.softDelete(disposeTxId)
    expect(await findAllIds()).toEqual([assetId])
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(2000)

    // 后续期次重新出现在待办里，且不与已提的期次重复（期次按月末日：02-28 / 03-31 已入账）
    const regenerated = await dep.generatePendingItems('2026-05-31')
    const dueDates = regenerated.map(i => i.dueDate)
    expect(dueDates).not.toContain('2026-02-28')
    expect(dueDates).not.toContain('2026-03-31')
    expect(dueDates[0]).toBe('2026-04-30')
    expect(round2(regenerated[0].amount)).toBe(1000)

    // 恢复处置 → 再次终止；反复两次仍然只有一条配置、不重复冲销
    for (let i = 0; i < 2; i++) {
      await txRepo.restore(disposeTxId)
      expect(await findAllIds()).toEqual([])
      await txRepo.softDelete(disposeTxId)
      expect(await findAllIds()).toEqual([assetId])
    }

    const configs = await db.query<{ n: number }>(
      'SELECT COUNT(*) as n FROM depreciation_configs WHERE account_id = ?', [assetId]
    )
    expect(configs[0].n).toBe(1)

    // 永久删除处置 → 同样恢复可折旧（循环结束时它已经是软删状态）
    await txRepo.permanentDelete(disposeTxId)
    expect(await findAllIds()).toEqual([assetId])
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(2000)
  })

  it('用户显式停用（update isActive:false）不会被处置恢复逻辑复活', async () => {
    await builder.process({
      txType: 'asset_purchase', txDate: '2026-01-01', amount: 12000,
      subjectId: await resolve.id('13103'), l3SubjectId: assetId, accountId: cashId,
      depreciationMonths: 12, residualValue: 0, note: '笔记本',
    })
    const cfg = (await dep.findAll())[0]
    await dep.update(cfg.id, { isActive: false })
    expect(await findAllIds()).toEqual([])
    // 没有任何处置交易，也不该被"恢复"
    expect((await dep.findById(cfg.id))!.isActive).toBe(0)
  })
})

describe('WH 编辑分拆交易后 split_transactions 不残留', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let resolve: SubjectResolver
  let cashId: number

  const splitRows = async (txId: number) =>
    db.query<{ subjectId: number; amount: number }>(
      'SELECT subject_id as subjectId, amount FROM split_transactions WHERE transaction_id = ? ORDER BY sort_order',
      [txId]
    )

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    const accRepo = new AccountRepository(db)
    cashId = await accRepo.create({
      name: '储蓄卡', subjectCode: '10201001',
      accountType: 'checking', subjectId: await resolve.id('10201'),
    })
  })

  afterEach(async () => { await db.close() })

  it('3 行分拆 → 编辑成 1 行：只剩新的一行', async () => {
    const [a, b, c] = [await resolve.id('50201'), await resolve.id('50301'), await resolve.id('50401')]
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 300,
      subjectId: 0, accountId: cashId,
      splits: [
        { subjectId: a, amount: 100 }, { subjectId: b, amount: 100 }, { subjectId: c, amount: 100 },
      ],
    })
    expect((await splitRows(transactionId)).length).toBe(3)

    await builder.update(transactionId, {
      txType: 'expense', txDate: '2026-05-20', amount: 300,
      subjectId: 0, accountId: cashId,
      splits: [{ subjectId: a, amount: 300 }],
    })
    const rows = await splitRows(transactionId)
    expect(rows.length).toBe(1)
    expect(rows[0].subjectId).toBe(a)
    expect(round2(rows[0].amount)).toBe(300)
  })

  it('有分拆 → 编辑成不分拆：split_transactions 清空（不再多算）', async () => {
    const [a, b] = [await resolve.id('50201'), await resolve.id('50301')]
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-05-20', amount: 200,
      subjectId: 0, accountId: cashId,
      splits: [{ subjectId: a, amount: 120 }, { subjectId: b, amount: 80 }],
    })
    expect((await splitRows(transactionId)).length).toBe(2)

    // 编辑时不传 splits（= 表单已切回非分拆模式）
    await builder.update(transactionId, {
      txType: 'expense', txDate: '2026-05-20', amount: 200,
      subjectId: a, accountId: cashId,
    })
    expect(await splitRows(transactionId)).toEqual([])
    // 分录仍然平衡
    const entries = await db.query<{ direction: string; amount: number }>(
      'SELECT direction, amount FROM journal_entries WHERE transaction_id = ?', [transactionId]
    )
    const dr = entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0)
    const cr = entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
    expect(Math.abs(dr - cr)).toBeLessThan(0.005)
  })
})

describe('WH 设置页新增摊销计划（创建路径 + 校验）', () => {
  let db: TestDatabase
  let am: AmortizationService
  let resolve: SubjectResolver
  let prepaidAccountId: number
  let sourceTxId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    am = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()

    const accRepo = new AccountRepository(db)
    prepaidAccountId = await accRepo.create({
      name: '预付年费', subjectCode: '14100901',
      accountType: 'prepaid', subjectId: await resolve.id('14100'),
    })
    sourceTxId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id)
       VALUES ('prepaid_amortize', '2026-01-01', 12000, ?, ?, ?)`,
      [await resolve.id('50101'), prepaidAccountId, prepaidAccountId]
    )
  })

  afterEach(async () => { await db.close() })

  const countRows = async () =>
    (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM amortization_schedules'))?.n ?? 0

  it('正常创建：挂来源交易 + 账户 id，每期自动推算', async () => {
    const id = await am.create({
      transactionId: sourceTxId, l3SubjectId: prepaidAccountId,
      totalAmount: 12000, periods: 12, startDate: '2026-01-01',
    })
    expect(id).toBeGreaterThan(0)
    const row = await db.queryOne<{ amountPerPeriod: number; remainingPeriods: number; l3: number }>(
      `SELECT amount_per_period as amountPerPeriod, remaining_periods as remainingPeriods,
              l3_subject_id as l3 FROM amortization_schedules WHERE id = ?`, [id]
    )
    expect(round2(row!.amountPerPeriod)).toBe(1000)
    expect(row!.remainingPeriods).toBe(12)
    expect(row!.l3).toBe(prepaidAccountId)
    expect((await am.findAll()).map(s => s.id)).toContain(id)
  })

  it('缺来源交易 / 来源交易不存在 / 已删除 → 抛可读错误且不落库', async () => {
    await expect(am.create({
      totalAmount: 12000, periods: 12, startDate: '2026-01-01',
    })).rejects.toThrow(/来源交易/)

    await expect(am.create({
      transactionId: 999999, totalAmount: 12000, periods: 12, startDate: '2026-01-01',
    })).rejects.toThrow(/不存在/)

    const deadId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, is_deleted)
       VALUES ('expense', '2026-01-01', 100, ?, 1)`, [await resolve.id('50101')]
    )
    await expect(am.create({
      transactionId: deadId, totalAmount: 12000, periods: 12, startDate: '2026-01-01',
    })).rejects.toThrow(/已删除/)

    expect(await countRows()).toBe(0)
  })

  it('把「科目 id」当归集账户传入 → 拒绝（v2 起 l3 是 accounts.id）', async () => {
    const subjectId = await resolve.id('14100') // accounting_subjects.id，不是账户
    await expect(am.create({
      transactionId: sourceTxId, l3SubjectId: subjectId,
      totalAmount: 12000, periods: 12, startDate: '2026-01-01',
    })).rejects.toThrow(/账户/)
    expect(await countRows()).toBe(0)
  })

  it('0 期 / 负数 / 期数×每期 ≠ 总额 → 拒绝', async () => {
    await expect(am.create({
      transactionId: sourceTxId, l3SubjectId: prepaidAccountId,
      totalAmount: 12000, periods: 0, startDate: '2026-01-01',
    })).rejects.toThrow(/期数/)

    await expect(am.create({
      transactionId: sourceTxId, l3SubjectId: prepaidAccountId,
      totalAmount: -100, periods: 12, startDate: '2026-01-01',
    })).rejects.toThrow(/大于 0/)

    await expect(am.create({
      transactionId: sourceTxId, l3SubjectId: prepaidAccountId,
      totalAmount: 500, periods: 3, amountPerPeriod: 100, startDate: '2026-01-01',
    })).rejects.toThrow(/不一致/)

    expect(await countRows()).toBe(0)
  })
})
