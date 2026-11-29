/**
 * WF5 — 编辑态往返（R4 P1）：给 14 种 txType 各跑一遍
 *   建一笔 → 从库里读回 → 重建表单 → 不做任何修改直接提交 update
 *   → transactions / journal_entries（外加 split_transactions / transaction_tags）逐字段相等。
 *
 * 任何「回填遗漏」都会在这里露馅：
 *  - 缺字段 → buildPayload 校验失败（status=invalid）或重建出的分录与第一笔不同；
 *  - 标签没回填 → updateTx 会把已有标签删光（D5 回归）。
 *
 * 另附：工资改金额、分拆 3→1、加标签不清旧标签、默认日期用本地时区。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import * as factory from '@/database/factory'
import { TestDatabase } from './setup'
import { useTransactionStore } from '@/stores/transactions'
import { TransactionRepository } from '@/repositories/transaction-repo'
import {
  buildPayload, submitTransactionForm, buildEditFormState, defaultTxDate, payloadEquals,
} from '@/pages/transactions/add-form'

let db: TestDatabase
let store: ReturnType<typeof useTransactionStore>
let ctx: { subjectIds: Set<number>; accountIds: Set<number> }
let ids: {
  expenseA: number; expenseB: number; income: number; invest: number
  liability: number; prepaidExp: number; fixedAssetSub: number
  cash: number; savings: number; credit: number; investAcc: number
  prepaidAcc: number; assetAcc: number
  tag1: number; tag2: number; tag3: number
  code50801: number; code50803: number; code50804: number
  code14100: number; code14200: number
}

async function seedBase() {
  const subs = await db.query<{ id: number; code: string; name: string }>(
    'SELECT id, code, name FROM accounting_subjects'
  )
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  ids = {
    expenseA: byCode.get('50201')!, expenseB: byCode.get('50202')!,
    income: byCode.get('40101')!, invest: byCode.get('12101')!,
    liability: byCode.get('21100')!, prepaidExp: byCode.get('50102')!,
    fixedAssetSub: byCode.get('13103')!,
    code50801: byCode.get('50801')!, code50803: byCode.get('50803')!,
    code50804: byCode.get('50804')!, code14100: byCode.get('14100')!,
    code14200: byCode.get('14200')!,
    cash: 0, savings: 0, credit: 0, investAcc: 0, prepaidAcc: 0, assetAcc: 0,
    tag1: 0, tag2: 0, tag3: 0,
  }
  const cashSub = byCode.get('10201')!
  ids.cash = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['现金', '10201101', 'cash', cashSub]
  )
  ids.savings = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['储蓄卡', '10201102', 'checking', cashSub]
  )
  ids.credit = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['信用卡', '20100101', 'credit_card', byCode.get('20100')!]
  )
  ids.investAcc = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['股票账户', '12101101', 'investment', ids.invest]
  )
  ids.prepaidAcc = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['预付账户', '14100101', 'prepaid', ids.code14100]
  )
  ids.assetAcc = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['笔记本', '13103101', 'fixed_asset', ids.fixedAssetSub]
  )
  ids.tag1 = await db.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['日常', '#111111'])
  ids.tag2 = await db.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['工作', '#222222'])
  ids.tag3 = await db.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['家庭', '#333333'])

  ctx = {
    subjectIds: new Set(subs.map(s => s.id)),
    accountIds: new Set([ids.cash, ids.savings, ids.credit, ids.investAcc, ids.prepaidAcc, ids.assetAcc]),
  }
}

/** 各类型的「新建表单」——与页面上的输入一一对应 */
function seedForm(type: string): any {
  const base: any = {
    txDate: '2026-06-10',
    amount: '',
    subjectId: 0,
    l3SubjectId: null,
    accountId: null,
    toAccountId: null,
    note: `${type}-note`,
    tagIds: [],
    splits: [],
    grossAmount: '', taxAmount: '', socialAmount: '',
    quantity: '', unitPrice: '',
    interestAmount: '', principalAmount: '',
    originalCost: '', marketValue: '',
    depreciationMonths: '', residualValue: '',
    depositAmount: '', prepaidAmount: '',
    disposalProceeds: '', disposalReason: '',
  }
  switch (type) {
    case 'income':
      return { ...base, amount: '1000', subjectId: ids.income, accountId: ids.cash }
    case 'expense':
      return { ...base, amount: '100', subjectId: ids.expenseA, accountId: ids.cash }
    case 'transfer':
      return { ...base, amount: '300', accountId: ids.cash, toAccountId: ids.savings }
    case 'salary':
      return {
        ...base, grossAmount: '12000', taxAmount: '800', socialAmount: '1500',
        subjectId: ids.income, accountId: ids.cash,
      }
    case 'investment_buy':
      return {
        ...base, amount: '1000', subjectId: ids.invest, l3SubjectId: ids.investAcc,
        accountId: ids.cash, quantity: '10', unitPrice: '100',
      }
    case 'investment_sell':
      return {
        ...base, amount: '500', subjectId: ids.invest, l3SubjectId: ids.investAcc,
        accountId: ids.cash, quantity: '5', unitPrice: '100',
      }
    case 'valuation_adjust':
      return { ...base, marketValue: '1200', subjectId: ids.invest, l3SubjectId: ids.investAcc }
    case 'loan_receive':
      return { ...base, amount: '5000', subjectId: ids.liability, accountId: ids.cash }
    case 'loan_repay':
      return {
        ...base, amount: '1050', subjectId: ids.liability, accountId: ids.cash,
        interestAmount: '50', principalAmount: '1000',
      }
    case 'prepaid_amortize':
      return {
        ...base, amount: '1200', subjectId: ids.prepaidExp, accountId: ids.prepaidAcc,
        prepaidAmount: '1100', depositAmount: '100',
      }
    case 'asset_purchase':
      return {
        ...base, amount: '6000', subjectId: ids.fixedAssetSub, accountId: ids.assetAcc,
        depreciationMonths: '36', residualValue: '600',
      }
    case 'asset_dispose':
      return {
        ...base, amount: '6000', subjectId: ids.fixedAssetSub, accountId: ids.cash,
        l3SubjectId: ids.assetAcc, disposalProceeds: '500', disposalReason: '出售',
      }
    case 'credit_card_spend':
      return { ...base, amount: '200', subjectId: ids.expenseA, accountId: ids.credit }
    case 'credit_card_repay':
      return { ...base, amount: '200', accountId: ids.credit, toAccountId: ids.cash }
    default:
      throw new Error(`unknown type ${type}`)
  }
}

const ALL_TYPES = [
  'income', 'expense', 'transfer', 'salary', 'investment_buy', 'investment_sell',
  'valuation_adjust', 'loan_receive', 'loan_repay', 'prepaid_amortize',
  'asset_purchase', 'asset_dispose', 'credit_card_spend', 'credit_card_repay',
]

/** 前置数据：卖出要有持仓、处置要有固定资产 */
async function ensurePrereq(type: string) {
  if (type === 'investment_sell' || type === 'valuation_adjust') {
    const f = seedForm('investment_buy')
    await store.create(buildPayload({ form: f, type: 'investment_buy', ctx }))
  }
  if (type === 'asset_dispose') {
    const f = seedForm('asset_purchase')
    await store.create(buildPayload({ form: f, type: 'asset_purchase', ctx }))
  }
}

async function createTx(type: string, form?: any): Promise<number> {
  const f = form ?? seedForm(type)
  const splitMode = type === 'expense' && Array.isArray(f.splits) && f.splits.length > 0
  const payload = buildPayload({ form: f, type, splitMode, ctx })
  const res = await store.create(payload)
  return Number(res.transactionId)
}

/** 模拟 add.vue 的编辑态加载：从库里读回全部字段 */
async function loadEditState(txId: number) {
  const repo = new TransactionRepository(db)
  const tx = await repo.findById(txId)
  if (!tx) throw new Error(`tx ${txId} not found`)
  const entries = await repo.getJournalEntries(txId)
  const splits = await db.query<any>(
    `SELECT subject_id AS subjectId, amount, l3_subject_id AS l3SubjectId
       FROM split_transactions WHERE transaction_id = ? ORDER BY sort_order`, [txId]
  )
  const tagRows = await db.query<{ tagId: number }>(
    'SELECT tag_id AS tagId FROM transaction_tags WHERE transaction_id = ?', [txId]
  )
  let lot: { quantity: number; unitCost: number } | null = null
  if (tx.txType === 'investment_buy') {
    lot = await db.queryOne<any>(
      'SELECT quantity, unit_cost AS unitCost FROM investment_lots WHERE transaction_id = ? LIMIT 1',
      [txId]
    )
  }
  let depreciationConfig: { usefulMonths: number; residualValue: number } | null = null
  if (tx.txType === 'asset_purchase') {
    const targetAccountId = tx.l3SubjectId ?? tx.accountId
    if (targetAccountId) {
      depreciationConfig = await db.queryOne<any>(
        'SELECT useful_months AS usefulMonths, residual_value AS residualValue FROM depreciation_configs WHERE account_id = ?',
        [targetAccountId]
      )
    }
  }
  const subjects = await db.query<{ id: number; code: string; name: string }>(
    'SELECT id, code, name FROM accounting_subjects'
  )
  const accounts = await db.query<{ id: number; name: string }>('SELECT id, name FROM accounts')
  return buildEditFormState({
    tx: tx as any,
    entries: entries as any,
    splits,
    tagIds: tagRows.map(r => Number(r.tagId)),
    lot,
    depreciationConfig,
    subjectCodes: new Map(subjects.map(s => [s.id, s.code])),
    subjectLabels: new Map(subjects.map(s => [s.id, `${s.code} ${s.name}`])),
    accountNames: new Map(accounts.map(a => [a.id, a.name])),
  })
}

/** 交易 / 分录 / 分拆 / 标签 的逐字段快照（不含自增 id 与时间戳） */
async function snapshot(txId: number) {
  const tx = await db.queryOne<any>(
    `SELECT tx_type AS txType, tx_date AS txDate, amount, subject_id AS subjectId,
            l3_subject_id AS l3SubjectId, account_id AS accountId, to_account_id AS toAccountId,
            to_subject_id AS toSubjectId, note, is_deleted AS isDeleted, archived
       FROM transactions WHERE id = ?`, [txId]
  )
  const entries = await db.query<any>(
    `SELECT direction, amount, subject_id AS subjectId, l3_subject_id AS l3SubjectId,
            account_id AS accountId, entry_date AS entryDate
       FROM journal_entries WHERE transaction_id = ?
      ORDER BY direction, amount, subject_id, account_id`, [txId]
  )
  const splits = await db.query<any>(
    `SELECT subject_id AS subjectId, amount, sort_order AS sortOrder
       FROM split_transactions WHERE transaction_id = ? ORDER BY sort_order`, [txId]
  )
  const tags = await db.query<{ tagId: number }>(
    'SELECT tag_id AS tagId FROM transaction_tags WHERE transaction_id = ? ORDER BY tag_id', [txId]
  )
  return { tx, entries, splits, tags }
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  vi.spyOn(factory, 'getDatabase').mockResolvedValue(db as any)
  setActivePinia(createPinia())
  store = useTransactionStore()
  await seedBase()
})

afterEach(async () => {
  await db.close()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// 1) 黄金断言：不改任何东西提交 update → 两表逐字段相等
// ---------------------------------------------------------------------------
describe('R4 编辑往返：不改任何字段直接提交，数据必须一模一样', () => {
  it.each(ALL_TYPES)('%s：重建表单后原样提交 → unchanged 且表内容不变', async (type) => {
    await ensurePrereq(type)
    const txId = await createTx(type)
    const before = await snapshot(txId)

    const state = await loadEditState(txId)
    expect(state.type).toBe(type)

    // 用「重建出的表单」再算一次 payload 作为打开时快照
    const originalPayload = buildPayload({
      form: state.form, type: state.type, splitMode: state.splitMode, ctx,
    })

    const res = await submitTransactionForm({
      form: state.form,
      type: state.type,
      splitMode: state.splitMode,
      ctx,
      originalPayload,
      submit: (p) => store.updateTx(txId, p),
    })

    expect(res.status).toBe('unchanged')
    expect(await snapshot(txId)).toEqual(before)
  })

  // 真正走 update 的更强版本：不传 originalPayload，让 builder 重建分录；
  // 只有「回填完全正确」才可能重建出与第一笔完全相同的分录。
  const REBUILD_SAFE = ALL_TYPES.filter(t => t !== 'valuation_adjust' && t !== 'investment_sell')
  it.each(REBUILD_SAFE)('%s：真的重建分录也逐字段相等', async (type) => {
    await ensurePrereq(type)
    const txId = await createTx(type)
    const before = await snapshot(txId)

    const state = await loadEditState(txId)
    const res = await submitTransactionForm({
      form: state.form,
      type: state.type,
      splitMode: state.splitMode,
      ctx,
      submit: (p) => store.updateTx(txId, p),
    })

    expect(res.status).toBe('saved')
    expect(await snapshot(txId)).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// 2) 回填字段本身必须正确（不是「两边都为空所以相等」）
// ---------------------------------------------------------------------------
describe('R4 回填字段取值', () => {
  it('工资：个税/社保从分录反推', async () => {
    const txId = await createTx('salary')
    const { form } = await loadEditState(txId)
    expect(form.grossAmount).toBe('12000')
    expect(form.taxAmount).toBe('800')
    expect(form.socialAmount).toBe('1500')
  })

  it('还款：利息从分录反推，本金 = 总额 − 利息', async () => {
    const txId = await createTx('loan_repay')
    const { form } = await loadEditState(txId)
    expect(form.interestAmount).toBe('50')
    expect(form.principalAmount).toBe('1000')
  })

  it('预付摊提：待摊/押金从分录反推', async () => {
    const txId = await createTx('prepaid_amortize')
    const { form } = await loadEditState(txId)
    expect(form.amount).toBe('1200')
    expect(form.prepaidAmount).toBe('1100')
    expect(form.depositAmount).toBe('100')
  })

  it('资产处置：原值来自贷方资产科目，处置收入来自 transactions.amount', async () => {
    await ensurePrereq('asset_dispose')
    const txId = await createTx('asset_dispose')
    const { form } = await loadEditState(txId)
    expect(form.amount).toBe('6000')          // 原值
    expect(form.disposalProceeds).toBe('500') // 处置收入
  })

  it('估值调整：marketValue = transactions.amount', async () => {
    await ensurePrereq('valuation_adjust')
    const txId = await createTx('valuation_adjust')
    const { form } = await loadEditState(txId)
    expect(form.marketValue).toBe('1200')
  })

  it('投资买入：数量/单价来自批次', async () => {
    const txId = await createTx('investment_buy')
    const { form } = await loadEditState(txId)
    expect(form.quantity).toBe('10')
    expect(form.unitPrice).toBe('100')
  })

  it('固定资产购置：折旧年限/残值来自折旧配置', async () => {
    const txId = await createTx('asset_purchase')
    const { form } = await loadEditState(txId)
    expect(form.depreciationMonths).toBe('36')
    expect(form.residualValue).toBe('600')
  })

  it('分拆支出：splitMode=true 且分项逐条回填', async () => {
    const form = seedForm('expense')
    form.amount = '100'
    form.splits = [
      { subjectId: ids.expenseA, amount: '60', subjectName: '' },
      { subjectId: ids.expenseB, amount: '40', subjectName: '' },
    ]
    const txId = await createTx('expense', form)
    const state = await loadEditState(txId)
    expect(state.splitMode).toBe(true)
    expect(state.form.splits.map((s: any) => s.amount)).toEqual(['60', '40'])
    expect(state.form.splits.map((s: any) => s.subjectId)).toEqual([ids.expenseA, ids.expenseB])
  })

  it('标签：tagIds 回填', async () => {
    const form = seedForm('expense')
    form.tagIds = [ids.tag1, ids.tag2]
    const txId = await createTx('expense', form)
    const { form: loaded } = await loadEditState(txId)
    expect([...loaded.tagIds].sort()).toEqual([ids.tag1, ids.tag2].sort())
  })
})

// ---------------------------------------------------------------------------
// 3) 编辑真的改东西：数值要生效、分录要平衡
// ---------------------------------------------------------------------------
describe('R4 编辑改动', () => {
  it('工资改税前金额：grossAmount 生效且分录平衡、个税社保保留', async () => {
    const txId = await createTx('salary')
    const state = await loadEditState(txId)
    state.form.grossAmount = '15000'

    const res = await submitTransactionForm({
      form: state.form, type: state.type, splitMode: state.splitMode, ctx,
      submit: (p) => store.updateTx(txId, p),
    })
    expect(res.status).toBe('saved')

    const tx = await db.queryOne<{ amount: number }>('SELECT amount FROM transactions WHERE id = ?', [txId])
    expect(Number(tx?.amount)).toBe(15000)

    const entries = await db.query<{ direction: string; amount: number; subjectId: number }>(
      'SELECT direction, amount, subject_id AS subjectId FROM journal_entries WHERE transaction_id = ?', [txId]
    )
    const dr = entries.filter(e => e.direction === 'debit').reduce((s, e) => s + e.amount, 0)
    const cr = entries.filter(e => e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
    expect(Math.round(dr * 100) / 100).toBe(Math.round(cr * 100) / 100)

    const sumOf = (subjectId: number) =>
      entries.filter(e => e.subjectId === subjectId && e.direction === 'debit')
        .reduce((s, e) => s + e.amount, 0)
    expect(sumOf(ids.code50803)).toBe(800)   // 个税
    expect(sumOf(ids.code50804)).toBe(1500)  // 社保
  })

  it('分拆 3 行改成 1 行：split_transactions 只剩 1 行且合计 = 金额', async () => {
    const form = seedForm('expense')
    form.amount = '100'
    form.splits = [
      { subjectId: ids.expenseA, amount: '30', subjectName: '' },
      { subjectId: ids.expenseB, amount: '30', subjectName: '' },
      { subjectId: ids.expenseA, amount: '40', subjectName: '' },
    ]
    const txId = await createTx('expense', form)
    expect((await db.query('SELECT id FROM split_transactions WHERE transaction_id = ?', [txId])).length).toBe(3)

    const state = await loadEditState(txId)
    state.form.amount = '50'
    state.form.splits = [{ subjectId: ids.expenseA, amount: '50', subjectName: '' }]

    const res = await submitTransactionForm({
      form: state.form, type: state.type, splitMode: state.splitMode, ctx,
      submit: (p) => store.updateTx(txId, p),
    })
    expect(res.status).toBe('saved')

    const splits = await db.query<any>(
      'SELECT subject_id AS subjectId, amount FROM split_transactions WHERE transaction_id = ?', [txId]
    )
    expect(splits.length).toBe(1)
    expect(Number(splits[0].amount)).toBe(50)
    expect(Number(splits[0].subjectId)).toBe(ids.expenseA)

    const tx = await db.queryOne<{ amount: number }>('SELECT amount FROM transactions WHERE id = ?', [txId])
    expect(Number(tx?.amount)).toBe(50)
  })

  it('编辑时新增一个标签：原有标签仍在（D5 回归）', async () => {
    const form = seedForm('expense')
    form.tagIds = [ids.tag1, ids.tag2]
    const txId = await createTx('expense', form)

    const state = await loadEditState(txId)
    expect(state.form.tagIds.length).toBe(2)
    state.form.tagIds = [...state.form.tagIds, ids.tag3]

    const res = await submitTransactionForm({
      form: state.form, type: state.type, splitMode: state.splitMode, ctx,
      submit: (p) => store.updateTx(txId, p),
    })
    expect(res.status).toBe('saved')

    const tags = await db.query<{ tagId: number }>(
      'SELECT tag_id AS tagId FROM transaction_tags WHERE transaction_id = ? ORDER BY tag_id', [txId]
    )
    expect(tags.map(t => Number(t.tagId)).sort()).toEqual([ids.tag1, ids.tag2, ids.tag3].sort())
  })

  it('清空所有标签（传空数组）才真的清空', async () => {
    const form = seedForm('expense')
    form.tagIds = [ids.tag1]
    const txId = await createTx('expense', form)

    const state = await loadEditState(txId)
    state.form.tagIds = []
    await submitTransactionForm({
      form: state.form, type: state.type, splitMode: state.splitMode, ctx,
      submit: (p) => store.updateTx(txId, p),
    })
    const tags = await db.query('SELECT tag_id FROM transaction_tags WHERE transaction_id = ?', [txId])
    expect(tags.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 4) 默认日期走本地时区
// ---------------------------------------------------------------------------
describe('R4 默认日期用本地时区（不再走 toISOString）', () => {
  afterEach(() => vi.useRealTimers())

  it('本地 03:00 时默认日期是当天（北京时间不会变昨天）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 30, 3, 0, 0)) // 本地 2026-11-30 03:00
    const today = defaultTxDate()
    expect(today).toBe('2026-11-30')

    // 在 UTC+8 下，旧实现（toISOString().slice(0,10)）会算成 11-29 —— 这正是 bug。
    if (new Date().getTimezoneOffset() === -480) {
      expect(new Date().toISOString().slice(0, 10)).toBe('2026-11-29')
    }
  })

  it('payloadEquals 只比较语义（键序/undefined 不影响）', () => {
    expect(payloadEquals({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(payloadEquals({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(payloadEquals({ a: 1 }, { a: 2 })).toBe(false)
    expect(payloadEquals({ a: [1, 2] }, { a: [2, 1] })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 5) 类型字段的校验顺序：不允许「不报错但存错数」
// ---------------------------------------------------------------------------
describe('R4 类型字段校验', () => {
  it('还款：只填本金不填利息，且本金 ≠ 总额 → 拦下（不会静默当无息）', () => {
    const form = seedForm('loan_repay')
    form.interestAmount = ''
    form.principalAmount = '900' // 总额 1050 → 900 ≠ 1050
    const res = buildPayloadSafe(form, 'loan_repay')
    expect(res.ok).toBe(false)
    expect(res.errors?.some(e => e.includes('本金必须等于还款总额'))).toBe(true)
  })

  it('还款：只填本金且正好等于总额 → 视为无息，可以提交', () => {
    const form = seedForm('loan_repay')
    form.interestAmount = ''
    form.principalAmount = '1050'
    const res = buildPayloadSafe(form, 'loan_repay')
    expect(res.ok).toBe(true)
    expect(res.payload.interestAmount).toBeUndefined()
    expect(res.payload.principalAmount).toBe(1050)
  })

  it('工资：税前金额为空 → 拦下（不会按 0 建账）', () => {
    const form = seedForm('salary')
    form.grossAmount = ''
    const res = buildPayloadSafe(form, 'salary')
    expect(res.ok).toBe(false)
    expect(res.errors?.some(e => e.includes('请填写金额'))).toBe(true)
  })

  it('估值调整：marketValue 为空 → 拦下', () => {
    const form = seedForm('valuation_adjust')
    form.marketValue = ''
    const res = buildPayloadSafe(form, 'valuation_adjust')
    expect(res.ok).toBe(false)
  })

  it('资产处置：处置收入为空 → 拦下', () => {
    const form = seedForm('asset_dispose')
    form.disposalProceeds = ''
    const res = buildPayloadSafe(form, 'asset_dispose')
    expect(res.ok).toBe(false)
    expect(res.errors?.some(e => e.includes('处置收入'))).toBe(true)
  })
})

/** buildPayload 的「不抛错」包装：返回 ok/errors/payload，方便断言 */
function buildPayloadSafe(form: any, type: string): { ok: boolean; errors?: string[]; payload?: any } {
  try {
    return { ok: true, payload: buildPayload({ form, type, ctx }) }
  } catch (e: any) {
    return { ok: false, errors: [String(e?.message ?? e)] }
  }
}
