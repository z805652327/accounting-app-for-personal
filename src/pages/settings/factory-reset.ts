/**
 * WP-F2 — 「恢复出厂设置」的正确实现
 *
 * 前两轮修过两次：
 *   - 审查 B P1-A：硬编码删除顺序里 `transactions` 排在子表前面 → 被 `journal_entries` 等
 *     外键拦下，`FOREIGN KEY constraint failed`，整段回滚、什么都没删；
 *   - REVIEW-E P2：改成了「子表先删」的硬编码清单，但清单仍是**白名单式**的——
 *     schema 一旦新增未登记的从表（FK→`transactions`/`accounts`），重置又会被打回；
 *     未登记的独立表则会被静默漏清。
 *
 * 本版改成**运行时推导**：
 *   1. 从 `sqlite_master` 取实际表清单（排除 `sqlite_%`）；
 *   2. 用 `PRAGMA foreign_key_list(<table>)` 建依赖图，拓扑排序得到真实「子表先删」顺序
 *      （自引用忽略、环用「被引用最少」打破并记录）；
 *   3. 保留集合只有 `accounting_subjects`（只删 `is_system = 0`，按 level 3→2→1 倒序）
 *      与 `app_settings`（只保留 `db_version`），**其余表一律清空**；
 *   4. `<table>_orphans` / `<table>__v2_new` 整表 DROP；
 *   5. 整段一个 `db.transaction()`，任一步失败整体回滚；
 *   6. 删完重建预置科目与预置指标。
 */
import type { IDatabase } from '@/database'
import { PRESET_SUBJECTS, seedIndicators } from '@/database/seed'

/**
 * 参考顺序（**不再是执行顺序**）：真正的顺序由 `computeDeleteOrder()` 从真实外键图推导。
 * 这里只用于两件事：① 拓扑排序出现多个候选时打破平局（输出稳定、便于测试）；
 * ② 给排障的人一眼看出「典型 schema 下大致什么样」。新表**不需要**登记进来。
 */
export const RESET_TABLE_ORDER = [
  'transaction_tags',
  'split_transactions',
  'edit_history',
  'journal_entries',
  'amortization_schedules',
  'depreciation_configs',
  'investment_valuations',
  'investment_lots',
  'recurring_rules',
  'budget_thresholds',
  'pending_items',
  'budget_overall',
  'user_indicators',
  'saved_reports',
  'transactions',
  'accounts',
  'tags',
] as const

/** 不整表清空、需要特殊处理保留项的表 */
export const SPECIAL_TABLES = ['accounting_subjects', 'app_settings'] as const

/** 归档/迁移残留表：整表 DROP（`CREATE TABLE AS SELECT` 产物，无外键） */
export function isDroppableTable(name: string): boolean {
  return /_orphans$/.test(name) || /__v2_new$/.test(name)
}

export interface ResetReport {
  /** 每张表实际删除的行数 */
  deletedByTable: Record<string, number>
  /** 被整表 DROP 的归档/迁移残留表 */
  droppedTables: string[]
  /** 实际执行删除的顺序（子表在前） */
  deleteOrder: string[]
  /** 外键成环、被迫打破的节点（正常 schema 应为空） */
  cycles: string[]
  /** 重置后科目表总行数（应 ≈ 预置科目数） */
  subjectCount: number
  /** 保留的 key（应只有 db_version） */
  keptKeys: string[]
}

// ---------------------------------------------------------------------------
// schema 反射
// ---------------------------------------------------------------------------

/** 用双引号包裹标识符（表名来自 sqlite_master，不是用户输入；这里再兜一层） */
function quoteIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`
}

export async function listTables(db: IDatabase): Promise<string[]> {
  const rows = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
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
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`)
  return Number(row?.n ?? 0)
}

/**
 * 读一张表的外键目标（`PRAGMA foreign_key_list` 的 `table` 列）。
 * 目标表不存在（悬空外键）时 SQLite 里查不到这行，自然不会进图。
 */
export async function readForeignKeys(db: IDatabase, table: string): Promise<string[]> {
  const rows = await db.query<Record<string, unknown>>(`PRAGMA foreign_key_list(${quoteIdent(table)})`)
  const refs: string[] = []
  for (const r of rows) {
    // TestDatabase/各端会把 snake_case 列名转 camelCase，但 `table` 本身没有下划线
    const target = (r as any).table ?? (r as any).TABLE
    if (target) refs.push(String(target))
  }
  return refs
}

/** 读整库的依赖图：table → 它引用的表集合（去重） */
export async function readDependencyGraph(
  db: IDatabase,
  tables: string[]
): Promise<Map<string, Set<string>>> {
  const graph = new Map<string, Set<string>>()
  for (const t of tables) {
    graph.set(t, new Set(await readForeignKeys(db, t)))
  }
  return graph
}

/**
 * 拓扑排序出「子表先删」的顺序。
 *
 * 边语义：`t` 引用 `ref` ⇒ `t` 必须先于 `ref` 删除。
 * `indeg[x]` = 还有多少张**未处理**的表引用 x；只有 0 才可以删 x。
 * 自引用（`accounting_subjects.parent_id` 那类）不计边；引用了「保留表/将 DROP 表」的边也不计。
 * 出现环时（正常 schema 不该有）按「被引用最少」打破，并记进 `cycles`。
 */
export function computeDeleteOrder(
  tables: string[],
  graph: Map<string, Set<string>>
): { order: string[]; cycles: string[] } {
  const inScope = new Set(tables)
  const indeg = new Map<string, number>()
  for (const t of tables) indeg.set(t, 0)

  for (const t of tables) {
    for (const ref of graph.get(t) ?? []) {
      if (ref === t || !inScope.has(ref)) continue
      indeg.set(ref, (indeg.get(ref) ?? 0) + 1)
    }
  }

  const rank = (t: string): number => {
    const i = (RESET_TABLE_ORDER as readonly string[]).indexOf(t)
    return i < 0 ? RESET_TABLE_ORDER.length : i
  }
  const byPriority = (a: string, b: string) => rank(a) - rank(b) || a.localeCompare(b)

  const remaining = new Set(tables)
  const order: string[] = []
  const cycles: string[] = []

  while (remaining.size > 0) {
    const ready = [...remaining].filter(t => (indeg.get(t) ?? 0) === 0).sort(byPriority)
    let pick: string
    if (ready.length > 0) {
      pick = ready[0]
    } else {
      // 环：挑「被引用最少」的打破（并记录，便于排障）
      const stuck = [...remaining].sort(
        (a, b) => (indeg.get(a) ?? 0) - (indeg.get(b) ?? 0) || byPriority(a, b)
      )
      pick = stuck[0]
      cycles.push(pick)
    }

    order.push(pick)
    remaining.delete(pick)
    for (const ref of graph.get(pick) ?? []) {
      if (ref === pick || !remaining.has(ref)) continue
      indeg.set(ref, Math.max(0, (indeg.get(ref) ?? 1) - 1))
    }
  }

  return { order, cycles }
}

// ---------------------------------------------------------------------------
// 预置数据
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 重置
// ---------------------------------------------------------------------------

/**
 * 清空全部用户数据：单事务、按真实外键拓扑序删除、清归档表、重建预置数据。
 * 任一步失败 → 整体回滚并抛出（调用方负责 toast）。
 */
export async function resetAllData(db: IDatabase): Promise<ResetReport> {
  return db.transaction(async () => {
    const deletedByTable: Record<string, number> = {}
    const droppedTables: string[] = []
    const all = await listTables(db)
    const allSet = new Set(all)

    // 1) 归档/迁移残留表：最后 DROP（无外键，不参与拓扑）
    const droppable = all.filter(isDroppableTable).sort()

    // 2) 待清空的表 = 全部 − 保留表 − 将 DROP 的表
    const keep = new Set<string>(SPECIAL_TABLES)
    const toClear = all.filter(t => !keep.has(t) && !isDroppableTable(t))

    // 3) 运行时读取真实外键图 → 子表先删的顺序
    const graph = await readDependencyGraph(db, all)
    const { order, cycles } = computeDeleteOrder(toClear, graph)

    for (const t of order) {
      const before = await countRows(db, t)
      await db.execute(`DELETE FROM ${quoteIdent(t)}`)
      const after = await countRows(db, t)
      deletedByTable[t] = before - after
    }

    // 4) 用户自建科目：parent_id 是自引用 FK，必须按 level 倒序（先删子再删父）
    if (allSet.has('accounting_subjects')) {
      const before = await countRows(db, 'accounting_subjects')
      for (const level of [3, 2, 1]) {
        await db.execute('DELETE FROM accounting_subjects WHERE is_system = 0 AND level = ?', [level])
      }
      await db.execute('DELETE FROM accounting_subjects WHERE is_system = 0')
      deletedByTable.accounting_subjects = before - (await countRows(db, 'accounting_subjects'))
    }

    // 5) app_settings：保留 db_version（否则下次启动会重跑迁移/版本判断）
    if (allSet.has('app_settings')) {
      const before = await countRows(db, 'app_settings')
      await db.execute("DELETE FROM app_settings WHERE key <> 'db_version'")
      deletedByTable.app_settings = before - (await countRows(db, 'app_settings'))
    }

    // 6) 归档表 / 迁移残留表：整表 DROP（内容是历史脏行，属于「全部数据」）
    for (const t of droppable) {
      if (!(await tableExists(db, t))) continue
      const before = await countRows(db, t)
      await db.execute(`DROP TABLE IF EXISTS ${quoteIdent(t)}`)
      droppedTables.push(t)
      deletedByTable[t] = before
    }

    // 7) 重建预置数据
    const subjectCount = await ensurePresetSubjects(db)
    await seedIndicators(db)

    const kept = await db.query<{ key: string }>('SELECT key FROM app_settings ORDER BY key')
    return {
      deletedByTable,
      droppedTables,
      deleteOrder: order,
      cycles,
      subjectCount,
      keptKeys: kept.map(r => String(r.key)),
    }
  })
}
