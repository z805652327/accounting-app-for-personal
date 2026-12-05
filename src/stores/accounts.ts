import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getDatabase } from '@/database/factory'
import { AccountRepository, type AccountWithBalance } from '@/repositories/account-repo'
import { SubjectResolver } from '@/services/subject-resolver'
import { localDateString } from '@/utils/format'
import type { Account, AccountType } from '@/types'

// ---------------------------------------------------------------------------
// 账户编辑：改名 / 改类型 / 改额度（R4：账户以前只能删了重建）
// ---------------------------------------------------------------------------

/** 账户名长度上限（与 UI 的 maxlength 一致） */
export const MAX_ACCOUNT_NAME_LENGTH = 30

/** 「额度」适用的账户类型（信用卡/借款/应付款） */
export const LIMIT_ACCOUNT_TYPES: readonly string[] = ['credit_card', 'loan', 'payable']

/**
 * 账户类型 → 默认归属二级科目编码。
 * 与添加账户弹窗里的 `typeSubjectCode` 完全一致（改类型时用它重算 subject_id）。
 */
export const ACCOUNT_TYPE_SUBJECT_CODE: Readonly<Record<string, string>> = {
  cash: '10100', checking: '10201', fixed_deposit: '10202',
  money_market: '10300', receivable: '11100', investment: '12100',
  fixed_asset: '13100', prepaid: '14100', deposit: '14200',
  credit_card: '20100', payable: '20200', loan: '21100',
}

/** 名称归一：去首尾空格（全角空格也当空格处理） */
export function normalizeAccountName(raw: unknown): string {
  return String(raw ?? '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '')
}

export interface NameValidation {
  ok: boolean
  name?: string
  error?: string
}

/**
 * 账户名校验：非空、≤30 字、不与**其它**账户重名（自身改名不受自己阻挡）。
 * `others` 只包含未删除账户。
 */
export function validateAccountName(
  raw: unknown,
  others: { id: number; name: string }[],
  selfId?: number
): NameValidation {
  const name = normalizeAccountName(raw)
  if (!name) return { ok: false, error: '账户名称不能为空' }
  if (name.length > MAX_ACCOUNT_NAME_LENGTH) {
    return { ok: false, error: `账户名称最多 ${MAX_ACCOUNT_NAME_LENGTH} 个字（当前 ${name.length}）` }
  }
  const dup = others.find(a => a.id !== selfId && normalizeAccountName(a.name) === name)
  if (dup) return { ok: false, error: `已有同名账户「${name}」` }
  return { ok: true, name }
}

export interface LimitValidation {
  ok: boolean
  /** null = 未设置（0 与空值都归为 null） */
  value?: number | null
  error?: string
}

/** 额度校验：非负有限数；0/空 = 未设置（存 NULL） */
export function validateCreditLimit(raw: unknown): LimitValidation {
  if (raw === '' || raw === null || raw === undefined) return { ok: true, value: null }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n)) return { ok: false, error: '额度必须是有效数字' }
  if (n < 0) return { ok: false, error: '额度不能为负数' }
  if (n > 1e12) return { ok: false, error: '额度超出合理范围' }
  return { ok: true, value: n === 0 ? null : n }
}

export const useAccountStore = defineStore('accounts', () => {
  const accounts = ref<AccountWithBalance[]>([])
  const loading = ref(false)

  async function load() {
    loading.value = true
    try {
      const db = await getDatabase()
      const repo = new AccountRepository(db)
      accounts.value = await repo.getAllWithBalances()
    } finally {
      loading.value = false
    }
  }

  async function create(data: {
    name: string
    accountType: AccountType
    subjectId: number
    bankName?: string
    cardLastFour?: string
    notes?: string
    creditLimit?: number
    initialBalance?: number
  }) {
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    const resolve = new SubjectResolver(db)
    await resolve.preload()

    const subjectCode = await repo.getNextSubjectCode(data.subjectId)
    const id = await repo.create({
      name: data.name,
      subjectCode,
      accountType: data.accountType,
      subjectId: data.subjectId,
      bankName: data.bankName,
      cardLastFour: data.cardLastFour,
      notes: data.notes,
      creditLimit: data.creditLimit,
    })

    // Create initial balance journal entry if set
    const bal = data.initialBalance
    if (bal && bal !== 0) {
      const isAsset = !['credit_card', 'payable', 'loan'].includes(data.accountType)
      const absAmount = Math.abs(bal)

      const equitySubjectId = await resolve.id('30100')

      // Use last day of previous month so the balance appears as 期初 in reports
      const prevMonthEnd = new Date()
      prevMonthEnd.setDate(0)
      // 本地时区取日期；走 toISOString() 在 UTC+8 凌晨会差一天
      const openingDate = localDateString(prevMonthEnd)

      const accDirection = isAsset ? 'debit' : 'credit'
      const equityDirection = isAsset ? 'credit' : 'debit'

      // 期初余额不是现金流，也不是"转账"：用 tx_type='opening'（classifyCashFlow 对它返回 null），
      // 与 setup.service 的一次建账保持一致。以前用 'transfer'，对方腿是 301(equity) 会被
      // classifyTransferLegs 判成 financing → 当月新建账户的期初被算成"筹资流入"，现金净增额虚高。
      const txId = await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note, source)
         VALUES (?, ?, ?, ?, ?, '期初余额', 'opening')`,
        ['opening', openingDate, absAmount, data.subjectId, id]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [txId, id, data.subjectId, accDirection, absAmount, openingDate]
      )
      await db.insert(
        `INSERT INTO journal_entries (transaction_id, subject_id, direction, amount, entry_date)
         VALUES (?, ?, ?, ?, ?)`,
        [txId, equitySubjectId, equityDirection, absAmount, openingDate]
      )
    }

    await load()
    return id
  }

  async function update(id: number, data: Partial<Account>) {
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    await repo.update(id, data)
    await load()
  }

  /**
   * 该账户下的分录数量（`account_id` 或 `l3_subject_id` 命中）。
   * 只统计「活着的」交易（软删交易的孤儿分录不算），用来判断能否改类型。
   */
  async function countAccountEntries(accountId: number): Promise<number> {
    const db = await getDatabase()
    const row = await db.queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n
         FROM journal_entries je
         LEFT JOIN transactions t ON t.id = je.transaction_id
        WHERE (je.account_id = ? OR je.l3_subject_id = ?)
          AND (t.id IS NULL OR t.is_deleted = 0)`,
      [accountId, accountId]
    )
    return Number(row?.n ?? 0)
  }

  /** 按类型解析默认归属科目：优先取该科目下的二级子科目，没有就用科目本身 */
  async function resolveTypeSubjectId(accountType: AccountType): Promise<number> {
    const code = ACCOUNT_TYPE_SUBJECT_CODE[accountType]
    if (!code) throw new Error(`未知的账户类型：${accountType}`)
    const db = await getDatabase()
    const base = await db.queryOne<{ id: number }>(
      'SELECT id FROM accounting_subjects WHERE code = ?', [code]
    )
    if (!base) throw new Error(`找不到科目 ${code}，请先在设置里恢复预置科目`)
    const child = await db.queryOne<{ id: number }>(
      'SELECT id FROM accounting_subjects WHERE parent_id = ? ORDER BY sort_order, code LIMIT 1',
      [base.id]
    )
    return Number(child?.id ?? base.id)
  }

  /**
   * 改名（无限制，只做非空/长度/重名校验）。
   * 只改元数据，不产生任何分录。
   */
  async function renameAccount(id: number, rawName: unknown): Promise<string> {
    if (accounts.value.length === 0) await load()
    const target = accounts.value.find(a => a.id === id)
    if (!target) throw new Error('账户不存在')
    const res = validateAccountName(rawName, accounts.value.map(a => ({ id: a.id, name: a.name })), id)
    if (!res.ok) throw new Error(res.error)
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    await repo.update(id, { name: res.name })
    await load()
    return res.name!
  }

  /**
   * 改类型：**只在没有交易时允许**。
   *
   * `account_type` 决定余额方向、报表归类与 `subject_id`；一旦有历史分录，
   * 改类型会让这些分录与新类型自相矛盾（资产变负债、余额反向）。
   * 因此有分录时明确拒绝，并给出可操作的建议，绝不静默改。
   *
   * 改成功后按 `ACCOUNT_TYPE_SUBJECT_CODE` 重算 `subject_id` 一并落库。
   */
  async function changeAccountType(
    id: number,
    accountType: AccountType
  ): Promise<{ changed: boolean; subjectId: number }> {
    if (accounts.value.length === 0) await load()
    const target = accounts.value.find(a => a.id === id)
    if (!target) throw new Error('账户不存在')
    if (target.accountType === accountType) return { changed: false, subjectId: target.subjectId }

    const entryCount = await countAccountEntries(id)
    if (entryCount > 0) {
      throw new Error(
        `该账户已有 ${entryCount} 笔分录，改类型会导致历史分录与报表归类矛盾；` +
        '请新建一个正确类型的账户并把余额转过去'
      )
    }

    const subjectId = await resolveTypeSubjectId(accountType)
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    await repo.update(id, { accountType, subjectId })
    await load()
    return { changed: true, subjectId }
  }

  /**
   * 设置额度（仅信用卡/借款/应付款）。
   * `accounts.credit_limit` 列本来就有（schema 里是 REAL 可空），所以不需要
   * 「塞进 notes 的约定格式」那种妥协；0/空 = 未设置 → 写 NULL。
   */
  async function setCreditLimit(id: number, raw: unknown): Promise<number | null> {
    if (accounts.value.length === 0) await load()
    const target = accounts.value.find(a => a.id === id)
    if (!target) throw new Error('账户不存在')
    if (!LIMIT_ACCOUNT_TYPES.includes(target.accountType)) {
      throw new Error('只有信用卡 / 借款 / 应付款账户可以设置额度')
    }
    const res = validateCreditLimit(raw)
    if (!res.ok) throw new Error(res.error)
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    await repo.update(id, { creditLimit: res.value as any })
    await load()
    return res.value ?? null
  }

  async function deleteAccount(accountId: number, transferToAccountId?: number) {
    const db = await getDatabase()
    const repo = new AccountRepository(db)
    const account = accounts.value.find(a => a.id === accountId)
    if (!account) throw new Error('账户不存在')

    const balance = account.balance
    if (balance !== 0 && transferToAccountId) {
      const today = new Date().toISOString().slice(0, 10)
      await repo.transferBalance(accountId, transferToAccountId, Math.abs(balance), today, account.subjectId, balance)
    }
    await repo.softDelete(accountId)
    await load()
  }

  function getById(id: number): AccountWithBalance | undefined {
    return accounts.value.find(a => a.id === id)
  }

  const assetAccounts = ref<AccountWithBalance[]>([])
  const liabilityAccounts = ref<AccountWithBalance[]>([])

  return {
    accounts, loading, load, create, update, deleteAccount, getById,
    assetAccounts, liabilityAccounts,
    // R4 账户编辑
    countAccountEntries, resolveTypeSubjectId, renameAccount, changeAccountType, setCreditLimit,
  }
})
