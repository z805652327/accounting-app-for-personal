import type { IDatabase } from '@/database'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { SubjectResolver } from './subject-resolver'
import { localDateString } from '@/utils/format'

export interface SetupAccountInput {
  name: string
  accountType: string
  subjectId: number
  balance: number
  bankName?: string
  cardLastFour?: string
}

export interface SetupInput {
  accounts: SetupAccountInput[]
  liabilities: SetupAccountInput[]
}

/** 期初凭证里的一条腿（合并进同一张平衡凭证） */
interface OpeningLeg {
  subjectId: number
  accountId: number | null
  direction: 'debit' | 'credit'
  amount: number
}

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/**
 * 首次资产初始化：创建资产/负债账户 + 生成期初余额分录。
 *
 * 每张账户卡 → 借/贷账户科目，对冲到期初净资产(30100)。
 */
export class SetupService {
  private resolve: SubjectResolver

  constructor(private db: IDatabase) {
    this.resolve = new SubjectResolver(db)
  }

  /**
   * 是否已完成首次初始化。
   *
   * 审查 A/P2-3：判定不能只靠「30100 有没有分录」——「资产 = 负债」（净资产 0）时
   * 没有权益分录，旧实现会永远返回 false、每次启动都弹向导。
   * 现在以 `app_settings.setup_completed` 为准，同时兼容老库（已有 30100 分录 / 已有账户）。
   */
  async isSetupComplete(): Promise<boolean> {
    const flag = await this.db.queryOne<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'setup_completed'"
    )
    if (flag && String(flag.value) === '1') return true

    // 老库兼容 1：已经写过期初权益
    const equityId = await this.resolve.id('30100')
    const equity = await this.db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM journal_entries WHERE subject_id = ?',
      [equityId]
    )
    if ((equity?.cnt ?? 0) > 0) return true

    // 老库兼容 2：已经有账户（净资产 0 的老数据不会写 30100 分录）
    const accounts = await this.db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) as cnt FROM accounts'
    )
    return (accounts?.cnt ?? 0) > 0
  }

  /**
   * DP-11: 先全量校验再动数据库（名称非空、余额是有限数、科目存在）。
   * DP-10: 期初日期用本地日期工具，不再 `setDate(0)` + `toISOString()`（负时区会差一天）。
   *
   * 审查 C/P2（setup 边界）:
   * - 余额取**绝对值**，方向由账户类型决定（负数资产 → 贷 资产科目，负数负债 → 借 负债科目），
   *   不再写 `debit amount=-1000` 这种负金额分录；
   * - 余额为 0 的行只建账户、**不写 0 元凭证**；
   * - 已初始化过直接拒绝（幂等守卫），避免连点两次把期初记两遍。
   *
   * 审查 R3 的 F1（P0，账本永久不平）：旧实现给**每个账户**写一条单腿分录、再给净资产写一条单腿分录，
   * 于是 4/4 凭证借贷不等；用户在交易列表里删掉/改写其中任意一条，全库借贷就差一个账户的金额，
   * 资产负债表永久不平（实测差 5000）。
   * 现在改成 **一次建账 = 一张平衡凭证**（`tx_type='opening'`、`source='opening'`）：
   * 所有账户腿 + 一条 301 净资产腿，逐笔借贷相等，且被仓储层保护（不能当普通交易改/删）。
   * 选 `tx_type='opening'` 而不是 `'transfer'`：`ReportGenerator.classifyCashFlow('opening')` 返回 null，
   * 期初只影响现金流表的 `openingCash`，不会被误算成经营/筹资流入。
   */
  async execute(input: SetupInput): Promise<void> {
    if (await this.isSetupComplete()) {
      throw new Error('已完成资产初始化，不能重复执行')
    }

    const { assets, liabilities } = await this.validate(input)
    if (assets.length === 0 && liabilities.length === 0) {
      throw new Error('请至少填写一个资产或负债账户')
    }

    await this.resolve.preload()
    const accountRepo = new AccountRepository(this.db)
    const equitySubjectId = await this.resolve.id('30100')

    // 上个月最后一天（本地时区）：期初余额要落在报表的「期初」
    const now = new Date()
    const txDate = localDateString(new Date(now.getFullYear(), now.getMonth(), 0))

    await this.db.transaction(async () => {
      const legs: OpeningLeg[] = []

      for (const acc of assets) {
        const accountId = await this.createAccount(accountRepo, acc)
        legs.push(...this.openingLegs(acc, accountId, 'debit'))
      }

      for (const acc of liabilities) {
        const accountId = await this.createAccount(accountRepo, acc)
        legs.push(...this.openingLegs(acc, accountId, 'credit'))
      }

      // 净资产腿 = 借方合计 − 贷方合计（正 → 贷 301，负 → 借 301）
      const totalDr = round2(legs.filter(l => l.direction === 'debit').reduce((s, l) => s + l.amount, 0))
      const totalCr = round2(legs.filter(l => l.direction === 'credit').reduce((s, l) => s + l.amount, 0))
      const netEquity = round2(totalDr - totalCr)
      if (netEquity !== 0) {
        legs.push({
          subjectId: equitySubjectId,
          accountId: null,
          direction: netEquity > 0 ? 'credit' : 'debit',
          amount: Math.abs(netEquity),
        })
      }

      // 防御：一张凭证必须自平。算错就在这里炸掉，绝不让不平的凭证落库。
      const dr = round2(legs.filter(l => l.direction === 'debit').reduce((s, l) => s + l.amount, 0))
      const cr = round2(legs.filter(l => l.direction === 'credit').reduce((s, l) => s + l.amount, 0))
      if (Math.abs(dr - cr) >= 0.005) {
        throw new Error(`期初凭证借贷不平：Σdebit=${dr} / Σcredit=${cr}（差 ${round2(dr - cr)}）`)
      }

      if (legs.length > 0) {
        const txId = await this.db.insert(
          `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note, source)
           VALUES ('opening', ?, ?, ?, '期初余额', 'opening')`,
          [txDate, dr, equitySubjectId]
        )
        for (const leg of legs) {
          await this.db.insert(
            `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [txId, leg.accountId, leg.subjectId, leg.direction, leg.amount, txDate]
          )
        }
        // v6 审计：期初是「金额最大的一次余额变动」，但它不走 JournalEntryBuilder，
        // 所以 create 记录必须在这里补 —— 否则编辑历史里期初凭证完全没有来处。
        const txRepo = new TransactionRepository(this.db)
        await txRepo.recordEditHistory(txId, 'create', {}, {
          before: null,
          after: await txRepo.buildEntrySnapshot(txId),
        })
      }

      // 审查 A/P2-3：完成标志落 app_settings（不依赖分录存在性），
      // 与上面的写入同事务，失败一起回滚。
      await this.db.execute(
        "INSERT INTO app_settings (key, value) VALUES ('setup_completed', '1') " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
    })
  }

  // ── 内部工具 ────────────────────────────────────────────────

  /**
   * 单张账户卡 → 一条期初腿（金额永远取正、方向按「类型基准方向 × 余额符号」决定）：
   * 资产 -1000 → 贷 1000（资产减少）；负债 -1000 → 借 1000（负债减少）。
   * 余额为 0 时返回空数组（不写 0 元腿）。
   *
   * 注意：这里**不再单独写交易** —— 所有腿会合并进同一张平衡凭证（审查 R3 的 F1）。
   */
  private openingLegs(acc: SetupAccountInput, accountId: number, baseDirection: 'debit' | 'credit'): OpeningLeg[] {
    const amount = round2(Math.abs(acc.balance))
    if (!(amount > 0)) return []   // 0 余额：只建账户

    const direction: 'debit' | 'credit' = acc.balance >= 0
      ? baseDirection
      : (baseDirection === 'debit' ? 'credit' : 'debit')

    return [{ subjectId: acc.subjectId, accountId, direction, amount }]
  }

  /** 校验 + 跳过完全空白的行；返回可直接入库的数据 */
  private async validate(input: SetupInput): Promise<{ assets: SetupAccountInput[]; liabilities: SetupAccountInput[] }> {
    const clean = (rows: SetupAccountInput[] | undefined, label: string): SetupAccountInput[] => {
      const out: SetupAccountInput[] = []
      ;(rows ?? []).forEach((row, idx) => {
        const name = (row?.name ?? '').trim()
        const rawBalance = Number(row?.balance)
        const balance = Number.isFinite(rawBalance) ? round2(rawBalance) : NaN
        const blank = name === '' && !Number.isFinite(balance)
        const untouched = name === '' && balance === 0
        if (blank || untouched) return   // 页面默认的空行：直接忽略

        if (!name) throw new Error(`${label}第 ${idx + 1} 行：账户名称不能为空`)
        if (!Number.isFinite(balance)) {
          throw new Error(`${label}「${name}」：余额必须是有效数字`)
        }
        const subjectId = Number(row?.subjectId)
        if (!Number.isInteger(subjectId) || subjectId <= 0) {
          throw new Error(`${label}「${name}」：请选择所属科目`)
        }
        out.push({ ...row, name, balance, subjectId })
      })
      return out
    }

    const assets = clean(input?.accounts, '资产账户')
    const liabilities = clean(input?.liabilities, '负债账户')

    // 科目必须真实存在，否则会撞 accounts.subject_id 的外键
    const ids = [...new Set([...assets, ...liabilities].map(r => r.subjectId))]
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',')
      const found = await this.db.query<{ id: number }>(
        `SELECT id FROM accounting_subjects WHERE id IN (${placeholders})`, ids
      )
      const foundIds = new Set(found.map(f => f.id))
      const missing = ids.filter(id => !foundIds.has(id))
      if (missing.length > 0) {
        throw new Error(`科目不存在：${missing.join(', ')}`)
      }
    }

    return { assets, liabilities }
  }

  private async createAccount(accountRepo: AccountRepository, row: SetupAccountInput): Promise<number> {
    const subjectCode = await accountRepo.getNextSubjectCode(row.subjectId)
    return accountRepo.create({
      name: row.name,
      subjectCode,
      accountType: row.accountType as any,
      subjectId: row.subjectId,
      bankName: row.bankName,
      cardLastFour: row.cardLastFour,
    })
  }
}
