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
 *   v3 → v4：transactions.source + 修复历史「单腿期初凭证」+ 系统凭证打标
 *   v4 → v5：depreciation_configs / amortization_schedules 加 voided_periods
 *   v5 → v6：edit_history 加 before_json/after_json + transaction_id 可空（ON DELETE SET NULL）
 *   v1 → v4：上面各步依次执行（同一条链，天然幂等、可重入）
 *
 * DB-01 的根因：旧实现在「建表 + seed」之后才读版本号，而且版本块里没有任何升级语句，
 * 于是 `ALTER TABLE ... ADD COLUMN` 对老库永不生效。现在顺序反过来：先读版本 → 按版本走迁移。
 */
export const DB_VERSION = 6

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
    // v5：重建时直接用**最新**形状（含 voided_periods），
    // 这样「v1 升级上来的库」与「新建库」逐字相同（WA-migration 的等价性断言），
    // 后面 v4→v5 的 ALTER 见到列已存在就跳过（幂等）。
    amortizationSchedulesDdl('amortization_schedules__v2_new', true),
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

// ============================================================
// v3 → v4：transactions.source + 历史单腿期初凭证修复
// ============================================================

const OPENING_NOTE = '%期初%'

function round2(n: number): number {
  const v = Math.round((n || 0) * 100) / 100
  return v === 0 ? 0 : v
}

/** v4：transactions 增加 `source`（默认 'manual'），老数据语义不变 */
async function addSourceColumn(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'transactions'))) return
  const cols = await tableColumns(db, 'transactions')
  if (cols.includes('source')) return
  try {
    await db.execute("ALTER TABLE transactions ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
  } catch (e) {
    if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e
  }
}

/**
 * R3-F1 修复：老版本 `SetupService` 把期初建账写成「每个账户一条单腿凭证 + 一条期初净资产单腿凭证」，
 * 4/4 凭证借贷不等；用户删/改其中任意一条，账本就永久不平（审查 R3 实测全库差 5000）。
 *
 * 修复策略（按 `tx_date` 分组，整组合并成**一张平衡凭证**）：
 *   1. 收集该日期下所有 `note LIKE '%期初%'` 且 `source='manual'` 的凭证的所有腿；
 *   2. 若整组残差 ≠ 0，把残差补到 30100（残差进权益，会计上唯一合理的去处）；
 *   3. 用 `tx_type='opening'`、`source='opening'` 重建一张汇总凭证（保留每条腿的科目/账户/方向/金额）；
 *   4. 旧的 `edit_history` / `transaction_tags` 改挂到新凭证（不丢审计），再删旧凭证。
 * 幂等：重建后的凭证是 `source='opening'`，不会再被本函数选中；组内本来就逐笔平衡的直接跳过。
 */
async function repairLegacyOpeningVouchers(db: IDatabase): Promise<number> {
  if (!(await tableExists(db, 'transactions'))) return 0
  if (!(await tableExists(db, 'journal_entries'))) return 0

  const equityRow = await db.queryOne<Row>(
    'SELECT id FROM accounting_subjects WHERE code = ?', ['30100']
  )
  const equityId = Number(firstValue(equityRow) ?? 0)

  const groups = await db.query<Row>(
    `SELECT tx_date AS d
       FROM transactions
      WHERE source = 'manual' AND note LIKE ?
      GROUP BY tx_date ORDER BY tx_date`,
    [OPENING_NOTE]
  )

  let repairedGroups = 0

  for (const g of groups) {
    const date = String(firstValue(g) ?? '')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue

    const txs = await db.query<Row>(
      `SELECT id, amount FROM transactions
        WHERE source = 'manual' AND note LIKE ? AND tx_date = ?
        ORDER BY id`,
      [OPENING_NOTE, date]
    )
    if (txs.length === 0) continue
    const ids = txs.map(t => Number(firstValue(t) ?? 0)).filter(id => id > 0)
    if (ids.length === 0) continue

    const inList = ids.map(() => '?').join(',')

    // 整组是否已经逐笔平衡？全平就不动（新代码/账户页路径写的就是平衡凭证）
    const perTx = await db.query<Row>(
      `SELECT transaction_id AS id,
              COALESCE(SUM(CASE WHEN direction='debit' THEN amount ELSE 0 END),0) AS dr,
              COALESCE(SUM(CASE WHEN direction='credit' THEN amount ELSE 0 END),0) AS cr
         FROM journal_entries
        WHERE transaction_id IN (${inList})
        GROUP BY transaction_id`,
      ids
    )
    const residualById = new Map<number, number>()
    for (const r of perTx) {
      residualById.set(
        Number(firstValue(r) ?? 0),
        round2(Number((r as any).dr ?? 0) - Number((r as any).cr ?? 0))
      )
    }
    const anyUnbalanced = ids.some(id => Math.abs(residualById.get(id) ?? 0) >= 0.005)
    if (!anyUnbalanced) continue

    // 收集所有腿
    const legs = await db.query<Row>(
      `SELECT je.subject_id AS subject, je.account_id AS account,
              je.l3_subject_id AS l3, je.direction AS dir, je.amount AS amt
         FROM journal_entries je
        WHERE je.transaction_id IN (${inList})
        ORDER BY je.id`,
      ids
    )
    if (legs.length === 0) continue

    let totalDr = 0
    let totalCr = 0
    const rebuilt: Array<{ subject: number; account: number | null; l3: number | null; dir: string; amt: number }> = []
    for (const l of legs) {
      const amt = round2(Number((l as any).amt ?? 0))
      if (!(amt > 0)) continue
      const dir = String((l as any).dir) === 'credit' ? 'credit' : 'debit'
      const subject = Number((l as any).subject ?? 0)
      if (!(subject > 0)) continue
      if (dir === 'debit') totalDr = round2(totalDr + amt)
      else totalCr = round2(totalCr + amt)
      rebuilt.push({
        subject,
        account: (l as any).account == null ? null : Number((l as any).account),
        l3: (l as any).l3 == null ? null : Number((l as any).l3),
        dir,
        amt,
      })
    }

    // 组残差 → 301（唯一的合理去处）
    const residual = round2(totalDr - totalCr)
    if (Math.abs(residual) >= 0.005 && equityId > 0) {
      if (residual > 0) {
        rebuilt.push({ subject: equityId, account: null, l3: null, dir: 'credit', amt: residual })
        totalCr = round2(totalCr + residual)
      } else {
        rebuilt.push({ subject: equityId, account: null, l3: null, dir: 'debit', amt: -residual })
        totalDr = round2(totalDr - residual)
      }
    }

    // 重建一张汇总凭证
    const amount = round2(Math.max(totalDr, totalCr))
    const newTxId = await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note, source)
       VALUES ('opening', ?, ?, ?, '期初余额（迁移合并）', 'opening')`,
      [date, amount, equityId > 0 ? equityId : rebuilt[0].subject]
    )
    for (const l of rebuilt) {
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [newTxId, l.account, l.subject, l.l3, l.dir, l.amt, date]
      )
    }

    // 审计与标签改挂到新凭证，再删旧凭证（顺序：子表 → 主表，FK 一直开着）
    for (const table of ['edit_history', 'transaction_tags']) {
      if (!(await tableExists(db, table))) continue
      await db.execute(
        `UPDATE ${table} SET transaction_id = ? WHERE transaction_id IN (${inList})`,
        [newTxId, ...ids]
      )
    }
    await db.execute(`DELETE FROM journal_entries WHERE transaction_id IN (${inList})`, ids)
    if (await tableExists(db, 'split_transactions')) {
      await db.execute(`DELETE FROM split_transactions WHERE transaction_id IN (${inList})`, ids)
    }
    await db.execute(`DELETE FROM transactions WHERE id IN (${inList})`, ids)

    await db.insert(
      `INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (?, ?, ?)`,
      [
        newTxId,
        'opening_balance_repaired',
        JSON.stringify({
          openingBalance: {
            old: `${ids.length} 张单腿凭证（已合并）`,
            new: `1 张平衡凭证：借 ${totalDr} / 贷 ${totalCr}，残差 ${residual} 记入 30100`,
          },
        }),
      ]
    )
    repairedGroups++
  }

  return repairedGroups
}

/** 给历史系统凭证打上 `source`，让仓储层能拦住"当普通交易改/删" */
async function tagSystemVouchers(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'transactions'))) return
  const cols = await tableColumns(db, 'transactions')
  if (!cols.includes('source')) return

  await db.execute(
    "UPDATE transactions SET source = 'opening' WHERE source = 'manual' AND note LIKE ?",
    [OPENING_NOTE]
  )
  await db.execute(
    "UPDATE transactions SET source = 'year_end_close' WHERE source = 'manual' AND note = '年末结账'"
  )
}

/** v3 → v4 的全部改动。可重复执行。 */
async function migrateV3ToV4(db: IDatabase): Promise<void> {
  await addSourceColumn(db)
  await repairLegacyOpeningVouchers(db)
  await tagSystemVouchers(db)
}

// ============================================================
// v4 → v5：depreciation_configs / amortization_schedules 增加 voided_periods
// ============================================================

/**
 * 给一张表补 `voided_periods`。幂等：
 *   ① 表不存在 → 跳过（老库没这张表时由 SCHEMA_BASE_SQL 事后补齐，补出来就是 v5 结构）；
 *   ② 列已存在 → 跳过；
 *   ③ 并发/手工补过导致 duplicate column → 视为成功。
 *
 * 不回填：默认 `''`（= 没有作废期间），语义与"从未作废"完全一致。
 */
async function addVoidedPeriodsColumn(db: IDatabase, table: string): Promise<void> {
  if (!(await tableExists(db, table))) return
  const cols = await tableColumns(db, table)
  if (cols.includes('voided_periods')) return
  try {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN voided_periods TEXT NOT NULL DEFAULT ''`)
  } catch (e) {
    if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e
  }
}

/** v4 → v5 的全部改动。可重复执行。 */
async function migrateV4ToV5(db: IDatabase): Promise<void> {
  await addVoidedPeriodsColumn(db, 'depreciation_configs')
  await addVoidedPeriodsColumn(db, 'amortization_schedules')
}

// ============================================================
// v5 → v6：edit_history 分录级审计（重建表）
// ============================================================

/**
 * 为什么要**重建**表而不是「加两列」：
 *
 * 审计表必须 append-only（`sql-guard.cjs` 会拒绝 `UPDATE`/`DELETE edit_history`，
 * 仓储层也不提供删改入口）。而 v5 的 `edit_history.transaction_id` 是
 * `NOT NULL` + 普通外键（RESTRICT，实测删父行直接 `FOREIGN KEY constraint failed`）——
 * 也就是说"彻底删除交易"必然要先 `DELETE FROM edit_history`，与 append-only 直接冲突。
 *
 * 三条路里选最稳的一条：
 *   a) 转存到 `edit_history_archive` 再删 —— 仍然要 `DELETE edit_history`，被 guard 拦；
 *   b) 墓碑写进独立 `audit_tombstones` 表 —— 老历史还得删，同样被拦，且多一张表、两处查询；
 *   c) **重建 edit_history：transaction_id 改成可空 + `ON DELETE SET NULL`** ——
 *      删交易时审计行自动留下来（外键置空），全程不需要任何 DELETE，append-only 自洽。
 *
 * 选 (c)：`edit_history` 是**叶子表**（没有任何表引用它），重建风险最小；
 * 旧行原样搬过去（`before_json`/`after_json` 保持 NULL，不造假数据），索引
 * `idx_eh_tx` 由 `SCHEMA_V2_SQL` 在迁移末尾重建。整段在 runMigrations 的同一个事务里。
 */
async function rebuildEditHistoryV6(db: IDatabase): Promise<void> {
  if (!(await tableExists(db, 'edit_history'))) return
  const cols = await tableColumns(db, 'edit_history')
  const sql = (await tableSql(db, 'edit_history')) ?? ''
  const hasBefore = cols.includes('before_json') && cols.includes('after_json')
  const nullable = /transaction_id\s+INTEGER\s*,/i.test(sql) && !/transaction_id\s+INTEGER\s+NOT\s+NULL/i.test(sql)
  const setNull = /ON\s+DELETE\s+SET\s+NULL/i.test(sql)
  if (hasBefore && nullable && setNull) return // 已是 v6 结构

  const tmp = 'edit_history__v2_new' // 沿用 guard 认识的临时表名后缀
  const beforeExpr = cols.includes('before_json') ? 'before_json' : 'NULL'
  const afterExpr = cols.includes('after_json') ? 'after_json' : 'NULL'

  await db.execute(`DROP TABLE IF EXISTS ${tmp}`)
  await db.execute(`CREATE TABLE IF NOT EXISTS ${tmp} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER,
  change_reason TEXT NOT NULL,
  changes TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL
);`)
  await db.execute(
    `INSERT INTO ${tmp} (id, transaction_id, change_reason, changes, before_json, after_json, created_at)
     SELECT id, transaction_id, change_reason, changes, ${beforeExpr}, ${afterExpr}, created_at
       FROM edit_history`
  )
  await db.execute('DROP TABLE edit_history')
  await db.execute(`ALTER TABLE ${tmp} RENAME TO edit_history`)
}

/** v5 → v6 的全部改动。可重复执行。 */
async function migrateV5ToV6(db: IDatabase): Promise<void> {
  await rebuildEditHistoryV6(db)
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
      if (current < 4) await migrateV3ToV4(db)
      if (current < 5) await migrateV4ToV5(db)
      if (current < 6) await migrateV5ToV6(db)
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

