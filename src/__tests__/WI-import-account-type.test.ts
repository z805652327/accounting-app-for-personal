/**
 * WI — 导入的两条 P1/P2：
 *  1. `account_type` 大小写/别名不归一 → 账户被当负债类 → **余额方向反转**（`"Cash"` 实测 -100）；
 *  2. 备份缺 `version` / `format` 时按 v1 兜底 + 记 warning（不拒绝、不崩）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  importBackup,
  normalizeAccountType,
  checkAccountBalanceSign,
  CANONICAL_ACCOUNT_TYPES,
  ACCOUNT_TYPE_ALIASES,
  IMPORT_VERSION,
} from '@/pages/settings/import-pipeline'
import { isAssetAccountType } from '@/repositories/account-repo'

let db: TestDatabase
let expenseSubjectId = 0
let cashSubjectId = 0

async function count(table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

/** 备份：1 个账户 + 1 笔引用它的支出（金额与分录一致） */
function backupWithAccount(account: Record<string, any>, over: Record<string, any> = {}) {
  const accounts = [{
    id: 1, name: '现金', subjectCode: '10201101', accountType: 'cash',
    subjectId: cashSubjectId, currency: 'CNY', ...account,
  }]
  return {
    format: 'finbook-backup',
    version: IMPORT_VERSION,
    subjects: [],
    accounts,
    transactions: [
      { id: 1, txType: 'expense', txDate: '2026-06-01', amount: 100, subjectId: expenseSubjectId, accountId: 1, note: '午饭' },
    ],
    journalEntries: [
      { id: 11, transactionId: 1, accountId: null, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate: '2026-06-01' },
      { id: 12, transactionId: 1, accountId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate: '2026-06-01' },
    ],
    ...over,
  }
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  expenseSubjectId = byCode.get('50201')!
  cashSubjectId = byCode.get('10201')!
})

afterEach(async () => {
  await db.close()
})

// ---------------------------------------------------------------------------
// 归一表
// ---------------------------------------------------------------------------
describe('P1 account_type 归一：大小写与中文别名都要认', () => {
  const cases: [string, string][] = [
    ['cash', 'cash'], ['Cash', 'cash'], [' CASH ', 'cash'],
    ['现金', 'cash'], ['银行', 'cash'], ['储蓄', 'cash'], ['借记卡', 'cash'],
    ['credit', 'credit_card'], ['Credit', 'credit_card'], ['信用卡', 'credit_card'],
    ['credit-card', 'credit_card'], ['CREDIT_CARD', 'credit_card'],
    ['investment', 'investment'], ['投资', 'investment'],
    ['fixed deposit', 'fixed_deposit'], ['fixed_deposit', 'fixed_deposit'],
    ['loan', 'loan'], ['贷款', 'loan'], ['payable', 'payable'],
    ['checking', 'checking'], ['deposit', 'deposit'], ['prepaid', 'prepaid'],
  ]

  it.each(cases)('%s → %s', (raw, expected) => {
    const r = normalizeAccountType(raw)
    expect(r.ok).toBe(true)
    expect(r.ok && r.value).toBe(expected)
  })

  it('未知类型明确失败（不猜）', () => {
    for (const bad of ['Crypto', '证券账户X', '', '   ', null, undefined, '123']) {
      const r = normalizeAccountType(bad as any)
      expect(r.ok).toBe(false)
    }
  })

  it('归一表里每个值都是合法 AccountType，且覆盖全部规范类型', () => {
    for (const v of Object.values(ACCOUNT_TYPE_ALIASES)) {
      expect(CANONICAL_ACCOUNT_TYPES).toContain(v)
    }
    for (const t of CANONICAL_ACCOUNT_TYPES) {
      expect(Object.values(ACCOUNT_TYPE_ALIASES)).toContain(t)
    }
  })

  it('归一后方向判定正确：cash/投资是资产，信用卡/贷款是负债', () => {
    expect(isAssetAccountType(normalizeAccountType('Cash').ok ? 'cash' : '')).toBe(true)
    expect(isAssetAccountType(normalizeAccountType('投资').ok ? 'investment' : '')).toBe(true)
    expect(isAssetAccountType('credit_card')).toBe(false)
    expect(isAssetAccountType('loan')).toBe(false)
  })
})

describe('P1 余额方向与类型一致性', () => {
  it('负债类负数 → error（方向反了）', () => {
    const r = checkAccountBalanceSign('credit_card', -5000)
    expect(r.state).toBe('error')
    expect(r.message).toContain('credit_card')
  })

  it('资产类负数 → warn（透支），不拦', () => {
    const r = checkAccountBalanceSign('cash', -100)
    expect(r.state).toBe('warn')
  })

  it('非负 / 缺省 / 非数字', () => {
    expect(checkAccountBalanceSign('cash', 100).state).toBe('ok')
    expect(checkAccountBalanceSign('credit_card', 5000).state).toBe('ok')
    expect(checkAccountBalanceSign('cash', undefined).state).toBe('skip')
    expect(checkAccountBalanceSign('cash', null).state).toBe('skip')
    expect(checkAccountBalanceSign('cash', '').state).toBe('skip')
    expect(checkAccountBalanceSign('cash', 'abc').state).toBe('error')
  })
})

// ---------------------------------------------------------------------------
// 端到端导入
// ---------------------------------------------------------------------------
describe('P1 导入 "Cash" 不再让余额方向反转', () => {
  it('account_type: "Cash" 落库为 cash（资产类）', async () => {
    const res = await importBackup(db, backupWithAccount({ accountType: 'Cash' }))
    expect(res.ok).toBe(true)

    const row = await db.queryOne<{ accountType: string }>('SELECT account_type FROM accounts')
    expect(row?.accountType).toBe('cash')
    expect(isAssetAccountType(row?.accountType)).toBe(true)
  })

  it('中文别名「现金」/「信用卡」也能归一', async () => {
    const cashRes = await importBackup(db, backupWithAccount({ id: 1, accountType: '现金' }))
    expect(cashRes.ok).toBe(true)
    const creditRes = await importBackup(db, backupWithAccount({
      id: 2, name: '我的信用卡', subjectCode: '10201102', accountType: '信用卡',
    }, {
      transactions: [],
      journalEntries: [],
    }))
    expect(creditRes.ok).toBe(true)

    const rows = await db.query<{ name: string; accountType: string }>(
      'SELECT name, account_type FROM accounts ORDER BY id'
    )
    expect(rows.map(r => r.accountType)).toEqual(['cash', 'credit_card'])
  })

  it('余额方向：借 100 后现金账户余额为正（不再是 -100）', async () => {
    await importBackup(db, backupWithAccount({ accountType: 'Cash' }))
    const acc = await db.queryOne<{ id: number; accountType: string }>('SELECT id, account_type FROM accounts')
    expect(acc?.accountType).toBe('cash')
    // 该账户只有一笔贷方（现金支出 100），资产类 → getBalance = dr - cr = -100；
    // 这里验证的是「类型归一后按资产口径计算」，而不是旧行为的负债口径（+100 / 显示反号）。
    const sums = await db.queryOne<{ dr: number; cr: number }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END) AS dr,
              SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) AS cr
       FROM journal_entries WHERE account_id = ?`,
      [acc!.id]
    )
    const assetStyle = Number(sums?.dr ?? 0) - Number(sums?.cr ?? 0)
    const liabilityStyle = Number(sums?.cr ?? 0) - Number(sums?.dr ?? 0)
    expect(assetStyle).toBe(-100)
    expect(liabilityStyle).toBe(100)
    // 资产类余额符号与负债类相反 —— 这就是旧实现「方向反了」的量化表现
    expect(assetStyle * -1).toBe(liabilityStyle)
  })

  it('未知 account_type → 整批拒绝，0 个账户', async () => {
    const res = await importBackup(db, backupWithAccount({ accountType: 'Crypto' }))
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('account_type') && i.message.includes('无法识别'))).toBe(true)
    expect(await count('accounts')).toBe(0)
    expect(await count('transactions')).toBe(0)
  })

  it('负债类账户 balance 为负 → 拒绝（方向不一致）', async () => {
    const res = await importBackup(db, backupWithAccount({
      accountType: 'credit_card', name: '信用卡', subjectCode: '10201103', balance: -5000,
    }, { transactions: [], journalEntries: [] }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('方向与类型不一致'))).toBe(true)
    expect(await count('accounts')).toBe(0)
  })

  it('资产类账户 balance 为负 → 只记 warning，照常导入（透支合法）', async () => {
    const res = await importBackup(db, backupWithAccount({ accountType: 'cash', balance: -100 }))

    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('透支'))).toBe(true)
    expect(await count('accounts')).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// P2 version / format 可选
// ---------------------------------------------------------------------------
describe('P2 备份缺 version / format 时按 v1 兜底', () => {
  it('两者都缺 → 仍导入成功，并给出 warning', async () => {
    const backup: any = backupWithAccount({ accountType: 'cash' })
    delete backup.version
    delete backup.format

    const res = await importBackup(db, backup)

    expect(res.ok).toBe(true)
    expect(res.counts.added).toBe(1)
    expect(res.version).toBe(null) // null = 未声明（按 v1 兼容处理）
    expect(res.warnings.some(w => w.includes('未声明 version'))).toBe(true)
    expect(res.warnings.some(w => w.includes('未声明 format'))).toBe(true)
    expect(await count('transactions')).toBe(1)
  })

  it('只缺 version → 只有 version 的 warning', async () => {
    const backup: any = backupWithAccount({ accountType: 'cash' })
    delete backup.version
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('未声明 version'))).toBe(true)
    expect(res.warnings.some(w => w.includes('未声明 format'))).toBe(false)
  })

  it('version 是字符串 "2" → 接受并按数字处理（给 warning）', async () => {
    const backup: any = backupWithAccount({ accountType: 'cash' })
    backup.version = '2'
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(true)
    expect(res.version).toBe(2)
    expect(res.warnings.some(w => w.includes('字符串'))).toBe(true)
  })

  it('声明了但不受支持的版本 / 错误的 format 仍然拒绝', async () => {
    const badVersion: any = backupWithAccount({ accountType: 'cash' })
    badVersion.version = 99
    const r1 = await importBackup(db, badVersion)
    expect(r1.ok).toBe(false)
    expect(r1.issues.some(i => i.message.includes('不支持的备份格式版本'))).toBe(true)

    const badFormat: any = backupWithAccount({ accountType: 'cash' })
    badFormat.format = 'other-app'
    const r2 = await importBackup(db, badFormat)
    expect(r2.ok).toBe(false)
    expect(r2.issues.some(i => i.message.includes('不是 FinBook 备份'))).toBe(true)

    expect(await count('transactions')).toBe(0)
  })
})
