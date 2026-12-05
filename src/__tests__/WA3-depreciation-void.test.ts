import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { DepreciationService } from '@/services/depreciation.service'
import { AmortizationService } from '@/services/amortization.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { ReportGenerator } from '@/services/report-generator'
import { runMigrations, detectVersion, DB_VERSION } from '@/database/migrations'
import { SCHEMA_V4_SNAPSHOT_SQL } from '@/database/schema'

/**
 * v5「作废本期」+ 系统凭证打标。
 *
 * 语义：作废某期 = **冲回该期费用 + 该期永久跳过**（不重提、不挪到后面几期补回来）。
 * 存储：`voided_periods TEXT NOT NULL DEFAULT ''`（JSON 数组串，元素 'YYYY-MM'）。
 *
 * 期间键约定（很重要）：折旧/摊销的到期日是**月末**，`dueDate(p) = addMonths(start, p)`，
 * 所以第 p 期的期间键 = `start + p 个月` 的那个月。
 * 例：start=2026-01-01 → p1=2026-02-28(2026-02)、p2=2026-03-31(2026-03)、p3=2026-04-30(2026-04)。
 */

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/** 全库借贷差（0 才算平） */
async function ledgerDiff(db: TestDatabase): Promise<number> {
  const row = await db.queryOne<{ dr: number | null; cr: number | null }>(
    `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END) as dr,
            SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) as cr
       FROM journal_entries`
  )
  return round2(Number(row?.dr ?? 0) - Number(row?.cr ?? 0))
}

describe('v5 作废本期（折旧）', () => {
  let db: TestDatabase
  let dep: DepreciationService
  let resolve: SubjectResolver
  let txRepo: TransactionRepository
  let cashId: number
  let assetId: number
  let cfgId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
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
      name: '设备A', subjectCode: '13103001',
      accountType: 'fixed_asset', subjectId: await resolve.id('13103'),
    })
    // 12 期 × 100：原值 1200 / 残值 0 / 2026-01-01 起 → p1..p3 = 2026-02 / 03 / 04
    cfgId = await dep.create({
      accountId: assetId, assetName: '设备A',
      originalValue: 1200, residualValue: 0, usefulMonths: 12,
      depreciationSubjectId: await resolve.id('15103'),
      startDate: '2026-01-01',
    })
  })

  afterEach(async () => { await db.close() })

  async function postAll(now: string): Promise<number> {
    const items = await dep.generatePendingItems(now)
    for (const item of items) await dep.executePending(item)
    return items.length
  }

  it('① 提 3 期（300）→ 作废第 2 期 → 累计 200、借贷仍相等、资产负债表仍平衡', async () => {
    expect(await postAll('2026-04-30')).toBe(3)
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(300)

    const res = await dep.voidPeriod(cfgId, '2026-03')   // 第 2 期 = 2026-03-31
    expect(res.reversedEntries).toBe(2)   // Dr 15103 / Cr 50701
    expect(res.amount).toBe(100)

    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(200)
    expect(await ledgerDiff(db)).toBe(0)

    // 反向凭证的标记与文案
    const reversal = await db.queryOne<{ source: string; note: string; amount: number }>(
      `SELECT source, note, amount FROM transactions WHERE source = 'depreciation_void'`
    )
    expect(reversal!.source).toBe('depreciation_void')
    expect(reversal!.note).toContain('折旧作废')
    expect(reversal!.note).toContain('2026-03')
    expect(round2(reversal!.amount)).toBe(100)

    // 资产负债表仍平衡（冲回落回同一期间）
    const bs = await new ReportGenerator(db).generateBalanceSheet(2026, 3)
    expect(bs.isBalanced).toBe(true)
  })

  it('② 作废后 generatePendingItems 不再产出该期', async () => {
    await postAll('2026-04-30')
    await dep.voidPeriod(cfgId, '2026-03')

    const later = await dep.generatePendingItems('2026-06-30')
    expect(later.some(i => i.dueDate.slice(0, 7) === '2026-03')).toBe(false)
    // 后续期次照常产出：p4=2026-05、p5=2026-06
    expect(later.map(i => i.dueDate.slice(0, 7))).toEqual(['2026-05', '2026-06'])
  })

  it('③ 同一期再作废 → 抛「已作废」，且库无变化', async () => {
    await postAll('2026-04-30')
    await dep.voidPeriod(cfgId, '2026-03')

    const before = {
      tx: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM transactions'))?.n,
      je: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM journal_entries'))?.n,
      acc: await dep.getAccumulatedDepreciation(assetId),
    }
    await expect(dep.voidPeriod(cfgId, '2026-03')).rejects.toThrow(/已作废/)

    expect((await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM transactions'))?.n).toBe(before.tx)
    expect((await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM journal_entries'))?.n).toBe(before.je)
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(before.acc)
  })

  it('④ 先作废第 1 期，再提 3 期 → 累计仍是 300（不少提、不重复）', async () => {
    // 第 1 期（2026-02）还没计提时作废：不写反向凭证，只记「跳过」
    const res = await dep.voidPeriod(cfgId, '2026-02')
    expect(res.reversedEntries).toBe(0)
    expect(res.amount).toBe(0)

    const items = await dep.generatePendingItems('2026-05-31')
    expect(items.map(i => i.dueDate.slice(0, 7))).toEqual(['2026-03', '2026-04', '2026-05'])
    for (const item of items) await dep.executePending(item)

    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(300)
    expect(await ledgerDiff(db)).toBe(0)
  })

  it('作废不合法期间 / 不存在的配置 → 抛可读错误且不落库', async () => {
    await expect(dep.voidPeriod(cfgId, '2025-12')).rejects.toThrow(/不在该折旧计划范围内/)
    await expect(dep.voidPeriod(cfgId, '2026-13')).rejects.toThrow(/不在该折旧计划范围内/)
    await expect(dep.voidPeriod(cfgId, '26-01')).rejects.toThrow(/格式应为 YYYY-MM/)
    await expect(dep.voidPeriod(9999, '2026-02')).rejects.toThrow(/折旧配置不存在/)
    expect(await ledgerDiff(db)).toBe(0)
    const row = await db.queryOne<{ v: string }>(
      'SELECT voided_periods as v FROM depreciation_configs WHERE id = ?', [cfgId])
    expect(row!.v).toBe('')
  })

  it('⑥ 打标后仓储层拒绝改/删，且库无变化', async () => {
    await postAll('2026-03-31')
    const voucher = await db.queryOne<{ id: number; source: string }>(
      `SELECT id, source FROM transactions WHERE source = 'depreciation' ORDER BY id LIMIT 1`
    )
    expect(voucher).not.toBeNull()

    const before = {
      tx: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM transactions'))?.n,
      je: (await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM journal_entries'))?.n,
      acc: await dep.getAccumulatedDepreciation(assetId),
    }
    await expect(txRepo.update(voucher!.id, { note: '手改' })).rejects.toThrow(/不能直接修改/)
    await expect(txRepo.softDelete(voucher!.id)).rejects.toThrow(/不能直接删除/)

    expect((await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM transactions'))?.n).toBe(before.tx)
    expect((await db.queryOne<{ n: number }>('SELECT COUNT(*) as n FROM journal_entries'))?.n).toBe(before.je)
    expect(await dep.getAccumulatedDepreciation(assetId)).toBe(before.acc)
    const note = await db.queryOne<{ note: string }>(
      'SELECT note FROM transactions WHERE id = ?', [voucher!.id])
    expect(note!.note).toContain('折旧')
  })
})

describe('v5 作废本期（摊销）', () => {
  let db: TestDatabase
  let am: AmortizationService
  let resolve: SubjectResolver
  let prepaidId: number
  let scheduleId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    am = new AmortizationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    const accRepo = new AccountRepository(db)
    prepaidId = await accRepo.create({
      name: '预付年费', subjectCode: '14100901',
      accountType: 'prepaid', subjectId: await resolve.id('14100'),
    })
    const sourceTx = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id)
       VALUES ('prepaid_amortize', '2026-01-01', 1200, ?, ?, ?)`,
      [await resolve.id('50101'), prepaidId, prepaidId]
    )
    scheduleId = await am.create({
      transactionId: sourceTx, l3SubjectId: prepaidId,
      totalAmount: 1200, periods: 12, startDate: '2026-01-01',
    })
  })

  afterEach(async () => { await db.close() })

  it('提 3 期 → 作废第 2 期 → 凭证打标、反向凭证守恒、该期不再产出、重复作废被拒', async () => {
    const items = await am.generatePendingItems('2026-04-30')
    expect(items.length).toBe(3)
    for (const item of items) await am.executePending(item)

    const posted = await db.query<{ id: number; source: string }>(
      `SELECT id, source FROM transactions WHERE source = 'amortization'`
    )
    expect(posted.length).toBe(3)

    const res = await am.voidPeriod(scheduleId, '2026-03')
    expect(res.reversedEntries).toBe(2)
    expect(res.amount).toBe(100)
    expect(await ledgerDiff(db)).toBe(0)

    const reversal = await db.queryOne<{ source: string; note: string }>(
      `SELECT source, note FROM transactions WHERE source = 'amortization_void'`
    )
    expect(reversal!.note).toContain('摊销作废')

    // 该期不再产出，后续正常
    const later = await am.generatePendingItems('2026-06-30')
    expect(later.some(i => i.dueDate.slice(0, 7) === '2026-03')).toBe(false)
    expect(later.map(i => i.dueDate.slice(0, 7))).toEqual(['2026-05', '2026-06'])

    // 重复作废被拒
    await expect(am.voidPeriod(scheduleId, '2026-03')).rejects.toThrow(/已作废/)
  })
})

describe('v5 迁移 v4 → v5（真 v4 库升级 + 三次幂等）', () => {
  it('加列成功、默认空串、幂等、其它表结构不变', async () => {
    const db = new TestDatabase()
    await db.init()
    try {
      // 造一个真正的 v4 库：清空后用冻结的 v4 快照重建
      await db.execute('PRAGMA foreign_keys = OFF')
      const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      )
      for (const t of tables) await db.execute(`DROP TABLE IF EXISTS ${t.name}`)
      await db.execute(SCHEMA_V4_SNAPSHOT_SQL)
      await db.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '4')")
      await db.execute('PRAGMA user_version = 4')
      await db.execute('PRAGMA foreign_keys = ON')

      const cols = async (table: string) =>
        (await db.query<{ name: string }>(`PRAGMA table_info(${table})`)).map(c => c.name)

      expect(await cols('depreciation_configs')).not.toContain('voided_periods')
      expect(await cols('amortization_schedules')).not.toContain('voided_periods')

      const otherDdl = async () => (await db.query<{ name: string; sql: string }>(
        `SELECT name, sql FROM sqlite_master WHERE type = 'table'
          AND name NOT IN ('depreciation_configs', 'amortization_schedules', 'edit_history') ORDER BY name`
      )).map(r => `${r.name}:${r.sql}`)
      // 说明：v6 会重建 edit_history（加 before/after、transaction_id 改可空 + ON DELETE SET NULL），
      // 那是 v6 的既定改动，与本用例要守的「v5 只加两列、其它表不动」无关，故一并排除。
      const before = await otherDdl()

      await runMigrations(db)
      // v6 起 DB_VERSION=6（edit_history 分录级审计）；本用例只关心 v5 的两列，故按当前版本断言
      expect(await detectVersion(db)).toBe(6)
      expect(DB_VERSION).toBe(6)

      const depCols = await db.query<{ name: string; dfltValue: string | null }>(
        'PRAGMA table_info(depreciation_configs)'
      )
      const amortCols = await db.query<{ name: string; dfltValue: string | null }>(
        'PRAGMA table_info(amortization_schedules)'
      )
      expect(depCols.map(c => c.name)).toContain('voided_periods')
      expect(amortCols.map(c => c.name)).toContain('voided_periods')
      expect(depCols.find(c => c.name === 'voided_periods')!.dfltValue).toBe("''")

      // 老行默认空串（复用 seed 出来的科目，只自己造账户与配置）
      const subj = await db.queryOne<{ id: number }>(
        "SELECT id FROM accounting_subjects WHERE code = '13103'")
      const depSubj = await db.queryOne<{ id: number }>(
        "SELECT id FROM accounting_subjects WHERE code = '15103'")
      await db.execute(
        `INSERT INTO accounts (id, name, subject_code, account_type, subject_id)
         VALUES (9101, '老资产账户', '13103901', 'fixed_asset', ?)`,
        [subj!.id]
      )
      await db.execute(
        `INSERT INTO depreciation_configs
          (account_id, asset_name, original_value, residual_value, useful_months,
           depreciation_subject_id, start_date)
         VALUES (9101, '老资产', 1000, 0, 10, ?, '2026-01-01')`,
        [depSubj!.id]
      )
      const legacy = await db.queryOne<{ v: string }>(
        'SELECT voided_periods as v FROM depreciation_configs WHERE asset_name = ?', ['老资产'])
      expect(legacy!.v).toBe('')

      // 再跑两次：结构与数据都不再变化
      const snapshot = async () => ({
        version: await detectVersion(db),
        tables: (await db.query<{ name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name"
        )).map(r => `${r.name}:${r.sql}`),
        dep: await db.query('SELECT * FROM depreciation_configs ORDER BY id'),
      })
      const after1 = await snapshot()
      await runMigrations(db)
      await runMigrations(db)
      const after3 = await snapshot()

      expect(after3.version).toBe(6)
      expect(after3.tables).toEqual(after1.tables)
      expect(after3.dep).toEqual(after1.dep)

      // 其它业务表结构逐字未变（app_settings 会写入 db_version，排除）
      const afterOther = (await otherDdl()).filter(x => !x.startsWith('app_settings:'))
      const beforeOther = before.filter(x => !x.startsWith('app_settings:'))
      expect(afterOther).toEqual(beforeOther)
    } finally {
      await db.close()
    }
  })
})

