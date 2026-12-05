/**
 * WF7 — 账户编辑（改名 / 改类型 / 改额度）
 *
 * R4：账户以前只能「删了重建」，记半年账后连名字打错都改不了。
 * 这里测三件事的正确边界：
 *  - 改名：自由改，但非空 / ≤30 字 / 不重名（trim 后比较）；
 *  - 改类型：**只有零分录时**允许，且 `subject_id` 按类型重算；有分录必须拒绝且库不变；
 *  - 改额度：只有信用卡/借款/应付款可设，非负有限数，0/空 = 未设置（NULL）。
 * 全部是元数据操作：任何一项都不允许产生新的 journal_entries。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import * as factory from '@/database/factory'
import { TestDatabase } from './setup'
import {
  useAccountStore,
  validateAccountName,
  validateCreditLimit,
  normalizeAccountName,
  ACCOUNT_TYPE_SUBJECT_CODE,
  MAX_ACCOUNT_NAME_LENGTH,
} from '@/stores/accounts'

let db: TestDatabase
let store: ReturnType<typeof useAccountStore>
let ids: { cash: number; saving: number; card: number; expenseSubject: number }

async function countEntries(where = '1=1', params: any[] = []): Promise<number> {
  const row = await db.queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM journal_entries ${where === '1=1' ? '' : 'WHERE ' + where}`, params
  )
  return Number(row?.n ?? 0)
}

async function subjectIdOf(code: string): Promise<number> {
  const row = await db.queryOne<{ id: number }>(
    'SELECT id FROM accounting_subjects WHERE code = ?', [code]
  )
  return Number(row?.id ?? 0)
}

async function accountRow(id: number): Promise<{ name: string; accountType: string; subjectId: number; creditLimit: number | null }> {
  const row = await db.queryOne<any>(
    `SELECT name, account_type AS accountType, subject_id AS subjectId, credit_limit AS creditLimit
       FROM accounts WHERE id = ?`, [id]
  )
  return row as any
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  vi.spyOn(factory, 'getDatabase').mockResolvedValue(db as any)
  setActivePinia(createPinia())
  store = useAccountStore()

  ids = {
    cash: await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['现金', '10100999', 'cash', await subjectIdOf('10100')]
    ),
    saving: await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['储蓄卡', '10201999', 'checking', await subjectIdOf('10201')]
    ),
    card: await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['信用卡', '20100999', 'credit_card', await subjectIdOf('20100')]
    ),
    expenseSubject: await subjectIdOf('50201'),
  }
  await store.load()
})

afterEach(async () => {
  await db.close()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------
describe('账户名校验（纯函数）', () => {
  const others = [{ id: 1, name: '现金' }, { id: 2, name: '储蓄卡' }]

  it('trim 全角/半角空格', () => {
    expect(normalizeAccountName('  现金  ')).toBe('现金')
    expect(normalizeAccountName('　现金　')).toBe('现金')
  })

  it('空名 / 超长 / 重名都被拒', () => {
    expect(validateAccountName('   ', others).ok).toBe(false)
    expect(validateAccountName('x'.repeat(MAX_ACCOUNT_NAME_LENGTH + 1), others).ok).toBe(false)
    expect(validateAccountName('x'.repeat(MAX_ACCOUNT_NAME_LENGTH), others).ok).toBe(true)
    const dup = validateAccountName('储蓄卡', others)
    expect(dup.ok).toBe(false)
    expect(dup.error).toContain('同名')
  })

  it('改自己（同 id）不算重名', () => {
    expect(validateAccountName('现金', others, 1).ok).toBe(true)
  })
})

describe('额度校验（纯函数）', () => {
  it('空/0 = 未设置（null）；正数保留；负数/Infinity/非数字拒绝', () => {
    expect(validateCreditLimit('')).toEqual({ ok: true, value: null })
    expect(validateCreditLimit(undefined)).toEqual({ ok: true, value: null })
    expect(validateCreditLimit(0)).toEqual({ ok: true, value: null })
    expect(validateCreditLimit('50000')).toEqual({ ok: true, value: 50000 })
    expect(validateCreditLimit(-1).ok).toBe(false)
    expect(validateCreditLimit(Infinity).ok).toBe(false)
    expect(validateCreditLimit('abc').ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 1) 改名
// ---------------------------------------------------------------------------
describe('改名', () => {
  it('成功：去首尾空格后落库，且不产生分录', async () => {
    const before = await countEntries()
    const saved = await store.renameAccount(ids.cash, '  我的钱包  ')

    expect(saved).toBe('我的钱包')
    expect((await accountRow(ids.cash)).name).toBe('我的钱包')
    expect(store.getById(ids.cash)?.name).toBe('我的钱包')
    expect(await countEntries()).toBe(before)
  })

  it('空名拒绝且库不变', async () => {
    await expect(store.renameAccount(ids.cash, '   ')).rejects.toThrow('不能为空')
    expect((await accountRow(ids.cash)).name).toBe('现金')
  })

  it('重名拒绝且库不变', async () => {
    await expect(store.renameAccount(ids.cash, '储蓄卡')).rejects.toThrow('已有同名账户')
    expect((await accountRow(ids.cash)).name).toBe('现金')
  })

  it('超长拒绝', async () => {
    await expect(store.renameAccount(ids.cash, 'x'.repeat(31))).rejects.toThrow('最多 30 个字')
  })
})

// ---------------------------------------------------------------------------
// 2) 改类型
// ---------------------------------------------------------------------------
describe('改类型', () => {
  it('无分录时允许：account_type 与 subject_id 一起更新', async () => {
    const before = await countEntries()
    const res = await store.changeAccountType(ids.cash, 'checking')

    expect(res.changed).toBe(true)
    expect(res.subjectId).toBe(await subjectIdOf('10201'))

    const row = await accountRow(ids.cash)
    expect(row.accountType).toBe('checking')
    expect(row.subjectId).toBe(await subjectIdOf('10201'))
    expect(store.getById(ids.cash)?.accountType).toBe('checking')
    expect(ACCOUNT_TYPE_SUBJECT_CODE.checking).toBe('10201')
    expect(await countEntries()).toBe(before) // 不记账
  })

  it('同类型重复调用 → 无变化、不报错', async () => {
    const res = await store.changeAccountType(ids.saving, 'checking')
    expect(res.changed).toBe(false)
    expect((await accountRow(ids.saving)).accountType).toBe('checking')
  })

  it('有分录时拒绝：账户类型与 subject_id 都不变（最重要）', async () => {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
       VALUES ('expense', '2026-06-01', 100, ?, ?)`,
      [ids.expenseSubject, ids.cash]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'debit', 100, '2026-06-01')`,
      [txId, ids.cash, ids.expenseSubject]
    )
    const beforeRow = await accountRow(ids.cash)
    const beforeEntries = await countEntries()

    await expect(store.changeAccountType(ids.cash, 'checking'))
      .rejects.toThrow(/已有 1 笔分录.*新建一个正确类型的账户/)

    const afterRow = await accountRow(ids.cash)
    expect(afterRow.accountType).toBe(beforeRow.accountType) // cash 未变
    expect(afterRow.subjectId).toBe(beforeRow.subjectId)
    expect(await countEntries()).toBe(beforeEntries)
    expect(store.getById(ids.cash)?.accountType).toBe('cash')
  })

  it('分录只挂在 l3_subject_id 上也算「有交易」', async () => {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id) VALUES ('expense', '2026-06-02', 50, ?)`,
      [ids.expenseSubject]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'debit', 50, '2026-06-02')`,
      [txId, ids.expenseSubject, ids.cash]
    )
    expect(await store.countAccountEntries(ids.cash)).toBe(1)
    await expect(store.changeAccountType(ids.cash, 'checking')).rejects.toThrow('已有 1 笔分录')
  })

  it('软删交易不算（允许改类型）', async () => {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, is_deleted)
       VALUES ('expense', '2026-06-03', 10, ?, ?, 1)`,
      [ids.expenseSubject, ids.cash]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'debit', 10, '2026-06-03')`,
      [txId, ids.cash, ids.expenseSubject]
    )
    expect(await store.countAccountEntries(ids.cash)).toBe(0)
    const res = await store.changeAccountType(ids.cash, 'cash')
    expect(res.changed).toBe(false) // 同类型
  })
})

// ---------------------------------------------------------------------------
// 3) 改额度
// ---------------------------------------------------------------------------
describe('改额度（credit_limit 列本来就有，无需 notes 约定）', () => {
  it('信用卡可设置并读回', async () => {
    const saved = await store.setCreditLimit(ids.card, '50000')
    expect(saved).toBe(50000)
    expect((await accountRow(ids.card)).creditLimit).toBe(50000)
    expect(store.getById(ids.card)?.creditLimit).toBe(50000)
  })

  it('0 / 空 = 未设置（NULL），不报错', async () => {
    await store.setCreditLimit(ids.card, 50000)
    expect(await store.setCreditLimit(ids.card, 0)).toBe(null)
    expect((await accountRow(ids.card)).creditLimit).toBe(null)

    await store.setCreditLimit(ids.card, 8000)
    expect(await store.setCreditLimit(ids.card, '')).toBe(null)
    expect((await accountRow(ids.card)).creditLimit).toBe(null)
  })

  it('负数 / Infinity 拒绝且库不变', async () => {
    await store.setCreditLimit(ids.card, 50000)
    await expect(store.setCreditLimit(ids.card, -1)).rejects.toThrow('不能为负数')
    await expect(store.setCreditLimit(ids.card, Infinity)).rejects.toThrow('有效数字')
    expect((await accountRow(ids.card)).creditLimit).toBe(50000)
  })

  it('非额度类账户拒绝（现金）', async () => {
    await expect(store.setCreditLimit(ids.cash, 1000)).rejects.toThrow('只有信用卡')
    expect((await accountRow(ids.cash)).creditLimit).toBe(null)
  })

  it('应付款/借款也可设额度', async () => {
    const payableId = await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['应付款', '20200999', 'payable', await subjectIdOf('20200')]
    )
    await store.load()
    expect(await store.setCreditLimit(payableId, 2000)).toBe(2000)
  })
})

// ---------------------------------------------------------------------------
// 4) 元数据操作不记账
// ---------------------------------------------------------------------------
describe('编辑是元数据操作：不产生任何新分录', () => {
  it('改名 + 改类型 + 改额度全做一遍，分录表行数不变', async () => {
    const txId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
       VALUES ('expense', '2026-06-01', 100, ?, ?)`,
      [ids.expenseSubject, ids.card]
    )
    await db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, 'credit', 100, '2026-06-01')`,
      [txId, ids.card, ids.expenseSubject]
    )
    const before = await countEntries()

    await store.renameAccount(ids.card, '招行信用卡')
    await store.setCreditLimit(ids.card, 30000)
    await store.renameAccount(ids.cash, '零钱')       // 另一个无分录账户
    await store.changeAccountType(ids.cash, 'checking') // 无分录 → 允许

    expect(await countEntries()).toBe(before)
    const txCount = await db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM transactions')
    expect(Number(txCount?.n)).toBe(1) // 也没有偷偷建交易
  })
})
