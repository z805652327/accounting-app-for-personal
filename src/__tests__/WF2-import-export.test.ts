/**
 * WF2 — 备份导入事务化 / 幽灵账拒绝 / 选文件兜底 / 导出收口（UI-07 / UI-08 / UI-09）
 *
 * 验收点：
 *  ③ 导入「有交易没分录」的 JSON 被拒绝，且库里 0 条新增（幽灵账的核心验收）；
 *  ④ 合法 JSON 在事务内成功写入（交易 + 分录都进去，借贷平衡）；
 *  UI-08 取消/超时选文件时 Promise 会 resolve（loading 不会卡死）；
 *  UI-09 文件名带时间戳不撞名，且落盘被 await。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TestDatabase } from './setup'
import type { IDatabase } from '@/database'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import {
  importBackup,
  preflightImport,
  loadLookups,
  chooseFileWithTimeout,
  IMPORT_VERSION,
  TX_FIELDS,
} from '@/pages/settings/import-pipeline'
import {
  timestampSlug,
  transactionExportName,
  reportExportName,
  saveExport,
  androidStoragePlan,
  shareResultToast,
} from '@/pages/settings/export-utils'

let db: TestDatabase
let expenseSubjectId = 0
let cashSubjectId = 0
let accountId = 0

async function count(table: 'transactions' | 'journal_entries'): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return row?.n ?? -1
}

/** 一份合法的备份（交易 + 平衡分录） */
function validBackup(over: Record<string, any> = {}) {
  return {
    format: 'finbook-backup',
    version: IMPORT_VERSION,
    exportedAt: '2026-06-30T12:00:00.000Z',
    transactions: [
      {
        id: 1,
        txType: 'expense',
        txDate: '2026-06-01',
        amount: 100,
        subjectId: expenseSubjectId,
        l3SubjectId: null,
        accountId,
        toAccountId: null,
        toSubjectId: null,
        note: '午饭',
      },
    ],
    journalEntries: [
      {
        id: 1, transactionId: 1, accountId: null, subjectId: expenseSubjectId,
        l3SubjectId: null, direction: 'debit', amount: 100, entryDate: '2026-06-01',
      },
      {
        id: 2, transactionId: 1, accountId, subjectId: cashSubjectId,
        l3SubjectId: null, direction: 'credit', amount: 100, entryDate: '2026-06-01',
      },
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
  accountId = await db.insert(
    `INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)`,
    ['钱包', '10201101', 'cash', cashSubjectId]
  )
})

afterEach(async () => {
  await db.close()
})

describe('UI-07 ③ 幽灵账：有交易没分录必须整批拒绝', () => {
  it('journalEntries 为空数组 → 拒绝，库里 0 条新增', async () => {
    const res = await importBackup(db, validBackup({ journalEntries: [] }))

    expect(res.ok).toBe(false)
    expect(res.counts.added).toBe(0)
    expect(res.issues.some(i => i.message.includes('分录'))).toBe(true)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('完全没有 journalEntries 字段 → 拒绝，库里 0 条新增', async () => {
    const backup: any = validBackup()
    delete backup.journalEntries
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(false)
    expect(res.issues[0].message).toContain('journalEntries')
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('只有部分交易缺分录 → 整批拒绝（不做「写一半」）', async () => {
    const backup: any = validBackup()
    backup.transactions.push({
      id: 2, txType: 'expense', txDate: '2026-06-02', amount: 50,
      subjectId: expenseSubjectId, accountId, note: '打车',
    })
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(false)
    expect(res.counts.added).toBe(0)
    expect(res.issues.some(i => i.row === 1 && i.message.includes('分录'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('显式 allowMissingEntries 才放行，并给出 warning', async () => {
    const res = await importBackup(db, validBackup({ journalEntries: [] }), { allowMissingEntries: true })
    expect(res.ok).toBe(true)
    expect(res.warnings.length).toBe(1)
    expect(await count('transactions')).toBe(1)
    expect(await count('journal_entries')).toBe(0)
  })
})

describe('UI-07 ④ 合法备份在事务内写入', () => {
  it('交易与分录都写入且借贷平衡', async () => {
    const res = await importBackup(db, validBackup())

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 1, skipped: 0, failed: 0 })
    expect(res.insertedIds.length).toBe(1)

    expect(await count('transactions')).toBe(1)
    expect(await count('journal_entries')).toBe(2)

    const tx = await db.queryOne<{ txType: string; txDate: string; amount: number; subjectId: number }>(
      'SELECT tx_type, tx_date, amount, subject_id FROM transactions'
    )
    expect(tx).toMatchObject({ txType: 'expense', txDate: '2026-06-01', amount: 100, subjectId: expenseSubjectId })

    const sums = await db.queryOne<{ dr: number; cr: number }>(
      'SELECT SUM(CASE WHEN direction = ? THEN amount ELSE 0 END) AS dr, SUM(CASE WHEN direction = ? THEN amount ELSE 0 END) AS cr FROM journal_entries',
      ['debit', 'credit']
    )
    expect(sums?.dr).toBe(100)
    expect(sums?.cr).toBe(100)
  })

  it('重复导入同一份备份 → 全部跳过，不新增', async () => {
    await importBackup(db, validBackup())
    const again = await importBackup(db, validBackup())

    expect(again.ok).toBe(true)
    expect(again.counts).toEqual({ added: 0, skipped: 1, failed: 0 })
    expect(again.duplicates.length).toBe(1)
    expect(await count('transactions')).toBe(1)
    expect(await count('journal_entries')).toBe(2)
  })

  it('写入中途出错 → 整体回滚，一条都不留', async () => {
    const backup: any = validBackup()
    backup.transactions.push({
      id: 2, txType: 'expense', txDate: '2026-06-02', amount: 50,
      subjectId: expenseSubjectId, accountId, note: '打车',
    })
    backup.journalEntries.push(
      { transactionId: 2, accountId: null, subjectId: expenseSubjectId, direction: 'debit', amount: 50, entryDate: '2026-06-02' },
      { transactionId: 2, accountId, subjectId: cashSubjectId, direction: 'credit', amount: 50, entryDate: '2026-06-02' },
    )

    let inserts = 0
    const flaky: IDatabase = {
      init: () => db.init(),
      close: () => db.close(),
      execute: (s, p) => db.execute(s, p),
      query: (s, p) => db.query(s, p),
      queryOne: (s, p) => db.queryOne(s, p),
      insert: async (s, p) => {
        inserts++
        if (inserts >= 3) throw new Error('磁盘写满')
        return db.insert(s, p)
      },
      transaction: fn => db.transaction(fn),
    }

    const res = await importBackup(flaky, backup)
    expect(res.ok).toBe(false)
    expect(res.issues[0].message).toContain('已整体回滚')
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })
})

describe('多重集去重：同日期同金额同备注的合法独立交易不能被吞（审查 B 的 P1）', () => {
  /** n 笔「指纹完全相同」的合法交易（一天买两瓶一样的水） */
  function multiBackup(n: number) {
    const transactions: any[] = []
    const journalEntries: any[] = []
    for (let k = 0; k < n; k++) {
      const id = 100 + k
      transactions.push({
        id, txType: 'expense', txDate: '2026-06-01', amount: 2,
        subjectId: expenseSubjectId, accountId, note: '矿泉水',
      })
      journalEntries.push(
        { transactionId: id, accountId: null, subjectId: expenseSubjectId, direction: 'debit', amount: 2, entryDate: '2026-06-01' },
        { transactionId: id, accountId, subjectId: cashSubjectId, direction: 'credit', amount: 2, entryDate: '2026-06-01' },
      )
    }
    return { format: 'finbook-backup', version: IMPORT_VERSION, transactions, journalEntries }
  }

  /** 库里先有 n 笔同指纹交易（模拟"已经在同一台设备上记过"） */
  async function seedExisting(n: number) {
    for (let k = 0; k < n; k++) {
      await db.insert(
        'INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note) VALUES (?, ?, ?, ?, ?, ?)',
        ['expense', '2026-06-01', 2, expenseSubjectId, accountId, '矿泉水']
      )
    }
  }

  it('空库 + 备份 2 条相同 → 两条都写入（added=2, skipped=0）', async () => {
    const res = await importBackup(db, multiBackup(2))

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 2, skipped: 0, failed: 0 })
    expect(await count('transactions')).toBe(2)
    expect(await count('journal_entries')).toBe(4)
  })

  it('库内 1 条 + 备份 2 条 → 只补 1 条（最终 2 条）', async () => {
    await seedExisting(1)
    expect(await count('transactions')).toBe(1)

    const res = await importBackup(db, multiBackup(2))

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 1, skipped: 1, failed: 0 })
    expect(await count('transactions')).toBe(2)      // 关键：最终条数
    expect(await count('journal_entries')).toBe(2)   // 只给新增那笔写分录
  })

  it('库内 2 条 + 备份 1 条 → 不补（最终仍是 2 条）', async () => {
    await seedExisting(2)

    const res = await importBackup(db, multiBackup(1))

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 0, skipped: 1, failed: 0 })
    expect(await count('transactions')).toBe(2)
    expect(await count('journal_entries')).toBe(0)
  })

  it('库内 2 条 + 备份 3 条 → 再补 1 条（最终 3 条）', async () => {
    await seedExisting(2)

    const res = await importBackup(db, multiBackup(3))

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 1, skipped: 2, failed: 0 })
    expect(await count('transactions')).toBe(3)
    expect(await count('journal_entries')).toBe(2)
  })

  it('多指纹混合：每种指纹各自独立算配额', async () => {
    await seedExisting(1) // 矿泉水 ×1 已在库里
    const backup: any = multiBackup(2)
    // 再混入 1 笔不同金额的支出（另一个指纹，库里没有）
    backup.transactions.push({
      id: 200, txType: 'expense', txDate: '2026-06-01', amount: 15,
      subjectId: expenseSubjectId, accountId, note: '停车费',
    })
    backup.journalEntries.push(
      { transactionId: 200, accountId: null, subjectId: expenseSubjectId, direction: 'debit', amount: 15, entryDate: '2026-06-01' },
      { transactionId: 200, accountId, subjectId: cashSubjectId, direction: 'credit', amount: 15, entryDate: '2026-06-01' },
    )

    const res = await importBackup(db, backup)

    expect(res.ok).toBe(true)
    expect(res.counts).toEqual({ added: 2, skipped: 1, failed: 0 })
    expect(await count('transactions')).toBe(3) // 库里 1 + 补 2
  })

  it('报告里 skipped 的语义是「库内已存在」，duplicates 条数 = 抵掉的条数', async () => {
    await seedExisting(1)
    const res = await importBackup(db, multiBackup(3))

    expect(res.counts.skipped).toBe(1)
    expect(res.duplicates.length).toBe(1)
    expect(res.duplicates[0]).toMatchObject({ txDate: '2026-06-01', amount: 2, note: '矿泉水' })
    expect(await count('transactions')).toBe(3)
  })
})

describe('UI-07 版本 / 白名单 / 外键预校验', () => {
  it('不支持的版本号 → 拒绝', async () => {
    const res = await importBackup(db, validBackup({ version: 99 }))
    expect(res.ok).toBe(false)
    expect(res.issues[0].message).toContain('不支持的备份格式版本')
    expect(await count('transactions')).toBe(0)
  })

  it('非 FinBook 备份（format 不对）→ 拒绝', async () => {
    const res = await importBackup(db, validBackup({ format: 'other-app' }))
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('不是 FinBook 备份'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('subjectId 缺失/为 0 → 拒绝，绝不写 subject_id=0', async () => {
    const backup: any = validBackup()
    backup.transactions[0].subjectId = 0
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('科目'))).toBe(true)
    expect(await count('transactions')).toBe(0)

    const zero = await db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM transactions WHERE subject_id = 0')
    expect(zero?.n).toBe(0)
  })

  it('subjectCode 可以解析成 id', async () => {
    const backup: any = validBackup()
    delete backup.transactions[0].subjectId
    backup.transactions[0].subjectCode = '50201'
    backup.journalEntries[0].subjectId = expenseSubjectId
    backup.journalEntries[1].subjectId = cashSubjectId

    const res = await importBackup(db, backup)
    expect(res.ok).toBe(true)
    const tx = await db.queryOne<{ subjectId: number }>('SELECT subject_id FROM transactions')
    expect(tx?.subjectId).toBe(expenseSubjectId)
  })

  it('外键不存在（accountId / 科目 id）→ 拒绝，并给出可操作的跨设备提示', async () => {
    const badAccount: any = validBackup()
    badAccount.transactions[0].accountId = 987654
    const r1 = await importBackup(db, badAccount)
    expect(r1.ok).toBe(false)
    // 备份里没有 accounts 段、目标库也没有这个 id → 明确说「两边都不存在」
    expect(r1.issues.some(i => i.message.includes('备份账户段与目标库中都不存在'))).toBe(true)
    // 不能只报数字：要告诉用户「先在目标库建账户 / 用同一台设备」
    expect(r1.issues.some(i => i.row === -1 && i.message.includes('先在目标库建好同名账户'))).toBe(true)
    expect(r1.issues.some(i => i.message.includes('同一台设备'))).toBe(true)

    const badSubject: any = validBackup()
    badSubject.transactions[0].subjectId = 987654
    const r2 = await importBackup(db, badSubject)
    expect(r2.ok).toBe(false)
    expect(r2.issues.some(i => i.message.includes('目标库缺少这些账户/科目'))).toBe(true)

    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('分录借贷不平 → 拒绝', async () => {
    const backup: any = validBackup()
    backup.journalEntries[1].amount = 60
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('借贷不平'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('金额非法（NaN / 负数）→ 拒绝', async () => {
    for (const amount of ['abc', -100, 0]) {
      const backup: any = validBackup()
      backup.transactions[0].amount = amount
      const res = await importBackup(db, backup)
      expect(res.ok).toBe(false)
      expect(res.issues.some(i => i.message.includes('amount'))).toBe(true)
    }
    expect(await count('transactions')).toBe(0)
  })

  it('日期非法 → 拒绝', async () => {
    const backup: any = validBackup()
    backup.transactions[0].txDate = '2026-02-30'
    const res = await importBackup(db, backup)
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('YYYY-MM-DD'))).toBe(true)
    expect(await count('transactions')).toBe(0)
  })

  it('字段白名单：多余字段被丢弃，不会拼进 SQL', async () => {
    const backup: any = validBackup()
    backup.transactions[0].isDeleted = 1
    backup.transactions[0].createdAt = '1999-01-01 00:00:00'
    backup.transactions[0].hacker = "'; DROP TABLE transactions; --"

    const res = await importBackup(db, backup)
    expect(res.ok).toBe(true)

    const tx = await db.queryOne<{ isDeleted: number; createdAt: string }>(
      'SELECT is_deleted, created_at FROM transactions'
    )
    expect(tx?.isDeleted).toBe(0)
    expect(tx?.createdAt.startsWith('1999')).toBe(false)
    expect(TX_FIELDS.includes('hacker' as any)).toBe(false)
  })

  it('老备份用「数组下标」当 transactionId 也能匹配分录', async () => {
    const legacy: any = {
      transactions: [
        { txType: 'expense', txDate: '2026-05-01', amount: 66, subjectId: expenseSubjectId, accountId, note: '老格式' },
      ],
      journalEntries: [
        { transactionId: 0, subjectId: expenseSubjectId, direction: 'debit', amount: 66, entryDate: '2026-05-01' },
        { transactionId: 0, subjectId: cashSubjectId, direction: 'credit', amount: 66, entryDate: '2026-05-01' },
      ],
    }
    const res = await importBackup(db, legacy)
    expect(res.ok).toBe(true)
    expect(res.version).toBe(null) // 无版本字段 = 旧格式
    expect(await count('transactions')).toBe(1)
  })

  it('preflightImport 是纯函数：只报告，不写库', async () => {
    const lookups = await loadLookups(db)
    const pf = preflightImport({ data: validBackup(), lookups })
    expect(pf.ok).toBe(true)
    expect(pf.planned.length).toBe(1)
    expect(await count('transactions')).toBe(0)

    const bad = preflightImport({ data: validBackup({ journalEntries: [] }), lookups })
    expect(bad.ok).toBe(false)
    expect(bad.planned.length).toBe(0)
  })

  it('transactions 不是数组 → 文件级错误', async () => {
    const res = await importBackup(db, { version: 2, transactions: 'oops' })
    expect(res.ok).toBe(false)
    expect(res.issues[0].row).toBe(-1)
    expect(res.issues[0].message).toContain('transactions')
  })
})

describe('UI-08 选文件兜底：取消/超时都要 resolve', () => {
  it('用户取消（既不 success 也不 fail）→ 超时 resolve，loading 不会卡死', async () => {
    const start = Date.now()
    const res = await chooseFileWithTimeout(() => { /* 取消：什么都不触发 */ }, { timeoutMs: 30 })
    expect(res.reason).toBe('timeout')
    expect(res.paths).toEqual([])
    expect(Date.now() - start).toBeLessThan(2000)
  })

  it('成功选中文件 → selected', async () => {
    const res = await chooseFileWithTimeout((opts) => {
      opts.success?.({ tempFilePaths: ['blob:backup.json'] })
    }, { timeoutMs: 500 })
    expect(res.reason).toBe('selected')
    expect(res.paths).toEqual(['blob:backup.json'])
  })

  it('success 回调给了空数组 → canceled', async () => {
    const res = await chooseFileWithTimeout((opts) => {
      opts.success?.({ tempFilePaths: [] })
    }, { timeoutMs: 500 })
    expect(res.reason).toBe('canceled')
  })

  it('fail 回调 / chooseFile 抛错 → canceled，不会挂住', async () => {
    const r1 = await chooseFileWithTimeout((opts) => { opts.fail?.(new Error('cancel')) }, { timeoutMs: 500 })
    expect(r1.reason).toBe('canceled')

    const r2 = await chooseFileWithTimeout(() => { throw new Error('no picker') }, { timeoutMs: 500 })
    expect(r2.reason).toBe('canceled')
  })
})

describe('UI-09 导出文件名与 await 收口', () => {
  it('文件名带时间戳，同一秒内连续导出也不撞名', () => {
    const d1 = new Date(2026, 10, 28, 0, 18, 5, 123) // 本地时间构造
    const d2 = new Date(2026, 10, 28, 0, 18, 5, 456)
    const slug = timestampSlug(d1)
    expect(slug).toMatch(/^\d{8}-\d{6}-\d{3}$/)
    expect(slug).toBe('20261128-001805-123')

    const n1 = transactionExportName('json', undefined, d1)
    const n2 = transactionExportName('json', undefined, d2)
    expect(n1).not.toBe(n2)
    expect(n1.startsWith('accounting_full_backup_')).toBe(true)
    expect(n1.endsWith('.json')).toBe(true)

    // 固定文件名不再出现
    expect(n1).not.toBe('accounting_full_backup.json')
    expect(transactionExportName('csv', '2026-06-01', d1)).toBe('transactions_2026-06-01_20261128-001805-123.csv')
    expect(transactionExportName('csv', '', d1)).toBe('transactions_all_20261128-001805-123.csv')
    expect(reportExportName('balance', '2026-06', d1)).toBe('balance_sheet_2026-06_20261128-001805-123.xlsx')
    expect(reportExportName('income', '2026-06', d1)).toBe('income_statement_2026-06_20261128-001805-123.xlsx')
  })

  it('saveExport 真正 await 落盘（写盘完成前不能宣布成功）', async () => {
    const order: string[] = []
    const downloadBlob = vi.fn(async () => {
      await new Promise(r => setTimeout(r, 20))
      order.push('written')
    })

    order.push('before')
    const filename = await saveExport({
      data: '{"a":1}',
      filename: 'accounting_full_backup_20261128-001805-123.json',
      mime: 'application/json',
      downloadBlob,
    })
    order.push('after')

    expect(downloadBlob).toHaveBeenCalledTimes(1)
    expect(filename).toBe('accounting_full_backup_20261128-001805-123.json')
    expect(order).toEqual(['before', 'written', 'after'])
  })

  it('落盘抛错时 saveExport 也抛错（上层能弹失败而不是假的成功）', async () => {
    await expect(saveExport({
      data: 'x',
      filename: 'f.json',
      mime: 'application/json',
      downloadBlob: async () => { throw new Error('没有写入权限') },
    })).rejects.toThrow('没有写入权限')
  })
})

describe('BF-03 src 侧：Android 不再假装写 /Download', () => {
  it('落盘计划里没有 ExternalStorage（Android 11+ 不可用）', () => {
    const dirs = androidStoragePlan().map(s => s.directory)
    expect(dirs).toEqual(['Documents', 'Data'])
    expect(dirs).not.toContain('ExternalStorage')
  })

  it('提示文案不再谎报 /Download 路径', () => {
    const withShare = shareResultToast(true, '应用文档目录', 'a.csv')
    expect(withShare).toContain('分享面板')
    expect(withShare).not.toContain('/Download')

    const fallback = shareResultToast(false, '应用数据目录', 'a.csv')
    expect(fallback).toContain('应用数据目录')
    expect(fallback).toContain('a.csv')
    expect(fallback).not.toContain('/Download')
  })

  it('export.vue 源码：无 ExternalStorage，分享用动态 import 优雅降级', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/pages/settings/export.vue'), 'utf8')
    expect(src).not.toContain('Directory.ExternalStorage')
    expect(src).not.toContain('/Download/FinBook')
    expect(src).toContain('androidStoragePlan()')
    expect(src).toContain('shareResultToast(')
    // Lead 决策：装 @capacitor/share 之后改成**字面量**动态 import。
    // 旧写法 `const pkg=...; import(/* @vite-ignore */ pkg)` 会被 Vite 跳过打包，
    // 而 Android WebView 没有模块解析器 → 裸模块名运行期必然失败，插件装了也不弹面板。
    expect(src).toContain("await import('@capacitor/share')")
    // 只禁止"用变量当模块名"的旧写法（注释里提到这个坑是允许的）
    expect(src).not.toMatch(/import\([^)]*\bpkg\b/)
    expect(src).toContain('return false')
  })
})

// ---------------------------------------------------------------------------
// P1-B 跨设备恢复：全新库导入源库备份（端到端）
// ---------------------------------------------------------------------------

/** 造一个「用过一阵子」的源库 A，并返回与 export.vue 同形状的快照 */
async function buildSourceDb(): Promise<{ src: TestDatabase; snap: any }> {
  const src = new TestDatabase()
  await src.init()
  const subs = await src.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(x => [x.code, x.id]))
  const cash = byCode.get('10200')!
  const expenseSub = byCode.get('50201')!
  const incomeSub = byCode.get('40101')!

  // 两个账户：旧的「废账户」占 id 1，真正在用的「支付宝」是 id 2
  await src.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['废账户', '10209999', 'cash', cash]
  )
  const alipayId = await src.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['支付宝', '10201101', 'cash', cash]
  )

  // 用户自建科目（备份里有、目标库里没有 → 必须被创建出来）
  const userSubId = await src.insert(
    `INSERT INTO accounting_subjects (code, name, level, parent_id, subject_type, is_system, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?)`,
    ['50298', '用户自建支出', 2, byCode.get('50200')!, 'expense', 98]
  )

  const builder = new JournalEntryBuilder(src)
  await builder.process({
    txType: 'expense', txDate: '2026-06-05', amount: 88.5,
    subjectId: expenseSub, accountId: alipayId, note: '午饭',
  })
  await builder.process({
    txType: 'expense', txDate: '2026-06-06', amount: 42,
    subjectId: userSubId, accountId: alipayId, note: '自建科目支出',
  })
  await builder.process({
    txType: 'income', txDate: '2026-06-10', amount: 8000,
    subjectId: incomeSub, accountId: alipayId, note: '兼职收入',
  })

  const snap = {
    format: 'finbook-backup',
    version: IMPORT_VERSION,
    exportedAt: '2026-06-30T12:00:00.000Z',
    subjects: await src.query('SELECT * FROM accounting_subjects'),
    accounts: await src.query('SELECT * FROM accounts'),
    transactions: await src.query('SELECT * FROM transactions WHERE is_deleted = 0 ORDER BY id'),
    journalEntries: await src.query('SELECT * FROM journal_entries ORDER BY id'),
  }
  return { src, snap }
}

describe('P1-B 跨设备恢复：全新库导入源库备份', () => {
  it('库 B（id 有偏移）导入 A 的备份 → 交易/分录/科目/账户全部一致，外键被正确重映射', async () => {
    const { src, snap } = await buildSourceDb()
    const target = new TestDatabase()
    await target.init()

    // B 先有一个自己的账户，占掉 id 1 → 导入进来的账户必然是 2/3，
    // 如果实现是「直接照抄备份里的 id」，交易就会挂到错误账户上。
    const cash = await target.queryOne<{ id: number }>(
      "SELECT id FROM accounting_subjects WHERE code = '10200'"
    )
    const bOwnId = await target.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['B自有账户', '10209998', 'cash', cash!.id]
    )
    expect(bOwnId).toBe(1)

    const res = await importBackup(target, snap)
    expect(res.ok).toBe(true)
    expect(res.counts.added).toBe(3)
    expect(res.createdAccounts).toBe(2)          // 废账户 + 支付宝
    expect(res.createdSubjects).toBe(1)          // 50298 用户自建科目

    // ---- 交易：条数与金额与 A 一致 ----
    const txsA = await src.query<{ amount: number; txType: string; txDate: string; note: string }>(
      'SELECT amount, tx_type, tx_date, note FROM transactions ORDER BY id'
    )
    const txsB = await target.query<{ amount: number; txType: string; txDate: string; note: string }>(
      'SELECT amount, tx_type, tx_date, note FROM transactions ORDER BY id'
    )
    expect(txsB).toHaveLength(txsA.length)
    expect(txsB).toEqual(txsA)

    // ---- 分录：条数一致，借贷平衡 ----
    const jeA = await src.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries')
    const jeB = await target.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM journal_entries')
    expect(Number(jeB!.n)).toBe(Number(jeA!.n))
    const sums = await target.queryOne<{ dr: number; cr: number }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END) AS dr,
              SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) AS cr
       FROM journal_entries`
    )
    expect(sums!.dr).toBeCloseTo(8130.5, 2)
    expect(sums!.cr).toBeCloseTo(8130.5, 2)

    // ---- 账户：按 subject_code 复用/新建，交易挂到「支付宝」而不是「废账户」 ----
    const bAccounts = await target.query<{ id: number; name: string; subjectCode: string }>(
      'SELECT id, name, subject_code FROM accounts ORDER BY id'
    )
    expect(bAccounts.map(a => a.subjectCode)).toEqual(['10209998', '10209999', '10201101'])

    const alipayInB = bAccounts.find(a => a.subjectCode === '10201101')!
    expect(alipayInB.id).not.toBe(2) // B 里 id 2 是「废账户」，证明不是照抄 id

    const joined = await target.query<{ name: string }>(
      `SELECT a.name AS name FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.tx_type = 'income'`
    )
    expect(joined.map(j => j.name)).toEqual(['支付宝'])

    // ---- 科目：用户自建科目被建出来，交易指向它 ----
    const userSub = await target.query<{ id: number; isSystem: number }>(
      "SELECT id, is_system FROM accounting_subjects WHERE code = '50298'"
    )
    expect(userSub).toHaveLength(1)
    expect(Number(userSub[0].isSystem)).toBe(0)
    const onUserSub = await target.queryOne<{ n: number }>(
      'SELECT COUNT(*) AS n FROM transactions WHERE subject_id = ?', [userSub[0].id]
    )
    expect(Number(onUserSub!.n)).toBe(1)

    await target.close()
    await src.close()
  })

  it('目标库已有同名账户（subject_code 相同）→ 复用，不重复创建', async () => {
    const { src, snap } = await buildSourceDb()
    const target = new TestDatabase()
    await target.init()

    const cash = await target.queryOne<{ id: number }>(
      "SELECT id FROM accounting_subjects WHERE code = '10200'"
    )
    const existingId = await target.insert(
      'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
      ['我的支付宝', '10201101', 'cash', cash!.id]
    )

    const res = await importBackup(target, snap)
    expect(res.ok).toBe(true)
    // 只新建「废账户」，支付宝复用目标库已有的那条
    expect(res.createdAccounts).toBe(1)

    const alipayRows = await target.query<{ id: number; name: string }>(
      "SELECT id, name FROM accounts WHERE subject_code = '10201101'"
    )
    expect(alipayRows).toHaveLength(1)
    expect(alipayRows[0].id).toBe(existingId)
    expect(alipayRows[0].name).toBe('我的支付宝') // 目标库名称不被覆盖

    // 交易指向的仍是复用的那条
    const linked = await target.query<{ name: string }>(
      "SELECT a.name AS name FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.tx_type = 'income'"
    )
    expect(linked.map(l => l.name)).toEqual(['我的支付宝'])

    await target.close()
    await src.close()
  })
})
