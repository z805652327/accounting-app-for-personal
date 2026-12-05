/**
 * WP-F2 — 记账表单的纯逻辑层（UI-04 / UI-05 / UI-06）
 *
 * 从 `add.vue` 的 `save()` / `buildPayload()` 里抽出来的可测逻辑：
 *   1. 提交前全量校验（金额、日期、科目、账户、分拆合计、类型专属约束）；
 *   2. 未选科目不再静默回填「第一个二级支出科目」（UI-05）；
 *   3. `submitTransactionForm()` 提供重复提交守卫，成功后锁不放（导航期间持锁，UI-06）。
 *
 * 本模块不碰 DOM / uni / Vue，只做取值与判断，便于在 vitest 里直接跑。
 */
import { localDateString } from '@/utils/format'

export const round2 = (n: number): number => Math.round(n * 100) / 100

/**
 * 表单默认日期 = **本地**今天（不是 UTC）。
 * 旧实现用 `new Date().toISOString().slice(0,10)`：在北京时间 00:00–08:00 会算成昨天。
 * 这里走 `utils/format` 的 `localDateString`（全仓唯一日期口径）。
 */
export function defaultTxDate(now: Date = new Date()): string {
  return localDateString(now)
}

/** 严格 `YYYY-MM-DD`：既要是 10 位格式，也必须是真实存在的日历日。 */
export function isValidDateStr(v: unknown): boolean {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const [y, m, d] = v.split('-').map(Number)
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export interface ParsedNumber {
  /** 表单里是否填了东西（'' / null / undefined 视为未填） */
  present: boolean
  /** 解析后的数值；非法时为 NaN */
  value: number
  /** 填了且是有限数 */
  valid: boolean
}

export function parseNumberField(raw: unknown): ParsedNumber {
  if (raw === '' || raw === null || raw === undefined) {
    return { present: false, value: 0, valid: false }
  }
  const v = typeof raw === 'number' ? raw : Number(String(raw).trim())
  const valid = Number.isFinite(v)
  return { present: true, value: valid ? v : NaN, valid }
}

/** 各 txType 用来表达「主金额」的字段。salary / valuation_adjust 不走 form.amount。 */
export const AMOUNT_FIELD: Record<string, 'amount' | 'grossAmount' | 'marketValue'> = {
  salary: 'grossAmount',
  valuation_adjust: 'marketValue',
}

export function amountFieldFor(type: string): 'amount' | 'grossAmount' | 'marketValue' {
  return AMOUNT_FIELD[type] || 'amount'
}

/** 必须显式选择 L2 科目的类型。未选就报错，绝不猜（UI-05）。 */
export const SUBJECT_REQUIRED = new Set([
  'income', 'expense', 'salary', 'loan_receive', 'loan_repay',
  'prepaid_amortize', 'asset_purchase', 'credit_card_spend',
])

/** 必须选三级明细账户（accountStore 里的账户）的类型。 */
export const L3_REQUIRED = new Set([
  'investment_buy', 'investment_sell', 'valuation_adjust', 'asset_dispose',
])

/** 不需要资金账户的类型。 */
export const ACCOUNT_OPTIONAL = new Set(['valuation_adjust'])

export interface SplitInput {
  subjectId: number
  subjectName?: string
  amount: string | number
}

export interface TxFormState {
  txDate: string
  amount: string | number
  subjectId: number
  subjectName?: string
  l3SubjectId: number | null
  l3SubjectName?: string
  accountId: number | null
  accountName?: string
  toAccountId: number | null
  toAccountName?: string
  note: string
  tagIds: number[]
  splits: SplitInput[]
  [key: string]: any
}

export interface ValidationContext {
  /** 现存科目 id 集合（可选；给了就做外键预校验） */
  subjectIds?: Set<number> | number[]
  /** 现存账户 id 集合（可选） */
  accountIds?: Set<number> | number[]
}

function hasId(set: Set<number> | number[] | undefined, id: number): boolean {
  if (!set) return true
  return set instanceof Set ? set.has(id) : set.includes(id)
}

export interface ValidateArgs {
  form: TxFormState
  type: string
  splitMode?: boolean
  ctx?: ValidationContext
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
  /** 校验通过后的有效金额（分拆模式下 = 分项合计） */
  amount: number
}

/**
 * 提交前校验。返回全部错误（不是第一个），调用方决定怎么提示；
 * 只要 `ok === false` 就绝不能发请求。
 */
export function validateTransactionForm(args: ValidateArgs): ValidationResult {
  const { form, type, ctx } = args
  const splitMode = !!args.splitMode && type === 'expense'
  const errors: string[] = []
  let amount = 0

  // ---- 日期 ----
  if (!isValidDateStr(form.txDate)) {
    errors.push('日期必须是有效的 YYYY-MM-DD')

  }

  // ---- 金额 ----
  const amountField = amountFieldFor(type)
  const rawAmount = (form as any)[amountField]

  if (splitMode) {
    const splits = Array.isArray(form.splits) ? form.splits : []
    if (splits.length === 0) {
      errors.push('分拆模式至少需要一条分项')
    }
    let sum = 0
    splits.forEach((s, i) => {
      const p = parseNumberField(s.amount)
      if (!p.present) errors.push(`第 ${i + 1} 个分项未填金额`)
      else if (!p.valid || p.value <= 0) errors.push(`第 ${i + 1} 个分项金额必须大于 0`)
      else sum += p.value
      if (!s.subjectId || s.subjectId <= 0) errors.push(`第 ${i + 1} 个分项未选择科目`)
      else if (!hasId(ctx?.subjectIds, s.subjectId)) errors.push(`第 ${i + 1} 个分项的科目不存在`)
    })
    sum = round2(sum)
    const head = parseNumberField(rawAmount)
    if (head.present && head.valid) {
      // 表头金额与分项合计必须一致，否则分录贷方与 transactions.amount 脱钩（JE-10 同源）
      if (Math.abs(round2(head.value) - sum) >= 0.005) {
        errors.push(`分拆合计 ¥${sum.toFixed(2)} 与金额 ¥${round2(head.value).toFixed(2)} 不一致`)
      }
    }
    amount = sum
    if (sum <= 0) errors.push('分拆合计必须大于 0')
  } else {
    const p = parseNumberField(rawAmount)
    if (!p.present) {
      errors.push('请填写金额')
    } else if (!p.valid || p.value <= 0) {
      errors.push('金额必须是大于 0 的有效数字')
    } else {
      amount = round2(p.value)
    }
  }

  // ---- 科目（UI-05：不许回填默认科目） ----
  if (!splitMode && SUBJECT_REQUIRED.has(type)) {
    const sid = Number(form.subjectId) || 0
    if (sid <= 0) {
      errors.push('请选择科目')
    } else if (!hasId(ctx?.subjectIds, sid)) {
      errors.push('所选科目不存在，请重新选择')
    }
  }

  // ---- 三级明细 ----
  if (L3_REQUIRED.has(type)) {
    const l3 = Number(form.l3SubjectId) || 0
    if (l3 <= 0) {
      errors.push(type === 'asset_dispose' ? '请选择要处置的资产' : '请选择三级明细')
    } else if (!hasId(ctx?.accountIds, l3)) {
      errors.push('所选明细账户不存在')
    }
  }

  // ---- 资金账户 ----
  if (!ACCOUNT_OPTIONAL.has(type)) {
    const aid = Number(form.accountId) || 0
    if (aid <= 0) {
      errors.push('请选择账户')
    } else if (!hasId(ctx?.accountIds, aid)) {
      errors.push('所选账户不存在')
    }
  }

  if (type === 'transfer') {
    const to = Number(form.toAccountId) || 0
    if (to <= 0) errors.push('请选择转入账户')
    else if (!hasId(ctx?.accountIds, to)) errors.push('转入账户不存在')
    else if (to === (Number(form.accountId) || 0)) errors.push('转入账户不能与转出账户相同')
  }

  if (type === 'credit_card_repay') {
    const to = Number(form.toAccountId) || 0
    if (to <= 0) errors.push('请选择还款账户')
    else if (!hasId(ctx?.accountIds, to)) errors.push('还款账户不存在')
  }

  // ---- 类型专属 ----
  if (type === 'salary') {
    const tax = parseNumberField(form.taxAmount)
    const social = parseNumberField(form.socialAmount)
    if (tax.present && (!tax.valid || tax.value < 0)) errors.push('个税必须是不小于 0 的数字')
    if (social.present && (!social.valid || social.value < 0)) errors.push('社保公积金必须是不小于 0 的数字')
    if (tax.present && tax.valid && social.present && social.valid && amount > 0) {
      if (round2(tax.value + social.value) >= amount) errors.push('个税 + 社保必须小于税前总额')
    }
  }

  if (type === 'loan_repay') {
    const interest = parseNumberField(form.interestAmount)
    const principal = parseNumberField(form.principalAmount)
    if (interest.present && (!interest.valid || interest.value < 0)) errors.push('利息必须是不小于 0 的数字')
    if (principal.present && (!principal.valid || principal.value < 0)) errors.push('本金必须是不小于 0 的数字')
    if (amount > 0) {
      const interestV = interest.valid ? interest.value : 0
      if (interest.present && principal.present && interest.valid && principal.valid) {
        if (Math.abs(round2(interestV + principal.value) - amount) >= 0.005) {
          errors.push('本金 + 利息必须等于还款总额')
        }
      } else if (interest.present && interest.valid && round2(amount - interestV) <= 0) {
        errors.push('利息不能大于等于还款总额')
      } else if (!interest.present && principal.present && principal.valid) {
        // 填了本金没填利息 = 声明「无息」，本金必须正好等于还款总额，否则会静默存错数
        if (Math.abs(round2(principal.value) - amount) >= 0.005) {
          errors.push('未填利息时，本金必须等于还款总额')
        }
      }
    }
  }

  if (type === 'prepaid_amortize') {
    const deposit = parseNumberField(form.depositAmount)
    const prepaid = parseNumberField(form.prepaidAmount)
    if (deposit.present && (!deposit.valid || deposit.value < 0)) errors.push('押金必须是不小于 0 的数字')
    if (prepaid.present && (!prepaid.valid || prepaid.value < 0)) errors.push('预付金额必须是不小于 0 的数字')
    if (amount > 0) {
      const d = deposit.valid ? deposit.value : 0
      const p = prepaid.valid ? prepaid.value : 0
      if (round2(d + p) > amount + 0.005) errors.push('押金 + 预付不能超过付款总额')
    }
  }

  if (type === 'asset_dispose') {
    const proceeds = parseNumberField(form.disposalProceeds)
    if (!proceeds.present) errors.push('请填写处置收入')
    else if (!proceeds.valid || proceeds.value < 0) errors.push('处置收入必须是不小于 0 的数字')
  }

  if (type === 'asset_purchase') {
    const months = parseNumberField(form.depreciationMonths)
    if (months.present && (!months.valid || months.value <= 0)) errors.push('折旧年限必须是大于 0 的整数月')
  }

  if (type === 'investment_sell') {
    const qty = parseNumberField(form.quantity)
    if (qty.present && (!qty.valid || qty.value <= 0)) errors.push('卖出数量必须大于 0')
  }

  return { ok: errors.length === 0, errors, amount }
}

export interface BuildPayloadArgs extends ValidateArgs {}

/**
 * 构造 `JournalEntryBuilder.process()` 需要的入参。
 * 校验不通过直接抛错 —— 不存在「填错也发请求」的路径。
 */
export function buildPayload(args: BuildPayloadArgs): any {
  const { form, type } = args
  const v = validateTransactionForm(args)
  if (!v.ok) throw new Error(v.errors[0])

  const splitMode = !!args.splitMode && type === 'expense'
  const amountField = amountFieldFor(type)
  const main = round2(parseNumberField((form as any)[amountField]).value)

  const p: any = {
    txType: type,
    txDate: form.txDate,
    amount: splitMode ? v.amount : main,
    // UI-05: 未选就是 0，交由上层校验拦下；不再回填「第一个二级支出科目」
    subjectId: Number(form.subjectId) || 0,
    l3SubjectId: form.l3SubjectId ? Number(form.l3SubjectId) : null,
    accountId: form.accountId ? Number(form.accountId) : null,
    toAccountId: form.toAccountId ? Number(form.toAccountId) : null,
    note: form.note || null,
    // 始终传数组：「未传 = 不动标签」「传空数组 = 清空标签」，两者必须可区分（D5）
    tagIds: Array.isArray(form.tagIds) ? [...form.tagIds] : [],
    splits: splitMode
      ? form.splits.map(s => ({ subjectId: Number(s.subjectId) || 0, amount: round2(parseNumberField(s.amount).value) }))
      : undefined,
  }

  // 类型专属数值字段：只写填了的，且必须是有限数
  const numericFields: Record<string, 'float' | 'int'> = {
    grossAmount: 'float', taxAmount: 'float', socialAmount: 'float',
    quantity: 'float', unitPrice: 'float',
    interestAmount: 'float', principalAmount: 'float',
    depositAmount: 'float', prepaidAmount: 'float',
    depreciationMonths: 'int', residualValue: 'float',
    disposalProceeds: 'float', originalCost: 'float', marketValue: 'float',
  }
  for (const [key, kind] of Object.entries(numericFields)) {
    const parsed = parseNumberField((form as any)[key])
    if (!parsed.present || !parsed.valid) continue
    p[key] = kind === 'int' ? Math.trunc(parsed.value) : parsed.value
  }
  if (form.disposalReason) p.disposalReason = form.disposalReason
  // 资产购置：把「资产名称」透给 builder —— 否则账户名/折旧配置名只能用备注或科目名
  if (type === 'asset_purchase') {
    const name = String(form.l3SubjectName ?? '').trim()
    if (name) p.assetName = name
  }
  return p
}

export type SubmitStatus = 'busy' | 'invalid' | 'saved' | 'unchanged' | 'error'

export interface SubmitResult {
  status: SubmitStatus
  errors?: string[]
  message?: string
  payload?: any
}

export interface SubmitArgs extends ValidateArgs {
  /** 读取提交锁（UI-06） */
  isSaving?: () => boolean
  /** 写提交锁。成功时**保持 true**，由导航完成方负责放锁。 */
  setSaving?: (v: boolean) => void
  /**
   * 编辑态的「打开时快照」。给了就会做无改动判定：
   * 生成出的 payload 与它完全一致时直接返回 `unchanged`，**不发请求**。
   * 这既避免了「没改也重建分录」的副作用，也挡住了 `valuation_adjust`
   * 那种「重算差值为 0 → builder 抛『估值未发生变化』」的假错误。
   */
  originalPayload?: any
  submit: (payload: any) => Promise<unknown> | unknown
}

/** 稳定序列化：键排序、丢弃 undefined，用于比较两个 payload 是否等价。 */
function canonicalJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** 两个 payload 是否语义等价（键序、undefined 键、数组顺序无关项都不影响）。 */
export function payloadEquals(a: any, b: any): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

/**
 * 表单提交：加锁 → 校验 → 发请求。
 * 语义保证：
 *   - 已持锁时返回 `busy`，不会重复发请求（UI-06 双击两笔）；
 *   - 校验失败返回 `invalid` 并放锁，绝不调用 `submit`（UI-04/UI-05）；
 *   - `saved` 时**不放锁**，导航期间仍持锁；
 *   - `submit` 抛错时返回 `error` 并放锁。
 */
export async function submitTransactionForm(args: SubmitArgs): Promise<SubmitResult> {
  if (args.isSaving?.()) return { status: 'busy' }
  // 先上锁再校验：避免校验期间的第二次点击穿透（同步执行，无 await 间隙）
  args.setSaving?.(true)

  const v = validateTransactionForm(args)
  if (!v.ok) {
    args.setSaving?.(false)
    return { status: 'invalid', errors: v.errors }
  }

  let payload: any
  try {
    payload = buildPayload(args)
  } catch (e: any) {
    args.setSaving?.(false)
    return { status: 'invalid', errors: [e?.message || String(e)] }
  }

  // 编辑态无改动：不发请求（避免重建分录 / 触发「估值未发生变化」这类假错误）
  if (args.originalPayload !== undefined && payloadEquals(payload, args.originalPayload)) {
    args.setSaving?.(false)
    return { status: 'unchanged', payload }
  }

  try {
    await args.submit(payload)
    return { status: 'saved', payload }
  } catch (e: any) {
    args.setSaving?.(false)
    return { status: 'error', message: e?.message || String(e), payload }
  }
}

// ---------------------------------------------------------------------------
// 编辑态回填（R4 P1：只回填 9 个字段 → 工资/估值/处置/还款等类型存不进去或存错数）
// ---------------------------------------------------------------------------

export interface LoadedEntry {
  subjectId: number
  l3SubjectId?: number | null
  direction: 'debit' | 'credit' | string
  amount: number
}

export interface LoadedEditSource {
  tx: {
    id?: number
    txType: string
    txDate: string
    amount: number
    subjectId: number
    l3SubjectId?: number | null
    accountId?: number | null
    toAccountId?: number | null
    note?: string | null
  }
  /** journal_entries（用于反推个税/社保/待摊/押金/利息/资产原值） */
  entries?: LoadedEntry[]
  /** split_transactions */
  splits?: { subjectId: number; amount: number; l3SubjectId?: number | null }[]
  tagIds?: number[]
  /** investment_lots（investment_buy 回填数量/单价） */
  lot?: { quantity: number; unitCost: number } | null
  /** depreciation_configs（asset_purchase 回填年限/残值） */
  depreciationConfig?: { usefulMonths: number; residualValue: number } | null
  /** 科目 id → code（识别 50801/50803/50804/14100/14200 这些系统科目） */
  subjectCodes?: Map<number, string> | Record<string, string>
  /** 科目 id → 显示名（`code name`） */
  subjectLabels?: Map<number, string> | Record<string, string>
  /** 账户 id → 名字 */
  accountNames?: Map<number, string> | Record<string, string>
}

export interface EditFormState {
  type: string
  splitMode: boolean
  form: TxFormState & Record<string, any>
}

function mapGet<K, V>(source: Map<K, V> | Record<string, V> | undefined, key: K): V | undefined {
  if (!source) return undefined
  if (source instanceof Map) return source.get(key)
  return (source as Record<string, V>)[String(key)]
}

/**
 * 从「库里的交易 + 分录 + 分拆 + 标签 + 批次/折旧配置」重建表单状态。
 *
 * 为什么必须读分录：`transactions` 只存 `amount`，工资的个税/社保、还款的利息、
 * 预付的待摊/押金、处置的资产原值都只体现在 `journal_entries` 里。
 * 不回填 → 编辑后按空值重建 → **静默把原交易覆盖成错的**（R4 的实测）。
 */
export function buildEditFormState(src: LoadedEditSource): EditFormState {
  const tx = src.tx
  const type = String(tx.txType || 'expense')
  const entries = Array.isArray(src.entries) ? src.entries : []

  const idToCode = new Map<number, string>()
  const codeToId = new Map<string, number>()
  if (src.subjectCodes instanceof Map) {
    for (const [id, code] of src.subjectCodes) { idToCode.set(Number(id), String(code)); codeToId.set(String(code), Number(id)) }
  } else if (src.subjectCodes) {
    for (const [idStr, code] of Object.entries(src.subjectCodes)) {
      idToCode.set(Number(idStr), String(code)); codeToId.set(String(code), Number(idStr))
    }
  }
  void idToCode

  const sumWhere = (pred: (e: LoadedEntry) => boolean): number =>
    round2(entries.filter(pred).reduce((s, e) => s + (Number(e.amount) || 0), 0))
  const debitOfSubjectCode = (code: string): number => {
    const id = codeToId.get(code)
    if (!id) return 0
    return sumWhere(e => Number(e.subjectId) === id && e.direction === 'debit')
  }

  const subjectLabel = (id: number | null | undefined): string => {
    if (!id) return ''
    return mapGet(src.subjectLabels, Number(id)) ?? ''
  }
  const accountName = (id: number | null | undefined): string => {
    if (!id) return ''
    return mapGet(src.accountNames, Number(id)) ?? ''
  }

  const amount = round2(Number(tx.amount) || 0)
  const form: any = {
    txDate: String(tx.txDate ?? defaultTxDate()),
    amount: String(tx.amount ?? ''),
    subjectId: Number(tx.subjectId) || 0,
    subjectName: subjectLabel(tx.subjectId),
    l3SubjectId: tx.l3SubjectId ?? null,
    l3SubjectName: tx.l3SubjectId
      ? (accountName(tx.l3SubjectId) || subjectLabel(tx.l3SubjectId))
      : '',
    accountId: tx.accountId ?? null,
    accountName: accountName(tx.accountId),
    toAccountId: tx.toAccountId ?? null,
    toAccountName: accountName(tx.toAccountId),
    note: tx.note ?? '',
    grossAmount: '',
    taxAmount: '',
    socialAmount: '',
    quantity: '',
    unitPrice: '',
    interestAmount: '',
    principalAmount: '',
    originalCost: '',
    marketValue: '',
    depreciationMonths: '',
    residualValue: '',
    depositAmount: '',
    prepaidAmount: '',
    disposalProceeds: '',
    disposalReason: '',
    tagIds: [...(src.tagIds ?? [])],
    splits: [] as { subjectId: number; subjectName: string; amount: string }[],
  }

  switch (type) {
    case 'salary': {
      form.grossAmount = String(amount)
      form.taxAmount = String(debitOfSubjectCode('50803'))
      form.socialAmount = String(debitOfSubjectCode('50804'))
      break
    }
    case 'loan_repay': {
      const interest = debitOfSubjectCode('50801')
      form.interestAmount = String(interest)
      form.principalAmount = String(round2(amount - interest))
      break
    }
    case 'prepaid_amortize': {
      form.prepaidAmount = String(debitOfSubjectCode('14100'))
      form.depositAmount = String(debitOfSubjectCode('14200'))
      break
    }
    case 'asset_dispose': {
      // transactions.amount 存的是「处置收入」（builder 的 semanticAmount），
      // 资产原值只在分录里：贷方记到被处置资产科目的合计。
      const assetSubjectId = Number(tx.subjectId) || 0
      const originalValue = sumWhere(
        e => Number(e.subjectId) === assetSubjectId && e.direction === 'credit'
      )
      form.amount = String(originalValue > 0 ? originalValue : amount)
      form.disposalProceeds = String(amount)
      break
    }
    case 'valuation_adjust': {
      form.marketValue = String(amount)
      break
    }
    case 'investment_buy': {
      if (src.lot) {
        form.quantity = String(src.lot.quantity)
        form.unitPrice = String(src.lot.unitCost)
      }
      break
    }
    case 'asset_purchase': {
      if (src.depreciationConfig) {
        form.depreciationMonths = String(src.depreciationConfig.usefulMonths)
        form.residualValue = String(src.depreciationConfig.residualValue)
      }
      break
    }
    default:
      break
  }

  const splits = Array.isArray(src.splits) ? src.splits : []
  const splitMode = type === 'expense' && splits.length > 0
  if (splitMode) {
    form.splits = splits.map(s => ({
      subjectId: Number(s.subjectId) || 0,
      subjectName: subjectLabel(s.subjectId),
      amount: String(round2(Number(s.amount) || 0)),
    }))
  }

  return { type, splitMode, form }
}
