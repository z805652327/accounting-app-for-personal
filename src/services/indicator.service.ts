import type { IDatabase } from '@/database'
import type { UserIndicator } from '@/types'
import { BalanceCalculator, type SubjectBalance } from './balance-calculator'

const IND_COLS = `id, name, formula, decimal_places as decimalPlaces, is_active as isActive`

export interface IndicatorResult {
  indicator: UserIndicator
  value: number
  numerator: number
  denominator: number
  formulaDesc: string
}

export class IndicatorService {
  constructor(private db: IDatabase) {}

  async findAll(): Promise<UserIndicator[]> {
    return this.db.query<UserIndicator>(
      `SELECT ${IND_COLS} FROM user_indicators WHERE is_active = 1 ORDER BY id`
    )
  }

  async findById(id: number): Promise<UserIndicator | null> {
    return this.db.queryOne<UserIndicator>(
      `SELECT ${IND_COLS} FROM user_indicators WHERE id = ?`, [id]
    )
  }

  async create(data: {
    name: string
    formula: string
    decimalPlaces?: number
  }): Promise<number> {
    return this.db.insert(
      `INSERT INTO user_indicators (name, formula, decimal_places, is_active)
       VALUES (?, ?, ?, 1)`,
      [data.name, data.formula, data.decimalPlaces ?? 2]
    )
  }

  async update(id: number, data: { name?: string; formula?: string; decimalPlaces?: number }): Promise<void> {
    const fields: string[] = []
    const params: any[] = []
    if (data.name !== undefined) { fields.push('name = ?'); params.push(data.name) }
    if (data.formula !== undefined) { fields.push('formula = ?'); params.push(data.formula) }
    if (data.decimalPlaces !== undefined) { fields.push('decimal_places = ?'); params.push(data.decimalPlaces) }
    if (fields.length === 0) return
    params.push(id)
    await this.db.execute(
      `UPDATE user_indicators SET ${fields.join(', ')} WHERE id = ?`, params
    )
  }

  async toggleActive(id: number, isActive: boolean): Promise<void> {
    await this.db.execute(
      'UPDATE user_indicators SET is_active = ? WHERE id = ?',
      [isActive ? 1 : 0, id]
    )
  }

  async delete(id: number): Promise<void> {
    await this.db.execute('DELETE FROM user_indicators WHERE id = ?', [id])
  }

  /**
   * Evaluate all indicators against a specific year/month.
   *
   * 口径（P2-1）：同一套公式里混用两种口径，必须泾渭分明——
   * - **流量类**（income / expense）：用**期间发生额**（income = credit − debit，
   *   expense = debit − credit），与 `generateIncomeStatement` 完全一致，
   *   所以 6 月的 `TOTAL_INCOME` 只含 6 月，不含 1–5 月累计。
   * - **存量类**（asset / liability / equity）：用**期末余额**（closingBalance），
   *   资产负债率、流动比率这类指标本来就要看累计。
   */
  async evaluate(year: number, month: number): Promise<IndicatorResult[]> {
    const indicators = await this.findAll()
    const calc = new BalanceCalculator(this.db)
    const balances = await calc.calculate(year, month)
    // Subject code + "own" amount (L3 amounts are folded into their L2 parent by
    // BalanceCalculator — subtract them back out so a plain sum never double counts).
    const rows = this.ownRows(balances)

    // Pre-compute system variables
    const totalIncome = rows
      .filter(r => r.subjectType === 'income')
      .reduce((s, r) => s + r.own, 0)
    const totalExpense = rows
      .filter(r => r.subjectType === 'expense')
      .reduce((s, r) => s + r.own, 0)
    const assets = rows
      .filter(r => r.subjectType === 'asset')
      .reduce((s, r) => s + r.own, 0)
    const liabilities = rows
      .filter(r => r.subjectType === 'liability')
      .reduce((s, r) => s + r.own, 0)
    const netAsset = assets - liabilities

    const results: IndicatorResult[] = []
    for (const ind of indicators) {
      try {
        const value = this.evalFormula(ind.formula, rows, {
          totalIncome, totalExpense, netAsset,
        })
        results.push({
          indicator: ind,
          value: Math.round(value * Math.pow(10, ind.decimalPlaces))
            / Math.pow(10, ind.decimalPlaces),
          numerator: 0,
          denominator: 0,
          formulaDesc: ind.formula,
        })
      } catch {
        results.push({
          indicator: ind,
          value: 0,
          numerator: 0,
          denominator: 0,
          formulaDesc: `${ind.formula} (计算错误)`,
        })
      }
    }
    return results
  }

  /**
   * Flatten balances into `{ subjectCode, subjectType, own }` rows where `own` is the
   * subject's own measure (L3 fold undone). Summing `own` over any code prefix yields
   * the correct aggregate at any hierarchy depth.
   *
   * 流量科目取期间发生额，存量科目取期末余额（见 `evaluate` 的口径说明）。
   */
  private ownRows(balances: SubjectBalance[]): {
    subjectCode: string; subjectType: string; own: number
  }[] {
    const measure = (b: SubjectBalance): number => {
      if (b.subjectType === 'income') return b.creditAmount - b.debitAmount
      if (b.subjectType === 'expense') return b.debitAmount - b.creditAmount
      return b.closingBalance
    }
    const foldedByParent = new Map<number, number>()
    for (const b of balances) {
      if (b.level === 3 && b.parentId) {
        foldedByParent.set(b.parentId, (foldedByParent.get(b.parentId) ?? 0) + measure(b))
      }
    }
    return balances.map(b => ({
      subjectCode: b.subjectCode,
      subjectType: b.subjectType,
      own: Math.round((measure(b) - (foldedByParent.get(b.subjectId) ?? 0)) * 100) / 100,
    }))
  }

  /** Simple formula evaluator */
  private evalFormula(
    formula: string,
    rows: { subjectCode: string; own: number }[],
    vars: { totalIncome: number; totalExpense: number; netAsset: number }
  ): number {
    let expr = formula.trim()

    // Resolve SUM(code) — sum balances whose subjectCode starts with the given code
    expr = expr.replace(/SUM\s*\(\s*(\d+)\s*\)/gi, (_, code) => {
      const total = rows
        .filter(r => r.subjectCode.startsWith(code))
        .reduce((s, r) => s + r.own, 0)
      return String(Math.round(total * 100) / 100)
    })

    // Resolve system variables
    expr = expr.replace(/TOTAL_INCOME/gi, String(vars.totalIncome))
    expr = expr.replace(/TOTAL_EXPENSE/gi, String(vars.totalExpense))
    expr = expr.replace(/NET_ASSET/gi, String(vars.netAsset))

    // Safety: only allow digits, operators, parens, decimal points, whitespace
    const sanitized = expr.replace(/\s+/g, '')
    if (!/^[\d+\-*/().]+$/.test(sanitized)) {
      throw new Error(`Invalid expression: ${sanitized}`)
    }

    // Safe eval — only arithmetic
    const result = new Function(`return (${sanitized})`)()
    if (typeof result !== 'number' || !isFinite(result)) {
      throw new Error(`Computation error: ${sanitized}`)
    }
    return result
  }
}
