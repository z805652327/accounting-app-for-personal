// Schema v5 —— 单一事实源（契约见 docs/BUGS.md §1）
//
// 版本历史
//   v1：首版。transactions 无 deleted_at；recurring_rules.frequency 只允许 3 值；
//       amortization_schedules.l3_subject_id 的 FK 指向 accounting_subjects(id)（错表）。
//   v2：DB-01..DB-05 修复后的结构（deleted_at / 频率 5 值 / amort FK→accounts / 6 索引）。
//   v3：investment_lots 增加 transaction_id（批次归属交易，可空、无外键）+ idx_lots_tx。
//   v4：transactions 增加 source（凭证来源，默认 'manual'）——系统凭证禁止被当普通交易编辑/删除。
//   v5：depreciation_configs / amortization_schedules 增加 voided_periods（已作废期间，JSON 数组串）
//       ——「作废某期」需要记住"该期永久跳过"，否则重建排期时又会把它生成出来。
//
// 文件结构
//   SCHEMA_BASE_SQL         —— 表结构（v5 现行版）+ v1 索引。新库一次建成；老库升级时用来补齐缺失的表。
//   SCHEMA_V2_SQL           —— v2 增量：6 个新索引（DB-05）。全部 IF NOT EXISTS。
//   SCHEMA_V3_SQL           —— v3 增量：idx_lots_tx（investment_lots 按 transaction_id 反查）。
//   SCHEMA_SQL              —— base + v2 + v3，兼容既有导入点（__tests__/setup.ts、H5 测试）。永远是完整 v5。
//   SCHEMA_V4_SNAPSHOT_SQL  —— 冻结的 v4 快照（仅迁移测试，验证 v4 → v5）。
//   SCHEMA_V3_SNAPSHOT_SQL  —— 冻结的 v3 快照（仅迁移测试，验证 v3 → v4）。
//   SCHEMA_V1_SQL           —— 冻结的 v1 快照（仅迁移测试）。
//   SCHEMA_V2_SNAPSHOT_SQL  —— 冻结的 v2 快照（仅迁移测试，验证 v2 → v3）。
//
// 列类型保持 REAL（金额）与无 CHECK（account_type / tx_type），理由见 DB-08：
// 改列类型需要重建全部历史表，风险远大于收益；白名单校验由仓储层承担
// （`src/config/index.ts` / `account-repo.ts` 已有常量，WP-B 作用域）。

/** 定期规则支持的频率。DB-02：UI 早就提供 5 档，schema 的 CHECK 只允许 3 档 → 保存失败。 */
export const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'] as const
export type Frequency = (typeof FREQUENCIES)[number]

const FREQUENCY_CHECK = FREQUENCIES.map(f => `'${f}'`).join(',')

// ============================================================
// 表结构常量 —— v1 / v2 未改动的表只写一份，避免两份 DDL 漂移
// ============================================================

const T_APP_SETTINGS = `CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`

const T_ACCOUNTING_SUBJECTS = `CREATE TABLE IF NOT EXISTS accounting_subjects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code VARCHAR(8) NOT NULL UNIQUE,
  name TEXT NOT NULL,
  level TINYINT NOT NULL CHECK(level IN (1,2,3)),
  parent_id INTEGER,
  subject_type VARCHAR(10) NOT NULL CHECK(subject_type IN ('asset','liability','equity','income','expense')),
  expense_type VARCHAR(8) CHECK(expense_type IN ('fixed','variable')),
  cash_flow_category VARCHAR(10) CHECK(cash_flow_category IN ('operating','investing','financing')),
  is_system INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (parent_id) REFERENCES accounting_subjects(id)
);`

const T_ACCOUNTS = `CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  subject_code VARCHAR(8) NOT NULL UNIQUE,
  account_type VARCHAR(20) NOT NULL,
  subject_id INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  bank_name TEXT,
  card_last_four TEXT,
  credit_limit REAL,
  maturity_date TEXT,
  notes TEXT,
  contract_no TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id)
);`

/** v1 版 transactions：缺 deleted_at（DB-01） */
const T_TRANSACTIONS_V1 = `CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_type VARCHAR(20) NOT NULL,
  tx_date TEXT NOT NULL,
  amount REAL NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  account_id INTEGER,
  to_account_id INTEGER,
  to_subject_id INTEGER,
  note TEXT,
  is_reconciled INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id),
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (to_account_id) REFERENCES accounts(id)
);`

/** v2 版 transactions：新增 deleted_at（软删除时间，YYYY-MM-DD，NULL = 未删除）；**冻结，仅用于 v1/v2 快照** */
const T_TRANSACTIONS_V2 = `CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_type VARCHAR(20) NOT NULL,
  tx_date TEXT NOT NULL,
  amount REAL NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  account_id INTEGER,
  to_account_id INTEGER,
  to_subject_id INTEGER,
  note TEXT,
  is_reconciled INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id),
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (to_account_id) REFERENCES accounts(id)
);`

/**
 * v4 版 transactions：新增 `source`（凭证来源）。
 *
 * 为什么需要：期初建账 / 年末结账这类**系统凭证**不能当普通交易编辑或删除 ——
 * 期初凭证一旦被删掉一条腿，账本就永久借贷不平（审查 R3 的 F1 实测 −5000）。
 * `source` 让仓储层能拦住这类操作，同时保留"从哪来的"这个信息给 UI 和排障用。
 *
 * 取值约定（`TX_SOURCES`）：
 *   manual                  用户手工记的账（默认值）
 *   opening                 期初建账（SetupService）
 *   year_end_close          年末结账
 *   depreciation            折旧计提
 *   amortization            摊销
 *   recurring               定期记账生成
 *   transfer_between_accounts 账户间划转（账户合并/删除时的余额转移）
 */
const T_TRANSACTIONS_V4 = `CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_type VARCHAR(20) NOT NULL,
  tx_date TEXT NOT NULL,
  amount REAL NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  account_id INTEGER,
  to_account_id INTEGER,
  to_subject_id INTEGER,
  note TEXT,
  is_reconciled INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id),
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (to_account_id) REFERENCES accounts(id)
);`

/** 凭证来源常量（与 v4 的 `transactions.source` 对应） */
export const TX_SOURCES = [
  'manual',
  'opening',
  'year_end_close',
  'depreciation',
  'amortization',
  'recurring',
  'transfer_between_accounts',
] as const
export type TxSource = (typeof TX_SOURCES)[number]

/** 系统凭证（不允许被当普通交易编辑/删除） */
export const SYSTEM_TX_SOURCES: readonly TxSource[] = [
  'opening',
  'year_end_close',
  'depreciation',
  'amortization',
  'recurring',
  'transfer_between_accounts',
]

const T_JOURNAL_ENTRIES = `CREATE TABLE IF NOT EXISTS journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  account_id INTEGER,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  direction TEXT NOT NULL CHECK(direction IN ('debit','credit')),
  amount REAL NOT NULL,
  entry_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id)
);`

const T_DEPRECIATION_CONFIGS = `CREATE TABLE IF NOT EXISTS depreciation_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL UNIQUE,
  asset_name TEXT NOT NULL,
  original_value REAL NOT NULL,
  residual_value REAL NOT NULL,
  useful_months INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'straight_line',
  depreciation_subject_id INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (depreciation_subject_id) REFERENCES accounting_subjects(id)
);`

/**
 * depreciation_configs（v5）
 *
 * v5 新增 `voided_periods`：已作废的期间列表（JSON 数组，元素 `'YYYY-MM'`，默认空串）。
 * 「作废某期」= 冲回该期费用 + 该期永久跳过；没有这一列就没法记住"跳过"，重建
 * `buildSchedule` 时会把作废过的期次又生成出来。
 *
 * 用 TEXT 存 JSON 数组而不是新建关联表：作废是低频操作、列表很短，
 * 一张 side table 会让迁移与级联删除都变复杂，收益不成正比。
 */
const T_DEPRECIATION_CONFIGS_V5 = `CREATE TABLE IF NOT EXISTS depreciation_configs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL UNIQUE,
  asset_name TEXT NOT NULL,
  original_value REAL NOT NULL,
  residual_value REAL NOT NULL,
  useful_months INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'straight_line',
  depreciation_subject_id INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  voided_periods TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (depreciation_subject_id) REFERENCES accounting_subjects(id)
);`

const T_INVESTMENT_VALUATIONS = `CREATE TABLE IF NOT EXISTS investment_valuations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  l3_subject_id INTEGER NOT NULL,
  valuation_date TEXT NOT NULL,
  cost_amount REAL NOT NULL,
  market_value REAL NOT NULL,
  unrealized_pnl REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (l3_subject_id) REFERENCES accounts(id)
);`

const T_INVESTMENT_LOTS_V2 = `CREATE TABLE IF NOT EXISTS investment_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  l3_subject_id INTEGER NOT NULL,
  buy_date TEXT NOT NULL,
  quantity REAL NOT NULL,
  unit_cost REAL NOT NULL,
  remaining_qty REAL NOT NULL,
  remaining_cost REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (l3_subject_id) REFERENCES accounts(id)
);`

/**
 * investment_lots（v3）
 *
 * v3 新增 `transaction_id`：把这笔批次绑定到产生它的交易上。
 * 没有它，编辑「同一投资账户、同一天的两笔买入」时，`journal-entry-builder` 只能靠
 * `(l3_subject_id, buy_date)` + `ORDER BY id DESC LIMIT 1` 去猜该删哪个批次 —— 猜错就把
 * 成本合计算错（实测 3500 → 2500），之后所有卖出的成本/损益全歪。
 *
 * 设计约束：
 * - **可空**：v3 之前的历史批次无法可靠推断归属，迁移不回填（见 migrations.ts）。
 * - **不加外键**：历史行是 NULL；而且删除交易时由应用层（WP-C 的 clearSideEffects）显式清理
 *   更可控 —— 用 `ON DELETE SET NULL` 会静默把批次变成孤儿行，比显式清理更难排查。
 */
export function investmentLotsDdl(table = 'investment_lots'): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  l3_subject_id INTEGER NOT NULL,
  transaction_id INTEGER,
  buy_date TEXT NOT NULL,
  quantity REAL NOT NULL,
  unit_cost REAL NOT NULL,
  remaining_qty REAL NOT NULL,
  remaining_cost REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (l3_subject_id) REFERENCES accounts(id)
);`
}

const T_BUDGET_OVERALL = `CREATE TABLE IF NOT EXISTS budget_overall (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monthly_cap REAL NOT NULL,
  active_month TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1
);`

const T_BUDGET_THRESHOLDS = `CREATE TABLE IF NOT EXISTS budget_thresholds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id)
);`

const T_USER_INDICATORS = `CREATE TABLE IF NOT EXISTS user_indicators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  formula TEXT NOT NULL,
  decimal_places INTEGER NOT NULL DEFAULT 2,
  is_active INTEGER NOT NULL DEFAULT 1
);`

const T_SAVED_REPORTS = `CREATE TABLE IF NOT EXISTS saved_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  filters TEXT NOT NULL DEFAULT '{}',
  sort_field TEXT NOT NULL DEFAULT 'tx_date DESC',
  display_fields TEXT NOT NULL DEFAULT '[]',
  is_pinned INTEGER NOT NULL DEFAULT 0
);`

/** 冻结的 v5 版 edit_history（v1..v5 快照共用）：transaction_id NOT NULL、无 before/after */
const T_EDIT_HISTORY = `CREATE TABLE IF NOT EXISTS edit_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  change_reason TEXT NOT NULL,
  changes TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id)
);`

/**
 * v6 版 edit_history：分录级审计（REVIEW/R7）。
 *
 * 三处改动，都是为了「出事了能举证」：
 * 1. `before_json` / `after_json` —— 变更前后的**分录摘要串**（`code:方向:金额|…`，见
 *    `TransactionRepository.buildEntrySnapshot`）。老数据保持 NULL，不造假。
 * 2. `transaction_id` 改成**可空** —— 彻底删除交易时审计行必须留下来（append-only），
 *    靠 `ON DELETE SET NULL` 自动把外键置空，而不是把审计行一起删掉。
 * 3. 仍然保留 `changes` 字段：老的字段级 diff（`{amount:{old,new}}`）不破坏现有消费者。
 *
 * 注：重建这一步是必须的 —— 若保留 `transaction_id NOT NULL` + 无 `ON DELETE`，
 * 删交易前就必须 `DELETE FROM edit_history`，与"只追加"直接冲突（见 migrations.ts 注释）。
 */
const T_EDIT_HISTORY_V6 = `CREATE TABLE IF NOT EXISTS edit_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER,
  change_reason TEXT NOT NULL,
  changes TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL
);`

const T_PENDING_ITEMS = `CREATE TABLE IF NOT EXISTS pending_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_type TEXT NOT NULL CHECK(item_type IN ('depreciation','amortization','recurring')),
  reference_id INTEGER NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  due_date TEXT NOT NULL,
  is_done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);`

const T_TAGS = `CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT DEFAULT '#007AFF'
);`

const T_SPLIT_TRANSACTIONS = `CREATE TABLE IF NOT EXISTS split_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  amount REAL NOT NULL,
  note TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id)
);`

const T_TRANSACTION_TAGS = `CREATE TABLE IF NOT EXISTS transaction_tags (
  transaction_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  PRIMARY KEY (transaction_id, tag_id),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  FOREIGN KEY (tag_id) REFERENCES tags(id)
);`

// ============================================================
// 两张需要重建的表 —— DDL 由函数生成，迁移用同名函数造 *_new 临时表
// ============================================================

/**
 * amortization_schedules（DB-03）
 * v1：`l3_subject_id` 的 FK 指向 accounting_subjects(id) —— 与 investment_lots 的语义不一致，
 *     写账户 id 会被外键拦下（或被误判为科目 id）。
 * v2：FK 改指 accounts(id)；`transaction_id` 仍是 NOT NULL + FK(transactions.id)；
 *     `start_date` 语义统一为 YYYY-MM-DD（TEXT，无格式约束）。
 *     l3_subject_id 放宽为可空（JE-06：预付款计划允许没有归集账户，但不能炸外键）。
 */
export function amortizationSchedulesDdl(table = 'amortization_schedules', withVoided = false): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  total_amount REAL NOT NULL,
  periods INTEGER NOT NULL,
  amount_per_period REAL NOT NULL,
  remaining_periods INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,${withVoided ? `
  voided_periods TEXT NOT NULL DEFAULT '',` : ''}
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  FOREIGN KEY (l3_subject_id) REFERENCES accounts(id)
);`
}

/** v1 版 amortization_schedules（冻结）：l3_subject_id 指向 accounting_subjects，且 NOT NULL */
const T_AMORTIZATION_SCHEDULES_V1 = `CREATE TABLE IF NOT EXISTS amortization_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL,
  l3_subject_id INTEGER NOT NULL,
  total_amount REAL NOT NULL,
  periods INTEGER NOT NULL,
  amount_per_period REAL NOT NULL,
  remaining_periods INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id),
  FOREIGN KEY (l3_subject_id) REFERENCES accounting_subjects(id)
);`

/**
 * recurring_rules（DB-02）
 * v1：frequency CHECK 只有 monthly/quarterly/yearly，UI 的"每天/每周"保存必失败。
 * v2：CHECK 放开到 FREQUENCIES 的 5 个值。
 */
export function recurringRulesDdl(table = 'recurring_rules'): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  amount REAL NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  account_id INTEGER,
  to_account_id INTEGER,
  note TEXT,
  frequency TEXT NOT NULL CHECK(frequency IN (${FREQUENCY_CHECK})),
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_generated TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id),
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);`
}

/** v1 版 recurring_rules（冻结）：频率 3 值 */
const T_RECURRING_RULES_V1 = `CREATE TABLE IF NOT EXISTS recurring_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  tx_type TEXT NOT NULL,
  amount REAL NOT NULL,
  subject_id INTEGER NOT NULL,
  l3_subject_id INTEGER,
  account_id INTEGER,
  to_account_id INTEGER,
  note TEXT,
  frequency TEXT NOT NULL CHECK(frequency IN ('monthly','quarterly','yearly')),
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_generated TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (subject_id) REFERENCES accounting_subjects(id),
  FOREIGN KEY (account_id) REFERENCES accounts(id)
);`

// ============================================================
// 索引
// ============================================================

const INDEXES_V1 = `CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(tx_date);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_tx_subject ON transactions(subject_id);
CREATE INDEX IF NOT EXISTS idx_je_transaction ON journal_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_je_subject ON journal_entries(subject_id);
CREATE INDEX IF NOT EXISTS idx_je_date ON journal_entries(entry_date);`

/** DB-05：§1 要求的 6 个新索引。全部 IF NOT EXISTS，新库/老库都跑一遍。 */
export const SCHEMA_V2_SQL = `CREATE INDEX IF NOT EXISTS idx_je_account ON journal_entries(account_id);
CREATE INDEX IF NOT EXISTS idx_tx_archived ON transactions(archived);
CREATE INDEX IF NOT EXISTS idx_split_tx ON split_transactions(transaction_id);
CREATE INDEX IF NOT EXISTS idx_eh_tx ON edit_history(transaction_id);
CREATE INDEX IF NOT EXISTS idx_acc_subject ON accounts(subject_id);
CREATE INDEX IF NOT EXISTS idx_tx_deleted ON transactions(is_deleted, deleted_at);`

/** v3 增量：批次按交易反查（编辑/回滚单笔买入时用它精确定位，不再靠 (l3, buy_date) 猜） */
export const SCHEMA_V3_SQL = `CREATE INDEX IF NOT EXISTS idx_lots_tx ON investment_lots(transaction_id);`

// ============================================================
// 组合
// ============================================================

function ddl(...parts: string[]): string {
  return parts.filter(Boolean).join('\n\n') + '\n'
}

/** 某个版本的完整表清单（v2/v3 差 investment_lots；v4 再加 transactions.source；v5 再加 voided_periods） */
function tableList(version: 2 | 3 | 4 | 5 | 6): string[] {
  return [
    T_APP_SETTINGS,
    T_ACCOUNTING_SUBJECTS,
    T_ACCOUNTS,
    version >= 4 ? T_TRANSACTIONS_V4 : T_TRANSACTIONS_V2,
    T_JOURNAL_ENTRIES,
    amortizationSchedulesDdl('amortization_schedules', version >= 5),
    version >= 5 ? T_DEPRECIATION_CONFIGS_V5 : T_DEPRECIATION_CONFIGS,
    T_INVESTMENT_VALUATIONS,
    version >= 3 ? investmentLotsDdl() : T_INVESTMENT_LOTS_V2,
    T_BUDGET_OVERALL,
    T_BUDGET_THRESHOLDS,
    T_USER_INDICATORS,
    T_SAVED_REPORTS,
    version >= 6 ? T_EDIT_HISTORY_V6 : T_EDIT_HISTORY,
    T_PENDING_ITEMS,
    T_TAGS,
    recurringRulesDdl(),
    T_SPLIT_TRANSACTIONS,
    T_TRANSACTION_TAGS,
  ]
}

/** 所有表，v1 结构（冻结；仅供迁移测试造老库） */
const SHARED_TABLES_V1 = [
  T_APP_SETTINGS,
  T_ACCOUNTING_SUBJECTS,
  T_ACCOUNTS,
  T_TRANSACTIONS_V1,
  T_JOURNAL_ENTRIES,
  T_AMORTIZATION_SCHEDULES_V1,
  T_DEPRECIATION_CONFIGS,
  T_INVESTMENT_VALUATIONS,
  T_INVESTMENT_LOTS_V2, // v1/v2 的 investment_lots 同构：都没有 transaction_id
  T_BUDGET_OVERALL,
  T_BUDGET_THRESHOLDS,
  T_USER_INDICATORS,
  T_SAVED_REPORTS,
  T_EDIT_HISTORY,
  T_PENDING_ITEMS,
  T_TAGS,
  T_RECURRING_RULES_V1,
  T_SPLIT_TRANSACTIONS,
  T_TRANSACTION_TAGS,
]

/**
 * v5 基线结构（表 + v1 索引），全部 IF NOT EXISTS。
 * 新库：一次建成完整 v5。
 * 老库升级：只补齐缺失的表，既有表原样不动（结构改动由 migrations.ts 的 ALTER / 重建负责）。
 */
export const SCHEMA_BASE_SQL = ddl(...tableList(6), INDEXES_V1)

/** 完整 v5 结构 —— 兼容既有导入点：__tests__/setup.ts、stores.test.ts、vue-components.test.ts */
export const SCHEMA_SQL = ddl(SCHEMA_BASE_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL)

/**
 * 冻结的 v1 快照。**运行时永远不执行**，只用于：
 *   - WA-migration.test.ts 造一个真实的 v1 老库来验证升级
 *   - 需要核对「老版本到底长什么样」时
 */
export const SCHEMA_V1_SQL = ddl(...SHARED_TABLES_V1, INDEXES_V1)

/**
 * 冻结的 v2 快照（同样只在测试里用）：用来验证 `v2 → v3/v4` 这条升级路径。
 * 与 v3 的差别是 `investment_lots` 没有 `transaction_id`；与 v4 的差别是还多一个 `transactions.source`。
 */
export const SCHEMA_V2_SNAPSHOT_SQL = ddl(
  ...tableList(2),
  INDEXES_V1,
  SCHEMA_V2_SQL
)

/** 冻结的 v3 快照：验证 `v3 → v4`（只差 `transactions.source`） */
export const SCHEMA_V3_SNAPSHOT_SQL = ddl(
  ...tableList(3),
  INDEXES_V1,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL
)

/**
 * 冻结的 v4 快照：验证 `v4 → v5`（只差 `voided_periods` 两列）。
 * 用真实 v4 结构造库、跑迁移、再跑一次，是 schema 改动唯一可信的幂等证明。
 */
export const SCHEMA_V4_SNAPSHOT_SQL = ddl(
  ...tableList(4),
  INDEXES_V1,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL
)

/**
 * 冻结的 v5 快照：验证 `v5 → v6`（edit_history 重建：加 before/after、transaction_id 可空 + SET NULL）。
 * v5 的其余结构（含上一轮刚加的 `voided_periods`）原样保留，不许动。
 */
export const SCHEMA_V5_SNAPSHOT_SQL = ddl(
  ...tableList(5),
  INDEXES_V1,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL
)

/** §1 要求的 6 个索引名，测试与排障用 */
export const V2_INDEX_NAMES = [
  'idx_je_account',
  'idx_tx_archived',
  'idx_split_tx',
  'idx_eh_tx',
  'idx_acc_subject',
  'idx_tx_deleted',
] as const

/** v3 索引名 */
export const V3_INDEX_NAMES = ['idx_lots_tx'] as const
