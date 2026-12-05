import type { IDatabase } from '@/database'
import type { Transaction, JournalEntry } from '@/types'
import { likePattern } from '@/utils/like'

/** `transactions.source` 的中文名 —— 只用于错误提示（仓库层不依赖 UI 文案表） */
const SYSTEM_SOURCE_LABELS: Record<string, string> = {
  opening: '期初建账',
  year_end_close: '年末结账',
  depreciation: '折旧计提',
  amortization: '摊销',
  recurring: '定期记账',
  transfer_between_accounts: '账户划转',
}

/** 分录摘要串的长度上限（超出截断，见 `buildEntrySnapshot`） */
const MAX_SNAPSHOT_CHARS = 2000

/** 把各条腿的文本拼成摘要串；超长时截断并标注还剩几条 */
function truncateSnapshot(parts: string[]): string {
  const out: string[] = []
  let len = 0
  for (let i = 0; i < parts.length; i++) {
    const add = (out.length > 0 ? 1 : 0) + parts[i].length
    if (len + add > MAX_SNAPSHOT_CHARS) {
      return `${out.join('|')}…(+${parts.length - i} 条)`
    }
    out.push(parts[i])
    len += add
  }
  return out.join('|')
}

export interface TransactionRow extends Transaction {
  /** 软删除日期 YYYY-MM-DD，NULL = 未删除（schema v2 新增列） */
  deletedAt?: string | null
}

export interface TransactionDetail extends TransactionRow {
  subjectName: string
  accountName?: string
  toAccountName?: string
}

/** 分录 + 科目名（详情页一次查完，避免再拉整张 accounting_subjects） */
export interface JournalEntryWithSubject extends JournalEntry {
  subjectName?: string
  subjectCode?: string
}

/** 列表查询的筛选条件 */
export interface DetailFilters {
  startDate?: string
  endDate?: string
  subjectId?: number
  accountId?: number
  txType?: string
  /**
   * 关键词：同时匹配**备注**与**标签名**（LIKE，`%`/`_`/`\` 已转义）。
   * 空串 / 纯空白 → 不加条件（避免 `LIKE '%%'` 全表扫描）。
   */
  keyword?: string
  /** 兼容旧调用方：等价于 page.limit（page 参数优先） */
  limit?: number
  /** 兼容旧调用方：等价于 page.offset（page 参数优先） */
  offset?: number
}

/** 分页参数；`limit <= 0` 或 `-1` 表示不限条数（纯 offset 场景） */
export interface PageOptions {
  limit?: number
  offset?: number
}

/** 列表默认页大小（审查 D：无上限的列表会随数据量无限增长） */
export const DEFAULT_PAGE_SIZE = 50

/** 软删除保留期（天）——超过该天数的软删除交易会被 purgeExpired 物理清掉 */
export const SOFT_DELETE_RETENTION_DAYS = 30

/** 本地日期字符串 YYYY-MM-DD（不经过 UTC，不会出现负时区差一天） */
export function localDateStr(date: Date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 相对今天的第 N 天前的本地日期字符串 */
export function daysAgoStr(days: number, from: Date = new Date()): string {
  const base = new Date(from.getFullYear(), from.getMonth(), from.getDate())
  base.setDate(base.getDate() - days)
  return localDateStr(base)
}

/** 列表 / 详情共用的 SELECT（带科目名 + 双方账户名） */
const DETAIL_SELECT = `
  SELECT t.*, s.name as subjectName,
    a1.name as accountName, a2.name as toAccountName
  FROM transactions t
  LEFT JOIN accounting_subjects s ON t.subject_id = s.id
  LEFT JOIN accounts a1 ON t.account_id = a1.id
  LEFT JOIN accounts a2 ON t.to_account_id = a2.id
`

export class TransactionRepository {
  constructor(private db: IDatabase) {}

  async findById(id: number): Promise<TransactionRow | null> {
    return this.db.queryOne<TransactionRow>(
      'SELECT * FROM transactions WHERE id = ?', [id]
    )
  }

  /**
   * 单行详情（带科目名 / 账户名）。
   * 详情页原先用 `findDetails({ limit: 1000 })` 再 `find(id)`，交易超过 1000 笔时
   * 目标行不在窗口里 → 详情页空白（审查 D 的 C3）。
   */
  async findDetailById(id: number): Promise<TransactionDetail | null> {
    return this.db.queryOne<TransactionDetail>(
      `${DETAIL_SELECT} WHERE t.id = ?`,
      [id]
    )
  }

  /**
   * 列表查询（带科目名 / 账户名）。
   *
   * **默认每页 50 条**（`DEFAULT_PAGE_SIZE`）：搜索页原先不传 limit 就把全部命中
   * 一次性取回并铺成 DOM（1 万笔 = 5 万个节点，审查 D 的 P0）。
   * 分页既接受 `page` 参数（新契约 `findDetails(filters, page?)`），也接受老调用方
   * 把 `limit` / `offset` 放在 filters 里；`page` 优先。
   *
   * RP-03：SQLite 只允许在 LIMIT 之后出现 OFFSET，纯 offset 场景补 `LIMIT -1`（= 不限）。
   *
   * 注意：这里用**绑定实例的箭头字段**而不是原型方法 —— `stores/transactions.ts`
   * 会把 `repo.findDetails` 取出来单独调用（`const findDetails = repo.findDetails; findDetails(...)`），
   * 原型方法脱离实例时 `this` 为 undefined，会直接崩。
   */
  findDetails = async (filters: DetailFilters = {}, page: PageOptions = {}): Promise<TransactionDetail[]> => {
    const { whereSql, params } = this.buildDetailWhere(filters)
    const { sql, params: pagedParams } = this.applyPage(
      `${DETAIL_SELECT} ${whereSql} ORDER BY t.tx_date DESC, t.id DESC`,
      params,
      page,
      filters
    )
    return this.db.query<TransactionDetail>(sql, pagedParams)
  }

  /** 同一套筛选条件的总条数（搜索页显示「共 N 条」用，不取行） */
  countDetails = async (filters: DetailFilters = {}): Promise<number> => {
    const { whereSql, params } = this.buildDetailWhere(filters)
    const row = await this.db.queryOne<{ cnt: number | null }>(
      `SELECT COUNT(*) as cnt FROM transactions t ${whereSql}`,
      params
    )
    return row?.cnt ?? 0
  }

  private buildDetailWhere(filters: DetailFilters): { whereSql: string; params: any[] } {
    let whereSql = ' WHERE t.is_deleted = 0'
    const params: any[] = []

    if (filters.startDate) { whereSql += ' AND t.tx_date >= ?'; params.push(filters.startDate) }
    if (filters.endDate) { whereSql += ' AND t.tx_date <= ?'; params.push(filters.endDate) }
    if (filters.subjectId) { whereSql += ' AND t.subject_id = ?'; params.push(filters.subjectId) }
    if (filters.accountId) { whereSql += ' AND (t.account_id = ? OR t.to_account_id = ?)'; params.push(filters.accountId, filters.accountId) }
    if (filters.txType) { whereSql += ' AND t.tx_type = ?'; params.push(filters.txType) }

    // 关键词：备注 OR 标签名（标签是顺手的高价值项）。空关键词不加条件。
    // `%` / `_` / `\` 已由 escapeLike 转义，SQL 里统一 ESCAPE '\'；全部参数化。
    const pattern = likePattern(filters.keyword)
    if (pattern) {
      whereSql += ` AND (t.note LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM transaction_tags tt
          JOIN tags g ON g.id = tt.tag_id
          WHERE tt.transaction_id = t.id AND g.name LIKE ? ESCAPE '\\'
        ))`
      params.push(pattern, pattern)
    }

    return { whereSql, params }
  }

  /**
   * 追加 LIMIT / OFFSET。
   * 生效顺序：`page.limit` → `filters.limit` → `DEFAULT_PAGE_SIZE`；
   * 拿到 `-1` / `<= 0` 视为"不限条数"（纯 offset 场景沿用 `LIMIT -1`）。
   */
  private applyPage(
    sql: string,
    params: any[],
    page: PageOptions,
    fallback: PageOptions
  ): { sql: string; params: any[] } {
    const rawLimit = page.limit ?? fallback.limit
    const offset = page.offset ?? fallback.offset ?? 0
    const limit = rawLimit === undefined ? DEFAULT_PAGE_SIZE : rawLimit

    let outSql = sql
    const outParams = [...params]

    if (limit > 0) {
      outSql += ' LIMIT ?'
      outParams.push(limit)
    } else {
      // limit === -1（或 <= 0）：不限条数；有 offset 时 SQLite 仍要求先有 LIMIT
      outSql += ' LIMIT -1'
    }
    if (offset > 0) {
      outSql += ' OFFSET ?'
      outParams.push(offset)
    }

    return { sql: outSql, params: outParams }
  }

  async create(tx: Partial<Transaction>): Promise<number> {
    return this.db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, l3_subject_id, account_id, to_account_id, to_subject_id, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tx.txType!, tx.txDate!, tx.amount!, tx.subjectId!, tx.l3SubjectId ?? null,
       tx.accountId ?? null, tx.toAccountId ?? null, tx.toSubjectId ?? null, tx.note ?? null]
    )
  }

  /**
   * 系统凭证守卫（审查 R3 的 F1，P0）。
   *
   * 期初建账 / 年末结账 / 折旧 / 摊销 / 定期记账 这些凭证是**成对生成**的：
   * 用户在交易列表里删掉/改写其中一条腿，账本就永久借贷不平（旧 setup 实现实测差 5000），
   * 而报表只是安静地显示"不平衡"，没有任何拦截。
   *
   * 这里按 `transactions.source` 拦截：`manual` 之外的来源一律不允许走"改/删"这条通用路径，
   * 要撤销请走对应功能（期初只能重置；结账/折旧/摊销走各自页面）。
   * 老库没有 `source` 列时（理论上不会，v4 迁移会补）按 `manual` 处理，避免误伤。
   */
  private async assertManualSource(id: number, action: string): Promise<void> {
    let source: string | null = null
    try {
      const row = await this.db.queryOne<{ source: string | null }>(
        'SELECT source FROM transactions WHERE id = ?', [id]
      )
      source = row?.source ?? null
    } catch {
      return // 未迁移的库 / 测试桩：放行（行为与 v4 之前一致）
    }
    if (!source || source === 'manual') return

    const label = SYSTEM_SOURCE_LABELS[source] ?? '系统'
    throw new Error(`${label}凭证不能直接${action}，请使用对应功能（期初建账 / 年末结账 / 折旧摊销页面）`)
  }

  async update(id: number, tx: Partial<Transaction>): Promise<void> {
    const current = await this.findById(id)
    if (!current) throw new Error('交易不存在')
    if (current.isDeleted) throw new Error('已删除的交易无法修改')
    if (current.archived) throw new Error('已归档的交易无法修改')
    await this.assertManualSource(id, '修改')

    const fields: string[] = []
    const params: any[] = []
    if (tx.txType !== undefined) { fields.push('tx_type = ?'); params.push(tx.txType) }
    if (tx.txDate !== undefined) { fields.push('tx_date = ?'); params.push(tx.txDate) }
    if (tx.amount !== undefined) { fields.push('amount = ?'); params.push(tx.amount) }
    if (tx.subjectId !== undefined) { fields.push('subject_id = ?'); params.push(tx.subjectId) }
    if (tx.l3SubjectId !== undefined) { fields.push('l3_subject_id = ?'); params.push(tx.l3SubjectId) }
    if (tx.accountId !== undefined) { fields.push('account_id = ?'); params.push(tx.accountId) }
    if (tx.toAccountId !== undefined) { fields.push('to_account_id = ?'); params.push(tx.toAccountId) }
    if (tx.toSubjectId !== undefined) { fields.push('to_subject_id = ?'); params.push(tx.toSubjectId) }
    if (tx.note !== undefined) { fields.push('note = ?'); params.push(tx.note) }
    if (fields.length === 0) return
    params.push(id)
    await this.db.execute(
      `UPDATE transactions SET ${fields.join(', ')} WHERE id = ?`, params
    )
  }

  /**
   * RP-01 + 审计：软删除必须同时写 deleted_at = 今天（本地 YYYY-MM-DD），
   * 并且**留一条 edit_history**（reason='delete'，before=分录摘要，after=null）——
   * 只翻标志位的话，事后没人能证明"删掉的那笔原本记了什么"。
   */
  async softDelete(id: number): Promise<void> {
    const current = await this.findById(id)
    if (!current) throw new Error('交易不存在')
    if (current.isDeleted) throw new Error('交易已被删除')
    if (current.archived) throw new Error('已归档的交易无法删除')
    await this.assertManualSource(id, '删除')
    const snapshot = await this.buildEntrySnapshot(id)
    await this.db.execute(
      'UPDATE transactions SET is_deleted = 1, deleted_at = ? WHERE id = ?',
      [localDateStr(), id]
    )
    await this.recordEditHistory(id, 'delete', { deleted: { old: false, new: true } }, {
      before: snapshot,
      after: null,
    })
  }

  /** Restore a soft-deleted transaction（同样留痕：reason='restore'） */
  async restore(id: number): Promise<void> {
    const current = await this.findById(id)
    if (!current) throw new Error('交易不存在')
    if (!current.isDeleted) throw new Error('该交易未被删除')
    await this.db.execute(
      'UPDATE transactions SET is_deleted = 0, deleted_at = NULL WHERE id = ?', [id]
    )
    const snapshot = await this.buildEntrySnapshot(id)
    await this.recordEditHistory(id, 'restore', { deleted: { old: true, new: false } }, {
      before: null,
      after: snapshot,
    })
  }

  /**
   * RP-02: 永久删除一条已软删除的交易及其所有从属数据。
   * - 守卫：只有已软删除（回收站里）的交易才能被物理删除，活跃交易必须先 softDelete。
   * - 级联：journal_entries / transaction_tags / split_transactions /
   *         amortization_schedules / pending_items / investment_lots / depreciation_configs
   * - 全部 DELETE 包在一个 db.transaction 里（任一步失败整体回滚）。
   *
   * **审计（v6）**：`edit_history` 是 append-only，这里既不删也不改它 ——
   * 删交易前先写一条 `permanent_delete` 墓碑（before = 删除前的分录摘要），
   * 再删 transactions 行；`edit_history.transaction_id` 是
   * `ON DELETE SET NULL`，所以该交易的**全部**审计行会保留下来（外键置空），
   * 事后仍能查"这笔被彻底删除时记了什么"。
   *
   * 审查 C 的 P0-1：这里原先漏了 `investment_lots` 与 `depreciation_configs` ——
   * 永久删除一笔投资买入后，持仓批次永久成孤儿，用户还能把不存在的持仓卖出去。
   */
  async permanentDelete(id: number): Promise<void> {
    const current = await this.findById(id)
    if (!current) throw new Error('交易不存在')
    if (!current.isDeleted) throw new Error('活跃交易不能永久删除，请先软删除')
    await this.assertManualSource(id, '永久删除')

    const assetAccountId = current.l3SubjectId ?? null
    const snapshot = await this.buildEntrySnapshot(id)

    await this.db.transaction(async () => {
      // ① 先留墓碑：写进 edit_history（append-only），此时交易还在，外键成立
      await this.recordEditHistory(id, 'permanent_delete', {
        permanentDelete: { old: false, new: true },
      }, { before: snapshot, after: null })

      // ② 再清子表（`edit_history` 不在其中 —— 它是审计，靠 SET NULL 保命）
      // pending_items 通过 reference_id 间接指向 amortization_schedules，
      // 必须在删 schedule 之前清掉（reference_id 没有外键约束，不会自动级联）。
      await this.db.execute(
        `DELETE FROM pending_items
          WHERE item_type = 'amortization'
            AND reference_id IN (SELECT id FROM amortization_schedules WHERE transaction_id = ?)`,
        [id]
      )
      // 投资批次：v3 起带 transaction_id，可精确清理
      await this.db.execute('DELETE FROM investment_lots WHERE transaction_id = ?', [id])
      // 折旧配置：表上没有 transaction_id，只能按「该资产账户」定位；
      // 资产购置交易本身要被删掉，对应的折旧配置也必须一并消失（unique 约束下 1:1）
      if (current.txType === 'asset_purchase' && assetAccountId) {
        await this.db.execute('DELETE FROM depreciation_configs WHERE account_id = ?', [assetAccountId])
      }
      await this.db.execute('DELETE FROM journal_entries WHERE transaction_id = ?', [id])
      await this.db.execute('DELETE FROM transaction_tags WHERE transaction_id = ?', [id])
      await this.db.execute('DELETE FROM split_transactions WHERE transaction_id = ?', [id])
      await this.db.execute('DELETE FROM amortization_schedules WHERE transaction_id = ?', [id])
      // ③ 最后删主表：edit_history.transaction_id 由 FK 自动置 NULL（审计行存活）
      await this.db.execute('DELETE FROM transactions WHERE id = ?', [id])
    })
  }

  /**
   * RP-01: 回收站列表 —— 30 天窗口只看 deleted_at。
   * v1 历史软删除行由 WP-A 的迁移回填 `deleted_at = tx_date`，活跃行恒为 NULL，
   * 因此这里不再需要回落到 tx_date。
   *
   * 默认每页 `DEFAULT_PAGE_SIZE` 条（审查 D：30 天内删得多时会一次铺上千行，
   * 每行还带 3 个 LEFT JOIN 的名称）。
   */
  findDeleted = async (page: PageOptions = {}): Promise<TransactionDetail[]> => {
    const cutoff = daysAgoStr(SOFT_DELETE_RETENTION_DAYS)
    const { sql, params } = this.applyPage(
      `${DETAIL_SELECT}
       WHERE t.is_deleted = 1 AND t.deleted_at IS NOT NULL AND t.deleted_at >= ?
       ORDER BY t.deleted_at DESC, t.id DESC`,
      [cutoff],
      page,
      {}
    )
    return this.db.query<TransactionDetail>(sql, params)
  }

  /** 回收站总数（30 天窗口内），配合 findDeleted 分页显示「共 N 条」 */
  countDeleted = async (): Promise<number> => {
    const cutoff = daysAgoStr(SOFT_DELETE_RETENTION_DAYS)
    const row = await this.db.queryOne<{ cnt: number | null }>(
      `SELECT COUNT(*) as cnt FROM transactions
       WHERE is_deleted = 1 AND deleted_at IS NOT NULL AND deleted_at >= ?`,
      [cutoff]
    )
    return row?.cnt ?? 0
  }

  /** RP-01: 自动清理软删除超过 30 天的交易（只按 deleted_at 判定） */
  async purgeExpired(): Promise<number> {
    // 幂等自愈：任何绕过 softDelete 直接置 is_deleted=1 的行（如老库、外部导入）
    // 在这里补齐 deleted_at，避免它既不在回收站、也永远清不掉的泄漏。
    await this.db.execute(
      'UPDATE transactions SET deleted_at = tx_date WHERE is_deleted = 1 AND deleted_at IS NULL'
    )

    const cutoff = daysAgoStr(SOFT_DELETE_RETENTION_DAYS)

    const expired = await this.db.query<{id: number}>(
      'SELECT id FROM transactions WHERE is_deleted = 1 AND deleted_at < ?',
      [cutoff]
    )
    for (const tx of expired) {
      await this.permanentDelete(tx.id)
    }
    return expired.length
  }

  /**
   * 全库借贷平衡检查（审查 R3 §4 的「主动提示」入口）。
   *
   * 现状：只有「设置 → 数据对账」页手动点一次才看得到借贷差；这里把检查抽成一个方法，
   * 页面（首页横幅 / 报表页 / 对账页）可以直接调用它做主动提示。
   * 返回 `balance = debit - credit`；`balanced` 是容差 0.01 的布尔值。
   */
  async getLedgerBalance(): Promise<{ debit: number; credit: number; balance: number; balanced: boolean }> {
    const row = await this.db.queryOne<{ dr: number | null; cr: number | null }>(
      `SELECT SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END) AS dr,
              SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) AS cr
         FROM journal_entries`
    )
    const debit = Math.round((row?.dr ?? 0) * 100) / 100
    const credit = Math.round((row?.cr ?? 0) * 100) / 100
    const balance = Math.round((debit - credit) * 100) / 100
    return { debit, credit, balance, balanced: Math.abs(balance) < 0.01 }
  }

  /**
   * 找出**逐笔借贷不平**的凭证（账本不平的定位入口）。
   * `getLedgerBalance()` 只给全库差额，用户仍然不知道是哪一张；这个能直接给出凭证 id。
   */
  async findUnbalanced(): Promise<Array<{
    id: number; txDate: string; txType: string; note: string | null
    source: string | null; debit: number; credit: number; diff: number
  }>> {
    const rows = await this.db.query<{
      id: number; txDate: string; txType: string; note: string | null
      source: string | null; dr: number | null; cr: number | null
    }>(
      `SELECT t.id AS id, t.tx_date AS txDate, t.tx_type AS txType, t.note AS note,
              t.source AS source,
              SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) AS dr,
              SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) AS cr
         FROM transactions t
         JOIN journal_entries je ON je.transaction_id = t.id
        WHERE t.is_deleted = 0
        GROUP BY t.id
       HAVING ABS(SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END)
                - SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END)) >= 0.005`
    )
    return rows.map(r => {
      const debit = Math.round((r.dr ?? 0) * 100) / 100
      const credit = Math.round((r.cr ?? 0) * 100) / 100
      return {
        id: Number(r.id), txDate: String(r.txDate), txType: String(r.txType),
        note: r.note ?? null, source: r.source ?? null,
        debit, credit, diff: Math.round((debit - credit) * 100) / 100,
      }
    })
  }

  /**
   * 分录摘要串（v6 审计用）：`code:方向:金额|…`
   *
   * - 只取 `subject_id` 对应的 **code**（科目被删/没 code 时用 `#<subjectId>` 兜底）；
   * - 方向 `debit → D` / `credit → C`；金额固定两位小数；
   * - 排序 `code → 方向 → 金额`，保证"同样分录 → 同样字符串"，便于 diff/比对；
   * - 超长（> {@link MAX_SNAPSHOT_CHARS}）截断并以 `…(+N 条)` 结尾，
   *   防止一笔几十行的分拆把库撑爆（实测 1 万笔 × 2 腿的库总量 < 3MB）。
   */
  async buildEntrySnapshot(transactionId: number): Promise<string | null> {
    const rows = await this.db.query<{
      code: string | null; subjectId: number; direction: string; amount: number
    }>(
      `SELECT s.code AS code, je.subject_id AS subjectId,
              je.direction AS direction, je.amount AS amount
         FROM journal_entries je
         LEFT JOIN accounting_subjects s ON s.id = je.subject_id
        WHERE je.transaction_id = ?
        ORDER BY je.id`,
      [transactionId]
    )
    if (rows.length === 0) return null

    const parts = rows.map(r => {
      const label = r.code ? String(r.code) : `#${Number(r.subjectId)}`
      const dir = String(r.direction) === 'debit' ? 'D' : 'C'
      const amt = (Math.round(Number(r.amount ?? 0) * 100) / 100).toFixed(2)
      return { label, dir, amt, text: `${label}:${dir}:${amt}` }
    })
    parts.sort((a, b) => {
      if (a.label !== b.label) return a.label < b.label ? -1 : 1
      if (a.dir !== b.dir) return a.dir < b.dir ? -1 : 1
      return Number(a.amt) - Number(b.amt)
    })
    return truncateSnapshot(parts.map(p => p.text))
  }

  /**
   * 写一条审计记录（**只追加**：本类不提供任何 update/delete edit_history 的方法）。
   *
   * v6 起额外记 `before_json` / `after_json`（分录摘要串）。老参数形态保持兼容：
   * 第三个参数仍是字段级 diff，`snapshots` 省略时两列为 NULL。
   */
  async recordEditHistory(
    transactionId: number,
    reason: string,
    changes: Record<string, {old: any, new: any}>,
    snapshots?: { before?: string | null; after?: string | null },
  ): Promise<void> {
    await this.db.insert(
      `INSERT INTO edit_history (transaction_id, change_reason, changes, before_json, after_json)
       VALUES (?, ?, ?, ?, ?)`,
      [
        transactionId,
        reason,
        JSON.stringify(changes ?? {}),
        snapshots?.before ?? null,
        snapshots?.after ?? null,
      ]
    )
    // 注意：v6 起**不再裁剪**旧记录（旧实现保留最近 10 条）——
    // 审计表的价值在于完整性，删旧行等于自己制造"无法举证"。
    // 体积控制靠摘要串（见 buildEntrySnapshot 的截断），而不是删历史。
  }

  // === Journal Entry operations ===
  async insertJournalEntry(je: Partial<JournalEntry>): Promise<number> {
    return this.db.insert(
      `INSERT INTO journal_entries (transaction_id, account_id, subject_id, l3_subject_id, direction, amount, entry_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [je.transactionId!, je.accountId ?? null, je.subjectId!, je.l3SubjectId ?? null,
       je.direction!, je.amount!, je.entryDate!]
    )
  }

  async getJournalEntries(transactionId: number): Promise<JournalEntry[]> {
    return this.db.query<JournalEntry>(
      'SELECT * FROM journal_entries WHERE transaction_id = ? ORDER BY id', [transactionId]
    )
  }

  /**
   * 分录 + 科目名（一次 JOIN 查完）。
   * 详情页原先为了分录的科目名把**整张** `accounting_subjects` 拉回来（120+ 行），
   * 只为 1 笔交易；审查 D 要求详情页只查个位数行。
   */
  async getJournalEntriesWithSubject(transactionId: number): Promise<JournalEntryWithSubject[]> {
    return this.db.query<JournalEntryWithSubject>(
      `SELECT je.*, s.name as subjectName, s.code as subjectCode
       FROM journal_entries je
       LEFT JOIN accounting_subjects s ON je.subject_id = s.id
       WHERE je.transaction_id = ?
       ORDER BY je.id`,
      [transactionId]
    )
  }

  async getEntriesByDateRange(startDate: string, endDate: string): Promise<JournalEntry[]> {
    return this.db.query<JournalEntry>(
      `SELECT je.* FROM journal_entries je
       WHERE je.entry_date >= ? AND je.entry_date <= ?
       ORDER BY je.entry_date, je.id`,
      [startDate, endDate]
    )
  }
}
