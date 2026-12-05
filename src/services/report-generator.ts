import type { IDatabase } from '@/database'
import { BalanceCalculator, type SubjectBalance } from './balance-calculator'

export interface BalanceSheetItem {
  name: string
  amount: number
  level: number        // 0=group header, 1=L1, 2=L2
  group?: string       // group identifier for sub-items
  isGroup?: boolean    // true for group header rows
  indent?: boolean     // true for sub-items that should be indented
}

export interface BalanceSheet {
  date: string
  assets: BalanceSheetItem[]
  liabilities: BalanceSheetItem[]
  equity: BalanceSheetItem[]
  totalAssets: number
  totalLiabilities: number
  totalEquity: number
  isBalanced: boolean
}

export interface StatementRow {
  name: string
  amount: number
  level: number
  category: string
  code: string
  expenseType?: string | null
  /**
   * true = 纯展示用的 L1 表头（金额是子项合计，**不计入总额**）。
   * 消费方（Excel 导出 / 页面）据此避免"行相加 ≠ 合计"。
   */
  isHeader?: boolean
}

export interface IncomeStatement {
  period: string
  incomes: StatementRow[]
  expenses: (StatementRow & { expenseType: string | null })[]
  totalIncome: number
  totalExpense: number
  netSurplus: number
  fixedExpense: number
  variableExpense: number
}

export interface CashFlowStatement {
  period: string
  operatingInflows: { name: string; amount: number }[]
  operatingOutflows: { name: string; amount: number }[]
  operatingNet: number
  investingInflows: { name: string; amount: number }[]
  investingOutflows: { name: string; amount: number }[]
  investingNet: number
  financingInflows: { name: string; amount: number }[]
  financingOutflows: { name: string; amount: number }[]
  financingNet: number
  /** 三大活动的分类净额合计（只统计被成功归类的现金流动） */
  netIncrease: number
  /** 期初现金（真实余额，`entry_date < periodStart`） */
  openingCash: number
  /** 期末现金（**真实余额**，`entry_date < periodEnd`，不是 opening + netIncrease 推算值） */
  closingCash: number
  /**
   * 未被分类的现金净变动 = `closingCash − openingCash − netIncrease`。
   * 正常应为 0；非 0 说明有现金流动没进任何一类（例如内部转账、或尚未归类的新业务），
   * 显式暴露出来，方便对账时定位，而不是让 closingCash 跟着一起错。
   */
  unclassifiedNet: number
}

interface SubjectRow {
  id: number
  code: string
  name: string
  level: number
  parentId: number | null
  subjectType: string
  expenseType: string | null
}

/** Round to cents and normalise `-0` to `0` so reports never print "-0". */
const round2 = (n: number): number => {
  const v = Math.round(n * 100) / 100
  return v === 0 ? 0 : v
}
const byCode = (a: { code: string }, b: { code: string }): number => a.code.localeCompare(b.code)

/** Fallback classification when a subject has no `cash_flow_category` configured (RG-05). */
function classifyCashFlow(txType: string): 'operating' | 'investing' | 'financing' | null {
  switch (txType) {
    case 'income':
    case 'expense':
    case 'salary':
    case 'prepaid_amortize':
      return 'operating'
    case 'investment_buy':
    case 'investment_sell':
    case 'asset_purchase':
    case 'asset_dispose':
      return 'investing'
    case 'loan_receive':
    case 'loan_repay':
    case 'credit_card_repay':
      return 'financing'
    // Non-cash or internal:
    case 'transfer':
    case 'valuation_adjust':
    case 'credit_card_spend':
      return null
    // 期初建账是"存量搬入"，不是任何一类现金流（WP-E 若引入独立 tx_type 'opening'，这里直接吃掉）
    case 'opening':
      return null
    default:
      return 'operating'
  }
}

const TX_TYPE_NAMES: Record<string, string> = {
  income: '收入', expense: '支出', salary: '工资', transfer: '转账',
  investment_buy: '投资买入', investment_sell: '投资卖出',
  loan_receive: '借款收入', loan_repay: '还款支出',
  asset_purchase: '购置资产', asset_dispose: '资产处置',
  credit_card_spend: '信用卡消费', credit_card_repay: '信用卡还款',
  prepaid_amortize: '预付摊提', valuation_adjust: '估值调整',
  opening: '期初余额',
}

/** 一笔交易里"非现金腿"的画像，用来给转账判定方向（C-3） */
interface CounterpartLegs {
  category: 'operating' | 'investing' | 'financing' | null
  subjectTypes: Set<string>
  accountTypes: Set<string>
  accountName: string | null
}

/**
 * 转账该不该算现金流（C-3 的判断）：
 * - 两端都是现金账户 → 内部搬运，净额 0，`null`（跳过，避免虚增分类合计）
 * - 一端现金、另一端是**负债账户**（信用卡/借款）→ 这是还卡/还款，属**筹资**活动流出/流入
 * - 一端现金、另一端是**资产账户**（投资、预付、固定资产）→ **投资**活动
 * - 对方科目若配了 `cash_flow_category`（RG-05）以配置为准
 */
function classifyTransferLegs(legs?: CounterpartLegs): 'operating' | 'investing' | 'financing' | null {
  if (!legs) return null
  if (legs.category) return legs.category
  if (legs.subjectTypes.has('liability') || legs.subjectTypes.has('equity')) return 'financing'
  if (legs.subjectTypes.has('asset')) return 'investing'
  if (legs.subjectTypes.has('income') || legs.subjectTypes.has('expense')) return 'operating'
  return null
}

export class ReportGenerator {
  private calculator: BalanceCalculator

  constructor(private db: IDatabase) {
    this.calculator = new BalanceCalculator(db)
  }

  // --- 资产负债表 ---
  async generateBalanceSheet(year: number, month: number): Promise<BalanceSheet> {
    const balances = await this.calculator.calculate(year, month)
    const date = `${year}-${String(month).padStart(2, '0')}`

    // Build subject tree for hierarchical rollup
    const allSubjects = await this.db.query<SubjectRow>(
      'SELECT id, code, name, level, parent_id, subject_type, expense_type FROM accounting_subjects'
    )
    const childrenMap = new Map<number, number[]>()
    for (const s of allSubjects) {
      if (s.parentId) {
        const c = childrenMap.get(s.parentId) || []
        c.push(s.id)
        childrenMap.set(s.parentId, c)
      }
    }
    const balById = new Map<number, SubjectBalance>()
    for (const b of balances) balById.set(b.subjectId, b)

    // BalanceCalculator folds L3 activity into the L2 parent; undo that fold here so
    // the tree rollup below never counts an L3 twice.
    const ownCache = new Map<number, number>()
    function ownBalance(subjectId: number): number {
      const cached = ownCache.get(subjectId)
      if (cached !== undefined) return cached
      const b = balById.get(subjectId)
      let v = b ? b.closingBalance : 0
      for (const childId of childrenMap.get(subjectId) || []) {
        const child = balById.get(childId)
        if (child && child.level === 3) v -= child.closingBalance
      }
      ownCache.set(subjectId, v)
      return v
    }

    const rollupCache = new Map<number, number>()
    function getRolledUpBalance(subjectId: number): number {
      const cached = rollupCache.get(subjectId)
      if (cached !== undefined) return cached
      let total = ownBalance(subjectId)
      for (const childId of childrenMap.get(subjectId) || []) {
        total += getRolledUpBalance(childId)
      }
      const v = round2(total)
      rollupCache.set(subjectId, v)
      return v
    }

    const mapSubject = (b: SubjectRow, overrides?: Partial<BalanceSheetItem>): BalanceSheetItem => ({
      name: b.name,
      amount: getRolledUpBalance(b.id),
      level: b.level,
      indent: false,
      ...overrides,
    })

    function groupHeader(name: string): BalanceSheetItem {
      return { name, amount: 0, level: 0, isGroup: true }
    }

    function indentItem(b: BalanceSheetItem): BalanceSheetItem {
      return { ...b, indent: true }
    }

    /** L2 detail rows of an L1 subject; falls back to the L1 row itself when it has no children. */
    function detailRows(l1: SubjectRow): BalanceSheetItem[] {
      const children = (childrenMap.get(l1.id) || [])
        .map(id => allSubjects.find(s => s.id === id)!)
        .filter(Boolean)
        .sort(byCode)
      if (children.length === 0) {
        return getRolledUpBalance(l1.id) === 0 ? [] : [indentItem(mapSubject(l1))]
      }
      return children.map(c => indentItem(mapSubject(c)))
    }

    // Assets — grouped structure per spec Section 3
    const assetL1s = allSubjects
      .filter(s => s.subjectType === 'asset' && s.level === 1 && !s.code.startsWith('151'))
      .sort(byCode)
    const currentAssetCodes = ['10100', '10200', '10300', '11100', '14100', '14200']
    const investAssetCodes = ['12100']
    const fixedAssetCodes = ['13100']
    const knownAssetCodes = [...currentAssetCodes, ...investAssetCodes, ...fixedAssetCodes]

    const currentAssets = assetL1s.filter(s => currentAssetCodes.includes(s.code)).map(s => indentItem(mapSubject(s)))
    const investAssets = assetL1s.filter(s => investAssetCodes.includes(s.code)).map(s => indentItem(mapSubject(s)))
    const otherAssets = assetL1s
      .filter(s => !knownAssetCodes.includes(s.code))
      .map(s => indentItem(mapSubject(s)))

    // Fixed assets — 原值明细 / 累计折旧明细 / 净值（只把净值计入合计，RG-01）
    const fixedOriginals = assetL1s.filter(s => fixedAssetCodes.includes(s.code))
    const fixedDetail: BalanceSheetItem[] = fixedOriginals.flatMap(detailRows)

    const depL1s = allSubjects
      .filter(s => s.code.startsWith('151') && s.level === 1)
      .sort(byCode)
    const depDetail: BalanceSheetItem[] = depL1s.flatMap(detailRows)

    const fixedOriginTotal = round2(fixedOriginals.reduce((s, a) => s + getRolledUpBalance(a.id), 0))
    // 累计折旧 sits on asset-type subjects as a credit balance ⇒ negative; take abs before subtracting.
    const depTotal = round2(Math.abs(depL1s.reduce((s, a) => s + getRolledUpBalance(a.id), 0)))
    const fixedAssetNet = round2(fixedOriginTotal - depTotal)

    const assets: BalanceSheetItem[] = [
      groupHeader('流动资产'),
      ...currentAssets,
      groupHeader('投资资产'),
      ...investAssets,
      groupHeader('固定资产原值'),
      ...fixedDetail,
      groupHeader('减：累计折旧'),
      ...depDetail,
      { name: '固定资产（净值）', amount: fixedAssetNet, level: 1 },
    ]
    if (otherAssets.length > 0) {
      assets.push(groupHeader('其他资产'), ...otherAssets)
    }

    /**
     * 分组标题与紧随其后的明细同名时去掉标题。
     * 例：`groupHeader('投资资产')` + 12100 的明细行「投资资产」→ 报表上两行同名，
     * 一行是标题（旧实现还带个 ¥0.00），读起来像"投资资产被清零"。
     */
    const dropRedundantGroupHeaders = (items: BalanceSheetItem[]): BalanceSheetItem[] =>
      items.filter((it, i) => {
        const next = items[i + 1]
        return !(it.isGroup && next && !next.isGroup && next.name === it.name)
      })

    // Liabilities — grouped
    const liabilityL1s = allSubjects
      .filter(s => s.subjectType === 'liability' && s.level === 1)
      .sort(byCode)
    const shortTermCodes = ['20100', '20200', '21100']
    const longTermCodes = ['22100']
    const shortTerm = liabilityL1s.filter(s => shortTermCodes.includes(s.code)).map(s => indentItem(mapSubject(s)))
    const longTerm = liabilityL1s.filter(s => longTermCodes.includes(s.code)).map(s => indentItem(mapSubject(s)))
    const otherLiabilities = liabilityL1s
      .filter(s => !shortTermCodes.includes(s.code) && !longTermCodes.includes(s.code))
      .map(s => indentItem(mapSubject(s)))

    const liabilities: BalanceSheetItem[] = [
      groupHeader('流动负债'),
      ...shortTerm,
      groupHeader('长期负债'),
      ...longTerm,
    ]
    if (otherLiabilities.length > 0) {
      liabilities.push(groupHeader('其他负债'), ...otherLiabilities)
    }

    // Equity
    const equityL1s = allSubjects
      .filter(s => s.subjectType === 'equity' && s.level === 1)
      .sort(byCode)
    const equity: BalanceSheetItem[] = equityL1s.map(s => mapSubject(s))

    const incomeTotal = round2(allSubjects
      .filter(s => s.subjectType === 'income' && s.level === 1)
      .reduce((sum, s) => sum + getRolledUpBalance(s.id), 0))
    const expenseTotal = round2(allSubjects
      .filter(s => s.subjectType === 'expense' && s.level === 1)
      .reduce((sum, s) => sum + getRolledUpBalance(s.id), 0))
    /** 累计损益（收入 − 支出，期末余额口径）。年末结账不会清零损益科目，所以这里是累计值 */
    const cumulativePnl = round2(incomeTotal - expenseTotal)

    /**
     * 「本期结余」= 累计损益 + 302 账面余额（**派生值 + 账户余额**，P0 年末结账不平）。
     *
     * 302（本期结余）在这个 app 里承担"已结转损益"的对手方：
     * - 结账前 302 = 0          → 本行 = 6800 + 0      = 6800（未结转损益全部计入净资产）
     * - 结账后 302 = −6800      → 本行 = 6800 + (−6800) = 0（损益已被 301 吸收，不能重复计）
     * - 手工在 302 上记过账时同样自洽。
     *
     * 旧写法无条件把本行覆盖成 `累计损益`：结账后 302 的 −6800 被丢掉 →
     * 净资产 = 11800 + 6800 = 18600，资产负债表立刻不平（桌面端实测）。
     *
     * 因此这里**只覆盖这一个派生行**，301 / 303 等其它权益行保持真实余额；
     * 恒等式：净资产合计 === 301余额 + 302余额 + 累计损益（其余权益行按账面值相加）。
     */
    const surplus302 = equityL1s.find(s => s.code === '30200')
      ?? equityL1s.find(s => s.name === '本期结余')
    const balance302 = surplus302 ? getRolledUpBalance(surplus302.id) : 0
    const currentSurplus = round2(cumulativePnl + balance302)

    if (surplus302) {
      const row = equity[equityL1s.indexOf(surplus302)]
      if (row) row.amount = currentSurplus
    } else {
      equity.push({ name: '本期结余', amount: currentSurplus, level: 1 })
    }

    // 合计只累加 L1 层次的项目，固定资产只算净值一次（明细行仅供展示）
    const totalAssets = round2(
      currentAssets.reduce((s, a) => s + a.amount, 0)
      + investAssets.reduce((s, a) => s + a.amount, 0)
      + otherAssets.reduce((s, a) => s + a.amount, 0)
      + fixedAssetNet
    )
    const totalLiabilities = round2(
      shortTerm.reduce((s, l) => s + l.amount, 0)
      + longTerm.reduce((s, l) => s + l.amount, 0)
      + otherLiabilities.reduce((s, l) => s + l.amount, 0)
    )
    const totalEquity = round2(equity.reduce((s, e) => s + e.amount, 0))

    return {
      date,
      assets: dropRedundantGroupHeaders(assets),
      liabilities: dropRedundantGroupHeaders(liabilities),
      equity,
      totalAssets,
      totalLiabilities,
      totalEquity,
      isBalanced: Math.abs(totalAssets - totalLiabilities - totalEquity) < 0.01,
    }
  }

  // --- 利润表 ---
  async generateIncomeStatement(year: number, month: number): Promise<IncomeStatement> {
    // Period activity only — opening balances must not leak into the P&L (RG-02)
    const balances = await this.calculator.calculate(year, month, false)
    const period = `${year}-${String(month).padStart(2, '0')}`

    const allSubjects = await this.db.query<SubjectRow>(
      'SELECT id, code, name, level, parent_id, subject_type, expense_type FROM accounting_subjects WHERE is_active = 1'
    )
    const byId = new Map<number, SubjectRow>()
    const childrenMap = new Map<number, number[]>()
    for (const s of allSubjects) {
      byId.set(s.id, s)
      if (s.parentId) {
        const c = childrenMap.get(s.parentId) || []
        c.push(s.id)
        childrenMap.set(s.parentId, c)
      }
    }
    const balById = new Map<number, SubjectBalance>()
    for (const b of balances) balById.set(b.subjectId, b)

    const periodAmount = (subjectId: number, type: string): number => {
      const b = balById.get(subjectId)
      if (!b) return 0
      // Income: credit − debit. Expense: debit − credit. (both positive when normal)
      return type === 'income' ? b.creditAmount - b.debitAmount : b.debitAmount - b.creditAmount
    }

    const l1s = allSubjects
      .filter(s => (s.subjectType === 'income' || s.subjectType === 'expense') && s.level === 1)
      .sort(byCode)

    const incomes: StatementRow[] = []
    const expenses: (StatementRow & { expenseType: string | null })[] = []
    let totalIncome = 0
    let totalExpense = 0
    let fixedExpense = 0

    for (const l1 of l1s) {
      const children = (childrenMap.get(l1.id) || [])
        .map(id => byId.get(id)!)
        .filter(s => s && s.level >= 2)
        .sort(byCode)
      const isIncome = l1.subjectType === 'income'

      // L1 own activity (normally 0 — entries are booked on L2/L3)
      let l1Total = periodAmount(l1.id, l1.subjectType)

      // L3 amounts are already folded into their L2 parent by BalanceCalculator
      const detailSubjects = children.filter(c => c.level === 2)
      const hasDetail = detailSubjects.length > 0

      for (const child of detailSubjects) {
        const amt = round2(periodAmount(child.id, l1.subjectType))
        l1Total += amt
        const row: StatementRow = {
          name: child.name, amount: amt, level: 2,
          category: child.code.substring(0, 3), code: child.code,
          expenseType: child.expenseType,
        }
        if (isIncome) {
          totalIncome += amt
          incomes.push(row)
        } else {
          totalExpense += amt
          if (child.expenseType === 'fixed') fixedExpense += amt
          expenses.push({ ...row, expenseType: child.expenseType })
        }
      }

      l1Total = round2(l1Total)

      // L1 header: display only, unless the L1 has no L2 children (then it carries the amounts)
      if (hasDetail) {
        const header: StatementRow = {
          name: l1.name, amount: l1Total, level: 1,
          category: l1.code, code: l1.code,
          expenseType: l1.expenseType,
          isHeader: true,   // 纯展示：金额=子项合计，不计入 totalIncome/totalExpense
        }
        if (isIncome) {
          incomes.push(header)
        } else {
          expenses.push({ ...header, expenseType: l1.expenseType })
        }
      } else {
        const row: StatementRow = {
          name: l1.name, amount: l1Total, level: 1,
          category: l1.code, code: l1.code,
          expenseType: l1.expenseType,
          isHeader: false,
        }
        if (isIncome) {
          totalIncome += l1Total
          incomes.push(row)
        } else {
          totalExpense += l1Total
          if (l1.expenseType === 'fixed') fixedExpense += l1Total
          expenses.push({ ...row, expenseType: l1.expenseType })
        }
      }
    }

    // RG-06: order by code, header immediately before its own children
    incomes.sort((a, b) => a.code.localeCompare(b.code) || a.level - b.level)
    expenses.sort((a, b) => a.code.localeCompare(b.code) || a.level - b.level)

    totalIncome = round2(totalIncome)
    totalExpense = round2(totalExpense)
    fixedExpense = round2(fixedExpense)
    const variableExpense = round2(totalExpense - fixedExpense)

    return {
      period,
      incomes, expenses,
      totalIncome,
      totalExpense,
      netSurplus: round2(totalIncome - totalExpense),
      fixedExpense,
      variableExpense,
    }
  }

  // --- 现金流量表 ---
  async generateCashFlow(year: number, month: number): Promise<CashFlowStatement> {
    const period = `${year}-${String(month).padStart(2, '0')}`
    const periodStart = `${period}-01`
    const nextMonth = month === 12 ? 1 : month + 1
    const nextYear = month === 12 ? year + 1 : year
    const periodEnd = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`

    // Get all cash accounts (cash, checking, money market)
    interface CashAccountRow { id: number; subjectCode: string; name: string }
    const cashAccounts = await this.db.query<CashAccountRow>(
      "SELECT id, subject_code, name FROM accounts WHERE subject_code LIKE '101%' OR subject_code LIKE '102%' OR subject_code LIKE '103%'"
    )
    const cashAccountIds = cashAccounts.map(a => a.id)
    if (cashAccountIds.length === 0) {
      return { period, operatingInflows: [], operatingOutflows: [], operatingNet: 0,
        investingInflows: [], investingOutflows: [], investingNet: 0,
        financingInflows: [], financingOutflows: [], financingNet: 0,
        netIncrease: 0, openingCash: 0, closingCash: 0, unclassifiedNet: 0 }
    }

    // Get all journal entries for cash accounts in the period (soft-deleted transactions excluded, RG-03)
    const placeholders = cashAccountIds.map(() => '?').join(',')
    interface EntryRow {
      id: number; accountId: number | null; subjectId: number; direction: string;
      amount: number; entryDate: string; cashFlowCategory: string | null;
      txType: string; transactionId: number
    }
    const entries = await this.db.query<EntryRow>(
      `SELECT je.id, je.account_id, je.subject_id, je.direction, je.amount, je.entry_date,
              s.cash_flow_category, t.tx_type, je.transaction_id
       FROM journal_entries je
       JOIN accounting_subjects s ON je.subject_id = s.id
       JOIN transactions t ON je.transaction_id = t.id
       WHERE je.account_id IN (${placeholders})
         AND t.is_deleted = 0
         AND je.entry_date >= ? AND je.entry_date < ?
       ORDER BY je.entry_date`,
      [...cashAccountIds, periodStart, periodEnd]
    )

    // RG-05: prefer the category configured on the subject of the *non-cash* leg.
    // Also harvest the shape of those legs so `transfer` can be classified (C-3).
    interface CategoryRow {
      transactionId: number
      cashFlowCategory: string | null
      subjectType: string
      accountType: string | null
      accountName: string | null
    }
    const categoryRows = await this.db.query<CategoryRow>(
      `SELECT je.transaction_id, s.cash_flow_category, s.subject_type,
              a.account_type, a.name AS account_name
       FROM journal_entries je
       JOIN accounting_subjects s ON je.subject_id = s.id
       JOIN transactions t ON je.transaction_id = t.id
       LEFT JOIN accounts a ON a.id = je.account_id
       WHERE t.is_deleted = 0
         AND je.entry_date >= ? AND je.entry_date < ?
         AND (je.account_id IS NULL OR je.account_id NOT IN (${placeholders}))`,
      [periodStart, periodEnd, ...cashAccountIds]
    )
    const categoryByTx = new Map<number, 'operating' | 'investing' | 'financing'>()
    const counterpartByTx = new Map<number, CounterpartLegs>()
    for (const row of categoryRows) {
      const txId = Number(row.transactionId)
      const cat = row.cashFlowCategory as 'operating' | 'investing' | 'financing' | null
      if (cat && !categoryByTx.has(txId)) categoryByTx.set(txId, cat)

      let legs = counterpartByTx.get(txId)
      if (!legs) {
        legs = { category: null, subjectTypes: new Set(), accountTypes: new Set(), accountName: null }
        counterpartByTx.set(txId, legs)
      }
      if (cat && !legs.category) legs.category = cat
      if (row.subjectType) legs.subjectTypes.add(row.subjectType)
      if (row.accountType) legs.accountTypes.add(row.accountType)
      if (!legs.accountName && row.accountName) legs.accountName = row.accountName
    }

    const operatingIn: { name: string; amount: number }[] = []
    const operatingOut: { name: string; amount: number }[] = []
    const investingIn: { name: string; amount: number }[] = []
    const investingOut: { name: string; amount: number }[] = []
    const financingIn: { name: string; amount: number }[] = []
    const financingOut: { name: string; amount: number }[] = []

    for (const e of entries) {
      const txId = Number(e.transactionId)
      // Subject config wins (RG-05) → 转账按对方腿判定 (C-3) → txType 兜底
      const cfCat = categoryByTx.get(txId)
        ?? (e.txType === 'transfer' ? classifyTransferLegs(counterpartByTx.get(txId)) : null)
        ?? classifyCashFlow(e.txType)
      if (!cfCat) continue // internal transfers, valuation, credit_card_spend

      const baseName = TX_TYPE_NAMES[e.txType] || e.txType
      const cpName = counterpartByTx.get(txId)?.accountName
      const name = e.txType === 'transfer' && cpName ? `${baseName}（${cpName}）` : baseName
      const item = { name, amount: e.amount }
      const isInflow = e.direction === 'debit' // cash increases on debit

      if (cfCat === 'operating') {
        if (isInflow) operatingIn.push(item)
        else operatingOut.push(item)
      } else if (cfCat === 'investing') {
        if (isInflow) investingIn.push(item)
        else investingOut.push(item)
      } else if (cfCat === 'financing') {
        if (isInflow) financingIn.push(item)
        else financingOut.push(item)
      }
    }

    const operatingNet = round2(this.sum(operatingIn) - this.sum(operatingOut))
    const investingNet = round2(this.sum(investingIn) - this.sum(investingOut))
    const financingNet = round2(this.sum(financingIn) - this.sum(financingOut))
    const netIncrease = round2(operatingNet + investingNet + financingNet)

    // 期初 / 期末现金都用现金账户的**真实余额**查（C-3）。
    // closingCash 绝不能用 opening + netIncrease 推算：一旦有现金流动没进入分类
    // （例如内部转账、新业务类型），推算值会与真实余额脱钩，还会让相邻月份对不上账。
    const openingCash = await this.getCashBalance(cashAccountIds, periodStart)
    const closingCash = await this.getCashBalance(cashAccountIds, periodEnd)
    const unclassifiedNet = round2(closingCash - openingCash - netIncrease)

    return { period,
      operatingInflows: operatingIn, operatingOutflows: operatingOut, operatingNet,
      investingInflows: investingIn, investingOutflows: investingOut, investingNet,
      financingInflows: financingIn, financingOutflows: financingOut, financingNet,
      netIncrease, openingCash, closingCash, unclassifiedNet,
    }
  }

  private sum(items: { amount: number }[]): number {
    return round2(items.reduce((s, i) => s + i.amount, 0))
  }

  private async getCashBalance(accountIds: number[], beforeDate: string): Promise<number> {
    const placeholders = accountIds.map(() => '?').join(',')
    const result = await this.db.queryOne<{ bal: number | null }>(
      `SELECT SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) as bal
       FROM journal_entries je
       JOIN transactions t ON t.id = je.transaction_id
       WHERE t.is_deleted = 0
         AND je.account_id IN (${placeholders})
         AND je.entry_date < ?`,
      [...accountIds, beforeDate]
    )
    return round2(result?.bal ?? 0)
  }
}
