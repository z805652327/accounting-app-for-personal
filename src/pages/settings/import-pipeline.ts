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

/** 当前导出格式版本。缺失视为旧版（v1，无版本字段）。 */
export const IMPORT_FORMAT = 'finbook-backup'
export const IMPORT_VERSION = 2
export const SUPPORTED_VERSIONS = [1, 2]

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
  for (const r of existing) codeMap.set(String(r.code), Number(r.id))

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
      const isActive = pick(s, 'isActive', 'is_active')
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
          isActive === undefined || isActive === null ? 1 : (Number(isActive) ? 1 : 0),
          Number.isFinite(toNum(pick(s, 'sortOrder', 'sort_order'))) ? toNum(pick(s, 'sortOrder', 'sort_order')) : 0,
        ]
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
      const isActive = pick(a, 'isActive', 'is_active')
      targetId = await db.insert(
        `INSERT INTO accounts
           (name, subject_code, account_type, subject_id, currency, bank_name, card_last_four,
            credit_limit, maturity_date, notes, contract_no, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(a.name ?? code),
          code,
          String(pick(a, 'accountType', 'account_type') ?? 'cash'),
          targetSubjectId,
          String(a.currency ?? 'CNY'),
          a.bankName ?? pick(a, 'bankName', 'bank_name') ?? null,
          pick(a, 'cardLastFour', 'card_last_four') ?? null,
          Number.isFinite(toNum(pick(a, 'creditLimit', 'credit_limit'))) ? toNum(pick(a, 'creditLimit', 'credit_limit')) : null,
          pick(a, 'maturityDate', 'maturity_date') ?? null,
          a.notes ?? null,
          pick(a, 'contractNo', 'contract_no') ?? null,
          isActive === undefined || isActive === null ? 1 : (Number(isActive) ? 1 : 0),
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
  tx: Record<string, any>
  entries: Record<string, any>[]
}

export interface PreflightResult {
  ok: boolean
  version: number | null
  issues: ImportIssue[]
  skipped: number
  duplicates: { txDate: string; amount: number; note: string }[]
  planned: PlannedTx[]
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
  const duplicates: { txDate: string; amount: number; note: string }[] = []
  let skipped = 0

  // ---- 文件级：版本 / 结构 ----
  const rawVersion = data?.version ?? data?.formatVersion
  let version: number | null = null
  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '') {
    const v = toNum(rawVersion)
    if (!Number.isFinite(v) || !SUPPORTED_VERSIONS.includes(v)) {
      issues.push({
        row: -1,
        message: `不支持的备份格式版本「${String(rawVersion)}」（支持 ${SUPPORTED_VERSIONS.join('、')}）`,
      })
    } else {
      version = v
    }
  }
  if (data?.format !== undefined && data.format !== IMPORT_FORMAT) {
    issues.push({ row: -1, message: `不是 FinBook 备份文件（format=${String(data.format)}）` })
  }

  if (!Array.isArray(data?.transactions)) {
    issues.push({ row: -1, message: '文件格式无效：缺少 transactions 数组' })
    return { ok: false, version, issues, skipped, duplicates, planned, warnings }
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
        const entryDate = pick(je, 'entryDate', 'entry_date') || txDate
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

  let lookups: Lookups
  let existingCounts: Map<string, number>
  try {
    lookups = await loadLookups(db)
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
    }
  }

  const pf = preflightImport({
    data,
    lookups,
    existingCounts,
    allowMissingEntries: !!opts.allowMissingEntries,
  })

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
    }
  }

  const insertedIds: number[] = []
  let createdSubjects = 0
  let createdAccounts = 0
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
    }
  }

  return {
    ok: true,
    version: pf.version,
    issues: [],
    counts: { added: insertedIds.length, skipped: pf.skipped, failed: 0 },
    duplicates: pf.duplicates,
    warnings: pf.warnings,
    insertedIds,
    createdSubjects,
    createdAccounts,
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
