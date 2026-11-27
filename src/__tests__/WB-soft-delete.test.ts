import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  TransactionRepository,
  localDateStr,
  daysAgoStr,
  SOFT_DELETE_RETENTION_DAYS,
} from '@/repositories/transaction-repo'
import {
  AccountRepository,
  isAssetAccountType,
  ASSET_ACCOUNT_TYPES,
  ACCOUNT_UPDATABLE_COLUMNS,
} from '@/repositories/account-repo'
import { SubjectRepository } from '@/repositories/subject-repo'
import { SubjectResolver } from '@/services/subject-resolver'

/** 插入一条「交易 + 分录」的组合，返回交易 id */
async function seedTx(db: TestDatabase, opts: {
  accountId: number
  assetSubjectId: number
  counterSubjectId: number
  amount: number
  txDate: string
  txType?: string
  direction?: 'debit' | 'credit'
}): Promise<number> {
  const { accountId, assetSubjectId, counterSubjectId, amount, txDate } = opts
  const txType = opts.txType ?? 'income'
  const direction = opts.direction ?? 'debit'
  const txId = await db.insert(
    `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
     VALUES (?, ?, ?, ?, ?)`,
    [txType, txDate, amount, assetSubjectId, accountId]
  )
  const counterDirection = direction === 'debit' ? 'credit' : 'debit'
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [txId, accountId, assetSubjectId, direction, amount, txDate]
  )
  await db.insert(
    `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
     VALUES (?, NULL, ?, ?, ?, ?)`,
    [txId, counterSubjectId, counterDirection, amount, txDate]
  )
  return txId
}

describe('WB — RP-01 软删除写入 deleted_at 且窗口按 deleted_at 判定', () => {
  let db: TestDatabase
  let txRepo: TransactionRepository
  let today: string

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    txRepo = new TransactionRepository(db)
    today = localDateStr()
  })

  afterEach(async () => { await db.close() })

  it('softDelete 必须写 deleted_at = 今天（10 位 YYYY-MM-DD）', async () => {
    const id = await txRepo.create({ txType: 'expense', txDate: daysAgoStr(200), amount: 10, subjectId: 1 })
    await txRepo.softDelete(id)

    const tx = await txRepo.findById(id)
    expect(tx?.isDeleted).toBe(1)
    expect(tx?.deletedAt).toBe(today)
    expect(tx?.deletedAt as string).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect((tx?.deletedAt as string)).toHaveLength(10)
  })

  it('findDeleted / purgeExpired 用 deleted_at 而不是 tx_date', async () => {
    // 交易发生在 200 天前，但今天才删除 → 必须在回收站，且不能被清理
    const id = await txRepo.create({ txType: 'expense', txDate: daysAgoStr(200), amount: 10, subjectId: 1 })
    await txRepo.softDelete(id)

    const listed = await txRepo.findDeleted()
    expect(listed.find(r => r.id === id)).toBeDefined()
    expect(await txRepo.purgeExpired()).toBe(0)
    expect(await txRepo.findById(id)).not.toBeNull()

    // 反过来：交易是今天的，但删除时间已是 31 天前 → 必须被清理
    const id2 = await txRepo.create({ txType: 'expense', txDate: today, amount: 20, subjectId: 1 })
    await txRepo.softDelete(id2)
    await db.execute('UPDATE transactions SET deleted_at = ? WHERE id = ?',
      [daysAgoStr(SOFT_DELETE_RETENTION_DAYS + 1), id2])

    expect((await txRepo.findDeleted()).find(r => r.id === id2)).toBeUndefined()
    expect(await txRepo.purgeExpired()).toBe(1)
    expect(await txRepo.findById(id2)).toBeNull()
  })

  it('restore 清空 deleted_at', async () => {
    const id = await txRepo.create({ txType: 'expense', txDate: today, amount: 10, subjectId: 1 })
    await txRepo.softDelete(id)
    await txRepo.restore(id)
    const tx = await txRepo.findById(id)
    expect(tx?.isDeleted).toBe(0)
    expect(tx?.deletedAt ?? null).toBeNull()
  })

  it('绕过 softDelete 的 is_deleted=1 行由 purgeExpired 自愈回填 deleted_at', async () => {
    // 模拟 v1 老库 / 外部直写：只置 is_deleted=1，没有时间戳
    const id = await txRepo.create({ txType: 'expense', txDate: daysAgoStr(5), amount: 10, subjectId: 1 })
    await db.execute('UPDATE transactions SET is_deleted = 1 WHERE id = ?', [id])

    // 回填前：deleted_at 为 NULL，不参与 30 天判定，也不在回收站
    expect((await txRepo.findDeleted()).find(r => r.id === id)).toBeUndefined()

    // purgeExpired 先幂等回填 deleted_at = tx_date（5 天前 → 未过期），再判定
    expect(await txRepo.purgeExpired()).toBe(0)
    const healed = await txRepo.findById(id)
    expect(healed?.deletedAt).toBe(daysAgoStr(5))
    expect((await txRepo.findDeleted()).find(r => r.id === id)).toBeDefined()
  })

  it('历史行回填后若已超过 30 天则被清理', async () => {
    const id = await txRepo.create({ txType: 'expense', txDate: daysAgoStr(60), amount: 10, subjectId: 1 })
    await db.execute('UPDATE transactions SET is_deleted = 1 WHERE id = ?', [id])

    expect(await txRepo.purgeExpired()).toBe(1)
    expect(await txRepo.findById(id)).toBeNull()
  })
})

describe('WB — RP-02 permanentDelete 守卫 / 事务 / 级联', () => {
  let db: TestDatabase
  let txRepo: TransactionRepository
  let today: string

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    txRepo = new TransactionRepository(db)
    today = localDateStr()
  })

  afterEach(async () => { await db.close() })

  it('活跃交易不许硬删', async () => {
    const id = await txRepo.create({ txType: 'expense', txDate: today, amount: 10, subjectId: 1 })
    await expect(txRepo.permanentDelete(id)).rejects.toThrow('活跃交易不能永久删除')
    expect(await txRepo.findById(id)).not.toBeNull()
  })

  it('不存在的交易报「交易不存在」', async () => {
    await expect(txRepo.permanentDelete(999999)).rejects.toThrow('交易不存在')
  })

  it('永久删除会级联清掉 6 张从属表', async () => {
    const id = await txRepo.create({ txType: 'expense', txDate: today, amount: 10, subjectId: 1 })
    // v2: amortization_schedules.l3_subject_id 的外键指向 accounts(id)，必须用真实账户 id
    const resolve = new SubjectResolver(db)
    await resolve.preload()
    const assetSub = await resolve.id('10201')
    const accountId = await new AccountRepository(db).create({
      name: '摊销测试账户', subjectCode: '10201988', accountType: 'prepaid', subjectId: assetSub,
    })
    await db.execute(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, 1, 'debit', 10, ?)`, [id, today])
    await db.execute(
      `INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (?, 'r', '{}')`, [id])
    await db.execute(
      `INSERT INTO split_transactions (transaction_id, subject_id, amount) VALUES (?, 1, 10)`, [id])
    await db.execute(
      `INSERT INTO amortization_schedules (transaction_id, l3_subject_id, total_amount, periods, amount_per_period, remaining_periods, start_date)
       VALUES (?, ?, 120, 12, 10, 12, ?)`, [id, accountId, today])
    const scheduleId = (await db.queryOne<{id: number}>('SELECT last_insert_rowid() as id'))!.id
    await db.execute(
      `INSERT INTO pending_items (item_type, reference_id, description, amount, due_date)
       VALUES ('amortization', ?, '摊销待办', 10, ?)`, [scheduleId, today])

    await txRepo.softDelete(id)
    await txRepo.permanentDelete(id)

    expect(await txRepo.findById(id)).toBeNull()
    expect(await db.query('SELECT id FROM journal_entries WHERE transaction_id = ?', [id])).toHaveLength(0)
    expect(await db.query('SELECT id FROM edit_history WHERE transaction_id = ?', [id])).toHaveLength(0)
    expect(await db.query('SELECT id FROM split_transactions WHERE transaction_id = ?', [id])).toHaveLength(0)
    expect(await db.query('SELECT id FROM amortization_schedules WHERE transaction_id = ?', [id])).toHaveLength(0)
    expect(await db.query(
      `SELECT id FROM pending_items WHERE item_type = 'amortization' AND reference_id = ?`, [scheduleId]
    )).toHaveLength(0)
  })

  it('不产生「冲回分录」死代码残留', async () => {
    // 归档 + 软删除 → 永久删除后，journal_entries 里不应留下该交易的任何分录
    const id = await txRepo.create({ txType: 'expense', txDate: today, amount: 10, subjectId: 1 })
    await db.execute(
      `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
       VALUES (?, 1, 'debit', 10, ?)`, [id, today])
    await txRepo.softDelete(id)
    await db.execute('UPDATE transactions SET archived = 1 WHERE id = ?', [id])
    await txRepo.permanentDelete(id)

    const orphan = await db.query<{c: number}>(
      'SELECT COUNT(*) as c FROM journal_entries WHERE transaction_id = ?', [id])
    expect(orphan[0].c).toBe(0)
  })
})

describe('WB — RP-03 findDetails 只传 offset 不报 SQL 语法错', () => {
  let db: TestDatabase
  let repo: TransactionRepository
  let ids: number[]

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)
    ids = []
    ids.push(await repo.create({ txType: 'expense', txDate: '2026-01-01', amount: 1, subjectId: 1 }))
    ids.push(await repo.create({ txType: 'expense', txDate: '2026-01-02', amount: 2, subjectId: 1 }))
    ids.push(await repo.create({ txType: 'expense', txDate: '2026-01-03', amount: 3, subjectId: 1 }))
  })

  afterEach(async () => { await db.close() })

  it('只传 offset 时返回剩余全部（LIMIT -1）', async () => {
    const all = await repo.findDetails({})
    expect(all).toHaveLength(3)

    const tail = await repo.findDetails({ offset: 1 })
    expect(tail).toHaveLength(2)
    expect(tail[0].amount).toBe(2)
    expect(tail[1].amount).toBe(1)
  })

  it('offset + limit 仍然正确分页', async () => {
    const page = await repo.findDetails({ offset: 1, limit: 1 })
    expect(page).toHaveLength(1)
    expect(page[0].amount).toBe(2)
  })

  it('limit 单独使用不受影响', async () => {
    const page = await repo.findDetails({ limit: 2 })
    expect(page).toHaveLength(2)
    expect(page[0].amount).toBe(3)
  })
})

describe('WB — RP-04 余额排除软删除交易 + 单条聚合 SQL', () => {
  let db: TestDatabase
  let accountRepo: AccountRepository
  let txRepo: TransactionRepository
  let resolve: SubjectResolver
  let accountId: number
  let assetSubjectId: number
  let today: string

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    accountRepo = new AccountRepository(db)
    txRepo = new TransactionRepository(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    today = localDateStr()

    assetSubjectId = await resolve.id('10201')
    accountId = await accountRepo.create({
      name: '软删除测试账户',
      subjectCode: '10201999',
      accountType: 'checking',
      subjectId: assetSubjectId,
    })
  })

  afterEach(async () => { await db.close() })

  it('软删除后 getBalance 立即变为 0', async () => {
    const txId = await seedTx(db, {
      accountId, assetSubjectId, counterSubjectId: await resolve.id('40101'),
      amount: 1000, txDate: today,
    })
    expect(await accountRepo.getBalance(accountId)).toBe(1000)

    await txRepo.softDelete(txId)
    expect(await accountRepo.getBalance(accountId)).toBe(0)

    await txRepo.restore(txId)
    expect(await accountRepo.getBalance(accountId)).toBe(1000)
  })

  it('getAllWithBalances 与逐账户 getBalance 口径一致（且排除软删除）', async () => {
    const txId = await seedTx(db, {
      accountId, assetSubjectId, counterSubjectId: await resolve.id('40101'),
      amount: 800, txDate: today,
    })
    const txId2 = await seedTx(db, {
      accountId, assetSubjectId, counterSubjectId: await resolve.id('40101'),
      amount: 200, txDate: daysAgoStr(3),
    })
    await txRepo.softDelete(txId2)

    const list = await accountRepo.getAllWithBalances()
    const mine = list.find(a => a.id === accountId)
    expect(mine).toBeDefined()
    expect(mine!.balance).toBe(800)
    expect(mine!.balance).toBe(await accountRepo.getBalance(accountId))
    expect(await accountRepo.getBalance(accountId)).toBe(800)
    // 交易本身还在（只是软删除），共 2 条
    expect(await db.query('SELECT id FROM transactions WHERE account_id = ?', [accountId]))
      .toHaveLength(2)
    expect(txId).toBeGreaterThan(0)
  })

  it('负债账户余额方向仍为 贷 - 借', async () => {
    const creditSub = await resolve.id('20100')
    const cardId = await accountRepo.create({
      name: '信用卡-方向', subjectCode: '20100999', accountType: 'credit_card', subjectId: creditSub,
    })
    await seedTx(db, {
      accountId: cardId, assetSubjectId: creditSub, counterSubjectId: creditSub,
      amount: 3000, txDate: today, txType: 'credit_card_spend', direction: 'credit',
    })

    expect(await accountRepo.getBalance(cardId)).toBe(3000)
    const list = await accountRepo.getAllWithBalances()
    expect(list.find(a => a.id === cardId)!.balance).toBe(3000)
  })
})

describe('WB — RP-05 account update 白名单 + 空对象守卫', () => {
  let db: TestDatabase
  let repo: AccountRepository
  let id: number
  let subjectId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new AccountRepository(db)
    const resolve = new SubjectResolver(db)
    await resolve.preload()
    subjectId = await resolve.id('10201')
    id = await repo.create({
      name: '原名', subjectCode: '10201901', accountType: 'checking',
      subjectId, notes: '原备注', cardLastFour: '1234',
    })
  })

  afterEach(async () => { await db.close() })

  it('update(id, {}) 不抛错也不改任何字段', async () => {
    await expect(repo.update(id, {})).resolves.toBeUndefined()
    const acc = await repo.findById(id)
    expect(acc!.name).toBe('原名')
    expect(acc!.notes).toBe('原备注')
    expect(acc!.cardLastFour).toBe('1234')
  })

  it('未传的键不会被静默清空（undefined 跳过）', async () => {
    await repo.update(id, { name: '新名', notes: undefined, cardLastFour: undefined })
    const acc = await repo.findById(id)
    expect(acc!.name).toBe('新名')
    expect(acc!.notes).toBe('原备注')
    expect(acc!.cardLastFour).toBe('1234')
  })

  it('显式 null 才清空', async () => {
    await repo.update(id, { notes: null as any })
    const acc = await repo.findById(id)
    expect(acc!.notes ?? null).toBeNull()
  })

  it('白名单外的键被忽略（不会拼进 SQL 也不会抛错）', async () => {
    await repo.update(id, { id: 999, createdAt: 'x', bogusColumn: 'y' } as any)
    const acc = await repo.findById(id)
    expect(acc!.id).toBe(id)
    expect(acc!.name).toBe('原名')
  })

  it('camelCase → snake_case 映射正确', async () => {
    await repo.update(id, { bankName: '招行', creditLimit: 5000, maturityDate: '2027-01-01' })
    const acc = await repo.findById(id)
    expect(acc!.bankName).toBe('招行')
    expect(acc!.creditLimit).toBe(5000)
    expect(acc!.maturityDate).toBe('2027-01-01')
  })

  it('白名单覆盖 Account 的全部可写列', () => {
    for (const col of ['name', 'subject_code', 'account_type', 'subject_id', 'currency',
      'bank_name', 'card_last_four', 'credit_limit', 'maturity_date', 'notes', 'contract_no']) {
      expect(Object.values(ACCOUNT_UPDATABLE_COLUMNS)).toContain(col)
    }
    expect(ACCOUNT_UPDATABLE_COLUMNS).not.toHaveProperty('id')
    expect(ACCOUNT_UPDATABLE_COLUMNS).not.toHaveProperty('createdAt')
  })
})

describe('WB — RP-06 isAssetAccountType 统一口径', () => {
  let db: TestDatabase
  let accountRepo: AccountRepository
  let resolve: SubjectResolver

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    accountRepo = new AccountRepository(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
  })

  afterEach(async () => { await db.close() })

  it('资产/负债分类与账户类型定义一致', () => {
    for (const t of ['cash', 'checking', 'fixed_deposit', 'money_market', 'receivable',
      'investment', 'fixed_asset', 'prepaid', 'deposit'] as const) {
      expect(isAssetAccountType(t)).toBe(true)
    }
    for (const t of ['credit_card', 'payable', 'loan'] as const) {
      expect(isAssetAccountType(t)).toBe(false)
    }
    expect(isAssetAccountType(null)).toBe(false)
    expect(isAssetAccountType(undefined)).toBe(false)
    expect(ASSET_ACCOUNT_TYPES).toHaveLength(9)
  })

  it('transferBalance 与 getBalance 使用同一方向判定（负债账户）', async () => {
    const creditSub = await resolve.id('20100')
    const src = await accountRepo.create({
      name: '源信用卡', subjectCode: '20100901', accountType: 'credit_card', subjectId: creditSub,
    })
    const dst = await accountRepo.create({
      name: '目标信用卡', subjectCode: '20100902', accountType: 'credit_card', subjectId: creditSub,
    })
    await seedTx(db, {
      accountId: src, assetSubjectId: creditSub, counterSubjectId: creditSub,
      amount: 3000, txDate: localDateStr(), txType: 'credit_card_spend', direction: 'credit',
    })
    expect(await accountRepo.getBalance(src)).toBe(3000)

    await accountRepo.transferBalance(src, dst, 3000, localDateStr(), creditSub, 3000)

    expect(await accountRepo.getBalance(src)).toBe(0)
    expect(await accountRepo.getBalance(dst)).toBe(3000)
  })

  it('transferBalance 资产账户转移后源账户归零', async () => {
    const assetSub = await resolve.id('10201')
    const src = await accountRepo.create({
      name: '源存款', subjectCode: '10201901', accountType: 'checking', subjectId: assetSub,
    })
    const dst = await accountRepo.create({
      name: '目标现金', subjectCode: '10100901', accountType: 'cash', subjectId: assetSub,
    })
    await seedTx(db, {
      accountId: src, assetSubjectId: assetSub, counterSubjectId: await resolve.id('40101'),
      amount: 1000, txDate: localDateStr(),
    })
    expect(await accountRepo.getBalance(src)).toBe(1000)

    await accountRepo.transferBalance(src, dst, 1000, localDateStr(), assetSub, 1000)

    expect(await accountRepo.getBalance(src)).toBe(0)
    expect(await accountRepo.getBalance(dst)).toBe(1000)
  })
})

describe('WB — RP-07 编码分配撞 UNIQUE 时重试', () => {
  let db: TestDatabase
  let repo: AccountRepository
  let subjectRepo: SubjectRepository
  let resolve: SubjectResolver

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new AccountRepository(db)
    subjectRepo = new SubjectRepository(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
  })

  afterEach(async () => { await db.close() })

  it('account create 撞 subject_code UNIQUE 时自动换号重试成功', async () => {
    const checking = await resolve.id('10201')
    const first = await repo.create({
      name: '账户A', subjectCode: '10201901', accountType: 'checking', subjectId: checking,
    })
    expect(first).toBeGreaterThan(0)

    // 故意用过期的号（模拟两个并发请求拿到同一个 next code）
    const second = await repo.create({
      name: '账户B', subjectCode: '10201901', accountType: 'checking', subjectId: checking,
    })
    expect(second).toBeGreaterThan(0)
    expect(second).not.toBe(first)

    const acc = await repo.findById(second)
    expect(acc!.name).toBe('账户B')
    expect(acc!.subjectCode).toBe('10201902')
  })

  it('createL3 撞 code UNIQUE 时自动换号重试成功', async () => {
    const parentId = await resolve.id('50101')
    const first = await subjectRepo.createL3({
      code: '50101001', name: '子科目A', parentId, subjectType: 'expense',
    })
    expect(first).toBeGreaterThan(0)

    const second = await subjectRepo.createL3({
      code: '50101001', name: '子科目B', parentId, subjectType: 'expense',
    })
    expect(second).toBeGreaterThan(0)
    expect(second).not.toBe(first)

    const created = await subjectRepo.findById(second)
    expect(created!.code).toBe('50101002')
  })
})
