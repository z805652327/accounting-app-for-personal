import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  TransactionRepository,
  DEFAULT_PAGE_SIZE,
  localDateStr,
  type JournalEntryWithSubject,
} from '@/repositories/transaction-repo'
import type { EditHistory } from '@/types'

/**
 * 审查 D（C3/C4/C5）：仓库 34 个页面里，只有搜索页 / 回收站 / 交易详情三处
 * 「结果集随数据量无上界」。这里用 1 万笔真实表结构的数据把三条边界钉死。
 */
const ACTIVE_ROWS = 10000
const DELETED_ROWS = 1000

/** 从 2030-01-01 往前一天一行，保证 tx_date 互不相同、排序稳定 */
function dayFor(index: number): string {
  const d = new Date(2030, 0, 1)
  d.setDate(d.getDate() - index)
  return localDateStr(d)
}

/**
 * SQL / 返回行数计数器（审查 D 的实测口径就是这两项）。
 * 只包 `query`：`TestDatabase.queryOne` 内部走的就是 `this.query`，
 * 包两层会把同一条 SQL 数成两次。
 */
function instrument(db: TestDatabase): { sql: number; rows: number } {
  const stats = { sql: 0, rows: 0 }
  const origQuery = db.query.bind(db)

  db.query = (async (sql: string, params?: any[]) => {
    stats.sql++
    const rows = await origQuery(sql, params)
    stats.rows += rows.length
    return rows
  }) as typeof db.query

  return stats
}

describe('WK — 列表边界（搜索 / 详情 / 回收站）', () => {
  let db: TestDatabase
  let repo: TransactionRepository

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)

    const today = localDateStr()
    await db.transaction(async () => {
      // 1 万笔活跃交易（subject_id = 1 来自 seed 的 10100 现金）
      for (let i = 0; i < ACTIVE_ROWS; i++) {
        await db.execute(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
           VALUES ('expense', ?, ?, 1, NULL, ?)`,
          [dayFor(i), 10 + (i % 90), `note-${i}`]
        )
      }
      // 1000 笔落在 30 天窗口内的软删除交易
      for (let i = 0; i < DELETED_ROWS; i++) {
        await db.execute(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, is_deleted, deleted_at, note)
           VALUES ('expense', ?, ?, 1, 1, ?, ?)`,
          [dayFor(ACTIVE_ROWS + i), 5 + (i % 10), today, `del-${i}`]
        )
      }
    })
  })

  afterEach(async () => await db.close())

  // --- a) findDetails 默认 50 条 ----------------------------------------
  it('a) findDetails 不传 page 时默认只返回 50 条', async () => {
    const rows = await repo.findDetails()
    expect(rows).toHaveLength(DEFAULT_PAGE_SIZE)
    expect(DEFAULT_PAGE_SIZE).toBe(50)

    // 老调用方把 limit 放在 filters 里仍然生效（Excel 导出 10000 条依赖这个）
    const legacy = await repo.findDetails({ limit: 3 })
    expect(legacy).toHaveLength(3)

    // 显式 page 参数优先
    const paged = await repo.findDetails({ limit: 3 }, { limit: 7 })
    expect(paged).toHaveLength(7)
  })

  it('a2) 筛选条件与 countDetails 一致：总条数是 10000', async () => {
    expect(await repo.countDetails()).toBe(ACTIVE_ROWS)
    expect(await repo.countDetails({ txType: 'income' })).toBe(0)
    const rows = await repo.findDetails({ txType: 'expense' })
    expect(rows).toHaveLength(50)
  })

  // --- b) offset 翻页不崩，最后 10 条 ----------------------------------
  it('b) offset=9990 不崩，返回余下 10 条（新 page 参数与老 filters 两种写法）', async () => {
    const lastPage = await repo.findDetails({}, { offset: 9990 })
    expect(lastPage).toHaveLength(ACTIVE_ROWS - 9990)
    expect(lastPage).toHaveLength(10)

    // 老的「只传 offset」写法（RP-03 的 LIMIT -1 场景）也必须活着
    const legacyOffset = await repo.findDetails({ offset: 9990 })
    expect(legacyOffset).toHaveLength(10)
    expect(legacyOffset.map(r => r.id)).toEqual(lastPage.map(r => r.id))

    // 越界不报错，返回空
    const beyond = await repo.findDetails({}, { offset: 20000 })
    expect(beyond).toHaveLength(0)

    // 最后一行确实是最早的那笔（ORDER BY tx_date DESC, id DESC）
    const oldest = await repo.findDetails({}, { offset: ACTIVE_ROWS - 1 })
    expect(oldest).toHaveLength(1)
    expect(oldest[0].txDate).toBe(dayFor(ACTIVE_ROWS - 1))
  })

  it('b2) 逐页翻完 10000 条不重不漏（每页 50）', async () => {
    const seen = new Set<number>()
    for (let offset = 0; offset < ACTIVE_ROWS; offset += DEFAULT_PAGE_SIZE) {
      const page = await repo.findDetails({}, { offset })
      expect(page.length).toBeLessThanOrEqual(DEFAULT_PAGE_SIZE)
      for (const row of page) seen.add(row.id)
    }
    expect(seen.size).toBe(ACTIVE_ROWS)
  })

  // --- c) 交易详情页只取个位数行 ---------------------------------------
  it('c) 详情页只查这一笔（SQL ≤ 3 条、返回行数 ≤ 10）', async () => {
    // 造一笔真实交易 + 2 条分录（借贷各一）
    const txId = await repo.create({ txType: 'expense', txDate: '2026-11-01', amount: 66, subjectId: 1 })
    await repo.insertJournalEntry({ transactionId: txId, subjectId: 1, direction: 'debit', amount: 66, entryDate: '2026-11-01' })
    await repo.insertJournalEntry({ transactionId: txId, subjectId: 2, direction: 'credit', amount: 66, entryDate: '2026-11-01' })

    const stats = instrument(db)

    // 复刻 detail.vue 的 load() 调用序列
    const detail = await repo.findDetailById(txId)
    const entries = await repo.getJournalEntriesWithSubject(txId)
    const history = await db.query<EditHistory>(
      'SELECT * FROM edit_history WHERE transaction_id = ? ORDER BY created_at DESC', [txId]
    )

    expect(detail?.id).toBe(txId)
    expect(detail?.subjectName).toBeTruthy()
    expect(entries).toHaveLength(2)
    expect(entries.every((e: JournalEntryWithSubject) => !!e.subjectName)).toBe(true)
    expect(history).toHaveLength(0)

    // 旧写法：findById + getJournalEntries + edit_history + 全表科目(120+ 行) + findDetails(1000 行)
    expect(stats.rows).toBeLessThanOrEqual(10)
    expect(stats.sql).toBeLessThanOrEqual(3)
  })

  it('c2) 超过 1000 笔时老交易的详情页仍然能打开（不再空白）', async () => {
    // 9000 号之前的老交易：旧实现「最近 1000 笔」窗口里根本没有它
    const oldest = await db.queryOne<{ id: number }>(
      `SELECT id FROM transactions WHERE note = ?`, [`note-${ACTIVE_ROWS - 1}`]
    )
    expect(oldest).toBeTruthy()
    const detail = await repo.findDetailById(oldest!.id)
    expect(detail?.id).toBe(oldest!.id)
    expect(detail?.note).toBe(`note-${ACTIVE_ROWS - 1}`)
  })

  // --- d) 回收站默认 50 条 ---------------------------------------------
  it('d) findDeleted 默认 50 条，可翻页，countDeleted 给出真实总数', async () => {
    const first = await repo.findDeleted()
    expect(first).toHaveLength(DEFAULT_PAGE_SIZE)
    expect(await repo.countDeleted()).toBe(DELETED_ROWS)

    const rest = await repo.findDeleted({ offset: 950 })
    expect(rest).toHaveLength(DELETED_ROWS - 950)

    // 「清空所有」用 limit -1 拿全部（不受 50 限制）
    const all = await repo.findDeleted({ limit: -1 })
    expect(all).toHaveLength(DELETED_ROWS)

    // 翻页不重不漏
    const ids = new Set<number>()
    for (let offset = 0; offset < DELETED_ROWS; offset += DEFAULT_PAGE_SIZE) {
      for (const row of await repo.findDeleted({ limit: DEFAULT_PAGE_SIZE, offset })) ids.add(row.id)
    }
    expect(ids.size).toBe(DELETED_ROWS)
  })
})
