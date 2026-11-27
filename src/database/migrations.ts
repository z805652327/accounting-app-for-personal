import type { IDatabase } from './index'
import {
  SCHEMA_BASE_SQL,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL,
  amortizationSchedulesDdl,
  recurringRulesDdl,
} from './schema'
import { seedDatabase } from './seed'

/**
 * 当前 schema 版本。迁移链：
 *   v1 → v2：deleted_at + 频率 5 值 + amort FK→accounts + 6 索引（DB-01/02/03/05）
 *   v2 → v3：investment_lots.transaction_id + idx_lots_tx
 *   v1 → v3：上面两步依次执行（同一条链，天然幂等）
 *
 * DB-01 的根因：旧实现在「建表 + seed」之后才读版本号，而且版本块里没有任何升级语句，
 * 于是 `ALTER TABLE ... ADD COLUMN` 对老库永不生效。现在顺序反过来：先读版本 → 按版本走迁移。
 */
export const DB_VERSION = 3

const VERSION_KEY = 'db_version'

type Row = Record<string, unknown>

/** 行对象的第一个值 —— 兼容 IDatabase 的 camelCase 映射与原始列名两种返回形态 */
function firstValue(row: Row | null | undefined): unknown {
  if (!row) return undefined
  const values = Object.values(row)
  return values.length ? values[0] : undefined
}

async function tableExists(db: IDatabase, name: string): Promise<boolean> {
  const row = await db.queryOne<Row>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
    [name]
  )
  return row != null
}

async function tableSql(db: IDatabase, name: string): Promise<string | null> {
  const row = await db.queryOne<Row>(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name = ?",
    [name]
  )
  const sql = firstValue(row)
  return typeof sql === 'string' ? sql : null
}

async function tableColumns(db: IDatabase, name: string): Promise<string[]> {
  try {
    const rows = await db.query<Row>(`PRAGMA table_info(${name})`)
    return rows.map(r => String(r.name ?? Object.values(r)[1] ?? '')).filter(Boolean)
  } catch {
    return []
  }
}

async function readUserVersion(db: IDatabase): Promise<number> {
  try {
    const row = await db.queryOne<Row>('PRAGMA user_version')
    const v = Number(firstValue(row))
    return Number.isFinite(v) && v > 0 ? v : 0
  } catch {
    return 0
  }
}

/**
 * 当前库版本。
 *   1) `app_settings.db_version`（应用从 v1 起就有，最权威）
 *   2) 回落到 `PRAGMA user_version`（不依赖表结构、随事务原子生效）
 *   3) 都没有：有 transactions 表 → v1 老库；一张业务表都没有 → 全新库（0）
 */
export async function detectVersion(db: IDatabase): Promise<number> {
  try {
    const row = await db.queryOne<Row>(
      'SELECT value FROM app_settings WHERE key = ?',
      [VERSION_KEY]
    )
    const v = Number(firstValue(row))
    if (row != null && Number.isFinite(v) && v > 0) return Math.trunc(v)
  } catch {
    // app_settings 还不存在（全新库）：继续往下探
  }

  const userVersion = await readUserVersion(db)
  if (userVersion > 0) return userVersion

  return (await tableExists(db, 'transactions')) ? 1 : 0
}

async function writeVersion(db: IDatabase, version: number): Promise<void> {
  await db.execute(
    'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)',
    [VERSION_KEY, String(version)]
  )
  try {
    await db.execute(`PRAGMA user_version = ${Math.trunc(version)}`)
  } catch {
    // 少数平台桥接不支持 PRAGMA 写；app_settings 已经记下了，不致命
  }
}

// ============================================================
// v1 → v2 结构升级（DB-01 / DB-02 / DB-03）
// ============================================================

/** DB-01：transactions 新增软删除时间列 + 历史软删除行回填 */
async function addDeletedAtColumn(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'transactions'))) return
  const cols = await tableColumns(db, 'transactions')
  if (!cols.includes('deleted_at')) {
    try {
      await db.execute('ALTER TABLE transactions ADD COLUMN deleted_at TEXT')
    } catch (e) {
      // 列已存在（并发迁移 / 探针手工补过）—— 视为成功
      if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e
    }
  }

  // 回填：v1 的软删除只写了 is_deleted = 1，没有时间戳。
  // 不补的话仓储层（RP-01）得一直用 COALESCE(deleted_at, tx_date) 兜底；
  // 补完之后 deleted_at 就是唯一口径。幂等：只碰 NULL 行。
  await db.execute(
    'UPDATE transactions SET deleted_at = tx_date WHERE is_deleted = 1 AND deleted_at IS NULL'
  )
}

/**
 * 归档孤儿行：把「外键目标不存在」的历史脏行搬到 `<table>_orphans`（结构与旧表一致，
 * `CREATE TABLE AS SELECT` 不带约束），返回归档条数。
 *
 * 为什么需要：v2 重建表时新表的外键是**立即检查**的，而 v1 时期的脏行
 * （如 JE-06 留下的 `amortization_schedules.transaction_id = 0`）在新表里是非法的。
 * 直接删 = 丢用户数据；所以归档而不是删除（用户/排障仍能查到原始记录）。
 *
 * 为什么不能靠 `PRAGMA foreign_keys=OFF`：H5 端的 `execute()` 会排队一次防抖 flush，
 * 而 `flush()` 在 `export()`（sql.js 会 close+reopen 连接，PRAGMA 归零）之后会重设
 * `PRAGMA foreign_keys=ON` —— 即 OFF 在下一次 await 时就被覆盖回 ON。
 * 所以迁移不能依赖 PRAGMA 状态，必须在复制阶段就把数据整理成外键合法的形态。
 */
async function archiveOrphans(
  db: IDatabase,
  table: string,
  whereSql: string,
  reason: string
): Promise<number> {
  const countRow = await db.queryOne<Record<string, unknown>>(
    `SELECT COUNT(*) AS c FROM ${table} AS s WHERE ${whereSql}`
  )
  const orphanCount = Number(firstValue(countRow) ?? 0)
  if (!orphanCount) return 0

  const archive = `${table}_orphans`
  await db.execute(`CREATE TABLE IF NOT EXISTS ${archive} AS SELECT * FROM ${table} WHERE 0`)
  await db.execute(`INSERT INTO ${archive} SELECT * FROM ${table} AS s WHERE ${whereSql}`)
  console.warn(
    `[FinBook] 迁移：${orphanCount} 条 ${table} 记录${reason}，已归档到 ${archive}（未删除）`
  )
  return orphanCount
}

/**
 * 通用的「重建表」流程（SQLite 不能改 CHECK / 外键，只能整表重建）：
 *   建新表 → INSERT INTO new SELECT（只搬外键合法的行）→ DROP 旧表 → RENAME
 * 全程在 runMigrations 的同一个事务里执行；`selectSql` 由调用方给出，负责
 * 把悬空的可空外键归一成 NULL。
 */
async function rebuildTable(
  db: IDatabase,
  table: string,
  createSql: string,
  columns: string[],
  selectSql: string
): Promise<void> {
  const tmp = `${table}__v2_new`
  const colList = columns.join(', ')
  await db.execute(`DROP TABLE IF EXISTS ${tmp}`) // 清掉上次崩溃残留的临时表
  await db.execute(createSql)
  await db.execute(`INSERT INTO ${tmp} (${colList}) ${selectSql}`)
  await db.execute(`DROP TABLE ${table}`)
  await db.execute(`ALTER TABLE ${tmp} RENAME TO ${table}`)
}

/** DB-02：recurring_rules.frequency 的 CHECK 从 3 值放开到 5 值（必须重建表） */
async function rebuildRecurringRules(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'recurring_rules'))) return
  const sql = await tableSql(db, 'recurring_rules')
  if (!sql) return
  // 幂等判据：旧 DDL 里只有 'monthly'/'quarterly'/'yearly'，没有 'daily'/'weekly'
  if (/'daily'/i.test(sql) && /'weekly'/i.test(sql)) return

  // subject_id 是 NOT NULL + FK(accounting_subjects)：目标缺失的行只能归档
  await archiveOrphans(
    db,
    'recurring_rules',
    'NOT EXISTS (SELECT 1 FROM accounting_subjects p WHERE p.id = s.subject_id)',
    '的 subject_id 指向不存在的科目'
  )

  await rebuildTable(
    db,
    'recurring_rules',
    recurringRulesDdl('recurring_rules__v2_new'),
    [
      'id', 'name', 'tx_type', 'amount', 'subject_id', 'l3_subject_id',
      'account_id', 'to_account_id', 'note', 'frequency', 'start_date', 'end_date',
      'is_active', 'last_generated', 'created_at',
    ],
    `SELECT s.id, s.name, s.tx_type, s.amount, s.subject_id, s.l3_subject_id,
            CASE WHEN EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.account_id)
                 THEN s.account_id ELSE NULL END,
            s.to_account_id, s.note, s.frequency, s.start_date, s.end_date,
            s.is_active, s.last_generated, s.created_at
       FROM recurring_rules AS s
      WHERE EXISTS (SELECT 1 FROM accounting_subjects p WHERE p.id = s.subject_id)`
  )
}

/**
 * DB-03：amortization_schedules 的 l3_subject_id 外键从 accounting_subjects(id)
 * 改到 accounts(id)，与 investment_lots 对齐（必须重建表）。
 */
async function rebuildAmortizationSchedules(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'amortization_schedules'))) return
  const sql = await tableSql(db, 'amortization_schedules')
  if (!sql) return
  // 幂等判据：旧 DDL 里 l3_subject_id 指向 accounting_subjects
  if (!/FOREIGN\s+KEY\s*\(\s*l3_subject_id\s*\)\s*REFERENCES\s+accounting_subjects/i.test(sql)) {
    return
  }

  // transaction_id 是 NOT NULL + FK(transactions)：孤儿计划（v1 的 transaction_id = 0）归档
  await archiveOrphans(
    db,
    'amortization_schedules',
    'NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id = s.transaction_id)',
    '的 transaction_id 指向不存在的交易'
  )

  await rebuildTable(
    db,
    'amortization_schedules',
    amortizationSchedulesDdl('amortization_schedules__v2_new'),
    [
      'id', 'transaction_id', 'l3_subject_id', 'total_amount', 'periods',
      'amount_per_period', 'remaining_periods', 'start_date', 'is_active', 'created_at',
    ],
    // l3_subject_id 在 v2 可空：指向不存在账户的旧值归一成 NULL，而不是让 FK 拦下整行
    `SELECT s.id, s.transaction_id,
            CASE WHEN EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.l3_subject_id)
                 THEN s.l3_subject_id ELSE NULL END,
            s.total_amount, s.periods, s.amount_per_period, s.remaining_periods,
            s.start_date, s.is_active, s.created_at
       FROM amortization_schedules AS s
      WHERE EXISTS (SELECT 1 FROM transactions t WHERE t.id = s.transaction_id)`
  )
}

/**
 * v2 → v3：investment_lots 增加 `transaction_id`（批次归属交易）。
 *
 * 为什么需要：没有这一列，编辑「同一投资账户、同一天的两笔买入」时
 * `journal-entry-builder` 只能靠 `(l3_subject_id, buy_date) + ORDER BY id DESC LIMIT 1`
 * 猜该删哪个批次（审查 A 实测：编辑第一笔后成本合计 3500 → 2500，后续卖出成本/损益全错）。
 *
 * **刻意不回填历史行**：老批次没有可靠信息能反推是哪笔交易产生的（同一天同账户可能有多笔），
 * 任何猜测都会把成本算错。所以历史行保持 `transaction_id = NULL`，让应用层走兜底启发式；
 * 新建/编辑的批次由 WP-C 在 `persistSideEffects` 里写入真实 txId。
 *
 * 也不加外键：历史行是 NULL，且删除交易时应由应用层（`clearSideEffects`）显式清理，
 * `ON DELETE SET NULL` 会静默把批次变成孤儿、比显式清理更难排查。
 */
async function addLotTransactionId(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'investment_lots'))) return
  const cols = await tableColumns(db, 'investment_lots')
  if (!cols.includes('transaction_id')) {
    try {
      await db.execute('ALTER TABLE investment_lots ADD COLUMN transaction_id INTEGER')
    } catch (e) {
      // 列已存在（并发迁移 / 手工补过）—— 视为成功
      if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e
    }
  }
  // 不回填：见上面的说明（历史批次无法推断归属）
}

/** v2 → v3 的全部结构改动。可重复执行。 */
async function migrateV2ToV3(db: IDatabase): Promise<void> {
  await addLotTransactionId(db)
}

/** v1 → v2 的全部结构改动。可重复执行。 */
async function migrateV1ToV2(db: IDatabase): Promise<void> {
  await addDeletedAtColumn(db)
  await rebuildRecurringRules(db)
  await rebuildAmortizationSchedules(db)
}

// ============================================================
// 入口
// ============================================================

/**
 * 打开库后调用一次。语义：
 *   - 全新库（无版本标记）：一次建成 v3 结构 + seed，写版本号
 *   - v1 老库：v1→v2→v3 连走两步（ALTER + 重建两张表 + 补索引 + 补缺失的表），数据不丢，seed 幂等
 *   - v2 老库：只走 v2→v3（investment_lots.transaction_id + idx_lots_tx）
 *   - 已是 v3：什么都不做（DB-07：不再每次启动无条件重跑 SCHEMA_SQL / seed）
 *
 * 整个升级过程包在一个事务里：DDL 在 SQLite 里是事务性的，中途失败 / 断电 / 强杀都会
 * 整段回滚，版本号也只跟随 COMMIT 生效，下次启动重新走（每步都幂等）。
 *
 * 注意这里**不碰 `PRAGMA foreign_keys`**：H5 端的 execute() 会排队一次防抖 flush，
 * flush 在 `export()`（sql.js close+reopen，PRAGMA 归零）后重设 ON，所以 OFF 在下一次
 * await 时就会被覆盖回去；而事务内设置 PRAGMA 又是无效的。与其依赖一个不成立的前提，
 * 不如让重建过程本身对外键安全：orphan → 归档到 `<table>_orphans`，可空外键悬空 → NULL。
 * 这样迁移在「FK 开着」和「FK 关着」两种情况下结果完全一致（四端行为统一）。
 */
export async function runMigrations(db: IDatabase): Promise<void> {
  const current = await detectVersion(db)
  if (current >= DB_VERSION) return

  const upgrading = current > 0

  await db.transaction(async () => {
    if (upgrading) {
      // 迁移链：v1 库会连续走两步，v2 库只走第二步；每一步自身都幂等
      if (current < 2) await migrateV1ToV2(db)
      if (current < 3) await migrateV2ToV3(db)
    }
    // 新库：一次建成 v3 表结构；老库：补齐历史版本里可能缺失的表（IF NOT EXISTS，不动既有表）
    await db.execute(SCHEMA_BASE_SQL)
    // DB-05：6 个 v2 索引，IF NOT EXISTS
    await db.execute(SCHEMA_V2_SQL)
    // v3：idx_lots_tx
    await db.execute(SCHEMA_V3_SQL)
    // DB-07：INSERT OR IGNORE，只补缺、不覆盖用户对预设科目/指标的改动
    await seedDatabase(db)
    await writeVersion(db, DB_VERSION)
  })
}

/** 结果自检：版本与 6 个索引是否都到位（供排障与测试使用） */
export async function schemaStatus(db: IDatabase): Promise<{
  version: number
  indexes: string[]
}> {
  const version = await detectVersion(db)
  let indexes: string[] = []
  try {
    const rows = await db.query<Row>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'"
    )
    indexes = rows.map(r => String(firstValue(r)))
  } catch {
    indexes = []
  }
  return { version, indexes }
}
