/**
 * WI — 导入侧两条追加修复：
 *  1【P1】`depreciation_configs.is_active` 必须原样保留 0/1/2：
 *    2 = 因「资产处置」终止（wp-c-entries 新语义）。旧代码 `Number(x) ? 1 : 0` 会把 2 压成 1
 *    → 已处置资产导入后重新开始折旧。
 *  2【P2】`entry_date` 与 `tx_date` 跨月时对齐到 `tx_date` 并记 warning（候选 A1）：
 *    列表按 `tx_date`、报表按 `entry_date`，跨月会让同一笔交易被算进两个月。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  importBackup,
  normalizeDepreciationActive,
  normalizeBooleanFlag,
  DEPRECIATION_ACTIVE_VALUES,
  IMPORT_VERSION,
} from '@/pages/settings/import-pipeline'
import { DepreciationService } from '@/services/depreciation.service'

let db: TestDatabase
let cashSubjectId = 0
let fixedAssetSubjectId = 0
let depSubjectId = 0
let expenseSubjectId = 0

async function count(table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

function depConfig(over: Record<string, any> = {}) {
  return {
    accountId: 1,
    assetName: '笔记本',
    originalValue: 6000,
    residualValue: 600,
    usefulMonths: 36,
    method: 'straight_line',
    depreciationSubjectId: depSubjectId,
    startDate: '2026-01-01',
    isActive: 2,
    ...over,
  }
}

/** 一份「购置 → 处置」都带上的备份，折旧配置 is_active=2（因处置终止） */
function disposalBackup(configOver: Record<string, any> = {}) {
  return {
    format: 'finbook-backup',
    version: IMPORT_VERSION,
    subjects: [],
    accounts: [{
      id: 1, name: '笔记本', subjectCode: '10209901', accountType: 'fixed_asset',
      subjectId: fixedAssetSubjectId,
    }],
    transactions: [
      {
        id: 1, txType: 'asset_purchase', txDate: '2026-01-01', amount: 6000,
        subjectId: fixedAssetSubjectId, accountId: 1, l3SubjectId: 1, note: '买笔记本',
      },
      {
        id: 2, txType: 'asset_dispose', txDate: '2026-09-01', amount: 6000,
        disposalProceeds: 500, subjectId: fixedAssetSubjectId, accountId: 1, l3SubjectId: 1,
        note: '卖掉',
      },
    ],
    journalEntries: [
      { id: 11, transactionId: 1, accountId: null, subjectId: fixedAssetSubjectId, direction: 'debit', amount: 6000, entryDate: '2026-01-01' },
      { id: 12, transactionId: 1, accountId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 6000, entryDate: '2026-01-01' },
      { id: 21, transactionId: 2, accountId: 1, subjectId: cashSubjectId, direction: 'debit', amount: 500, entryDate: '2026-09-01' },
      { id: 22, transactionId: 2, accountId: null, subjectId: depSubjectId, direction: 'debit', amount: 5500, entryDate: '2026-09-01' },
      { id: 23, transactionId: 2, accountId: null, subjectId: fixedAssetSubjectId, direction: 'credit', amount: 6000, entryDate: '2026-09-01' },
    ],
    depreciationConfigs: [depConfig(configOver)],
  }
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  cashSubjectId = byCode.get('10201')!
  fixedAssetSubjectId = byCode.get('13103')!
  depSubjectId = byCode.get('15103')!
  expenseSubjectId = byCode.get('50201')!
})

afterEach(async () => {
  await db.close()
})

// ---------------------------------------------------------------------------
// 1. is_active 白名单
// ---------------------------------------------------------------------------
describe('P1 depreciation_configs.is_active 只认 {0,1,2} 且原样写回', () => {
  it('normalizeDepreciationActive：0/1/2 保留，其它拒绝', () => {
    expect(normalizeDepreciationActive(0)).toEqual({ ok: true, value: 0 })
    expect(normalizeDepreciationActive(1)).toEqual({ ok: true, value: 1 })
    expect(normalizeDepreciationActive(2)).toEqual({ ok: true, value: 2 })
    expect(normalizeDepreciationActive('2')).toEqual({ ok: true, value: 2 })
    expect(normalizeDepreciationActive(undefined)).toEqual({ ok: true, value: 1 })

    for (const bad of [-1, 3, 'abc', true, false, 1.5]) {
      expect(normalizeDepreciationActive(bad as any).ok).toBe(false)
    }
    expect(DEPRECIATION_ACTIVE_VALUES).toEqual([0, 1, 2])
  })

  it('normalizeBooleanFlag：科目/账户 is_active 只认 0/1', () => {
    expect(normalizeBooleanFlag(0, 'x')).toEqual({ ok: true, value: 0 })
    expect(normalizeBooleanFlag(1, 'x')).toEqual({ ok: true, value: 1 })
    expect(normalizeBooleanFlag(undefined, 'x')).toEqual({ ok: true, value: 1 })
    expect(normalizeBooleanFlag(2, 'x').ok).toBe(false)
    expect(normalizeBooleanFlag(-1, 'x').ok).toBe(false)
    expect(normalizeBooleanFlag(true, 'x').ok).toBe(false)
  })

  it('is_active=2 导入后仍然是 2，且该资产不会出现在折旧计划里', async () => {
    const res = await importBackup(db, disposalBackup())
    expect(res.ok).toBe(true)
    expect(res.createdDepreciationConfigs).toBe(1)

    const cfg = await db.queryOne<{ isActive: number; accountId: number }>(
      'SELECT is_active, account_id FROM depreciation_configs'
    )
    expect(Number(cfg?.isActive)).toBe(2) // 未被压成 1

    // 已处置（有活着的 asset_dispose）→ findAll() 不应包含它
    const svc = new DepreciationService(db)
    const active = await svc.findAll()
    expect(active.map(c => c.accountId)).not.toContain(Number(cfg?.accountId))

    // 反证：如果把 2 归一成 1（旧实现的行为），同一资产的配置会「复活」
    await db.execute('UPDATE depreciation_configs SET is_active = 1')
    const revived = await svc.findAll()
    expect(revived.map(c => c.accountId)).toContain(Number(cfg?.accountId))
  })

  it('is_active=0（用户显式停用）也原样保留', async () => {
    const res = await importBackup(db, disposalBackup({ isActive: 0 }))
    expect(res.ok).toBe(true)
    const cfg = await db.queryOne<{ isActive: number }>('SELECT is_active FROM depreciation_configs')
    expect(Number(cfg?.isActive)).toBe(0)
    expect((await new DepreciationService(db).findAll()).length).toBe(0)
  })

  it.each([
    ['-1', -1],
    ['3', 3],
    ['"abc"', 'abc'],
    ['true', true],
  ])('is_active=%s 记 issue 并拒绝整批', async (_label, value) => {
    const res = await importBackup(db, disposalBackup({ isActive: value }))

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('is_active') && i.message.includes('非法'))).toBe(true)
    expect(await count('depreciation_configs')).toBe(0)
    expect(await count('transactions')).toBe(0)
  })

  it('重复导入不会覆盖已有配置（记 warning 并跳过）', async () => {
    await importBackup(db, disposalBackup())
    const again = await importBackup(db, disposalBackup())

    expect(again.ok).toBe(true)
    expect(again.createdDepreciationConfigs).toBe(0)
    expect(again.warnings.some(w => w.includes('已有配置'))).toBe(true)
    expect(await count('depreciation_configs')).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 2. entry_date 跨月对齐
// ---------------------------------------------------------------------------
describe('P2 entry_date 与 tx_date 跨月对齐（A1）', () => {
  function backupWithEntryDate(entryDate: string, txDate = '2026-06-30') {
    return {
      format: 'finbook-backup',
      version: IMPORT_VERSION,
      subjects: [],
      accounts: [],
      transactions: [{
        id: 1, txType: 'expense', txDate, amount: 100,
        subjectId: expenseSubjectId, accountId: null, note: '月末购买',
      }],
      journalEntries: [
        { id: 11, transactionId: 1, subjectId: expenseSubjectId, direction: 'debit', amount: 100, entryDate },
        { id: 12, transactionId: 1, subjectId: cashSubjectId, direction: 'credit', amount: 100, entryDate },
      ],
    }
  }

  it('跨月 → entry_date 对齐到 tx_date，并记 warning', async () => {
    const res = await importBackup(db, backupWithEntryDate('2026-07-01'))

    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('跨月'))).toBe(true)

    const rows = await db.query<{ entryDate: string }>('SELECT entry_date FROM journal_entries')
    expect(rows.map(r => r.entryDate)).toEqual(['2026-06-30', '2026-06-30'])

    // 列表（tx_date）与报表（entry_date）归属同一个月
    const tx = await db.queryOne<{ txDate: string }>('SELECT tx_date FROM transactions')
    expect(tx?.txDate.slice(0, 7)).toBe('2026-06')

    const thisMonth = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM journal_entries WHERE entry_date LIKE '2026-06%'"
    )
    const nextMonth = await db.queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM journal_entries WHERE entry_date LIKE '2026-07%'"
    )
    expect(Number(thisMonth?.n)).toBe(2)
    expect(Number(nextMonth?.n)).toBe(0)
  })

  it('同月不同日 → 保持原样，不产生跨月 warning', async () => {
    const res = await importBackup(db, backupWithEntryDate('2026-06-15'))

    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('跨月'))).toBe(false)

    const rows = await db.query<{ entryDate: string }>('SELECT entry_date FROM journal_entries')
    expect(rows.map(r => r.entryDate)).toEqual(['2026-06-15', '2026-06-15'])
  })

  it('entryDate 缺失时仍回落 txDate（不受对齐逻辑影响）', async () => {
    const backup: any = backupWithEntryDate('2026-06-30')
    for (const je of backup.journalEntries) delete je.entryDate
    const res = await importBackup(db, backup)

    expect(res.ok).toBe(true)
    const rows = await db.query<{ entryDate: string }>('SELECT entry_date FROM journal_entries')
    expect(rows.map(r => r.entryDate)).toEqual(['2026-06-30', '2026-06-30'])
  })
})
