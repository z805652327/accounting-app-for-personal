import type { IDatabase } from '@/database'
import type { Account, AccountType } from '@/types'

export interface AccountWithBalance extends Account {
  balance: number
}

/**
 * RP-06: 资产类账户类型白名单 —— 唯一的「方向判定」口径来源。
 * getBalance 与 transferBalance 都必须走这里，避免两套硬编码白名单漂移。
 * 资产类：借方增加余额；负债类（其余）：贷方增加余额。
 */
export const ASSET_ACCOUNT_TYPES: readonly AccountType[] = [
  'cash', 'checking', 'fixed_deposit', 'money_market', 'receivable',
  'investment', 'fixed_asset', 'prepaid', 'deposit',
]

export function isAssetAccountType(accountType: string | null | undefined): boolean {
  if (!accountType) return false
  return (ASSET_ACCOUNT_TYPES as readonly string[]).includes(accountType)
}

/** RP-05: 可更新列白名单（camelCase 字段 → 物理列名）。白名单外的键一律忽略。 */
export const ACCOUNT_UPDATABLE_COLUMNS: Readonly<Record<string, string>> = {
  name: 'name',
  subjectCode: 'subject_code',
  accountType: 'account_type',
  subjectId: 'subject_id',
  currency: 'currency',
  bankName: 'bank_name',
  cardLastFour: 'card_last_four',
  creditLimit: 'credit_limit',
  maturityDate: 'maturity_date',
  notes: 'notes',
  contractNo: 'contract_no',
  isActive: 'is_active',
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /UNIQUE constraint failed|unique constraint/i.test(msg)
}

export class AccountRepository {
  constructor(private db: IDatabase) {}

  async findAll(): Promise<Account[]> {
    return this.db.query<Account>(
      'SELECT * FROM accounts WHERE is_active = 1 ORDER BY subject_code'
    )
  }

  async findById(id: number): Promise<Account | null> {
    return this.db.queryOne<Account>('SELECT * FROM accounts WHERE id = ?', [id])
  }

  async findBySubjectCode(code: string): Promise<Account | null> {
    return this.db.queryOne<Account>(
      'SELECT * FROM accounts WHERE subject_code = ?', [code]
    )
  }

  /**
   * RP-07: subject_code 是 UNIQUE。先按调用方给的编码插入，撞 UNIQUE
   * （并发下两个请求拿到同一个 next code）时重新取号重试，最多 5 次。
   */
  async create(data: Partial<Account>): Promise<number> {
    const MAX_ATTEMPTS = 5
    let subjectCode = data.subjectCode
    let lastError: unknown

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        return await this.db.insert(
          `INSERT INTO accounts (name, subject_code, account_type, subject_id, currency, bank_name, card_last_four, credit_limit, maturity_date, notes, contract_no)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [data.name!, subjectCode!, data.accountType!, data.subjectId!,
           data.currency || 'CNY', data.bankName || null, data.cardLastFour || null,
           data.creditLimit || null, data.maturityDate || null,
           data.notes || null, data.contractNo || null]
        )
      } catch (err) {
        // 只有「编码撞车」才值得重试；其他错误（FK / NOT NULL）原样抛出。
        if (!isUniqueConstraintError(err) || !data.subjectId) throw err
        lastError = err
        subjectCode = await this.getNextSubjectCode(data.subjectId)
      }
    }
    throw lastError instanceof Error ? lastError : new Error('科目编码分配失败：连续冲突')
  }

  /**
   * RP-05: 列白名单 + 空对象守卫。
   * - `update(id, {})` 不再拼出 `SET WHERE` 语法错误的 SQL，而是直接返回；
   * - `undefined` 视为「未传」→ 跳过，不再 `?? null` 静默清空字段；
   * - 白名单外的键（id / createdAt / 派生字段）一律忽略。
   */
  async update(id: number, data: Partial<Account>): Promise<void> {
    const fields: string[] = []
    const values: any[] = []

    for (const [key, value] of Object.entries(data ?? {})) {
      if (value === undefined) continue
      const col = ACCOUNT_UPDATABLE_COLUMNS[key]
      if (!col) continue
      fields.push(`${col} = ?`)
      values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value)
    }

    if (fields.length === 0) return

    values.push(id)
    await this.db.execute(
      `UPDATE accounts SET ${fields.join(', ')} WHERE id = ?`, values
    )
  }

  /**
   * RP-04: 余额必须排除已软删除交易的会计分录（JOIN transactions 过滤 is_deleted = 0）。
   * 方向由 isAssetAccountType 统一判定。
   */
  async getBalance(accountId: number): Promise<number> {
    const account = await this.findById(accountId)
    if (!account) return 0

    const isAsset = isAssetAccountType(account.accountType)

    const result = await this.db.queryOne<{dr: number | null, cr: number | null}>(
      `SELECT
         SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) as dr,
         SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) as cr
       FROM journal_entries je
       LEFT JOIN transactions t ON t.id = je.transaction_id
       WHERE je.account_id = ?
         AND (t.id IS NULL OR t.is_deleted = 0)`,
      [accountId]
    )

    const dr = result?.dr ?? 0
    const cr = result?.cr ?? 0
    return isAsset ? dr - cr : cr - dr
  }

  /**
   * RP-04: 一条聚合 SQL 取全部账户余额（原来的 N+1 变成 1 条查询）。
   * 已软删除交易的分录在 CASE 里被排除，不影响账户行本身的可见性。
   */
  async getAllWithBalances(): Promise<AccountWithBalance[]> {
    const rows = await this.db.query<Account & {dr: number | null, cr: number | null}>(
      `SELECT a.*,
         SUM(CASE WHEN je.id IS NOT NULL
                   AND (t.id IS NULL OR t.is_deleted = 0)
                   AND je.direction = 'debit' THEN je.amount ELSE 0 END) as dr,
         SUM(CASE WHEN je.id IS NOT NULL
                   AND (t.id IS NULL OR t.is_deleted = 0)
                   AND je.direction = 'credit' THEN je.amount ELSE 0 END) as cr
       FROM accounts a
       LEFT JOIN journal_entries je ON je.account_id = a.id
       LEFT JOIN transactions t ON t.id = je.transaction_id
       WHERE a.is_active = 1
       GROUP BY a.id
       ORDER BY a.subject_code`
    )

    return rows.map(row => {
      const { dr, cr, ...account } = row
      const debit = dr ?? 0
      const credit = cr ?? 0
      const balance = isAssetAccountType(account.accountType) ? debit - credit : credit - debit
      return { ...(account as Account), balance }
    })
  }

  async getNextSubjectCode(subjectId: number): Promise<string> {
    const parent = await this.db.queryOne<{code: string}>(
      'SELECT code FROM accounting_subjects WHERE id = ?', [subjectId]
    )
    if (!parent) throw new Error('Parent subject not found')
    const prefix = parent.code.substring(0, 5)
    const max = await this.db.queryOne<{max: string}>(
      "SELECT MAX(subject_code) as max FROM accounts WHERE subject_code LIKE ?",
      [prefix + '%']
    )
    if (!max?.max) return prefix + '001'
    // Extract the 3-digit serial from chars 5-7 (0-indexed), in case existing data has longer codes
    const raw = max.max.substring(5, 8)
    const serial = (parseInt(raw, 10) || 0) + 1
    if (serial > 999) throw new Error(`科目编码已用完: ${prefix}，请联系开发者`)
    return prefix + String(serial).padStart(3, '0')
  }

  async softDelete(id: number): Promise<void> {
    await this.db.execute(
      'UPDATE accounts SET is_active = 0 WHERE id = ?', [id]
    )
  }

  /**
   * Transfer balance from one account to another by creating journal entries.
   * Uses the correct debit/credit direction to zero out the source account.
   * RP-06: 方向判定复用 isAssetAccountType，与 getBalance 同一口径。
   */
  async transferBalance(fromAccountId: number, toAccountId: number, amount: number, entryDate: string, subjectId: number, balance: number): Promise<void> {
    const from = await this.findById(fromAccountId)
    if (!from) throw new Error('源账户不存在')
    const isAsset = isAssetAccountType(from.accountType)

    // Determine direction to zero out the source account
    // Positive balance = more debits for assets, more credits for liabilities
    // To zero out, we add the opposite direction
    const sourceDirection: 'debit' | 'credit' = (balance > 0) !== isAsset ? 'debit' : 'credit'
    const targetDirection: 'debit' | 'credit' = sourceDirection === 'debit' ? 'credit' : 'debit'

    // Create an internal transfer transaction record for audit trail
    const txId = await this.db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, to_account_id, note)
       VALUES ('transfer', ?, ?, ?, ?, ?, ?)`,
      [entryDate, amount, subjectId, fromAccountId, toAccountId, '删除账户-余额转移']
    )

    await this.db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [txId, toAccountId, subjectId, targetDirection, amount, entryDate]
    )
    await this.db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [txId, fromAccountId, subjectId, sourceDirection, amount, entryDate]
    )
  }
}
