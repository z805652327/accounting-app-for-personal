import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import type { IDatabase } from '@/database'
import type { PendingItem } from '@/types'
import { PendingService } from '@/services/pending.service'
import { DepreciationService } from '@/services/depreciation.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { localDateString } from '@/utils/format'

/**
 * WJ —— 「循环写」入口的事务化验收。
 *
 * 计数桩 `CountingDatabase` 复刻 h5 / capacitor / app / electron 的落盘语义：
 *   - 事务外每写一次 → 一次落盘；
 *   - 事务内不落盘（txDepth > 0 时 scheduleSave 早退），COMMIT 时统一落一次。
 * 同时复刻嵌套守卫（内层 transaction 并入外层），这是真实端 sqlite-app 的行为。
 */
class CountingDatabase implements IDatabase {
  persists = 0
  commits = 0
  rollbacks = 0
  private depth = 0

  constructor(private inner: TestDatabase) {}

  get inTransaction(): boolean { return this.depth > 0 }

  private isWrite(sql: string): boolean {
    return !/^\s*(SELECT|EXPLAIN|SAVEPOINT|RELEASE|ROLLBACK\s+TO)/i.test(sql)
  }

  async init(): Promise<void> { await this.inner.init() }
  async close(): Promise<void> { await this.inner.close() }

  async execute(sql: string, params?: any[]): Promise<void> {
    await this.inner.execute(sql, params)
    if (this.depth === 0 && this.isWrite(sql)) this.persists++
  }

  async query<T>(sql: string, params?: any[]): Promise<T[]> { return this.inner.query<T>(sql, params) }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> { return this.inner.queryOne<T>(sql, params) }

  async insert(sql: string, params?: any[]): Promise<number> {
    const id = await this.inner.insert(sql, params)
    if (this.depth === 0) this.persists++
    return id
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return fn()          // 内层并入外层（真实端行为）
    await this.inner.execute('BEGIN')
    this.depth++
    try {
      const r = await fn()
      await this.inner.execute('COMMIT')
      this.commits++
      this.persists++
      return r
    } catch (e) {
      try { await this.inner.execute('ROLLBACK') } catch { /* ignore */ }
      this.rollbacks++
      throw e
    } finally {
      this.depth--
    }
  }
}

function monthStartMonthsAgo(n: number): string {
  const d = new Date()
  d.setDate(1)
  d.setMonth(d.getMonth() - n)
  return localDateString(d)
}

const CONFIG_COUNT = 20   // → 20 条折旧待办，一条 1 期

async function seedTenant(db: IDatabase): Promise<{ svc: PendingService; items: PendingItem[] }> {
  const dep = new DepreciationService(db)
  const resolve = new SubjectResolver(db)
  await resolve.preload()
  const accountRepo = new AccountRepository(db)
  const assetSubject = await resolve.id('13103')
  const depSubject = await resolve.id('15103')

  for (let i = 1; i <= CONFIG_COUNT; i++) {
    const accountId = await accountRepo.create({
      name: `设备${i}`, subjectCode: `1310310${String(i).padStart(2, '0')}`,
      accountType: 'fixed_asset', subjectId: assetSubject,
    })
    await dep.create({
      accountId, assetName: `设备${i}`, originalValue: 1200, residualValue: 0,
      usefulMonths: 12, depreciationSubjectId: depSubject,
      // 起始 = 2 个月前的月初 → 第 1 期到期日已过期（保留）；本期月末属未来日期，服务层会过滤
      startDate: monthStartMonthsAgo(2),
    })
  }

  const svc = new PendingService(db)
  const items = await svc.generateAll()
  return { svc, items }
}

async function snapshot(db: IDatabase) {
  return {
    tx: await db.query<any>(
      `SELECT tx_type as txType, tx_date as txDate, amount, subject_id as subjectId,
              l3_subject_id as l3SubjectId, account_id as accountId
         FROM transactions ORDER BY id`),
    je: await db.query<any>(
      `SELECT subject_id as subjectId, l3_subject_id as l3SubjectId, direction, amount,
              entry_date as entryDate
         FROM journal_entries ORDER BY id`),
    pending: await db.query<any>(
      `SELECT item_type as itemType, reference_id as referenceId, amount,
              due_date as dueDate, is_done as isDone
         FROM pending_items ORDER BY id`),
  }
}

describe('WJ-1 待办批量确认：一个事务、一次落盘', () => {
  let inner: TestDatabase
  let db: CountingDatabase
  let svc: PendingService
  let items: PendingItem[]

  beforeEach(async () => {
    inner = new TestDatabase()
    await inner.init()
    db = new CountingDatabase(inner)
    const seeded = await seedTenant(db)
    svc = seeded.svc
    items = seeded.items
  })

  afterEach(async () => { await inner.close() })

  it('20 条待办 executeBatch 后：落盘 ≤ 2，executed = 20', async () => {
    expect(items.length).toBe(CONFIG_COUNT)
    db.persists = 0

    const result = await svc.executeBatch(items)

    console.log('[WJ-1] 20 条 executeBatch → persists =', db.persists,
      'commits =', db.commits, 'executed =', result.executed, 'failed =', result.failed.length)
    expect(result.failed).toEqual([])
    expect(result.executed).toBe(CONFIG_COUNT)
    expect(db.rollbacks).toBe(0)
    expect(db.persists, '整批只允许一次 COMMIT 对应的一次落盘').toBeLessThanOrEqual(2)
    expect(await svc.getAll()).toHaveLength(0)
  })

  it('与逐条 execute() 的数据完全一致（同一批数据的快照逐字段相等）', async () => {
    // A：批量
    const persistsBefore = db.persists
    await svc.executeBatch(items)
    const batchPersists = db.persists - persistsBefore
    const batchSnapshot = await snapshot(db)

    // B：逐条（另起一套干净库，同样的种子）
    const inner2 = new TestDatabase()
    await inner2.init()
    const db2 = new CountingDatabase(inner2)
    const second = await seedTenant(db2)
    db2.persists = 0
    for (const item of second.items) await second.svc.execute(item)
    const oneByOneSnapshot = await snapshot(db2)
    const oneByOnePersists = db2.persists

    console.log('[WJ-1] 逐条 execute() → persists =', oneByOnePersists,
      '| 批量 → persists =', batchPersists)
    expect(batchSnapshot.tx).toEqual(oneByOneSnapshot.tx)
    expect(batchSnapshot.je).toEqual(oneByOneSnapshot.je)
    expect(batchSnapshot.pending).toEqual(oneByOneSnapshot.pending)
    expect(batchSnapshot.tx.length).toBe(CONFIG_COUNT)
    expect(batchSnapshot.je.length).toBe(CONFIG_COUNT * 2)
    // 逐条路径每条都落盘，批量路径必须显著更少
    expect(batchPersists).toBeLessThanOrEqual(2)
    expect(oneByOnePersists).toBeGreaterThan(batchPersists)

    await inner2.close()
  })

  it('中途一条抛错 → 整批回滚，不留半截', async () => {
    const bad: PendingItem = {
      id: 0, itemType: 'depreciation', referenceId: 999999,
      description: '坏数据', amount: 100, dueDate: monthStartMonthsAgo(1),
      isDone: false, createdAt: localDateString(new Date()),
    }
    // 坏数据放中间，前面 10 条本来会成功
    const mixed = [...items.slice(0, 10), bad, ...items.slice(10)]
    db.persists = 0

    const result = await svc.executeBatch(mixed)

    console.log('[WJ-1] 原子批中途失败 → rolledBack =', result.rolledBack,
      'executed =', result.executed, 'failed =', JSON.stringify(result.failed.map(f => f.error)))
    expect(result.rolledBack).toBe(true)
    expect(result.executed).toBe(0)
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].error).toContain('折旧配置不存在')

    const tx = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM transactions')
    const je = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM journal_entries')
    const pending = await db.query<{ isDone: number }>('SELECT is_done as isDone FROM pending_items')
    console.log('[WJ-1] 回滚后 transactions =', tx!.c, 'journal_entries =', je!.c,
      'pending 未执行数 =', pending.filter(p => Number(p.isDone) === 0).length)
    expect(tx!.c).toBe(0)
    expect(je!.c).toBe(0)
    expect(pending.filter(p => Number(p.isDone) === 0)).toHaveLength(CONFIG_COUNT)
  })

  it('executeAll 仍是 fail-soft：单条失败不阻断其余，且只有一次 COMMIT', async () => {
    await db.insert(
      `INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done)
       VALUES ('depreciation', 999999, '坏数据', 100, ?, 0)`,
      [monthStartMonthsAgo(1)]
    )
    db.persists = 0
    const commitsBefore = db.commits

    const result = await svc.executeAll()

    console.log('[WJ-1] executeAll(fail-soft) → persists =', db.persists,
      'commits =', db.commits - commitsBefore, 'executed =', result.executed,
      'failed =', JSON.stringify(result.failed.map(f => f.error)))
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].error).toContain('折旧配置不存在')
    expect(result.executed).toBe(CONFIG_COUNT)
    expect(result.rolledBack).toBe(false)
    expect(db.persists).toBeLessThanOrEqual(2)
    expect(db.commits - commitsBefore, '整批只 COMMIT 一次（单条失败用 SAVEPOINT 局部回滚）').toBe(1)

    const pending = await db.query<{ isDone: number }>('SELECT is_done as isDone FROM pending_items')
    expect(pending.filter(p => Number(p.isDone) === 0)).toHaveLength(1)   // 只剩坏数据
  })

  it('已在事务里调用 executeBatch 时降级并入外层（不再 BEGIN）', async () => {
    db.persists = 0
    const commitsBefore = db.commits
    let executed = 0
    await db.transaction(async () => {
      const res = await svc.executeBatch(items)
      executed = res.executed
    })
    console.log('[WJ-1] 外层事务包裹 executeBatch → persists =', db.persists,
      'commits =', db.commits - commitsBefore, 'executed =', executed)
    expect(executed).toBe(CONFIG_COUNT)
    expect(db.commits - commitsBefore).toBe(1)
    expect(db.persists).toBeLessThanOrEqual(2)
  })
})

describe('WJ-2 generateAll 也是一个事务', () => {
  let inner: TestDatabase
  let db: CountingDatabase

  beforeEach(async () => {
    inner = new TestDatabase()
    await inner.init()
    db = new CountingDatabase(inner)
  })
  afterEach(async () => { await inner.close() })

  it('生成 20 条待办：落盘 ≤ 2（原先每条 INSERT 落一次盘）', async () => {
    const { svc } = await seedTenant(db)
    db.persists = 0
    db.commits = 0
    const again = await svc.generateAll()
    console.log('[WJ-2] generateAll 重建 → persists =', db.persists,
      'commits =', db.commits, 'items =', again.length)
    expect(again.length).toBe(CONFIG_COUNT)
    expect(db.persists).toBeLessThanOrEqual(2)
    expect(db.commits).toBe(1)
  })

  it('generateAll 中途失败不会留下"删了没重建"的空列表', async () => {
    const { svc } = await seedTenant(db)
    // 让第二次生成在写库阶段失败：把 recurring 规则指向不存在的科目没意义，
    // 这里直接破坏 pending_items 表结构以外的写入路径 —— 用一个只读副本更直观：
    // 借由 bad SQL 触发事务级错误，验证 DELETE 被回滚。
    const original = await svc.getAll()
    expect(original.length).toBe(CONFIG_COUNT)

    const broken = new PendingService({
      ...db,
      // 让 INSERT 阶段的某次插入失败
      insert: async (sql: string, params?: any[]) => {
        if (/INSERT INTO pending_items/i.test(sql)) throw new Error('模拟写入失败')
        return (db as any).insert(sql, params)
      },
      query: (sql: string, params?: any[]) => db.query(sql, params),
      queryOne: (sql: string, params?: any[]) => db.queryOne(sql, params),
      execute: (sql: string, params?: any[]) => db.execute(sql, params),
      transaction: (fn: () => Promise<any>) => db.transaction(fn),
      init: () => db.init(),
      close: () => db.close(),
    } as unknown as IDatabase)

    await expect(broken.generateAll()).rejects.toThrow('模拟写入失败')
    const after = await svc.getAll()
    console.log('[WJ-2] 生成失败后待办数 =', after.length, '（失败前', original.length, '）')
    expect(after.length, 'DELETE 必须随事务回滚，不能把已有待办清空').toBe(CONFIG_COUNT)
  })
})
