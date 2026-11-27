/**
 * WF2 — REVIEW-E 安全加固（task-10 / E-1）
 *
 * 五处 + 两处附加硬化，全部「改前能复现、改后被拦住」：
 *  1. 金额上界：`1e308` 落库成 `Infinity`（导出成 `null`，备份链断掉）；`NaN >= 0.005` 为 false
 *     会把借贷平衡检查整块绕过；
 *  2. 交易 id 唯一：两条交易共用同一 id → 分录被写两遍（100 → 700）；
 *  3. 金额一致性：`amount=1` + 分录 1000 → 列表 1、报表 1000，永久错账；
 *  4. CSV 公式注入：`=cmd|' /C calc'!A0` 必须以 `'` 前置中和；
 *  5. 导出文件名：`../`、引号、换行不能进文件名；
 *  附加：`is_system` 由备份指定 → 强制 0；`subjects/accounts` 段条数上限。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  importBackup,
  checkAmount,
  MAX_AMOUNT,
  MAX_IMPORT_SUBJECTS,
  MAX_IMPORT_ACCOUNTS,
  IMPORT_VERSION,
} from '@/pages/settings/import-pipeline'
import {
  buildExportName,
  transactionExportName,
  reportExportName,
  sanitizeFilenameSegment,
  sanitizeExtension,
} from '@/pages/settings/export-utils'
import { ExcelExportService } from '@/services/excel-export.service'

let db: TestDatabase
let expenseSubjectId = 0
let cashSubjectId = 0
let accountId = 0

async function count(table: 'transactions' | 'journal_entries'): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

/** 一条交易 + 一对平衡分录（金额可注入） */
function backupWith(over: {
  amount?: any
  entries?: any[]
  txs?: any[]
  subjects?: any[]
  accounts?: any[]
  transactions?: any[]
  journalEntries?: any[]
} = {}) {
  const amount = over.amount ?? 100
  const entries = over.entries ?? [
    { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount, entryDate: '2026-06-01' },
    { transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount, entryDate: '2026-06-01' },
  ]
  return {
    format: 'finbook-backup',
    version: IMPORT_VERSION,
    subjects: over.subjects ?? [],
    accounts: over.accounts ?? [],
    transactions: over.transactions ?? [{
      id: 1, txType: 'expense', txDate: '2026-06-01', amount,
      subjectId: expenseSubjectId, accountId, note: '午饭',
    }],
    journalEntries: over.journalEntries ?? entries,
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
  accountId = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['钱包', '10201101', 'cash', cashSubjectId]
  )
})

afterEach(async () => {
  await db.close()
})

// ---------------------------------------------------------------------------
// 1. 金额上界 / NaN 绕过
// ---------------------------------------------------------------------------
describe('REVIEW-E 1：金额必须是有限数且有上界', () => {
  it('checkAmount 的边界', () => {
    expect(checkAmount(100).ok).toBe(true)
    expect(checkAmount('88.456').value).toBe(88.46)
    expect(checkAmount(0).ok).toBe(false)
    expect(checkAmount(-1).ok).toBe(false)
    expect(checkAmount(NaN).ok).toBe(false)
    expect(checkAmount(Infinity).ok).toBe(false)
    expect(checkAmount(1e308).ok).toBe(false)
    expect(checkAmount(9e25).ok).toBe(false)
    expect(checkAmount(MAX_AMOUNT).ok).toBe(true)
    expect(checkAmount(MAX_AMOUNT + 1).ok).toBe(false)
  })

  const badAmounts: [string, any][] = [
    ['1e308（会落库成 Infinity）', 1e308],
    ['9e25', 9e25],
    ['Infinity', Infinity],
    ['NaN', NaN],
    [`${1e12 + 2}（超过 1e12 上界）`, 1e12 + 2],
  ]

  it.each(badAmounts)('%s 被拒绝且 0 条写入', async (_label, amount) => {
    const res = await importBackup(db, backupWith({ amount }))

    expect(res.ok).toBe(false)
    expect(res.counts.added).toBe(0)
    expect(res.issues.some(i => i.message.includes('amount'))).toBe(true)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('分录金额为 1e308/NaN 时被拒绝（借贷平衡检查不能靠 NaN 恒 false 绕过）', async () => {
    for (const bad of [1e308, NaN, Infinity]) {
      const res = await importBackup(db, backupWith({
        amount: 100,
        entries: [
          { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: bad, entryDate: '2026-06-01' },
          { transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: bad, entryDate: '2026-06-01' },
        ],
      }))
      expect(res.ok).toBe(false)
      expect(res.issues.some(i => i.message.includes('amount'))).toBe(true)
    }
    expect(await count('transactions')).toBe(0)
  })

  it('合法上界值仍然可以导入', async () => {
    const res = await importBackup(db, backupWith({ amount: 1_000_000_000_000 }))
    expect(res.ok).toBe(true)
    const tx = await db.queryOne<{ amount: number }>('SELECT amount FROM transactions')
    expect(tx?.amount).toBe(1_000_000_000_000)
  })
})

// ---------------------------------------------------------------------------
// 2. 交易 / 分录 id 唯一性
// ---------------------------------------------------------------------------
describe('REVIEW-E 2：重复 id 会让分录被重复写入', () => {
  it('两条交易共用同一个 id → 整批拒绝（不再 100 → 700）', async () => {
    const entries = [
      { id: 11, transactionId: 7, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate: '2026-06-01' },
      { id: 12, transactionId: 7, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate: '2026-06-01' },
    ]
    const res = await importBackup(db, backupWith({
      transactions: [
        { id: 7, txType: 'expense', txDate: '2026-06-01', amount: 100, subjectId: expenseSubjectId, accountId, note: 'A' },
        { id: 7, txType: 'expense', txDate: '2026-06-02', amount: 200, subjectId: expenseSubjectId, accountId, note: 'B' },
      ],
      journalEntries: entries,
    }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('id=7') && i.message.includes('重复'))).toBe(true)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('分录 id 重复 → 拒绝', async () => {
    const res = await importBackup(db, backupWith({
      entries: [
        { id: 99, transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate: '2026-06-01' },
        { id: 99, transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate: '2026-06-01' },
      ],
    }))
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('分录 id=99'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('id 各不相同的两笔交易正常导入', async () => {
    const res = await importBackup(db, backupWith({
      transactions: [
        { id: 1, txType: 'expense', txDate: '2026-06-01', amount: 100, subjectId: expenseSubjectId, accountId, note: 'A' },
        { id: 2, txType: 'expense', txDate: '2026-06-02', amount: 200, subjectId: expenseSubjectId, accountId, note: 'B' },
      ],
      journalEntries: [
        { id: 11, transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate: '2026-06-01' },
        { id: 12, transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate: '2026-06-01' },
        { id: 21, transactionId: 2, subjectId: expenseSubjectId, direction: 'debit', amount: 200, entryDate: '2026-06-02' },
        { id: 22, transactionId: 2, subjectId: cashSubjectId, direction: 'credit', amount: 200, entryDate: '2026-06-02' },
      ],
    }))
    expect(res.ok).toBe(true)
    expect(res.counts.added).toBe(2)
    expect(await count('journal_entries')).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// 3. 交易金额 = 分录合计
// ---------------------------------------------------------------------------
describe('REVIEW-E 3：交易金额必须等于分录合计', () => {
  it('amount=1 配 1000 的分录 → 拒绝（列表与报表永久不一致）', async () => {
    const res = await importBackup(db, backupWith({
      amount: 1,
      entries: [
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 1000, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 1000, entryDate: '2026-06-01' },
      ],
    }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('与分录借方合计') && i.message.includes('不一致'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('amount 与分录一致（含分位误差）时通过', async () => {
    const ok = await importBackup(db, backupWith({
      amount: 100,
      entries: [
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 60, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 40, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate: '2026-06-01' },
      ],
    }))
    expect(ok.ok).toBe(true)
    expect(ok.counts.added).toBe(1)
  })

  it('单行分录（无法构成借贷）也被拒绝', async () => {
    const res = await importBackup(db, backupWith({
      amount: 100,
      entries: [
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate: '2026-06-01' },
      ],
    }))
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('分录行数不足'))).toBe(true)
  })

  // amount 的语义在部分类型上 ≠ 借方合计（`semanticAmount`）：
  // 若对它们也强校验相等，App 自己的备份都会导不回来。这里锁死「例外是被允许的」，
  // 同时锁死「例外类型仍有单向护栏」。
  it('valuation_adjust：amount=目标市值，与分录差额不同 —— 允许导入', async () => {
    const res = await importBackup(db, backupWith({
      transactions: [{
        id: 1, txType: 'valuation_adjust', txDate: '2026-06-01', amount: 10000,
        subjectId: expenseSubjectId, l3SubjectId: accountId, note: '估值',
      }],
      journalEntries: [
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 200, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 200, entryDate: '2026-06-01' },
      ],
    }))
    expect(res.ok).toBe(true)
    expect(await count('transactions')).toBe(1)
  })

  it('investment_sell：借方含储备回冲 → 允许 amount < Σdebit，但 amount 不能大于 Σdebit', async () => {
    const okBackup = await importBackup(db, backupWith({
      transactions: [{
        id: 1, txType: 'investment_sell', txDate: '2026-06-01', amount: 1000,
        subjectId: expenseSubjectId, accountId, note: '卖出',
      }],
      journalEntries: [
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 1000, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: cashSubjectId, direction: 'debit', amount: 50, entryDate: '2026-06-01' },
        { transactionId: 1, subjectId: expenseSubjectId, direction: 'credit', amount: 1050, entryDate: '2026-06-01' },
      ],
    }))
    expect(okBackup.ok).toBe(true)

    const badBackup = await importBackup(db, backupWith({
      transactions: [{
        id: 2, txType: 'investment_sell', txDate: '2026-06-02', amount: 5000,
        subjectId: expenseSubjectId, accountId, note: '卖出2',
      }],
      journalEntries: [
        { transactionId: 2, subjectId: expenseSubjectId, direction: 'debit', amount: 1000, entryDate: '2026-06-02' },
        { transactionId: 2, subjectId: cashSubjectId, direction: 'credit', amount: 1000, entryDate: '2026-06-02' },
      ],
    }))
    expect(badBackup.ok).toBe(false)
    expect(badBackup.issues.some(i => i.message.includes('大于分录借方合计'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 4. CSV 公式注入
// ---------------------------------------------------------------------------
describe('REVIEW-E 4：CSV 公式注入必须被中和', () => {
  it('=cmd|= /C calc 与 @SUM 单元格都被前置 \'', async () => {
    const evilAccountId = await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ["=cmd|' /C calc'!A0", '10201102', 'cash', cashSubjectId]
    )
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-01', 300, expenseSubjectId, evilAccountId, '@SUM(1+1)']
    )

    const svc = new ExcelExportService(db)
    const csv = await svc.exportTransactionsCSV({ format: 'csv' })

    // 单元格里不能出现以公式前缀开头的内容
    const lines = csv.replace(/^\uFEFF/, '').split('\n')
    const dataLine = lines.find(l => l.includes('2026-06-01'))!
    expect(dataLine).toBeTruthy()

    expect(csv).toContain("'=cmd|' /C calc'!A0")
    expect(csv).toContain("'@SUM(1+1)")
    // 以 = / @ 直接开头的单元格（未中和）不应该存在
    for (const cell of dataLine.split(',')) {
      expect(/^[=@]/.test(cell)).toBe(false)
    }
    // 金额列仍然是纯数值
    expect(dataLine.split(',')[3]).toBe('300.00')
  })

  it('含逗号的注入串：先中和再整体加引号', async () => {
    const evilAccountId = await db.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['x', '10201103', 'cash', cashSubjectId]
    )
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-02', 1, expenseSubjectId, evilAccountId, '=1,2']
    )
    const csv = await new ExcelExportService(db).exportTransactionsCSV({ format: 'csv' })
    expect(csv).toContain('"\'=1,2"')
  })

  it('普通中文备注不被加前缀', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-03', 5, expenseSubjectId, accountId, '午饭']
    )
    const csv = await new ExcelExportService(db).exportTransactionsCSV({ format: 'csv' })
    expect(csv).toContain(',午饭')
    expect(csv).not.toContain("'午饭")
  })
})

// ---------------------------------------------------------------------------
// 5. 导出文件名净化
// ---------------------------------------------------------------------------
describe('REVIEW-E 5：导出文件名必须净化', () => {
  const d = new Date(2026, 10, 28, 1, 48, 53, 521)
  const hasBadChars = (s: string) => /[\\/:*?"<>|\x00-\x1F]/.test(s) || s.includes('..')

  it('sanitizeFilenameSegment 去掉路径分隔符 / 引号 / 换行 / ..', () => {
    expect(sanitizeFilenameSegment('../../../Users/Public/evil')).not.toMatch(/[\\/]/)
    expect(sanitizeFilenameSegment('../../../Users/Public/evil')).not.toContain('..')
    expect(sanitizeFilenameSegment('a"b')).toBe('a_b')
    expect(sanitizeFilenameSegment('x\ny')).toBe('x_y')
    expect(sanitizeFilenameSegment('x\u0000y')).toBe('x_y')
    expect(sanitizeFilenameSegment('')).toBe('unknown')
    expect(sanitizeFilenameSegment(null)).toBe('unknown')
    expect(sanitizeFilenameSegment('a'.repeat(200)).length).toBe(80)
  })

  it('sanitizeExtension 只留字母数字', () => {
    expect(sanitizeExtension('csv')).toBe('csv')
    expect(sanitizeExtension('.CSV')).toBe('CSV')
    expect(sanitizeExtension('cs/v')).toBe('csv')
    expect(sanitizeExtension('../x')).toBe('x')
    expect(sanitizeExtension('')).toBe('dat')
  })

  it('startDate 注入不能污染真实文件名', () => {
    const evil = transactionExportName('csv', '../../../Users/Public/evil', d)
    expect(hasBadChars(evil)).toBe(false)
    expect(evil.startsWith('transactions_')).toBe(true)
    expect(evil.endsWith('.csv')).toBe(true)

    const quoted = transactionExportName('csv', 'a"b', d)
    expect(hasBadChars(quoted)).toBe(false)

    const newline = transactionExportName('csv', 'x\ny', d)
    expect(hasBadChars(newline)).toBe(false)

    // 正常日期照常使用
    expect(transactionExportName('csv', '2026-06-01', d))
      .toBe('transactions_2026-06-01_20261128-014853-521.csv')
  })

  it('报表文件名与 JSON 备份名同样被净化', () => {
    expect(hasBadChars(reportExportName('balance', '../../etc/passwd', d))).toBe(false)
    expect(hasBadChars(reportExportName('income', 'a"b\nc', d))).toBe(false)
    expect(buildExportName('../../x', 'json', d)).toBe('x_20261128-014853-521.json')
    expect(buildExportName('ok', 'cs/v', d)).toBe('ok_20261128-014853-521.csv')
  })
})

// ---------------------------------------------------------------------------
// 附加：is_system 强制 0 + 依赖段条数上限
// ---------------------------------------------------------------------------
describe('REVIEW-E 附加：恶意备份不能注入系统科目 / 不能无限塞科目', () => {
  it('备份里的 is_system=1 被忽略（否则「恢复出厂设置」清不掉）', async () => {
    const res = await importBackup(db, backupWith({
      subjects: [
        { id: 5000, code: 'EVILX', name: '来自恶意备份的科目', level: 1, subjectType: 'asset', isSystem: 1 },
      ],
      transactions: [],
      journalEntries: [],
    }))

    expect(res.ok).toBe(true)
    expect(res.createdSubjects).toBe(1)

    const row = await db.queryOne<{ isSystem: number }>(
      "SELECT is_system FROM accounting_subjects WHERE code = 'EVILX'"
    )
    expect(Number(row?.isSystem)).toBe(0) // 强制 0：重置时会被清掉
  })

  it(`科目段超过 ${MAX_IMPORT_SUBJECTS} 条 → 拒绝`, async () => {
    const subjects = Array.from({ length: MAX_IMPORT_SUBJECTS + 1 }, (_, k) => ({
      id: 10000 + k, code: `F${String(k).padStart(4, '0')}`, name: `伪造${k}`, level: 1,
      subjectType: 'asset', isSystem: 0,
    }))
    const res = await importBackup(db, backupWith({ subjects, transactions: [], journalEntries: [] }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('超过上限'))).toBe(true)
    const created = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM accounting_subjects WHERE code LIKE 'F0%'"
    )
    expect(Number(created?.n)).toBe(0)
  })

  it(`账户段超过 ${MAX_IMPORT_ACCOUNTS} 条 → 拒绝`, async () => {
    const accounts = Array.from({ length: MAX_IMPORT_ACCOUNTS + 1 }, (_, k) => ({
      id: 20000 + k, name: `伪造账户${k}`, subjectCode: `9${String(k).padStart(7, '0')}`,
      accountType: 'cash', subjectId: cashSubjectId,
    }))
    const res = await importBackup(db, backupWith({ accounts, transactions: [], journalEntries: [] }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('超过上限'))).toBe(true)
    expect(await db.queryOne('SELECT COUNT(*) AS n FROM accounts WHERE name LIKE ?', ['伪造账户%']))
      .toMatchObject({ n: 0 })
  })
})
