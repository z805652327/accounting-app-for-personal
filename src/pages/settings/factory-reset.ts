/**
 * WP-F2 — 「恢复出厂设置」的正确实现（审查 B P1-A）
 *
 * 旧实现按「先删 transactions」的顺序直删，schema v2 的外键是真开的：
 * `journal_entries` / `amortization_schedules` / `edit_history` / `split_transactions` /
 * `transaction_tags` 都会让 `DELETE FROM transactions` 直接 `FOREIGN KEY constraint failed`
 * → 重置 100% 失败且什么都没删。
 *
 * 这里：
 *   1. 按「子表在前、父表在后」的顺序删除（顺序从 `database/schema.ts` 的 FK 推导）；
 *   2. 整段包在 `db.transaction` 里（失败整体回滚，不会留半清空的库）；
 *   3. 清掉归档表 `<table>_orphans` 与迁移残留 `<table>__v2_new`（审查 B 实测重置后
 *      归档表仍留了 1 行用户数据，与「清空全部数据」的承诺不符）；
 *   4. 删完重新补齐预置科目（以及预置指标），否则清空后 App 不可用；
 *   5. `app_settings` 只清业务键，保留 `db_version`（否则下次启动会重跑迁移）。
 */
import type { IDatabase } from '@/database'
import { PRESET_SUBJECTS, seedIndicators } from '@/database/seed'

/**
 * 删除顺序：**子表 → 父表**。依据 `src/database/schema.ts` 的外键：
 *   journal_entries/split_transactions/edit_history/transaction_tags → transactions
 *   amortization_schedules → transactions, accounts
 *   depreciation_configs / investment_lots / investment_valuations → accounts
 *   recurring_rules → accounting_subjects, accounts
 *   budget_thresholds / split_transactions → accounting_subjects
 *   accounts → accounting_subjects
 *   transaction_tags → tags
 */
export const RESET_TABLE_ORDER = [
  'transaction_tags',       // FK → transactions, tags
  'split_transactions',     // FK → transactions, accounting_subjects
  'edit_history',           // FK → transactions
  'journal_entries',        // FK → transactions, accounting_subjects
  'amortization_schedules', // FK → transactions, accounts
  'depreciation_configs',   // FK → accounts, accounting_subjects
  'investment_valuations',  // FK → accounts
  'investment_lots',        // FK → accounts
  'recurring_rules',        // FK → accounting_subjects, accounts
  'budget_thresholds',      // FK → accounting_subjects
  'pending_items',          // 无 FK，语义上挂在摊销/折旧/定期之后
  'budget_overall',
  'user_indicators',
  'saved_reports',
  'transactions',           // FK → accounting_subjects, accounts
  'accounts',               // FK → accounting_subjects
  'tags',
] as const

/** 不整表清空、需要特殊处理保留项的表 */
export const SPECIAL_TABLES = ['accounting_subjects', 'app_settings'] as const

export interface ResetReport {
  /** 每张表实际删除的行数 */
  deletedByTable: Record<string, number>
  /** 被整表 DROP 的归档/迁移残留表 */
  droppedTables: string[]
  /** 重置后科目表总行数（应 ≈ 预置科目数） */
  subjectCount: number
  /** 保留的 db_version */
  keptKeys: string[]
}

async function listTables(db: IDatabase): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  )
  return rows.map(r => String(r.name))
}

async function tableExists(db: IDatabase, table: string): Promise<boolean> {
  const row = await db.queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
    [table]
  )
  return Number(row?.n ?? 0) > 0
}

async function countRows(db: IDatabase, table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

/**
 * 补齐预置科目（幂等）。重置只删 `is_system = 0`，所以正常情况下这里不会插入新行；
 * 若预置科目也被删过（历史脏库），这里负责补回来，保证清空后 App 仍可用。
 */
export async function ensurePresetSubjects(db: IDatabase): Promise<number> {
  const existing = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const codeToId = new Map<string, number>()
  for (const r of existing) codeToId.set(String(r.code), Number(r.id))

  const sorted = [...PRESET_SUBJECTS].sort((a, b) => a.level - b.level)
  for (const s of sorted) {
    if (codeToId.has(s.code)) continue
    const parentId = s.parentCode ? (codeToId.get(s.parentCode) ?? null) : null
    await db.execute(
      `INSERT OR IGNORE INTO accounting_subjects
         (code, name, level, parent_id, subject_type, expense_type, cash_flow_category, is_system, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [s.code, s.name, s.level, parentId, s.subjectType, s.expenseType ?? null, s.cashFlowCategory ?? null, s.sortOrder]
    )
    const row = await db.queryOne<{ id: number }>('SELECT id FROM accounting_subjects WHERE code = ?', [s.code])
    if (row) codeToId.set(s.code, Number(row.id))
  }
  const cnt = await db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM accounting_subjects')
  return Number(cnt?.n ?? 0)
}

/**
 * 清空全部用户数据：单事务、子表优先、清归档表、重建预置数据。
 * 任一步失败 → 整体回滚并抛出（调用方负责 toast）。
 */
export async function resetAllData(db: IDatabase): Promise<ResetReport> {
  return db.transaction(async () => {
    const deletedByTable: Record<string, number> = {}
    const droppedTables: string[] = []
    const tables = new Set(await listTables(db))

    // 1) 已知表：子表 → 父表
    for (const t of RESET_TABLE_ORDER) {
      if (!tables.has(t)) continue
      const before = await countRows(db, t)
      await db.execute(`DELETE FROM ${t}`)
      deletedByTable[t] = before - (await countRows(db, t))
    }

    // 2) 用户自建科目：parent_id 是自引用 FK，必须按 level 倒序（先删子再删父）
    if (tables.has('accounting_subjects')) {
      const before = await countRows(db, 'accounting_subjects')
      for (const level of [3, 2, 1]) {
        await db.execute('DELETE FROM accounting_subjects WHERE is_system = 0 AND level = ?', [level])
      }
      await db.execute('DELETE FROM accounting_subjects WHERE is_system = 0')
      deletedByTable.accounting_subjects = before - (await countRows(db, 'accounting_subjects'))
    }

    // 3) app_settings：保留 db_version（否则下次启动会重跑迁移/重置版本判断）
    if (tables.has('app_settings')) {
      const before = await countRows(db, 'app_settings')
      await db.execute("DELETE FROM app_settings WHERE key <> 'db_version'")
      deletedByTable.app_settings = before - (await countRows(db, 'app_settings'))
    }

    // 4) 归档表 / 迁移残留表：整表 DROP（无外键，内容是历史脏行，属于「全部数据」）
    for (const t of [...tables].sort()) {
      if (!/_orphans$/.test(t) && !/__v2_new$/.test(t)) continue
      const before = await countRows(db, t)
      await db.execute(`DROP TABLE IF EXISTS ${t}`)
      droppedTables.push(t)
      deletedByTable[t] = before
    }

    // 5) 重建预置数据
    const subjectCount = await ensurePresetSubjects(db)
    await seedIndicators(db)

    const kept = await db.query<{ key: string }>('SELECT key FROM app_settings ORDER BY key')
    return {
      deletedByTable,
      droppedTables,
      subjectCount,
      keptKeys: kept.map(r => String(r.key)),
    }
  })
}
