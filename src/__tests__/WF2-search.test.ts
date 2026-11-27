/**
 * WF2 — 搜索页读取 URL `?type=`（UI-10 中 `transactions/search.vue` 部分）
 *
 * 首页 `goPage('/pages/transactions/search?type=income')` 过来的类型筛选不能丢：
 *  1. 纯函数 `parseTxTypeParam` / `buildSearchQuery` 真跑；
 *  2. 用真实内存库验证 txType 真的筛掉了别的类型；
 *  3. 断言 SFC 源码里 `onLoad` 确实解析了 `opt.type`（防止回退成「完全忽略」）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TestDatabase } from './setup'
import { TransactionRepository } from '@/repositories/transaction-repo'
import {
  parseTxTypeParam,
  buildSearchQuery,
  txTypeLabel,
  SEARCHABLE_TX_TYPES,
} from '@/pages/transactions/search-filters'

const SEARCH_VUE = resolve(process.cwd(), 'src/pages/transactions/search.vue')

describe('parseTxTypeParam：合法值解析，非法值忽略', () => {
  it('接受白名单里的类型', () => {
    expect(parseTxTypeParam('income')).toBe('income')
    expect(parseTxTypeParam('expense')).toBe('expense')
    expect(parseTxTypeParam('transfer')).toBe('transfer')
    for (const t of SEARCHABLE_TX_TYPES) {
      expect(parseTxTypeParam(t)).toBe(t)
    }
  })

  it('大小写与空白容错', () => {
    expect(parseTxTypeParam(' INCOME ')).toBe('income')
    expect(parseTxTypeParam('Expense')).toBe('expense')
  })

  it('非法值一律返回 null（忽略，不抛错）', () => {
    expect(parseTxTypeParam('bogus')).toBe(null)
    expect(parseTxTypeParam('')).toBe(null)
    expect(parseTxTypeParam('   ')).toBe(null)
    expect(parseTxTypeParam(undefined)).toBe(null)
    expect(parseTxTypeParam(null)).toBe(null)
    expect(parseTxTypeParam(123 as any)).toBe(null)
    expect(parseTxTypeParam("'; DROP TABLE transactions; --")).toBe(null)
    expect(parseTxTypeParam('收入')).toBe(null) // 只认英文 type code
  })
})

describe('buildSearchQuery：type 会进入查询，空值不下发', () => {
  const emptyFilters = { startDate: '', endDate: '', subjectId: 0, accountId: 0 }

  it('带 type 时 txType 出现在查询里', () => {
    const q = buildSearchQuery(emptyFilters, 'income')
    expect(q.txType).toBe('income')
    expect(Object.keys(q)).toEqual(['txType'])
  })

  it('没有 type / 非法 type 时不带 txType', () => {
    expect(buildSearchQuery(emptyFilters).txType).toBeUndefined()
    expect(buildSearchQuery(emptyFilters, null).txType).toBeUndefined()
    expect(buildSearchQuery(emptyFilters, 'nonsense').txType).toBeUndefined()
  })

  it('与其它筛选项共存', () => {
    const q = buildSearchQuery(
      { startDate: '2026-06-01', endDate: '2026-06-30', subjectId: 7, accountId: 3 },
      'expense'
    )
    expect(q).toEqual({
      startDate: '2026-06-01', endDate: '2026-06-30',
      subjectId: 7, accountId: 3, txType: 'expense',
    })
  })

  it('txTypeLabel 给中文名', () => {
    expect(txTypeLabel('income')).toBe('收入')
    expect(txTypeLabel(null)).toBe('')
  })
})

describe('真实库里按 type 过滤真的生效', () => {
  let db: TestDatabase
  let incomeSubjectId = 0
  let expenseSubjectId = 0

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
    const byCode = new Map(subs.map(s => [s.code, s.id]))
    incomeSubjectId = byCode.get('40101')!
    expenseSubjectId = byCode.get('50201')!

    await db.insert(
      'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note) VALUES (?, ?, ?, ?, ?)',
      ['income', '2026-06-01', 8000, incomeSubjectId, '工资外收入']
    )
    await db.insert(
      'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note) VALUES (?, ?, ?, ?, ?)',
      ['expense', '2026-06-02', 128, expenseSubjectId, '午饭']
    )
    await db.insert(
      'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note) VALUES (?, ?, ?, ?, ?)',
      ['expense', '2026-06-03', 66, expenseSubjectId, '打车']
    )
  })

  afterEach(async () => {
    await db.close()
  })

  it('type=income 只返回收入', async () => {
    const repo = new TransactionRepository(db)
    const rows = await repo.findDetails(buildSearchQuery({ startDate: '', endDate: '', subjectId: 0, accountId: 0 }, 'income'))
    expect(rows.length).toBe(1)
    expect(rows[0].txType).toBe('income')
  })

  it('type=expense 只返回支出', async () => {
    const repo = new TransactionRepository(db)
    const rows = await repo.findDetails(buildSearchQuery({ startDate: '', endDate: '', subjectId: 0, accountId: 0 }, 'expense'))
    expect(rows.map(r => r.txType)).toEqual(['expense', 'expense'])
  })

  it('非法 type 忽略 → 返回全部', async () => {
    const repo = new TransactionRepository(db)
    const rows = await repo.findDetails(buildSearchQuery({ startDate: '', endDate: '', subjectId: 0, accountId: 0 }, 'bogus'))
    expect(rows.length).toBe(3)
  })
})

describe('search.vue 源码确实读了 onLoad 的 type 参数', () => {
  const src = readFileSync(SEARCH_VUE, 'utf8')

  it('引入了 onLoad 与解析函数', () => {
    expect(src).toContain('onLoad')
    expect(src).toMatch(/import \{[^}]*onLoad[^}]*\} from '@\/uni-shim'/)
    expect(src).toContain("from './search-filters'")
  })

  it('onLoad 里解析 opt.type 并落到 activeTxType', () => {
    expect(src).toContain('onLoad(async (opt) => {')
    expect(src).toContain('parseTxTypeParam(opt?.type)')
    expect(src).toContain('activeTxType.value = parsed')
  })

  it('搜索时把 activeTxType 交给 buildSearchQuery（不是丢掉）', () => {
    expect(src).toContain('txStore.search(buildSearchQuery(filters, activeTxType.value))')
  })
})
