/**
 * WP-F2 — 备份导入流水线（UI-07 / UI-08）
 *
 * 原 `import.vue` 的问题：逐条直写、无版本校验、无字段白名单、无外键预校验，
 * 且「没有 journalEntries 就只写交易不写分录」→ 造出列表有、报表没有的幽灵账。
 *
 * 这里改成三段式：
 *   1. `preflightImport()`：全量预校验（版本、必填、外键、借贷平衡、分录存在性）；
 *   2. `importBackup()`：全部通过后，在 `db.transaction()` 内一次性写入；
 *   3. 任一条不通过 → 整体不写库，返回逐条原因（`issues`）。
 *
 * 另外提供 `chooseFileWithTimeout()`：原 `uni.chooseFile` 在用户取消选择时
 * `onchange` 不触发、Promise 永不 resolve → loading 永久卡死（UI-08）。
 * 本模块不改 `uni-shim.ts`，用超时 + fail 回调双兜底。
 */
import type { IDatabase } from '@/database'
import type { AccountType } from '@/types'
import { isAssetAccountType } from '@/repositories/account-repo'

/** 当前导出格式版本。缺失视为旧版（v1，无版本字段）。 */
export const IMPORT_FORMAT = 'finbook-backup'
export const IMPORT_VERSION = 2
export const SUPPORTED_VERSIONS = [1, 2]

// ---------------------------------------------------------------------------
// account_type 规范化（P1：`"Cash"` 曾被当成非现金 → 余额方向反了）
// ---------------------------------------------------------------------------

/** 规范化后的合法账户类型（与 `@/types` 的 AccountType 对齐） */
export const CANONICAL_ACCOUNT_TYPES: readonly AccountType[] = [
  'cash', 'checking', 'fixed_deposit', 'money_market', 'receivable',
  'investment', 'fixed_asset', 'prepaid', 'deposit',
  'credit_card', 'payable', 'loan',
]

/**
 * 别名表：**唯一**的类型名归一入口。
 * 键统一为「trim + lowercase」；中文别名直接列中文。
 * 未知值不猜（由 `normalizeAccountType` 返回失败，调用方记 issue）。
 */
export const ACCOUNT_TYPE_ALIASES: Readonly<Record<string, AccountType>> = {
  // 现金 / 银行类（资产）
  cash: 'cash', '现金': 'cash', '现金账户': 'cash', '钱包': 'cash',
  '银行': 'cash', '银行存款': 'cash', '储蓄': 'cash', '储蓄卡': 'cash',
  '借记卡': 'cash', '活期': 'cash',
  checking: 'checking', checkout: 'checking', '活期账户': 'checking', '支票': 'checking',
  fixed_deposit: 'fixed_deposit', fixeddeposit: 'fixed_deposit', '定期': 'fixed_deposit',
  '定期存款': 'fixed_deposit',
  money_market: 'money_market', moneymarket: 'money_market', '货币基金': 'money_market',
  '余额宝': 'money_market',
  // 应收 / 投资 / 固定资产 / 预付 / 押金（资产）
  receivable: 'receivable', '应收': 'receivable', '应收款': 'receivable',
  investment: 'investment', '投资': 'investment', '投资账户': 'investment',
  '股票': 'investment', '基金': 'investment', '证券': 'investment',
  fixed_asset: 'fixed_asset', fixedasset: 'fixed_asset', '固定资产': 'fixed_asset',
  prepaid: 'prepaid', '预付': 'prepaid', '待摊': 'prepaid', '预付费用': 'prepaid',
  deposit: 'deposit', '押金': 'deposit', '保证金': 'deposit',
  // 负债
  credit_card: 'credit_card', creditcard: 'credit_card', credit: 'credit_card',
  '信用卡': 'credit_card', '贷记卡': 'credit_card',
  payable: 'payable', '应付': 'payable', '应付款': 'payable',
  loan: 'loan', '借款': 'loan', '贷款': 'loan', '负债': 'loan',
}

export type NormalizedAccountType =
  | { ok: true; value: AccountType }
  | { ok: false; raw: string }

/** 把备份里的 `account_type` 归一到 `AccountType`；未知值明确失败（不猜）。 */
export function normalizeAccountType(raw: unknown): NormalizedAccountType {
  const text = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!text) return { ok: false, raw: '' }
  const key = text.toLowerCase()
  const mapped = ACCOUNT_TYPE_ALIASES[key]
  if (mapped) return { ok: true, value: mapped }
  // 允许 `credit-card` / `fixed deposit` 这类分隔符差异
  const compact = key.replace(/[\s_\-]+/g, '')
  const mappedCompact = ACCOUNT_TYPE_ALIASES[compact]
  if (mappedCompact) return { ok: true, value: mappedCompact }
  return { ok: false, raw: text }
}

export interface BalanceSignCheck {
  state: 'skip' | 'ok' | 'warn' | 'error'
  balance?: number
  message?: string
}/**
 * 余额方向与账户类型的一致性检查。
 *
 * 本 App 的口径（`AccountRepository.getBalance`）：资产类返回 `dr - cr`，负债类返回 `cr - dr`，
 * 正常业务下两者都是**非负**。因此：
 *   - 负债类出现负数 → 说明备份用的符号口径相反（或类型被写错），**记 error**；
 *   - 资产类出现负数 → 允许（透支/垫付），只记 warning；
 *   - 没有 `balance` 字段（本 App 导出的备份就没有）→ skip。
 */
export function checkAccountBalanceSign(accountType: AccountType, rawBalance: unknown): BalanceSignCheck {
  if (rawBalance === undefined || rawBalance === null || rawBalance === '') return { state: 'skip' }
  const balance = toNum(rawBalance)
  if (!Number.isFinite(balance)) {
    return { state: 'error', message: `balance「${String(rawBalance)}」不是有效数字` }
  }
  const asset = isAssetAccountType(accountType)
  if (!asset && balance < 0) {
    return {
      state: 'error',
      balance,
      message: `负债类账户（${accountType}）的 balance=${balance} 为负数，方向与类型不一致（疑似把 account_type 写反）`,
    }
  }
  if (asset && balance < 0) {
    return {
      state: 'warn',
      balance,
      message: `资产类账户（${accountType}）的 balance=${balance} 为负数，按「透支/垫付」导入`,
    }
  }
  return { state: 'ok', balance }
}

/** 允许写入 `transactions` 的字段（白名单，其余字段一律丢弃）。 */
export const TX_FIELDS = [
  'txType', 'txDate', 'amount', 'subjectId', 'l3SubjectId',
  'accountId', 'toAccountId', 'toSubjectId', 'note',
] as const

/** 允许写入 `journal_entries` 的字段（白名单）。 */
export const JE_FIELDS = ['accountId', 'subjectId', 'l3SubjectId', 'direction', 'amount', 'entryDate'] as const

export const TX_TYPES = [
  'income', 'expense', 'transfer', 'salary',
  'investment_buy', 'investment_sell', 'valuation_adjust',
  'loan_receive', 'loan_repay', 'prepaid_amortize',
  'asset_purchase', 'asset_dispose', 'credit_card_spend', 'credit_card_repay',
] as const

// ---------------------------------------------------------------------------
// is_active 白名单（P1：`is_active=2` 被 `Number(x) ? 1 : 0` 压成 1 → 已处置资产复活）
// ---------------------------------------------------------------------------

/**
 * `depreciation_configs.is_active` 的合法取值（wp-c-entries 的终止来源编码）：
 *   0 = 用户显式停用 / 提前终止（永不复活）
 *   1 = 正常计提
 *   2 = 由「资产处置」带出的终止（处置被删/恢复时由 DepreciationService 派生重算）
 * **必须原样写回**，任何归一都会把「因处置终止」变成「活跃」。
 */
export const DEPRECIATION_ACTIVE_VALUES = [0, 1, 2] as const
export type DepreciationActive = (typeof DEPRECIATION_ACTIVE_VALUES)[number]

/** 0/1 布尔标志（科目/账户的 `is_active`）：只认数字 0 或 1，其它一律报错不猜。 */
export function normalizeBooleanFlag(
  raw: unknown,
  field: string,
  fallback = 1
): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: fallback }
  if (typeof raw === 'number' && (raw === 0 || raw === 1)) return { ok: true, value: raw }
  // 字符串 '0'/'1' 是常见的手工编辑结果，接受但等价于数字（仍不猜其它值）
  if (raw === '0') return { ok: true, value: 0 }
  if (raw === '1') return { ok: true, value: 1 }
  return { ok: false, message: `${field}「${String(raw)}」非法（只接受 0 或 1）` }
}

/** 折旧配置的 `is_active`：只认 0/1/2，原样返回。 */
export function normalizeDepreciationActive(
  raw: unknown
): { ok: true; value: DepreciationActive } | { ok: false; message: string } {
  const fallback: DepreciationActive = 1
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: fallback }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (Number.isInteger(n) && (DEPRECIATION_ACTIVE_VALUES as readonly number[]).includes(n)) {
    return { ok: true, value: n as DepreciationActive }
  }
  return {
    ok: false,
    message:
      `is_active「${String(raw)}」非法（只接受 ${DEPRECIATION_ACTIVE_VALUES.join(' / ')}：` +
      '0=显式停用, 1=正常计提, 2=因资产处置终止）',
  }
}

export interface ImportIssue {
  /** 交易在文件里的下标（0-based）；文件级问题为 -1 */
  row: number
  message: string
}

export interface ImportCounts {
  /** 实际写入的交易条数 */
  added: number
  /**
   * **库内已存在**而抵掉的条数（多重集语义：只抵「库内条数」那么多）。
   * 注意：这里不是「重复数据」——同一天同金额同备注的多笔交易是合法独立交易，
   * 超出库内已有条数的部分照常写入。
   */
  skipped: number
  /** 因校验失败被拒绝的条数（>0 时整批不写入） */
  failed: number
}

/** 关系段的写入/跳过计数（每段独立，便于报告逐段展示）。 */
export interface SectionCounts {
  created: number
  skipped: number
}

/** 四个关系段 + 标签的计数（换设备恢复时必须能看见「补了多少、跳了多少」）。 */
export interface RelationCounts {
  amortizationSchedules: SectionCounts
  splitTransactions: SectionCounts
  tags: SectionCounts
  transactionTags: SectionCounts
  investmentLots: SectionCounts
  // —— 第七轮补齐：配置类数据 ——
  userIndicators: SectionCounts
  savedReports: SectionCounts
  budgets: SectionCounts
  budgetThresholds: SectionCounts
  pendingItems: SectionCounts
  recurringRules: SectionCounts
}

export function emptyRelationCounts(): RelationCounts {
  const zero = (): SectionCounts => ({ created: 0, skipped: 0 })
  return {
    amortizationSchedules: zero(),
    splitTransactions: zero(),
    tags: zero(),
    transactionTags: zero(),
    investmentLots: zero(),
    userIndicators: zero(),
    savedReports: zero(),
    budgets: zero(),
    budgetThresholds: zero(),
    pendingItems: zero(),
    recurringRules: zero(),
  }
}

export interface ImportResult {
  ok: boolean
  version: number | null
  issues: ImportIssue[]
  counts: ImportCounts
  /** 被「库内已存在」抵掉的交易明细（用于报告展示） */
  duplicates: { txDate: string; amount: number; note: string }[]
  warnings: string[]
  /** 实际写入的交易 id（仅在 ok 时非空） */
  insertedIds: number[]
  /** 跨设备恢复时新建的科目条数（P1-B） */
  createdSubjects: number
  /** 跨设备恢复时新建的账户条数（P1-B） */
  createdAccounts: number
  /** 导入的折旧配置条数（is_active 原样保留，含 2=因处置终止） */
  createdDepreciationConfigs: number
  /** 摊销计划 / 分拆 / 标签 / 交易标签 / 投资批次 的补写与跳过计数 */
  relations: RelationCounts
}

export interface ImportOptions {
  /**
   * 允许导入「没有分录」的交易。默认 false —— 这正是幽灵账的入口，
   * 必须由调用方显式开启，并在报告里标 warnings。
   */
  allowMissingEntries?: boolean
}

// ---- helpers ----

function isValidDateStr(v: unknown): boolean {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const [y, m, d] = v.split('-').map(Number)
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/**
 * 金额收口到「分」。**非有限数 / 溢出/ 超出安全整数一律返回 NaN**，
 * 由调用方按「非法金额」拒绝——绝不能像 `Math.round(n*100)/100` 那样把
 * 1e308 变成 Infinity 再静默写入（REVIEW-E P1）。
 */
const round2 = (n: number): number => {
  if (!Number.isFinite(n)) return NaN
  const cents = Math.round(n * 100)
  if (!Number.isSafeInteger(cents)) return NaN
  return cents / 100
}

/**
 * 会计上界：单笔 1 万亿元。
 * 理由：`round2` 需要 `n*100` 落在安全整数内（1e12*100 = 1e14 < 2^53≈9e15），
 * 且任何个人账本都不会有单笔万亿的金额；超过它就是「数据异常」而不是业务场景。
 */
export const MAX_AMOUNT = 1e12

/** 单笔金额校验：有限、> 0、≤ MAX_AMOUNT、能安全收口到分。 */
export function checkAmount(raw: unknown): { ok: boolean; value: number; message?: string } {
  const n = toNum(raw)
  if (!Number.isFinite(n)) return { ok: false, value: NaN, message: '必须是有效数字（不是 NaN/Infinity）' }
  if (n <= 0) return { ok: false, value: NaN, message: '必须大于 0' }
  if (n > MAX_AMOUNT) return { ok: false, value: NaN, message: `超出允许范围（单笔 ≤ ${MAX_AMOUNT.toExponential(0)}）` }
  const cents = Math.round(n * 100)
  if (!Number.isSafeInteger(cents)) return { ok: false, value: NaN, message: '超出可精确表示的范围' }
  return { ok: true, value: cents / 100 }
}

/** 备份可携带的依赖实体上限（REVIEW-E P1：5000 条伪造科目能一次性塞满科目树）。 */
export const MAX_IMPORT_SUBJECTS = 500
export const MAX_IMPORT_ACCOUNTS = 100

/**
 * `transactions.amount` 在语义上就等于「借方合计」的类型（`JournalEntryBuilder.semanticAmount`）。
 * 对这些类型强校验 `amount == Σdebit`：报表走分录、列表走 amount，两者必须一致。
 */
export const AMOUNT_EQUALS_DEBIT_TYPES = new Set([
  'income', 'expense', 'transfer', 'salary', 'investment_buy',
  'loan_receive', 'loan_repay', 'prepaid_amortize', 'asset_purchase',
  'credit_card_spend', 'credit_card_repay',
])

/**
 * 金额语义与借方合计不同、但借方合计必然 ≥ amount 的类型：
 *   - `investment_sell`：amount = 实收；借方含实收 + 储备回冲 + 处置损失
 *   - `asset_dispose`：amount = 处置收入；借方含收入 + 累计折旧 + 损失
 * 对它们只做 `amount ≤ Σdebit` 的单向校验（否则自己的备份都导不回来）。
 */
export const AMOUNT_AT_MOST_DEBIT_TYPES = new Set(['investment_sell', 'asset_dispose'])

/** 同时接受 camelCase（当前导出）与 snake_case（更早的备份）。 */
function pick(obj: any, camel: string, snake: string): any {
  if (obj == null) return undefined
  if (obj[camel] !== undefined) return obj[camel]
  return obj[snake]
}

function toNum(v: any): number {
  if (v === '' || v === null || v === undefined) return NaN
  const n = typeof v === 'number' ? v : Number(String(v).trim())
  return Number.isFinite(n) ? n : NaN
}

function fingerprint(tx: any): string {
  const date = pick(tx, 'txDate', 'tx_date')
  const amount = pick(tx, 'amount', 'amount')
  const note = pick(tx, 'note', 'note') || ''
  const type = pick(tx, 'txType', 'tx_type')
  return `${date}|${amount}|${note}|${type}`
}

export interface Lookups {
  subjectIds: Set<number>
  subjectCodeToId: Map<string, number>
  accountIds: Set<number>
}

export async function loadLookups(db: IDatabase): Promise<Lookups> {
  const subjects = await db.query<{ id: number; code: string; subjectCode?: string }>(
    'SELECT id, code FROM accounting_subjects'
  )
  const subjectIds = new Set<number>()
  const subjectCodeToId = new Map<string, number>()
  for (const s of subjects) {
    subjectIds.add(s.id)
    const code = (s as any).subjectCode ?? s.code
    if (code) subjectCodeToId.set(String(code), s.id)
  }
  const accounts = await db.query<{ id: number }>('SELECT id FROM accounts')
  return { subjectIds, subjectCodeToId, accountIds: new Set(accounts.map(a => a.id)) }
}

// ---- 依赖实体（subjects / accounts）----

export interface DependencySections {
  subjects: any[]
  accounts: any[]
}

/** 读备份的 subjects / accounts 段（兼容 snake_case 字段名）。 */
export function readDependencySections(data: any): DependencySections {
  const list = (v: any) => (Array.isArray(v) ? v.filter(o => o && typeof o === 'object') : [])
  return { subjects: list(data?.subjects), accounts: list(data?.accounts) }
}

export interface SubjectIdMap {
  /** 备份科目 id → 目标库科目 id */
  idMap: Map<number, number>
  /** 科目 code → 目标库科目 id */
  codeMap: Map<string, number>
  created: number
}

export interface AccountIdMap {
  /** 备份账户 id → 目标库账户 id */
  idMap: Map<number, number>
  /** 账户 subject_code → 目标库账户 id */
  codeMap: Map<string, number>
  created: number
}

/**
 * 把备份的 subjects 段补进目标库（按 code 判重），返回 id/code 双向映射。
 * 父级先插（按 level 升序），`parent_id` 通过 code → 新 id 重映射。
 */
export async function ensureBackupSubjects(
  db: IDatabase,
  subjects: any[]
): Promise<SubjectIdMap> {
  const idMap = new Map<number, number>()
  const codeMap = new Map<string, number>()
  let created = 0

  const existing = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  for (const r of existing) {
    codeMap.set(String(r.code), Number(r.id))
    // 占位：目标库自己的科目 id 也直接可解析（备份里引用的可能本来就是目标库 id）。
    // 后面按「备份 id → 目标 id」显式映射时会覆盖同名键。
    idMap.set(Number(r.id), Number(r.id))
  }

  const idToCode = new Map<number, string>()
  for (const s of subjects) {
    const id = toNum(s.id)
    const code = String(s.code ?? '').trim()
    if (Number.isFinite(id) && code) idToCode.set(id, code)
  }

  const sorted = [...subjects].sort((a, b) => toNum(a.level) - toNum(b.level))
  for (const s of sorted) {
    const code = String(s.code ?? '').trim()
    if (!code) continue
    let targetId = codeMap.get(code)
    if (!targetId) {
      const parentBackupId = toNum(pick(s, 'parentId', 'parent_id'))
      const parentCode = Number.isFinite(parentBackupId) ? idToCode.get(parentBackupId) : undefined
      const parentTargetId = parentCode ? (codeMap.get(parentCode) ?? null) : null
      // is_active 只认 0/1，原样写回（preflight 已拦非法值；这里再兜一层，绝不 Number() 归一）
      const activeFlag = normalizeBooleanFlag(pick(s, 'isActive', 'is_active'), '科目 is_active')
      if (!activeFlag.ok) throw new Error(`科目 ${code}：${activeFlag.message}`)
      targetId = await db.insert(
        `INSERT INTO accounting_subjects
           (code, name, level, parent_id, subject_type, expense_type, cash_flow_category, is_system, is_active, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          code,
          String(s.name ?? code),
          toNum(s.level),
          parentTargetId,
          String(pick(s, 'subjectType', 'subject_type') ?? 'asset'),
          pick(s, 'expenseType', 'expense_type') ?? null,
          pick(s, 'cashFlowCategory', 'cash_flow_category') ?? null,
          // REVIEW-E P1：系统科目只能由 seed 产生。备份里写的 is_system 一律忽略并强制 0，
          // 否则恶意备份能塞 is_system=1 的科目，连「恢复出厂设置」都清不掉它。
          0,
          activeFlag.value,
          Number.isFinite(toNum(pick(s, 'sortOrder', 'sort_order'))) ? toNum(pick(s, 'sortOrder', 'sort_order')) : 0,        ]
      )
      codeMap.set(code, targetId)
      created++
    }
    const backupId = toNum(s.id)
    if (Number.isFinite(backupId)) idMap.set(backupId, targetId)
  }

  return { idMap, codeMap, created }
}

/**
 * 把备份的 accounts 段补进目标库（按 `subject_code` 判重——它本身 UNIQUE），
 * `subject_id` 通过上一步的 code/id 映射重写成目标库的科目 id。
 */
export async function ensureBackupAccounts(
  db: IDatabase,
  accounts: any[],
  subjectMap: SubjectIdMap
): Promise<AccountIdMap> {
  const idMap = new Map<number, number>()
  const codeMap = new Map<string, number>()
  let created = 0

  const existing = await db.query<any>('SELECT id, subject_code FROM accounts')
  for (const r of existing) {
    const code = String((r as any).subjectCode ?? (r as any).subject_code ?? '').trim()
    if (code) codeMap.set(code, Number(r.id))
  }

  for (const a of accounts) {
    const code = String(pick(a, 'subjectCode', 'subject_code') ?? '').trim()
    if (!code) continue
    let targetId = codeMap.get(code)
    if (!targetId) {
      const backupSubjectId = toNum(pick(a, 'subjectId', 'subject_id'))
      const targetSubjectId =
        (Number.isFinite(backupSubjectId) ? subjectMap.idMap.get(backupSubjectId) : undefined) ??
        subjectMap.codeMap.get(code)
      if (!targetSubjectId) {
        throw new Error(`账户 ${code} 无法映射到目标库科目（备份 subject_id=${String(backupSubjectId)}）`)
      }
      // is_active 只认 0/1（preflight 已拦非法值；这里兜底，不 Number() 归一）
      const activeFlag = normalizeBooleanFlag(pick(a, 'isActive', 'is_active'), '账户 is_active')
      if (!activeFlag.ok) throw new Error(`账户 ${code}：${activeFlag.message}`)
      // account_type 一律走归一表（`"Cash"`/`"现金"` → `cash`），绝不把原始字符串直接落库：
      // 大小写不同的值会让 `isAssetAccountType()` 判成负债 → 余额方向反转。
      const typeNorm = normalizeAccountType(pick(a, 'accountType', 'account_type'))
      if (!typeNorm.ok) {
        throw new Error(`账户 ${code} 的 account_type「${typeNorm.raw || '(空)'}」无法识别`)
      }
      targetId = await db.insert(
        `INSERT INTO accounts
           (name, subject_code, account_type, subject_id, currency, bank_name, card_last_four,
            credit_limit, maturity_date, notes, contract_no, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(a.name ?? code),
          code,
          typeNorm.value,
          targetSubjectId,
          String(a.currency ?? 'CNY'),
          a.bankName ?? pick(a, 'bankName', 'bank_name') ?? null,
          pick(a, 'cardLastFour', 'card_last_four') ?? null,
          Number.isFinite(toNum(pick(a, 'creditLimit', 'credit_limit'))) ? toNum(pick(a, 'creditLimit', 'credit_limit')) : null,
          pick(a, 'maturityDate', 'maturity_date') ?? null,
          a.notes ?? null,
          pick(a, 'contractNo', 'contract_no') ?? null,
          activeFlag.value,
        ]
      )
      codeMap.set(code, targetId)
      created++
    }
    const backupId = toNum(a.id)
    if (Number.isFinite(backupId)) idMap.set(backupId, targetId)
  }

  return { idMap, codeMap, created }
}

// ---- preflight ----

export interface PlannedTx {
  row: number
  /** 备份里的 transaction id（可能缺失；关系段靠它建映射） */
  backupId: number | null
  tx: Record<string, any>
  entries: Record<string, any>[]
}

export interface PlannedDepConfig {
  row: number
  /** 备份里的 depreciation_configs.id（pending_items 的软引用靠它映射） */
  backupId: number | null
  config: Record<string, any>
}

/** 关系段：摊销计划 */
export interface PlannedAmortization { row: number; backupId: number | null; item: Record<string, any> }
/** 关系段：分拆明细（按 transactionId 分组后校验合计） */
export interface PlannedSplit { row: number; item: Record<string, any> }
/** 关系段：标签定义 */
export interface PlannedTag { row: number; backupId: number | null; tag: { name: string; color: string } }
/** 关系段：交易-标签关联 */
export interface PlannedTxTag { row: number; item: { transactionId: number; tagId: number } }
/** 关系段：投资批次 */
export interface PlannedLot { row: number; item: Record<string, any> }
/** 配置段：自定义指标（无外键） */
export interface PlannedIndicator { row: number; item: Record<string, any> }
/** 配置段：保存的报表（无外键） */
export interface PlannedReport { row: number; item: Record<string, any> }
/** 配置段：总预算（无外键，按 active_month 判重） */
export interface PlannedBudget { row: number; item: Record<string, any> }
/** 配置段：科目预算阈值（FK → accounting_subjects，需映射） */
export interface PlannedThreshold { row: number; item: Record<string, any> }
/** 配置段：待办（reference_id 是软引用，无 FK） */
export interface PlannedPending { row: number; item: Record<string, any> }
/** 配置段：定期规则（FK → accounting_subjects + accounts，需映射） */
export interface PlannedRecurring { row: number; backupId: number | null; item: Record<string, any> }

export interface PreflightResult {
  ok: boolean
  version: number | null
  issues: ImportIssue[]
  skipped: number
  duplicates: { txDate: string; amount: number; note: string }[]
  planned: PlannedTx[]
  /** 待写入的折旧配置（`is_active` 原样保留 0/1/2） */
  plannedDepConfigs: PlannedDepConfig[]
  plannedAmortization: PlannedAmortization[]
  plannedSplits: PlannedSplit[]
  plannedTags: PlannedTag[]
  plannedTxTags: PlannedTxTag[]
  plannedLots: PlannedLot[]
  plannedIndicators: PlannedIndicator[]
  plannedReports: PlannedReport[]
  plannedBudgets: PlannedBudget[]
  plannedThresholds: PlannedThreshold[]
  plannedPending: PlannedPending[]
  plannedRecurring: PlannedRecurring[]
  /** 预校验阶段就判定跳过的行数（按段），写入阶段会并进 relations */
  sectionSkips: Record<keyof RelationCounts, number>
  warnings: string[]
}

export interface PreflightArgs {
  data: any
  lookups: Lookups
  /**
   * 库内**每个指纹出现的条数**（多重集去重必需，不能用 Set）。
   * `Map<fingerprint, count>`；缺省视为 0。
   */
  existingCounts?: Map<string, number>
  allowMissingEntries?: boolean
}

/**
 * 全量预校验，**不写库**。
 * 任何一条有问题都会进入 `issues`，调用方据此拒绝整批导入。
 */
export function preflightImport(args: PreflightArgs): PreflightResult {
  const { data, lookups } = args
  const issues: ImportIssue[] = []
  const warnings: string[] = []
  const planned: PlannedTx[] = []
  const plannedDepConfigs: PlannedDepConfig[] = []
  const plannedAmortization: PlannedAmortization[] = []
  const plannedSplits: PlannedSplit[] = []
  const plannedTags: PlannedTag[] = []
  const plannedTxTags: PlannedTxTag[] = []
  const plannedLots: PlannedLot[] = []
  const plannedIndicators: PlannedIndicator[] = []
  const plannedReports: PlannedReport[] = []
  const plannedBudgets: PlannedBudget[] = []
  const plannedThresholds: PlannedThreshold[] = []
  const plannedPending: PlannedPending[] = []
  const plannedRecurring: PlannedRecurring[] = []
  const sectionSkips: Record<keyof RelationCounts, number> = {
    amortizationSchedules: 0, splitTransactions: 0, tags: 0, transactionTags: 0, investmentLots: 0,
    userIndicators: 0, savedReports: 0, budgets: 0, budgetThresholds: 0, pendingItems: 0, recurringRules: 0,
  }
  const duplicates: { txDate: string; amount: number; note: string }[] = []
  let skipped = 0

  // ---- 文件级：版本 / 结构（P2：version / format 可缺省，缺省按 v1 处理并记 warning）----
  const rawVersion = data?.version ?? data?.formatVersion
  let version: number | null = null
  const hasVersion = rawVersion !== undefined && rawVersion !== null && rawVersion !== ''
  if (hasVersion) {
    const v = toNum(rawVersion)
    if (!Number.isFinite(v) || !SUPPORTED_VERSIONS.includes(v)) {
      issues.push({
        row: -1,
        message: `不支持的备份格式版本「${String(rawVersion)}」（支持 ${SUPPORTED_VERSIONS.join('、')}）`,
      })
    } else {
      version = v
      if (typeof rawVersion === 'string') {
        warnings.push(`备份的 version 是字符串「${rawVersion}」，已按数字 ${v} 处理`)
      }
    }
  } else {
    // v1 老备份没有 version 字段：按 v1 兜底，不拒绝
    warnings.push('备份未声明 version，按 v1（旧格式）处理')
  }

  const rawFormat = data?.format
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') {
    // v1 老备份没有 format 字段：按 FinBook 备份兜底，不拒绝
    warnings.push('备份未声明 format，按 FinBook 备份处理（v1 兼容）')
  } else if (rawFormat !== IMPORT_FORMAT) {
    issues.push({ row: -1, message: `不是 FinBook 备份文件（format=${String(rawFormat)}）` })
  }

  if (!Array.isArray(data?.transactions)) {
    issues.push({ row: -1, message: '文件格式无效：缺少 transactions 数组' })
    return {
      ok: false, version, issues, skipped, duplicates, planned, plannedDepConfigs,
      plannedAmortization, plannedSplits, plannedTags, plannedTxTags, plannedLots,
      plannedIndicators, plannedReports, plannedBudgets, plannedThresholds, plannedPending, plannedRecurring,
      sectionSkips,
      warnings,
    }
  }

  // ---- 分录索引：优先按 transactionId，旧的按数组下标兜底 ----
  const allEntries: any[] = Array.isArray(data.journalEntries)
    ? data.journalEntries
    : Array.isArray(data.journal_entries) ? data.journal_entries : []

  if (!Array.isArray(data.journalEntries) && !Array.isArray(data.journal_entries)) {
    issues.push({
      row: -1,
      message: '备份文件不含 journalEntries（分录），无法导入：只写交易不写分录会造成「列表有、报表没有」的幽灵账',
    })
  }

  // transactionId → 分录列表。老备份里 transactionId 可能写的是「交易在数组里的下标」，
  // 所以查找时先按 tx.id，再按下标兜底（与原实现语义一致）。
  const entriesByTxId = new Map<number, any[]>()
  allEntries.forEach((je) => {
    const tid = toNum(pick(je, 'transactionId', 'transaction_id'))
    if (!Number.isFinite(tid)) return
    const list = entriesByTxId.get(tid) || []
    list.push(je)
    entriesByTxId.set(tid, list)
  })

  // ---- 多重集去重状态（不是集合去重）----
  // 「同一天、同金额、同备注、同类型」的多笔交易是合法独立交易（一天两顿一样的午饭）。
  // 规则：按指纹统计条数，只补「备份次数 − 库内次数」的差额，负数额度为 0。
  const existingCounts = args.existingCounts ?? new Map<string, number>()
  const matchedExisting = new Map<string, number>()
  /** 目标库里缺失的外键（账户/科目），用于最后给一条可操作的总结文案 */
  const missingRefs = new Set<string>()

  // ---- 依赖实体（subjects / accounts）：跨设备恢复的关键（P1-B）----
  // 备份自带 subjects/accounts 段。只要备份里出现过某个 id，就认为它「可以被创建」，
  // 因此可解析；真正的新 id 在事务内插入时分配（见 ensureBackupSubjects/Accounts）。
  const deps = readDependencySections(data)
  const backupSubjectById = new Map<number, any>()
  const backupSubjectCodes = new Set<string>()
  deps.subjects.forEach((s, k) => {
    const id = toNum(s.id)
    const code = String(s.code ?? '').trim()
    const level = toNum(s.level)
    if (!code) {
      issues.push({ row: -1, message: `备份科目第 ${k + 1} 条缺少 code，无法导入` })
      return
    }
    if (backupSubjectCodes.has(code)) {
      issues.push({ row: -1, message: `备份科目 code ${code} 重复，无法导入` })
      return
    }
    if (!Number.isFinite(level) || level < 1 || level > 3) {
      issues.push({ row: -1, message: `备份科目 ${code} 的 level 非法（${String(s.level)}）` })
      return
    }
    backupSubjectCodes.add(code)
    if (Number.isFinite(id)) backupSubjectById.set(id, s)
  })

  const backupAccountById = new Map<number, any>()
  const backupAccountCodes = new Set<string>()
  deps.accounts.forEach((a, k) => {
    const id = toNum(a.id)
    const code = String(pick(a, 'subjectCode', 'subject_code') ?? '').trim()
    const name = String(a.name ?? '').trim()
    if (!code) {
      issues.push({ row: -1, message: `备份账户第 ${k + 1} 条缺少 subject_code，无法导入` })
      return
    }
    if (!name) {
      issues.push({ row: -1, message: `备份账户 ${code} 缺少 name，无法导入` })
      return
    }
    if (backupAccountCodes.has(code)) {
      issues.push({ row: -1, message: `备份账户 subject_code ${code} 重复，无法导入` })
      return
    }
    const sid = toNum(pick(a, 'subjectId', 'subject_id'))
    if (!Number.isFinite(sid) || !(lookups.subjectIds.has(sid) || backupSubjectById.has(sid))) {
      issues.push({
        row: -1,
        message: `备份账户 ${code} 的 subject_id(${String(pick(a, 'subjectId', 'subject_id'))}) 在备份科目段与目标库中都找不到`,
      })
      return
    }

    // ---- account_type 归一（P1：`"Cash"` 曾被当非现金 → 余额方向反）----
    const rawType = pick(a, 'accountType', 'account_type')
    const typeNorm = normalizeAccountType(rawType)
    if (!typeNorm.ok) {
      issues.push({
        row: -1,
        message:
          `备份账户 ${code} 的 account_type「${typeNorm.raw || '(空)'}」无法识别，` +
          `拒绝猜测（支持：${CANONICAL_ACCOUNT_TYPES.join(' / ')}，也接受中文别名如 现金/信用卡/投资）`,
      })
      return
    }

    // ---- 余额方向与类型一致性 ----
    const signCheck = checkAccountBalanceSign(typeNorm.value, pick(a, 'balance', 'balance'))
    if (signCheck.state === 'error') {
      issues.push({ row: -1, message: `备份账户 ${code}：${signCheck.message}` })
      return
    }
    if (signCheck.state === 'warn') {
      warnings.push(`备份账户 ${code}：${signCheck.message}`)
    }

    backupAccountCodes.add(code)
    if (Number.isFinite(id)) backupAccountById.set(id, a)
  })

  /** 科目 id 可解析：目标库已有，或备份科目段里带了（导入时会新建） */
  const subjectResolvable = (id: number) =>
    id > 0 && (lookups.subjectIds.has(id) || backupSubjectById.has(id))
  /** 账户 id 可解析：目标库已有，或备份账户段里带了（导入时会新建） */
  const accountResolvable = (id: number) =>
    id > 0 && (lookups.accountIds.has(id) || backupAccountById.has(id))
  /** 科目编码可解析：目标库已有，或备份科目段里带了 */
  const subjectCodeResolvable = (code: string) =>
    lookups.subjectCodeToId.has(code) || backupSubjectCodes.has(code)

  // ---- 折旧配置段（P1：is_active=2 必须原样写回，不能被归一成「活跃」）----
  const rawDepConfigs: any[] = Array.isArray(data?.depreciationConfigs)
    ? data.depreciationConfigs
    : Array.isArray(data?.depreciation_configs) ? data.depreciation_configs : []
  const seenDepAccounts = new Set<number>()
  rawDepConfigs.forEach((dc, k) => {
    const label = `折旧配置第 ${k + 1} 条`
    if (!dc || typeof dc !== 'object') {
      issues.push({ row: -1, message: `${label}：不是有效对象` })
      return
    }
    const rowIssues: string[] = []

    const accountId = toNum(pick(dc, 'accountId', 'account_id'))
    if (!Number.isFinite(accountId) || accountId <= 0) {
      rowIssues.push('缺少 account_id')
    } else if (!accountResolvable(accountId)) {
      rowIssues.push(`账户 id=${accountId} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${accountId}`)
    } else if (seenDepAccounts.has(accountId)) {
      rowIssues.push(`同一账户 id=${accountId} 出现多条折旧配置（account_id 是 UNIQUE）`)
    }

    const depSubjectId = toNum(pick(dc, 'depreciationSubjectId', 'depreciation_subject_id'))
    if (!Number.isFinite(depSubjectId) || depSubjectId <= 0) {
      rowIssues.push('缺少 depreciation_subject_id')
    } else if (!subjectResolvable(depSubjectId)) {
      rowIssues.push(`累计折旧科目 id=${depSubjectId} 在备份科目段与目标库中都不存在`)
      missingRefs.add(`科目#${depSubjectId}`)
    }

    const original = checkAmount(pick(dc, 'originalValue', 'original_value'))
    const originalValue = original.ok ? original.value : NaN
    if (!original.ok) rowIssues.push(`original_value ${original.message}`)
    const residualRaw = pick(dc, 'residualValue', 'residual_value')
    const residual = residualRaw === undefined || residualRaw === null || residualRaw === ''
      ? 0 : toNum(residualRaw)
    if (!Number.isFinite(residual) || residual < 0) {
      rowIssues.push('residual_value 必须是不小于 0 的数字')
    } else if (Number.isFinite(originalValue) && residual > originalValue) {
      rowIssues.push('residual_value 不能大于 original_value')
    }

    const months = toNum(pick(dc, 'usefulMonths', 'useful_months'))
    if (!Number.isInteger(months) || months <= 0) {
      rowIssues.push('useful_months 必须是大于 0 的整数')
    }

    const method = pick(dc, 'method', 'method') ?? 'straight_line'
    if (method !== 'straight_line') {
      rowIssues.push(`method「${String(method)}」不支持（只支持 straight_line）`)
    }

    const startDate = pick(dc, 'startDate', 'start_date')
    if (!isValidDateStr(startDate)) {
      rowIssues.push('start_date 必须是有效的 YYYY-MM-DD')
    }

    // is_active：白名单 {0,1,2}，原样写回；其它值（负数/字符串/true）拒绝该行
    const activeNorm = normalizeDepreciationActive(pick(dc, 'isActive', 'is_active'))
    const activeValue = activeNorm.ok ? activeNorm.value : 1
    if (!activeNorm.ok) rowIssues.push(activeNorm.message)

    if (rowIssues.length > 0) {
      for (const m of rowIssues) issues.push({ row: -1, message: `${label}：${m}` })
      return
    }

    seenDepAccounts.add(accountId)
    const depBackupId = toNum(dc.id)
    plannedDepConfigs.push({
      row: k,
      backupId: Number.isFinite(depBackupId) ? depBackupId : null,
      config: {
        accountId,
        assetName: String(dc.assetName ?? pick(dc, 'assetName', 'asset_name') ?? '固定资产'),
        originalValue,
        residualValue: Number.isFinite(residual) ? residual : 0,
        usefulMonths: months,
        method: 'straight_line',
        depreciationSubjectId: depSubjectId,
        startDate,
        // 0 = 显式停用，1 = 正常，2 = 因处置终止 —— 一个字节都不许改
        isActive: activeValue,
      },
    })
  })

  // ---- 关系段（换设备恢复必须补齐：摊销计划 / 分拆 / 标签 / 交易标签 / 投资批次）----
  const section = (camel: string, snake: string): any[] => {
    if (Array.isArray(data?.[camel])) return data[camel]
    if (Array.isArray(data?.[snake])) return data[snake]
    return []
  }

  // 1) 摊销计划：transaction_id NOT NULL + FK；l3_subject_id 是 accounts.id（v2 约定，可空）
  section('amortizationSchedules', 'amortization_schedules').forEach((a: any, k: number) => {
    const label = `摊销计划第 ${k + 1} 条`
    if (!a || typeof a !== 'object') {
      issues.push({ row: -1, message: `${label}：不是有效对象` })
      return
    }
    const rowIssues: string[] = []
    const transactionId = toNum(pick(a, 'transactionId', 'transaction_id'))
    if (!Number.isFinite(transactionId) || transactionId <= 0) {
      rowIssues.push('缺少 transaction_id（该列 NOT NULL，不能建计划）')
    }
    const l3 = toNum(pick(a, 'l3SubjectId', 'l3_subject_id'))
    if (Number.isFinite(l3) && l3 > 0 && !accountResolvable(l3)) {
      rowIssues.push(`归集账户 id=${l3} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${l3}`)
    }
    const total = checkAmount(pick(a, 'totalAmount', 'total_amount'))
    if (!total.ok) rowIssues.push(`total_amount ${total.message}`)
    const periods = toNum(pick(a, 'periods', 'periods'))
    if (!Number.isInteger(periods) || periods <= 0) rowIssues.push('periods 必须是大于 0 的整数')
    const per = checkAmount(pick(a, 'amountPerPeriod', 'amount_per_period'))
    if (!per.ok) rowIssues.push(`amount_per_period ${per.message}`)
    if (total.ok && per.ok && Number.isInteger(periods) && periods > 0) {
      const spread = Math.abs(periods * per.value - total.value)
      if (spread > 0.01 * periods) {
        rowIssues.push(
          `periods × amount_per_period (${round2(periods * per.value)}) 与 total_amount (${total.value}) 不一致（容差 0.01/期）`
        )
      }
    }
    const remaining = toNum(pick(a, 'remainingPeriods', 'remaining_periods'))
    if (!Number.isInteger(remaining) || remaining < 0) {
      rowIssues.push('remaining_periods 必须是 >= 0 的整数')
    } else if (Number.isInteger(periods) && remaining > periods) {
      rowIssues.push('remaining_periods 不能大于 periods')
    }
    const startDate = pick(a, 'startDate', 'start_date')
    if (!isValidDateStr(startDate)) rowIssues.push('start_date 必须是有效的 YYYY-MM-DD')
    const active = normalizeBooleanFlag(pick(a, 'isActive', 'is_active'), '摊销计划 is_active', 1)
    if (!active.ok) rowIssues.push(active.message)

    if (rowIssues.length > 0) {
      for (const m of rowIssues) issues.push({ row: -1, message: `${label}：${m}` })
      return
    }
    const amortBackupId = toNum(a.id)
    plannedAmortization.push({
      row: k,
      backupId: Number.isFinite(amortBackupId) ? amortBackupId : null,
      item: {
        transactionId,
        l3SubjectId: Number.isFinite(l3) && l3 > 0 ? l3 : null,
        totalAmount: total.ok ? total.value : 0,
        periods,
        amountPerPeriod: per.ok ? per.value : 0,
        remainingPeriods: remaining,
        startDate,
        isActive: active.ok ? active.value : 1,
      },
    })
  })

  // 2) 分拆明细：行级校验；合计与父交易金额的一致性在写入阶段做（需要父交易金额）
  const seenSplitIds = new Set<number>()
  section('splitTransactions', 'split_transactions').forEach((sp: any, k: number) => {
    const label = `分拆明细第 ${k + 1} 条`
    if (!sp || typeof sp !== 'object') {
      issues.push({ row: -1, message: `${label}：不是有效对象` })
      return
    }
    const rowIssues: string[] = []
    const transactionId = toNum(pick(sp, 'transactionId', 'transaction_id'))
    if (!Number.isFinite(transactionId) || transactionId <= 0) rowIssues.push('缺少 transaction_id')
    let subjectId = toNum(pick(sp, 'subjectId', 'subject_id'))
    const subjectCode = pick(sp, 'subjectCode', 'subject_code')
    if (!Number.isFinite(subjectId) || subjectId <= 0) {
      if (subjectCode && subjectCodeResolvable(String(subjectCode))) {
        // 写入阶段按 code 解析
      } else if (subjectCode) {
        rowIssues.push(`科目编码 ${String(subjectCode)} 在备份科目段与目标库中都不存在`)
      } else {
        rowIssues.push('缺少 subject_id')
      }
    } else if (!subjectResolvable(subjectId)) {
      rowIssues.push(`科目 id=${subjectId} 在备份科目段与目标库中都不存在`)
      missingRefs.add(`科目#${subjectId}`)
    }
    const l3 = toNum(pick(sp, 'l3SubjectId', 'l3_subject_id'))
    if (Number.isFinite(l3) && l3 > 0 && !accountResolvable(l3)) {
      rowIssues.push(`三级账户 id=${l3} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${l3}`)
    }
    const amt = checkAmount(pick(sp, 'amount', 'amount'))
    if (!amt.ok) rowIssues.push(`amount ${amt.message}`)
    const splitId = toNum(pick(sp, 'id', 'id'))
    if (Number.isFinite(splitId)) {
      if (seenSplitIds.has(splitId)) rowIssues.push(`分拆 id=${splitId} 在备份里重复`)
      else seenSplitIds.add(splitId)
    }

    if (rowIssues.length > 0) {
      for (const m of rowIssues) issues.push({ row: -1, message: `${label}：${m}` })
      return
    }
    plannedSplits.push({
      row: k,
      item: {
        transactionId,
        subjectId: Number.isFinite(subjectId) && subjectId > 0 ? subjectId : 0,
        subjectCode: subjectCode ? String(subjectCode) : null,
        l3SubjectId: Number.isFinite(l3) && l3 > 0 ? l3 : null,
        amount: amt.ok ? amt.value : 0,
        note: sp.note ?? null,
        sortOrder: Number.isFinite(toNum(pick(sp, 'sortOrder', 'sort_order')))
          ? toNum(pick(sp, 'sortOrder', 'sort_order')) : k,
      },
    })
  })

  // 3) 标签定义（name UNIQUE，按 name 复用目标库已有 id）
  const seenTagNames = new Set<string>()
  section('tags', 'tags').forEach((t: any, k: number) => {
    const label = `标签第 ${k + 1} 条`
    const name = String(t?.name ?? '').trim()
    if (!name) {
      issues.push({ row: -1, message: `${label}：缺少 name` })
      return
    }
    if (seenTagNames.has(name)) {
      warnings.push(`${label}：同名标签「${name}」在备份里重复，已忽略`)
      return
    }
    seenTagNames.add(name)
    const backupId = toNum(t.id)
    plannedTags.push({
      row: k,
      backupId: Number.isFinite(backupId) ? backupId : null,
      tag: { name, color: String(t.color ?? '#007AFF') },
    })
  })

  // 4) 交易-标签关联（行级可安全跳过）
  section('transactionTags', 'transaction_tags').forEach((tt: any, k: number) => {
    const transactionId = toNum(pick(tt, 'transactionId', 'transaction_id'))
    const tagId = toNum(pick(tt, 'tagId', 'tag_id'))
    if (!Number.isFinite(transactionId) || transactionId <= 0 || !Number.isFinite(tagId) || tagId <= 0) {
      issues.push({ row: -1, message: `交易标签第 ${k + 1} 条：缺少 transaction_id / tag_id` })
      return
    }
    plannedTxTags.push({ row: k, item: { transactionId, tagId } })
  })

  // 5) 投资批次（v3：l3_subject_id NOT NULL → accounts；transaction_id 可空）
  const seenLotKeys = new Set<string>()
  section('investmentLots', 'investment_lots').forEach((lot: any, k: number) => {
    const label = `投资批次第 ${k + 1} 条`
    if (!lot || typeof lot !== 'object') {
      issues.push({ row: -1, message: `${label}：不是有效对象` })
      return
    }
    const rowIssues: string[] = []
    const l3 = toNum(pick(lot, 'l3SubjectId', 'l3_subject_id'))
    if (!Number.isFinite(l3) || l3 <= 0) rowIssues.push('缺少 l3_subject_id')
    else if (!accountResolvable(l3)) {
      rowIssues.push(`投资账户 id=${l3} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${l3}`)
    }
    const buyDate = pick(lot, 'buyDate', 'buy_date')
    if (!isValidDateStr(buyDate)) rowIssues.push('buy_date 必须是有效的 YYYY-MM-DD')
    const quantity = toNum(pick(lot, 'quantity', 'quantity'))
    if (!Number.isFinite(quantity) || quantity < 0) rowIssues.push('quantity 必须是不小于 0 的数字')
    // 备份里叫 unit_cost（v3 列名）；兼容 unitPrice / unit_price
    const unitCost = toNum(
      pick(lot, 'unitCost', 'unit_cost') ?? pick(lot, 'unitPrice', 'unit_price')
    )
    if (!Number.isFinite(unitCost) || unitCost < 0) rowIssues.push('unit_cost 必须是不小于 0 的数字')
    const remainingQty = toNum(pick(lot, 'remainingQty', 'remaining_qty') ?? pick(lot, 'remainingQuantity', 'remaining_quantity'))
    if (!Number.isFinite(remainingQty) || remainingQty < 0) {
      rowIssues.push('remaining_qty 必须是不小于 0 的数字')
    } else if (Number.isFinite(quantity) && remainingQty > quantity) {
      rowIssues.push(`remaining_qty (${remainingQty}) 不能大于 quantity (${quantity})`)
    }
    const remainingCost = toNum(pick(lot, 'remainingCost', 'remaining_cost'))
    if (!Number.isFinite(remainingCost) || remainingCost < 0) {
      rowIssues.push('remaining_cost 必须是不小于 0 的数字')
    }
    const transactionId = toNum(pick(lot, 'transactionId', 'transaction_id'))

    if (rowIssues.length > 0) {
      for (const m of rowIssues) issues.push({ row: -1, message: `${label}：${m}` })
      return
    }
    const key = `${l3}|${Number.isFinite(transactionId) ? transactionId : ''}|${String(buyDate)}`
    if (seenLotKeys.has(key)) {
      warnings.push(`${label}：与备份内另一条批次相同（账户+交易+买入日），已忽略重复行`)
      return
    }
    seenLotKeys.add(key)
    plannedLots.push({
      row: k,
      item: {
        l3SubjectId: l3,
        transactionId: Number.isFinite(transactionId) && transactionId > 0 ? transactionId : null,
        buyDate,
        quantity,
        unitCost,
        remainingQty,
        remainingCost,
      },
    })
  })

  // ---- 配置段（第七轮）：自定义指标 / 保存报表 / 预算+阈值 / 定期规则 / 待办 ----
  // 约定：**映射不到就跳过该行 + warning**（这些是配置数据，不该阻塞整库恢复）。
  // `edit_history` 明确不导入：它是审计流水，跨库合并没有意义（见写入阶段注释）。

  // 6.1 自定义指标（无外键，按 name 判重）
  section('userIndicators', 'user_indicators').forEach((ind: any, k: number) => {
    const name = String(ind?.name ?? '').trim()
    const formula = String(ind?.formula ?? '').trim()
    if (!name) { issues.push({ row: -1, message: `自定义指标第 ${k + 1} 条：缺少 name` }); return }
    if (!formula) { issues.push({ row: -1, message: `自定义指标「${name}」：缺少 formula` }); return }
    const decimals = toNum(pick(ind, 'decimalPlaces', 'decimal_places'))
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 10) {
      issues.push({ row: -1, message: `自定义指标「${name}」：decimal_places 必须是 0..10 的整数` })
      return
    }
    const active = normalizeBooleanFlag(pick(ind, 'isActive', 'is_active'), `自定义指标「${name}」is_active`, 1)
    if (!active.ok) { issues.push({ row: -1, message: active.message }); return }
    plannedIndicators.push({
      row: k,
      item: { name, formula, decimalPlaces: decimals, isActive: active.value },
    })
  })

  // 6.2 保存的报表（无外键，按 name 判重）
  section('savedReports', 'saved_reports').forEach((rep: any, k: number) => {
    const name = String(rep?.name ?? '').trim()
    if (!name) { issues.push({ row: -1, message: `保存报表第 ${k + 1} 条：缺少 name` }); return }
    const asText = (v: any, fallback: string): string => {
      if (v === undefined || v === null || v === '') return fallback
      if (typeof v === 'string') return v
      try { return JSON.stringify(v) } catch { return fallback }
    }
    const pinned = normalizeBooleanFlag(pick(rep, 'isPinned', 'is_pinned'), `保存报表「${name}」is_pinned`, 0)
    if (!pinned.ok) { issues.push({ row: -1, message: pinned.message }); return }
    plannedReports.push({
      row: k,
      item: {
        name,
        filters: asText(rep.filters, '{}'),
        sortField: String(pick(rep, 'sortField', 'sort_field') ?? 'tx_date DESC'),
        displayFields: asText(pick(rep, 'displayFields', 'display_fields'), '[]'),
        isPinned: pinned.value,
      },
    })
  })

  // 6.3 总预算（无外键，按 active_month 判重；不覆盖目标库当前预算）
  section('budgets', 'budget_overall').forEach((b: any, k: number) => {
    const cap = checkAmount(pick(b, 'monthlyCap', 'monthly_cap'))
    if (!cap.ok) { issues.push({ row: -1, message: `总预算第 ${k + 1} 条：monthly_cap ${cap.message}` }); return }
    const month = String(pick(b, 'activeMonth', 'active_month') ?? '').trim()
    if (!/^\d{4}-\d{2}$/.test(month)) {
      issues.push({ row: -1, message: `总预算第 ${k + 1} 条：active_month 必须是 YYYY-MM` })
      return
    }
    const active = normalizeBooleanFlag(pick(b, 'isActive', 'is_active'), '总预算 is_active', 1)
    if (!active.ok) { issues.push({ row: -1, message: active.message }); return }
    plannedBudgets.push({
      row: k,
      item: { monthlyCap: cap.value, activeMonth: month, isActive: active.value },
    })
  })

  // 6.4 科目预算阈值（FK → accounting_subjects）：映射不到 → 跳过该行 + warning
  section('budgetThresholds', 'budget_thresholds').forEach((t: any, k: number) => {
    const subjectId = toNum(pick(t, 'subjectId', 'subject_id'))
    const amount = checkAmount(pick(t, 'amount', 'amount'))
    if (!Number.isFinite(subjectId) || subjectId <= 0) {
      sectionSkips.budgetThresholds++
      warnings.push(`预算阈值第 ${k + 1} 条：缺少 subject_id，已跳过`)
      return
    }
    if (!subjectResolvable(subjectId)) {
      sectionSkips.budgetThresholds++
      warnings.push(`预算阈值第 ${k + 1} 条：科目 id=${subjectId} 在备份科目段与目标库中都不存在，已跳过`)
      return
    }
    if (!amount.ok) {
      issues.push({ row: -1, message: `预算阈值第 ${k + 1} 条：amount ${amount.message}` })
      return
    }
    const active = normalizeBooleanFlag(pick(t, 'isActive', 'is_active'), '预算阈值 is_active', 1)
    if (!active.ok) { issues.push({ row: -1, message: active.message }); return }
    plannedThresholds.push({
      row: k,
      item: { subjectId, amount: amount.value, isActive: active.value },
    })
  })

  // 6.5 定期规则（FK → accounting_subjects + accounts）：任一映射不到 → 跳过该规则 + warning
  const FREQUENCY_VALUES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly']
  section('recurringRules', 'recurring_rules').forEach((r: any, k: number) => {
    const name = String(r?.name ?? '').trim()
    const label = `定期规则第 ${k + 1} 条${name ? `「${name}」` : ''}`
    if (!name) { issues.push({ row: -1, message: `${label}：缺少 name` }); return }
    const txType = pick(r, 'txType', 'tx_type')
    if (!TX_TYPES.includes(txType)) {
      issues.push({ row: -1, message: `${label}：tx_type 非法（${String(txType)}）` })
      return
    }
    const amount = checkAmount(pick(r, 'amount', 'amount'))
    if (!amount.ok) { issues.push({ row: -1, message: `${label}：amount ${amount.message}` }); return }
    const frequency = String(pick(r, 'frequency', 'frequency') ?? '')
    if (!FREQUENCY_VALUES.includes(frequency)) {
      issues.push({ row: -1, message: `${label}：frequency「${frequency}」不支持（${FREQUENCY_VALUES.join('/')}）` })
      return
    }
    const startDate = pick(r, 'startDate', 'start_date')
    if (!isValidDateStr(startDate)) { issues.push({ row: -1, message: `${label}：start_date 必须是有效的 YYYY-MM-DD` }); return }
    const endDate = pick(r, 'endDate', 'end_date')
    if (endDate !== undefined && endDate !== null && endDate !== '' && !isValidDateStr(endDate)) {
      issues.push({ row: -1, message: `${label}：end_date 必须是有效的 YYYY-MM-DD` })
      return
    }
    const active = normalizeBooleanFlag(pick(r, 'isActive', 'is_active'), `${label} is_active`, 1)
    if (!active.ok) { issues.push({ row: -1, message: active.message }); return }

    const subjectId = toNum(pick(r, 'subjectId', 'subject_id'))
    if (!Number.isFinite(subjectId) || subjectId <= 0) {
      sectionSkips.recurringRules++
      warnings.push(`${label}：缺少 subject_id，已跳过`)
      return
    }
    if (!subjectResolvable(subjectId)) {
      sectionSkips.recurringRules++
      warnings.push(`${label}：科目 id=${subjectId} 在备份科目段与目标库中都不存在，已跳过`)
      return
    }
    const accountId = toNum(pick(r, 'accountId', 'account_id'))
    if (Number.isFinite(accountId) && accountId > 0 && !accountResolvable(accountId)) {
      sectionSkips.recurringRules++
      warnings.push(`${label}：账户 id=${accountId} 在备份账户段与目标库中都不存在，已跳过`)
      return
    }
    const toAccountId = toNum(pick(r, 'toAccountId', 'to_account_id'))
    if (Number.isFinite(toAccountId) && toAccountId > 0 && !accountResolvable(toAccountId)) {
      sectionSkips.recurringRules++
      warnings.push(`${label}：对方账户 id=${toAccountId} 在备份账户段与目标库中都不存在，已跳过`)
      return
    }
    const l3 = toNum(pick(r, 'l3SubjectId', 'l3_subject_id'))
    if (Number.isFinite(l3) && l3 > 0 && !accountResolvable(l3)) {
      sectionSkips.recurringRules++
      warnings.push(`${label}：三级账户 id=${l3} 在备份账户段与目标库中都不存在，已跳过`)
      return
    }
    const backupId = toNum(r.id)
    plannedRecurring.push({
      row: k,
      backupId: Number.isFinite(backupId) ? backupId : null,
      item: {
        name,
        txType,
        amount: amount.value,
        subjectId,
        l3SubjectId: Number.isFinite(l3) && l3 > 0 ? l3 : null,
        accountId: Number.isFinite(accountId) && accountId > 0 ? accountId : null,
        toAccountId: Number.isFinite(toAccountId) && toAccountId > 0 ? toAccountId : null,
        note: r.note ?? null,
        frequency,
        startDate,
        endDate: endDate ? String(endDate) : null,
        isActive: active.value,
        lastGenerated: pick(r, 'lastGenerated', 'last_generated') ?? null,
      },
    })
  })

  // 6.6 待办（reference_id 是软引用：摊销计划 / 折旧配置 / 定期规则的 id，写入阶段再映射）
  section('pendingItems', 'pending_items').forEach((p: any, k: number) => {
    const label = `待办第 ${k + 1} 条`
    const itemType = pick(p, 'itemType', 'item_type')
    if (!['depreciation', 'amortization', 'recurring'].includes(itemType)) {
      issues.push({ row: -1, message: `${label}：item_type 非法（${String(itemType)}）` })
      return
    }
    const description = String(p?.description ?? '').trim()
    if (!description) { issues.push({ row: -1, message: `${label}：缺少 description` }); return }
    const amountRaw = toNum(pick(p, 'amount', 'amount'))
    if (!Number.isFinite(amountRaw) || amountRaw < 0 || amountRaw > MAX_AMOUNT) {
      issues.push({ row: -1, message: `${label}：amount 必须是 0 到 ${MAX_AMOUNT.toExponential(0)} 之间的数字` })
      return
    }
    const dueDate = pick(p, 'dueDate', 'due_date')
    if (!isValidDateStr(dueDate)) { issues.push({ row: -1, message: `${label}：due_date 必须是有效的 YYYY-MM-DD` }); return }
    const done = normalizeBooleanFlag(pick(p, 'isDone', 'is_done'), `${label} is_done`, 0)
    if (!done.ok) { issues.push({ row: -1, message: done.message }); return }
    plannedPending.push({
      row: k,
      item: {
        itemType,
        referenceId: toNum(pick(p, 'referenceId', 'reference_id')),
        description,
        amount: round2(amountRaw),
        dueDate,
        isDone: done.value,
      },
    })
  })

  /** 交易 id 唯一性（REVIEW-E P1：两条交易共用同一 id 会让分录被写两遍，100→700） */
  const seenTxIds = new Set<number>()
  /** 分录 id 唯一性 */
  const seenEntryIds = new Set<number>()

  // ---- 依赖段条数上限（REVIEW-E P1：5000 个伪造科目能一次性塞满科目树）----
  if (deps.subjects.length > MAX_IMPORT_SUBJECTS) {
    issues.push({
      row: -1,
      message: `备份科目段有 ${deps.subjects.length} 条，超过上限 ${MAX_IMPORT_SUBJECTS}，拒绝导入`,
    })
  }
  if (deps.accounts.length > MAX_IMPORT_ACCOUNTS) {
    issues.push({
      row: -1,
      message: `备份账户段有 ${deps.accounts.length} 条，超过上限 ${MAX_IMPORT_ACCOUNTS}，拒绝导入`,
    })
  }

  data.transactions.forEach((tx: any, i: number) => {
    const label = `第 ${i + 1} 条交易`
    if (!tx || typeof tx !== 'object') {
      issues.push({ row: i, message: `${label}：不是有效对象` })
      return
    }

    const txDate = pick(tx, 'txDate', 'tx_date')
    const rawAmount = pick(tx, 'amount', 'amount')
    const amount = toNum(rawAmount)
    const note = pick(tx, 'note', 'note') || ''
    const fp = fingerprint(tx)

    const rowIssues: string[] = []

    // ---- 必填 ----
    const txType = pick(tx, 'txType', 'tx_type')
    if (!txType || !TX_TYPES.includes(txType)) {
      rowIssues.push(`txType 非法（${String(txType)}）`)
    }
    if (!isValidDateStr(txDate)) {
      rowIssues.push('txDate 必须是有效的 YYYY-MM-DD')
    }
    // 金额：有限、>0、≤1e12（1e308 会被 SQLite 存成 Infinity，导出后是 null，备份链断掉）
    const amtCheck = checkAmount(rawAmount)
    if (!amtCheck.ok) {
      rowIssues.push(`amount ${amtCheck.message}`)
    }

    // ---- 交易 id 唯一性 ----
    const txIdRaw = toNum(pick(tx, 'id', 'id'))
    if (Number.isFinite(txIdRaw)) {
      if (seenTxIds.has(txIdRaw)) {
        rowIssues.push(`交易 id=${txIdRaw} 在备份里重复（会导致分录被重复写入）`)
      } else {
        seenTxIds.add(txIdRaw)
      }
    }

    // ---- 科目外键：不再允许 subjectId || 0 落成 subject_id=0 ----
    // 解析顺序：备份 subjects 段（导入时会新建）→ 目标库现有科目。
    let subjectId = toNum(pick(tx, 'subjectId', 'subject_id'))
    const subjectCode = pick(tx, 'subjectCode', 'subject_code')
    if (!Number.isFinite(subjectId) || subjectId <= 0) {
      if (subjectCode) {
        if (!subjectCodeResolvable(String(subjectCode))) {
          rowIssues.push(`科目编码 ${String(subjectCode)} 在备份科目段与目标库中都不存在`)
          missingRefs.add(`科目编码 ${String(subjectCode)}`)
        }
      } else {
        rowIssues.push('缺少科目：subjectId / subjectCode 均未提供')
      }
    } else if (!subjectResolvable(subjectId)) {
      rowIssues.push(`科目 id=${subjectId} 在备份科目段与目标库中都不存在`)
      missingRefs.add(`科目#${subjectId}`)
    }

    // ---- 账户外键 ----
    const accountId = toNum(pick(tx, 'accountId', 'account_id'))
    const toAccountId = toNum(pick(tx, 'toAccountId', 'to_account_id'))
    const l3SubjectId = toNum(pick(tx, 'l3SubjectId', 'l3_subject_id'))
    const toSubjectId = toNum(pick(tx, 'toSubjectId', 'to_subject_id'))
    if (Number.isFinite(accountId) && accountId > 0 && !accountResolvable(accountId)) {
      rowIssues.push(`账户 id=${accountId} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${accountId}`)
    }
    if (Number.isFinite(toAccountId) && toAccountId > 0 && !accountResolvable(toAccountId)) {
      rowIssues.push(`对方账户 id=${toAccountId} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${toAccountId}`)
    }
    if (Number.isFinite(l3SubjectId) && l3SubjectId > 0 && !accountResolvable(l3SubjectId)) {
      rowIssues.push(`三级账户 id=${l3SubjectId} 在备份账户段与目标库中都不存在`)
      missingRefs.add(`账户#${l3SubjectId}`)
    }
    if (Number.isFinite(toSubjectId) && toSubjectId > 0 && !subjectResolvable(toSubjectId)) {
      rowIssues.push(`对方科目 id=${toSubjectId} 在备份科目段与目标库中都不存在`)
      missingRefs.add(`科目#${toSubjectId}`)
    }

    // ---- 分录存在性（UI-07 核心）----
    // 严格匹配：有 id 就只按 id 找。只有「完全没有 id」的旧备份才退回按数组下标匹配，
    // 否则第 N 条交易会错绑到第 N 个下标的另一笔交易的分录（原实现的串账问题）。
    const txId = toNum(pick(tx, 'id', 'id'))
    let txEntries: any[] | undefined
    if (Number.isFinite(txId)) {
      txEntries = entriesByTxId.get(txId)
    } else if (entriesByTxId.has(i)) {
      txEntries = entriesByTxId.get(i)
    }
    const entries: Record<string, any>[] = []

    if (!txEntries || txEntries.length === 0) {
      if (!args.allowMissingEntries) {
        rowIssues.push('缺少对应的会计分录（journalEntries），拒绝导入：只写交易会让列表有、报表没有')
      } else {
        warnings.push(`${label}：无分录，按「不含分录」模式导入（报表不会计入）`)
      }
    } else {
      let debit = 0
      let credit = 0
      let entryAmountInvalid = false
      txEntries.forEach((je, k) => {
        const label2 = `${label} 分录取第 ${k + 1} 行`
        const direction = pick(je, 'direction', 'direction')
        const jeAmountCheck = checkAmount(pick(je, 'amount', 'amount'))
        const jeAmount = jeAmountCheck.value
        let entryDate = pick(je, 'entryDate', 'entry_date') || txDate
        let jeSubjectId = toNum(pick(je, 'subjectId', 'subject_id'))
        const jeSubjectCode = pick(je, 'subjectCode', 'subject_code')

        if (direction !== 'debit' && direction !== 'credit') {
          rowIssues.push(`${label2}：direction 必须是 debit/credit`)
        }
        if (!jeAmountCheck.ok) {
          entryAmountInvalid = true
          rowIssues.push(`${label2}：amount ${jeAmountCheck.message}`)
        }
        if (!isValidDateStr(entryDate)) {
          rowIssues.push(`${label2}：entryDate 必须是有效的 YYYY-MM-DD`)
        } else if (isValidDateStr(txDate) && String(entryDate).slice(0, 7) !== String(txDate).slice(0, 7)) {
          // 导入侧独有的分叉：列表按 tx_date、报表按 entry_date。
          // 跨月会让同一笔交易「列表在 5 月、报表在 6 月」→ 对齐到 tx_date（A1，不阻断）。
          warnings.push(
            `${label2}：entry_date ${String(entryDate)} 与 tx_date ${String(txDate)} 跨月，` +
            `已对齐到 ${String(txDate)}（否则列表与报表归属月份不一致）`
          )
          entryDate = txDate
        }
        // 分录 id 唯一性（同一 id 出现两次 = 同一行钱被记两遍）
        const jeId = toNum(pick(je, 'id', 'id'))
        if (Number.isFinite(jeId)) {
          if (seenEntryIds.has(jeId)) {
            rowIssues.push(`${label2}：分录 id=${jeId} 在备份里重复`)
          } else {
            seenEntryIds.add(jeId)
          }
        }
        if (!Number.isFinite(jeSubjectId) || jeSubjectId <= 0) {
          if (jeSubjectCode && subjectCodeResolvable(String(jeSubjectCode))) {
            // 写入时按 code → 目标库 id 解析（备份科目段里的会先被建出来）
          } else if (jeSubjectCode) {
            rowIssues.push(`${label2}：科目编码 ${String(jeSubjectCode)} 在备份科目段与目标库中都不存在`)
            missingRefs.add(`科目编码 ${String(jeSubjectCode)}`)
          } else {
            rowIssues.push(`${label2}：缺少 subjectId`)
          }
        } else if (!subjectResolvable(jeSubjectId)) {
          rowIssues.push(`${label2}：科目 id=${jeSubjectId} 在备份科目段与目标库中都不存在`)
          missingRefs.add(`科目#${jeSubjectId}`)
        }
        const jeAccountId = toNum(pick(je, 'accountId', 'account_id'))
        if (Number.isFinite(jeAccountId) && jeAccountId > 0 && !accountResolvable(jeAccountId)) {
          rowIssues.push(`${label2}：账户 id=${jeAccountId} 在备份账户段与目标库中都不存在`)
          missingRefs.add(`账户#${jeAccountId}`)
        }

        if (direction === 'debit' && Number.isFinite(jeAmount)) debit += jeAmount
        if (direction === 'credit' && Number.isFinite(jeAmount)) credit += jeAmount

        entries.push({
          accountId: Number.isFinite(jeAccountId) && jeAccountId > 0 ? jeAccountId : null,
          subjectId: Number.isFinite(jeSubjectId) && jeSubjectId > 0 ? jeSubjectId : 0,
          subjectCode: jeSubjectCode ? String(jeSubjectCode) : null,
          l3SubjectId: (() => {
            const l3 = toNum(pick(je, 'l3SubjectId', 'l3_subject_id'))
            return Number.isFinite(l3) && l3 > 0 ? l3 : null
          })(),
          direction,
          amount: Number.isFinite(jeAmount) ? jeAmount : NaN,
          entryDate,
        })
      })

      // ---- 借贷平衡 + 交易金额一致性（两项都必须在「有限」前提下判断）----
      // 旧实现 `Math.abs(Infinity - Infinity) >= 0.005` → NaN >= 0.005 → false，
      // 于是 Infinity/NaN 金额直接绕过平衡检查（REVIEW-E P1）。
      if (!entryAmountInvalid && Number.isFinite(debit) && Number.isFinite(credit)) {
        const dr = round2(debit)
        const cr = round2(credit)
        if (entries.length < 2) {
          rowIssues.push('分录行数不足：至少需要借贷两行')
        } else if (!Number.isFinite(dr) || !Number.isFinite(cr)) {
          rowIssues.push('分录金额合计超出可精确表示的范围')
        } else if (Math.abs(dr - cr) >= 0.005) {
          rowIssues.push(`分录借贷不平：借方 ${dr.toFixed(2)} ≠ 贷方 ${cr.toFixed(2)}`)
        } else {
          // 报表走分录、列表走 transactions.amount；两者必须一致，否则永久错账。
          // 注意：`investment_sell` / `asset_dispose` 的 amount 语义与借方合计不同
          // （分别为「实收」「处置收入」，借方还含储备回冲/累计折旧/损失），
          // `valuation_adjust` 的 amount 是目标市值 —— 这三类按类型规则单独处理。
          const txAmount = round2(amount)
          const typeKey = String(txType)
          if (!Number.isFinite(txAmount)) {
            rowIssues.push('交易金额超出可精确表示的范围')
          } else if (AMOUNT_EQUALS_DEBIT_TYPES.has(typeKey)) {
            if (Math.abs(dr - txAmount) >= 0.005) {
              rowIssues.push(
                `交易金额 ${txAmount.toFixed(2)} 与分录借方合计 ${dr.toFixed(2)} 不一致`
              )
            }
          } else if (AMOUNT_AT_MOST_DEBIT_TYPES.has(typeKey)) {
            if (txAmount > dr + 0.005) {
              rowIssues.push(
                `交易金额 ${txAmount.toFixed(2)} 大于分录借方合计 ${dr.toFixed(2)}`
              )
            }
          }
        }
      }
    }

    if (rowIssues.length > 0) {
      for (const m of rowIssues) issues.push({ row: i, message: `${label}：${m}` })
      return
    }

    // ---- 多重集去重：只抵掉「库内已有条数」那么多条，其余照写 ----
    // 库内 1 条 + 备份 2 条相同的 → 补 1 条（不是全跳过）；
    // 库内 2 条 + 备份 1 条相同的 → 补 0 条。
    const existingQty = existingCounts.get(fp) || 0
    const alreadyMatched = matchedExisting.get(fp) || 0
    if (alreadyMatched < existingQty) {
      matchedExisting.set(fp, alreadyMatched + 1)
      skipped++
      duplicates.push({
        txDate: typeof txDate === 'string' ? txDate : String(txDate ?? ''),
        amount: Number.isFinite(amount) ? amount : 0,
        note: String(note),
      })
      return
    }

    planned.push({
      row: i,
      backupId: Number.isFinite(txIdRaw) ? txIdRaw : null,
      tx: {
        txType: txType as any,
        txDate,
        amount: amtCheck.ok ? amtCheck.value : round2(amount),
        subjectId: Number.isFinite(subjectId) && subjectId > 0 ? subjectId : 0,
        subjectCode: subjectCode ? String(subjectCode) : null,
        l3SubjectId: Number.isFinite(l3SubjectId) && l3SubjectId > 0 ? l3SubjectId : null,
        accountId: Number.isFinite(accountId) && accountId > 0 ? accountId : null,
        toAccountId: Number.isFinite(toAccountId) && toAccountId > 0 ? toAccountId : null,
        toSubjectId: Number.isFinite(toSubjectId) && toSubjectId > 0 ? toSubjectId : null,
        note: note ? String(note) : null,
      },
      entries,
    })
  })

  // ---- 跨设备导入的可操作总结 ----
  // 备份里引用了「目标库和备份依赖段都没有」的账户/科目时才报错；此时只说 id
  // 用户不知道怎么办，补一条文件级说明，明确下一步动作。
  if (missingRefs.size > 0) {
    const shown = [...missingRefs].slice(0, 5).join('、')
    const more = missingRefs.size > 5 ? ` 等 ${missingRefs.size} 项` : ''
    issues.push({
      row: -1,
      message:
        `目标库缺少这些账户/科目，备份里也没有：${shown}${more}。` +
        '请先在目标库建好同名账户/科目，或改用同一台设备导出后导入（本次未写入任何数据）',
    })
  }

  return {
    ok: issues.length === 0,
    version,
    issues,
    skipped,
    duplicates,    planned,
    plannedDepConfigs,
    plannedAmortization,
    plannedSplits,
    plannedTags,
    plannedTxTags,
    plannedLots,
    plannedIndicators,
    plannedReports,
    plannedBudgets,
    plannedThresholds,
    plannedPending,
    plannedRecurring,
    sectionSkips,
    warnings,
  }
}

/**
 * 导入备份：预校验 → 事务内一次性写入。
 * 只要有任何一条校验失败，**一条都不写**，返回逐条原因。
 */
export async function importBackup(
  db: IDatabase,
  data: any,
  opts: ImportOptions = {}
): Promise<ImportResult> {
  const empty: ImportCounts = { added: 0, skipped: 0, failed: 0 }
  const relations = emptyRelationCounts()

  let lookups: Lookups
  let existingCounts: Map<string, number>
  let targetTables = new Set<string>()
  try {
    lookups = await loadLookups(db)
    // 目标库现有表（老/新版本互导时用来判断「这一段能不能写」）
    const tRows = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    )
    targetTables = new Set(tRows.map(r => String(r.name)))
    // 一次聚合查询拿到「每个指纹在库里有多少条」——多重集去重的基数，避免 N+1。
    const existing = await db.query<any>(
      `SELECT tx_date, amount, note, tx_type, COUNT(*) AS n
       FROM transactions
       WHERE is_deleted = 0
       GROUP BY tx_date, amount, note, tx_type`
    )
    existingCounts = new Map<string, number>()
    for (const row of existing) {
      existingCounts.set(fingerprint(row), Number(row.n ?? row.N ?? 0))
    }
  } catch (e: any) {
    return {
      ok: false,
      version: null,
      issues: [{ row: -1, message: '读取数据库失败：' + (e?.message || String(e)) }],
      counts: { ...empty },
      duplicates: [],
      warnings: [],
      insertedIds: [],
      createdSubjects: 0,
      createdAccounts: 0,
      createdDepreciationConfigs: 0,
      relations,
    }
  }

  const pf = preflightImport({
    data,
    lookups,
    existingCounts,
    allowMissingEntries: !!opts.allowMissingEntries,
  })

  // 预校验阶段就跳过的行（如阈值/规则的科目映射不到）也要计进 relations
  for (const key of Object.keys(pf.sectionSkips) as (keyof RelationCounts)[]) {
    relations[key].skipped += pf.sectionSkips[key]
  }

  if (!pf.ok) {
    return {
      ok: false,
      version: pf.version,
      issues: pf.issues,
      counts: { added: 0, skipped: pf.skipped, failed: pf.issues.length },
      duplicates: pf.duplicates,
      warnings: pf.warnings,
      insertedIds: [],
      createdSubjects: 0,
      createdAccounts: 0,
      createdDepreciationConfigs: 0,
      relations,
    }
  }

  const insertedIds: number[] = []
  let createdSubjects = 0
  let createdAccounts = 0
  let createdDepreciationConfigs = 0
  const depWarnings: string[] = []
  try {
    await db.transaction(async () => {
      // ---- 阶段 1：先补齐依赖实体（跨设备恢复的关键，P1-B）----
      // 备份自带 subjects/accounts 段：按 code / subject_code 判重，缺的插入；
      // 已存在的复用。建完两张映射，后面所有外键都通过映射翻译成目标库 id。
      const deps = readDependencySections(data)
      const subjectMap = await ensureBackupSubjects(db, deps.subjects)
      const accountMap = await ensureBackupAccounts(db, deps.accounts, subjectMap)
      createdSubjects = subjectMap.created
      createdAccounts = accountMap.created

      const mapSubject = (v: any): number | null => {
        const n = toNum(v)
        if (!Number.isFinite(n) || n <= 0) return null
        return subjectMap.idMap.get(n) ?? n   // 映射不到就按目标库现有 id 处理（预校验已确认存在）
      }
      const mapAccount = (v: any): number | null => {
        const n = toNum(v)
        if (!Number.isFinite(n) || n <= 0) return null
        return accountMap.idMap.get(n) ?? n
      }
      const mapSubjectCode = (code: any): number | null => {
        if (!code) return null
        return subjectMap.codeMap.get(String(code)) ?? null
      }

      // ---- 阶段 2：写交易与分录（全部通过映射）----
      // 同时建立「备份交易 id → 新交易 id」和「备份交易 id → 金额」两张表，
      // 关系段（摊销计划 / 分拆 / 交易标签 / 投资批次）靠它翻译外键。
      const txIdMap = new Map<number, number>()
      const txAmountMap = new Map<number, number>()
      const txIndexMap = new Map<number, number>()
      for (const item of pf.planned) {
        const tx = item.tx
        const subjectId = mapSubject(tx.subjectId) ?? mapSubjectCode(tx.subjectCode)
        if (!subjectId) {
          throw new Error(`交易「${tx.txDate} ¥${tx.amount}」的科目无法映射到目标库`)
        }
        const txId = await db.insert(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, to_account_id, to_subject_id, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [tx.txType, tx.txDate, tx.amount, subjectId,
            mapAccount(tx.l3SubjectId), mapAccount(tx.accountId),
            mapAccount(tx.toAccountId), mapSubject(tx.toSubjectId), tx.note]
        )
        for (const je of item.entries) {
          const jeSubjectId = mapSubject(je.subjectId) ?? mapSubjectCode(je.subjectCode)
          if (!jeSubjectId) {
            throw new Error(`交易「${tx.txDate} ¥${tx.amount}」的分录科目无法映射到目标库`)
          }
          await db.insert(
            `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [txId, mapAccount(je.accountId), jeSubjectId,
              mapAccount(je.l3SubjectId), je.direction, je.amount, je.entryDate]
          )
        }
        insertedIds.push(txId)
        if (item.backupId != null) {
          txIdMap.set(item.backupId, txId)
          txAmountMap.set(item.backupId, Number(tx.amount))
        }
        // 旧备份里关系段的 transactionId 可能写的是「交易在数组里的下标」
        txIndexMap.set(item.row, txId)
      }

      /** 把备份里的 transaction_id 翻译成新 id；连带拿到该笔交易金额（分拆合计校验用） */
      const resolveTx = (rawId: number): { txId: number; amount: number | null } | null => {
        const byId = txIdMap.get(rawId)
        if (byId != null) return { txId: byId, amount: txAmountMap.get(rawId) ?? null }
        const byIndex = txIndexMap.get(rawId)
        if (byIndex != null) return { txId: byIndex, amount: null }
        return null
      }
      const relSkip = (key: keyof RelationCounts, msg: string) => {
        relations[key].skipped++
        depWarnings.push(msg)
      }
      const tableMissing = (table: string): boolean => !targetTables.has(table)
      const hasColumn = async (table: string, col: string): Promise<boolean> => {
        try {
          const cols = await db.query<Record<string, unknown>>(`PRAGMA table_info(${table})`)
          return cols.some(c => String((c as any).name ?? (c as any).NAME ?? '') === col)
        } catch {
          return false
        }
      }

      // pending_items 的软引用映射表：备份 id → 新 id
      const depConfigIdMap = new Map<number, number>()
      const amortScheduleIdMap = new Map<number, number>()
      const recurringIdMap = new Map<number, number>()

      // ---- 阶段 3：写折旧配置（is_active 原样写回，2 = 因处置终止）----
      // 少了这一步，「已处置资产」导入后会因为配置缺失/is_active 被归一而重新开始折旧。
      for (const item of pf.plannedDepConfigs) {
        const cfg = item.config
        const accountId = mapAccount(cfg.accountId)
        const depSubjectId = mapSubject(cfg.depreciationSubjectId)
        if (!accountId || !depSubjectId) {
          throw new Error(`折旧配置（账户 ${String(cfg.accountId)}）无法映射到目标库`)
        }
        const exists = await db.queryOne<{ id: number }>(
          'SELECT id FROM depreciation_configs WHERE account_id = ?', [accountId]
        )
        if (exists) {
          // 目标库已有该资产的配置：不覆盖（重复导入/跨库合并时不猜谁对）；
          // 但仍要把「备份 id → 目标库已有 id」记下来，待办的软引用才能对上。
          depWarnings.push(`折旧配置：账户 id=${accountId} 已有配置，跳过本次导入`)
          if (item.backupId != null) depConfigIdMap.set(item.backupId, Number(exists.id))
          continue
        }
        const newConfigId = await db.insert(
          `INSERT INTO depreciation_configs
             (account_id, asset_name, original_value, residual_value, useful_months,
              method, depreciation_subject_id, start_date, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [accountId, cfg.assetName, cfg.originalValue, cfg.residualValue, cfg.usefulMonths,
            cfg.method, depSubjectId, cfg.startDate, cfg.isActive]
        )
        createdDepreciationConfigs++
        if (item.backupId != null) depConfigIdMap.set(item.backupId, newConfigId)
      }

      // ---- 阶段 4：摊销计划（transaction_id NOT NULL + FK，l3 = accounts.id）----
      if (pf.plannedAmortization.length > 0) {
        if (tableMissing('amortization_schedules')) {
          depWarnings.push('目标库没有 amortization_schedules 表（版本差异），已跳过整个摊销计划段')
          relations.amortizationSchedules.skipped += pf.plannedAmortization.length
        } else {
          for (const p of pf.plannedAmortization) {
            const a = p.item
            const ref = resolveTx(a.transactionId)
            if (!ref) {
              relSkip('amortizationSchedules',
                `摊销计划（交易 ${a.transactionId}）：来源交易未在本次导入中写入，已跳过（不写 NOT NULL 的空 transaction_id）`)
              continue
            }
            let l3: number | null = null
            if (a.l3SubjectId != null) {
              l3 = mapAccount(a.l3SubjectId)
              if (!l3) {
                relSkip('amortizationSchedules',
                  `摊销计划（交易 ${a.transactionId}）：归集账户 ${a.l3SubjectId} 无法映射，已跳过`)
                continue
              }
            }
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM amortization_schedules WHERE transaction_id = ? AND start_date = ?',
              [ref.txId, a.startDate]
            )
            if (dup) {
              relSkip('amortizationSchedules', `摊销计划（交易 ${a.transactionId} / ${a.startDate}）已存在，跳过`)
              if (p.backupId != null) amortScheduleIdMap.set(p.backupId, Number(dup.id))
              continue
            }
            const newScheduleId = await db.insert(
              `INSERT INTO amortization_schedules
                 (transaction_id, l3_subject_id, total_amount, periods, amount_per_period,
                  remaining_periods, start_date, is_active)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [ref.txId, l3, a.totalAmount, a.periods, a.amountPerPeriod,
                a.remainingPeriods, a.startDate, a.isActive]
            )
            if (p.backupId != null) amortScheduleIdMap.set(p.backupId, newScheduleId)
            relations.amortizationSchedules.created++
          }
        }
      }

      // ---- 阶段 5：分拆明细（合计必须等于父交易 amount；不等就整笔跳过）----
      if (pf.plannedSplits.length > 0) {
        if (tableMissing('split_transactions')) {
          depWarnings.push('目标库没有 split_transactions 表（版本差异），已跳过分拆明细段')
          relations.splitTransactions.skipped += pf.plannedSplits.length
        } else {
          const groups = new Map<number, PlannedSplit[]>()
          for (const p of pf.plannedSplits) {
            const list = groups.get(p.item.transactionId) ?? []
            list.push(p)
            groups.set(p.item.transactionId, list)
          }
          for (const [backupTxId, list] of groups) {
            const ref = resolveTx(backupTxId)
            if (!ref) {
              relations.splitTransactions.skipped += list.length
              depWarnings.push(`分拆明细（交易 ${backupTxId}）：来源交易未在本次导入中写入，已跳过该笔分拆`)
              continue
            }
            const sum = round2(list.reduce((s, p) => s + Number(p.item.amount || 0), 0))
            if (ref.amount == null || Math.abs(sum - ref.amount) > 0.01) {
              // 不写半套：整笔交易的分拆分项一起跳过
              relations.splitTransactions.skipped += list.length
              depWarnings.push(
                `分拆明细（交易 ${backupTxId}）：合计 ¥${sum.toFixed(2)} 与交易金额 ` +
                `${ref.amount == null ? '(未知)' : '¥' + ref.amount.toFixed(2)} 不一致，已整笔跳过分拆`
              )
              continue
            }
            const existing = await db.queryOne<{ n: number }>(
              'SELECT COUNT(*) AS n FROM split_transactions WHERE transaction_id = ?', [ref.txId]
            )
            if (Number(existing?.n ?? 0) > 0) {
              relations.splitTransactions.skipped += list.length
              depWarnings.push(`分拆明细（交易 ${backupTxId}）：目标库已有分拆，跳过`)
              continue
            }
            for (const p of list) {
              const sid = mapSubject(p.item.subjectId) ?? mapSubjectCode(p.item.subjectCode)
              if (!sid) {
                relations.splitTransactions.skipped++
                depWarnings.push(`分拆明细（交易 ${backupTxId}）：科目无法映射，已跳过该分项`)
                continue
              }
              await db.insert(
                `INSERT INTO split_transactions (transaction_id, subject_id, l3_subject_id, amount, note, sort_order)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [ref.txId, sid, mapAccount(p.item.l3SubjectId), p.item.amount, p.item.note, p.item.sortOrder]
              )
              relations.splitTransactions.created++
            }
          }
        }
      }

      // ---- 阶段 6：标签 + 交易标签（同名标签复用目标库 id）----
      const tagIdMap = new Map<number, number>()
      if (pf.plannedTags.length > 0) {
        if (tableMissing('tags')) {
          depWarnings.push('目标库没有 tags 表（版本差异），已跳过标签段')
          relations.tags.skipped += pf.plannedTags.length
        } else {
          for (const p of pf.plannedTags) {
            const existing = await db.queryOne<{ id: number }>(
              'SELECT id FROM tags WHERE name = ?', [p.tag.name]
            )
            let tagId: number
            if (existing?.id) {
              tagId = Number(existing.id)   // 同名复用（不重复插入、不改目标库颜色）
              relations.tags.skipped++
            } else {
              tagId = await db.insert('INSERT INTO tags (name, color) VALUES (?, ?)', [p.tag.name, p.tag.color])
              relations.tags.created++
            }
            if (p.backupId != null) tagIdMap.set(p.backupId, tagId)
          }
        }
      }
      if (pf.plannedTxTags.length > 0) {
        if (tableMissing('transaction_tags')) {
          depWarnings.push('目标库没有 transaction_tags 表（版本差异），已跳过交易标签段')
          relations.transactionTags.skipped += pf.plannedTxTags.length
        } else {
          for (const p of pf.plannedTxTags) {
            const ref = resolveTx(p.item.transactionId)
            if (!ref) {
              relSkip('transactionTags',
                `交易标签（交易 ${p.item.transactionId}）：来源交易未在本次导入中写入，已跳过`)
              continue
            }
            const tagId = tagIdMap.get(p.item.tagId)
            if (!tagId) {
              relSkip('transactionTags',
                `交易标签（标签 ${p.item.tagId}）：备份没有 tags 段或该标签未导入，已跳过`)
              continue
            }
            const exists = await db.queryOne<{ x: number }>(
              'SELECT 1 AS x FROM transaction_tags WHERE transaction_id = ? AND tag_id = ?',
              [ref.txId, tagId]
            )
            if (exists) {
              relSkip('transactionTags', `交易标签（交易 ${p.item.transactionId}）已存在，跳过`)
              continue
            }
            await db.insert('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [ref.txId, tagId])
            relations.transactionTags.created++
          }
        }
      }

      // ---- 阶段 7：投资批次（l3 = accounts；transaction_id 可空）----
      if (pf.plannedLots.length > 0) {
        if (tableMissing('investment_lots')) {
          depWarnings.push('目标库没有 investment_lots 表（版本差异），已跳过投资批次段')
          relations.investmentLots.skipped += pf.plannedLots.length
        } else {
          const lotHasTxColumn = await hasColumn('investment_lots', 'transaction_id')
          for (const p of pf.plannedLots) {
            const lot = p.item
            const l3 = mapAccount(lot.l3SubjectId)
            if (!l3) {
              relSkip('investmentLots', `投资批次（账户 ${lot.l3SubjectId}）无法映射，已跳过`)
              continue
            }
            let txId: number | null = null
            if (lot.transactionId != null) {
              const ref = resolveTx(lot.transactionId)
              if (ref) txId = ref.txId
              else depWarnings.push(`投资批次（账户 ${l3}）：来源交易未导入，transaction_id 置空`)
            }
            // 重复判定：有交易归属时按 (账户, 交易, 买入日)；
            // 交易已在库内（本次被去重跳过）时退到自然键 (账户, 买入日, 数量, 单价)，
            // 否则会在第二次导入时冒出一条 transaction_id = NULL 的重复批次。
            const dup = txId == null
              ? await db.queryOne<{ id: number }>(
                `SELECT id FROM investment_lots
                  WHERE l3_subject_id = ? AND buy_date = ? AND quantity = ? AND unit_cost = ?
                  LIMIT 1`,
                [l3, lot.buyDate, lot.quantity, lot.unitCost]
              )
              : await db.queryOne<{ id: number }>(
                'SELECT id FROM investment_lots WHERE l3_subject_id = ? AND buy_date = ? AND transaction_id = ?',
                [l3, lot.buyDate, txId]
              )
            if (dup) {
              relSkip('investmentLots', `投资批次（账户 ${l3} / ${lot.buyDate}）已存在，跳过`)
              continue
            }
            if (lotHasTxColumn) {
              await db.insert(
                `INSERT INTO investment_lots
                   (l3_subject_id, transaction_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [l3, txId, lot.buyDate, lot.quantity, lot.unitCost, lot.remainingQty, lot.remainingCost]
              )
            } else {
              // v2 老库没有 transaction_id 列：照写其余字段（不因版本差异整段失败）
              await db.insert(
                `INSERT INTO investment_lots
                   (l3_subject_id, buy_date, quantity, unit_cost, remaining_qty, remaining_cost)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [l3, lot.buyDate, lot.quantity, lot.unitCost, lot.remainingQty, lot.remainingCost]
              )
            }
            relations.investmentLots.created++
          }
        }
      }

      // edit_history **不导入**：它是「谁在什么时候改了什么」的审计流水，属于单机历史。
      // 跨设备/跨库合并没有意义（合进去只会把别的设备的编辑痕迹混进本机），故刻意不做。

      // ---- 阶段 8：定期规则（FK → accounting_subjects + accounts，两端都映射）----
      if (pf.plannedRecurring.length > 0) {
        if (tableMissing('recurring_rules')) {
          depWarnings.push('目标库没有 recurring_rules 表（版本差异），已跳过定期规则段')
          relations.recurringRules.skipped += pf.plannedRecurring.length
        } else {
          for (const p of pf.plannedRecurring) {
            const r = p.item
            const subjectId = mapSubject(r.subjectId) ?? mapSubjectCode(r.subjectCode)
            if (!subjectId) {
              relSkip('recurringRules', `定期规则「${r.name}」：科目无法映射，已跳过`)
              continue
            }
            const accountId = mapAccount(r.accountId)
            const toAccountId = mapAccount(r.toAccountId)
            const l3 = mapAccount(r.l3SubjectId)
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM recurring_rules WHERE name = ? AND start_date = ? AND frequency = ?',
              [r.name, r.startDate, r.frequency]
            )
            if (dup) {
              relSkip('recurringRules', `定期规则「${r.name}」已存在，跳过`)
              if (p.backupId != null) recurringIdMap.set(p.backupId, Number(dup.id))
              continue
            }
            const newRuleId = await db.insert(
              `INSERT INTO recurring_rules
                 (name, tx_type, amount, subject_id, l3_subject_id, account_id, to_account_id,
                  note, frequency, start_date, end_date, is_active, last_generated)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [r.name, r.txType, r.amount, subjectId, l3, accountId, toAccountId,
                r.note, r.frequency, r.startDate, r.endDate, r.isActive, r.lastGenerated]
            )
            if (p.backupId != null) recurringIdMap.set(p.backupId, newRuleId)
            relations.recurringRules.created++
          }
        }
      }

      // ---- 阶段 9：总预算 + 科目阈值（不覆盖目标库当前预算）----
      if (pf.plannedBudgets.length > 0) {
        if (tableMissing('budget_overall')) {
          depWarnings.push('目标库没有 budget_overall 表（版本差异），已跳过总预算段')
          relations.budgets.skipped += pf.plannedBudgets.length
        } else {
          for (const p of pf.plannedBudgets) {
            const b = p.item
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM budget_overall WHERE active_month = ?', [b.activeMonth]
            )
            if (dup) {
              relSkip('budgets', `总预算（${b.activeMonth}）已存在，跳过（不覆盖当前预算）`)
              continue
            }
            await db.insert(
              'INSERT INTO budget_overall (monthly_cap, active_month, is_active) VALUES (?, ?, ?)',
              [b.monthlyCap, b.activeMonth, b.isActive]
            )
            relations.budgets.created++
          }
        }
      }
      if (pf.plannedThresholds.length > 0) {
        if (tableMissing('budget_thresholds')) {
          depWarnings.push('目标库没有 budget_thresholds 表（版本差异），已跳过预算阈值段')
          relations.budgetThresholds.skipped += pf.plannedThresholds.length
        } else {
          for (const p of pf.plannedThresholds) {
            const t = p.item
            const subjectId = mapSubject(t.subjectId)
            if (!subjectId) {
              relSkip('budgetThresholds', `预算阈值（科目 ${t.subjectId}）无法映射，已跳过`)
              continue
            }
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM budget_thresholds WHERE subject_id = ? AND amount = ?',
              [subjectId, t.amount]
            )
            if (dup) {
              relSkip('budgetThresholds', `预算阈值（科目 ${subjectId} / ${t.amount}）已存在，跳过`)
              continue
            }
            await db.insert(
              'INSERT INTO budget_thresholds (subject_id, amount, is_active) VALUES (?, ?, ?)',
              [subjectId, t.amount, t.isActive]
            )
            relations.budgetThresholds.created++
          }
        }
      }

      // ---- 阶段 10：自定义指标（按 name 判重，不覆盖同名）----
      if (pf.plannedIndicators.length > 0) {
        if (tableMissing('user_indicators')) {
          depWarnings.push('目标库没有 user_indicators 表（版本差异），已跳过自定义指标段')
          relations.userIndicators.skipped += pf.plannedIndicators.length
        } else {
          for (const p of pf.plannedIndicators) {
            const ind = p.item
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM user_indicators WHERE name = ?', [ind.name]
            )
            if (dup) {
              relSkip('userIndicators', `自定义指标「${ind.name}」已存在，跳过（不覆盖）`)
              continue
            }
            await db.insert(
              'INSERT INTO user_indicators (name, formula, decimal_places, is_active) VALUES (?, ?, ?, ?)',
              [ind.name, ind.formula, ind.decimalPlaces, ind.isActive]
            )
            relations.userIndicators.created++
          }
        }
      }

      // ---- 阶段 11：保存的报表（按 name 判重）----
      if (pf.plannedReports.length > 0) {
        if (tableMissing('saved_reports')) {
          depWarnings.push('目标库没有 saved_reports 表（版本差异），已跳过保存报表段')
          relations.savedReports.skipped += pf.plannedReports.length
        } else {
          for (const p of pf.plannedReports) {
            const rep = p.item
            const dup = await db.queryOne<{ id: number }>(
              'SELECT id FROM saved_reports WHERE name = ?', [rep.name]
            )
            if (dup) {
              relSkip('savedReports', `保存报表「${rep.name}」已存在，跳过（不覆盖）`)
              continue
            }
            await db.insert(
              `INSERT INTO saved_reports (name, filters, sort_field, display_fields, is_pinned)
               VALUES (?, ?, ?, ?, ?)`,
              [rep.name, rep.filters, rep.sortField, rep.displayFields, rep.isPinned]
            )
            relations.savedReports.created++
          }
        }
      }

      // ---- 阶段 12：待办（reference_id 是软引用 → 映射不到就置 0 + warning，行仍保留）----
      if (pf.plannedPending.length > 0) {
        if (tableMissing('pending_items')) {
          depWarnings.push('目标库没有 pending_items 表（版本差异），已跳过待办段')
          relations.pendingItems.skipped += pf.plannedPending.length
        } else {
          for (const p of pf.plannedPending) {
            const it = p.item
            const refMap = it.itemType === 'amortization'
              ? amortScheduleIdMap
              : it.itemType === 'depreciation' ? depConfigIdMap : recurringIdMap
            const rawRef = Number.isFinite(it.referenceId) && it.referenceId > 0 ? it.referenceId : 0
            const mappedRef = rawRef > 0 ? (refMap.get(rawRef) ?? 0) : 0
            if (rawRef > 0 && mappedRef === 0) {
              depWarnings.push(
                `待办「${it.description}」：引用的 ${it.itemType} #${rawRef} 未导入，reference_id 已置 0（软引用，行保留）`
              )
            }
            const dup = await db.queryOne<{ id: number }>(
              `SELECT id FROM pending_items
                WHERE item_type = ? AND description = ? AND due_date = ? AND amount = ?`,
              [it.itemType, it.description, it.dueDate, it.amount]
            )
            if (dup) {
              relSkip('pendingItems', `待办「${it.description}」（${it.dueDate}）已存在，跳过`)
              continue
            }
            await db.insert(
              `INSERT INTO pending_items
                 (item_type, reference_id, description, amount, due_date, is_done)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [it.itemType, mappedRef, it.description, it.amount, it.dueDate, it.isDone]
            )
            relations.pendingItems.created++
          }
        }
      }
    })
  } catch (e: any) {
    // 事务失败 → 整体回滚，一条都不留（依赖实体也一起回滚）
    return {
      ok: false,
      version: pf.version,
      issues: [{ row: -1, message: '写入失败，已整体回滚：' + (e?.message || String(e)) }],
      counts: { added: 0, skipped: pf.skipped, failed: pf.issues.length || pf.planned.length },
      duplicates: pf.duplicates,
      warnings: pf.warnings,
      insertedIds: [],
      createdSubjects: 0,
      createdAccounts: 0,
      createdDepreciationConfigs: 0,
      relations,
    }
  }

  return {
    ok: true,
    version: pf.version,
    issues: [],
    counts: { added: insertedIds.length, skipped: pf.skipped, failed: 0 },
    duplicates: pf.duplicates,
    warnings: [...pf.warnings, ...depWarnings],
    insertedIds,
    createdSubjects,
    createdAccounts,
    createdDepreciationConfigs,
    relations,
  }
}

// ---- 选文件兜底（UI-08）----

export type ChooseReason = 'selected' | 'canceled' | 'timeout'

export interface ChooseResult {
  paths: string[]
  reason: ChooseReason
}

/**
 * 给 `uni.chooseFile` 加超时与 fail 兜底。
 * 用户取消选择时 shim 不会触发 `onchange`，这里靠超时 resolve，保证调用方
 * 的 `loading` 一定会复位。
 */
export function chooseFileWithTimeout(
  chooseFile: (opts: {
    accept?: string
    success?: (res: { tempFilePaths: string[] }) => void
    fail?: (err?: any) => void
  }) => void,
  opts: { accept?: string; timeoutMs?: number } = {}
): Promise<ChooseResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  return new Promise<ChooseResult>((resolve) => {
    let settled = false
    const finish = (paths: string[], reason: ChooseReason) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ paths, reason })
    }
    const timer = setTimeout(() => finish([], 'timeout'), timeoutMs)

    try {
      chooseFile({
        accept: opts.accept,
        success: (res) => {
          const paths = Array.isArray(res?.tempFilePaths) ? res.tempFilePaths : []
          finish(paths, paths.length > 0 ? 'selected' : 'canceled')
        },
        fail: () => finish([], 'canceled'),
      })
    } catch {
      finish([], 'canceled')
    }
  })
}
