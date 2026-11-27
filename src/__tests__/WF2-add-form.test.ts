/**
 * WF2 — 记账表单校验与提交守卫（UI-04 / UI-05 / UI-06）
 *
 * 验收点：
 *  ① 空金额 / 负数 / NaN / 非法日期都被拦下，且**不产生任何交易**；
 *  ② 分拆合计 ≠ 金额时拦下；
 *  UI-05 未选科目必须报错，不许回填「第一个二级支出科目」；
 *  UI-06 保存后到导航前不允许再次提交（双击只记一笔）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import {
  isValidDateStr,
  parseNumberField,
  validateTransactionForm,
  buildPayload,
  submitTransactionForm,
  type TxFormState,
} from '@/pages/transactions/add-form'

let db: TestDatabase
let subjectIds: Set<number>
let accountIds: Set<number>
let expenseSubjectId = 0   // 50201 餐饮
let incomeSubjectId = 0    // 40101 工资薪金
let assetSubjectId = 0     // 10201 活期账户 (账户科目)
let accountId = 0

async function count(table: 'transactions' | 'journal_entries'): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return row?.n ?? -1
}

function makeForm(over: Partial<TxFormState> = {}): TxFormState {
  return {
    txDate: '2026-06-15',
    amount: '100',
    subjectId: 0,
    l3SubjectId: null,
    accountId: null,
    toAccountId: null,
    note: '',
    tagIds: [],
    splits: [],
    ...over,
  }
}

/** 走真实的 JournalEntryBuilder —— 校验通过才可能落库，以此证明「不产生交易」。 */
function realSubmit() {
  return async (payload: any) => {
    const builder = new JournalEntryBuilder(db)
    return builder.process(payload)
  }
}

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()

  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  expenseSubjectId = byCode.get('50201')!
  incomeSubjectId = byCode.get('40101')!
  assetSubjectId = byCode.get('10201')!

  accountId = await db.insert(
    `INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)`,
    ['钱包', '10201101', 'cash', assetSubjectId]
  )

  subjectIds = new Set(subs.map(s => s.id))
  accountIds = new Set([accountId])
})

afterEach(async () => {
  await db.close()
})

describe('UI-04 日期与金额校验', () => {
  it('isValidDateStr 只接受真实的 YYYY-MM-DD', () => {
    expect(isValidDateStr('2026-06-15')).toBe(true)
    expect(isValidDateStr('2026-02-30')).toBe(false)   // 2 月没有 30 号
    expect(isValidDateStr('2026-13-01')).toBe(false)
    expect(isValidDateStr('2026-6-1')).toBe(false)
    expect(isValidDateStr('2026/06/15')).toBe(false)
    expect(isValidDateStr('')).toBe(false)
    expect(isValidDateStr(null)).toBe(false)
  })

  it('parseNumberField 区分「没填」与「填错」', () => {
    expect(parseNumberField('')).toEqual({ present: false, value: 0, valid: false })
    expect(parseNumberField('abc').valid).toBe(false)
    expect(parseNumberField('abc').present).toBe(true)
    expect(parseNumberField('12.5')).toEqual({ present: true, value: 12.5, valid: true })
  })

  const invalidAmounts: [string, unknown][] = [
    ['空金额', ''],
    ['负数', '-5'],
    ['零', '0'],
    ['NaN 字符串', 'abc'],
    ['Infinity', 'Infinity'],
  ]

  it.each(invalidAmounts)('%s 被拦下且不产生交易', async (_label, amount) => {
    const before = await count('transactions')
    const res = await submitTransactionForm({
      form: makeForm({ amount: amount as any, subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })

    expect(res.status).toBe('invalid')
    expect(res.errors?.length).toBeGreaterThan(0)
    expect(await count('transactions')).toBe(before)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  const invalidDates = ['2026-02-30', '2026-13-40', 'not-a-date', '2026/06/15', '']

  it.each(invalidDates)('非法日期 %s 被拦下且不产生交易', async (date) => {
    const res = await submitTransactionForm({
      form: makeForm({ txDate: date, subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })

    expect(res.status).toBe('invalid')
    expect(res.errors?.some(e => e.includes('日期'))).toBe(true)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('必填账户缺失被拦下', async () => {
    const res = await submitTransactionForm({
      form: makeForm({ subjectId: expenseSubjectId, accountId: null }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })
    expect(res.status).toBe('invalid')
    expect(res.errors).toContain('请选择账户')
    expect(await count('transactions')).toBe(0)
  })

  it('合法支出可以保存，借贷平衡', async () => {
    const res = await submitTransactionForm({
      form: makeForm({ amount: '128.456', subjectId: expenseSubjectId, accountId, note: '午饭' }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })

    expect(res.status).toBe('saved')
    expect(res.payload.amount).toBe(128.46) // 收口到分

    expect(await count('transactions')).toBe(1)
    expect(await count('journal_entries')).toBe(2)

    const tx = await db.queryOne<{ amount: number; subjectId: number }>('SELECT amount, subject_id FROM transactions')
    expect(tx?.amount).toBe(128.46)
    expect(tx?.subjectId).toBe(expenseSubjectId)

    const sums = await db.queryOne<{ dr: number; cr: number }>(
      'SELECT SUM(CASE WHEN direction = ? THEN amount ELSE 0 END) AS dr, SUM(CASE WHEN direction = ? THEN amount ELSE 0 END) AS cr FROM journal_entries',
      ['debit', 'credit']
    )
    expect(sums?.dr).toBeCloseTo(128.46, 2)
    expect(sums?.cr).toBeCloseTo(128.46, 2)
  })
})

describe('UI-05 未选科目必须报错，不许静默回填', () => {
  it('收入未选科目 → 请选择科目，且不落库', async () => {
    const res = await submitTransactionForm({
      form: makeForm({ type: 'income', subjectId: 0, accountId, amount: '500' } as any),
      type: 'income',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })
    expect(res.status).toBe('invalid')
    expect(res.errors).toContain('请选择科目')
    expect(await count('transactions')).toBe(0)
  })

  it('支出未选科目 → 不会落到「第一个二级支出科目」', async () => {
    const res = await submitTransactionForm({
      form: makeForm({ subjectId: 0, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })
    expect(res.status).toBe('invalid')
    expect(res.errors).toContain('请选择科目')
    expect(await count('transactions')).toBe(0)

    // buildPayload 也不做任何猜测
    expect(() => buildPayload({
      form: makeForm({ subjectId: 0, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
    })).toThrow(/请选择科目/)
  })

  it('收入选了收入科目可以保存（不再被改成支出科目）', async () => {
    const res = await submitTransactionForm({
      form: makeForm({ subjectId: incomeSubjectId, accountId, amount: '8000', note: '工资外收入' }),
      type: 'income',
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })
    expect(res.status).toBe('saved')
    const tx = await db.queryOne<{ subjectId: number }>('SELECT subject_id FROM transactions')
    expect(tx?.subjectId).toBe(incomeSubjectId)
  })

  it('科目 id 不存在时也会被外键预校验拦下', async () => {
    const res = await validateTransactionForm({
      form: makeForm({ subjectId: 999999, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('不存在'))).toBe(true)
  })
})

describe('UI-04 ② 分拆合计必须等于金额', () => {
  it('分拆合计 500 与金额 1000 不一致 → 拦下且不落库', async () => {
    const res = await submitTransactionForm({
      form: makeForm({
        amount: '1000',
        subjectId: 0,
        accountId,
        splits: [
          { subjectId: expenseSubjectId, amount: '300' },
          { subjectId: expenseSubjectId, amount: '200' },
        ],
      }),
      type: 'expense',
      splitMode: true,
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })

    expect(res.status).toBe('invalid')
    expect(res.errors?.some(e => e.includes('分拆合计') && e.includes('不一致'))).toBe(true)
    expect(await count('transactions')).toBe(0)
    expect(await count('journal_entries')).toBe(0)
  })

  it('分拆合计与金额一致 → 通过，amount = 合计', async () => {
    const res = await submitTransactionForm({
      form: makeForm({
        amount: '500',
        subjectId: 0,
        accountId,
        splits: [
          { subjectId: expenseSubjectId, amount: '300' },
          { subjectId: expenseSubjectId, amount: '200' },
        ],
      }),
      type: 'expense',
      splitMode: true,
      ctx: { subjectIds, accountIds },
      submit: realSubmit(),
    })
    expect(res.status).toBe('saved')
    expect(res.payload.amount).toBe(500)

    const tx = await db.queryOne<{ amount: number }>('SELECT amount FROM transactions')
    expect(tx?.amount).toBe(500)

    const splits = await db.query<{ amount: number }>('SELECT amount FROM split_transactions ORDER BY amount')
    expect(splits.map(s => s.amount)).toEqual([200, 300])
  })

  it('分拆模式下表头金额为空时取合计', async () => {
    const res = await validateTransactionForm({
      form: makeForm({
        amount: '',
        subjectId: 0,
        accountId,
        splits: [
          { subjectId: expenseSubjectId, amount: '120.5' },
          { subjectId: expenseSubjectId, amount: '79.5' },
        ],
      }),
      type: 'expense',
      splitMode: true,
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(true)
    expect(res.amount).toBe(200)
  })

  it('分项没选科目/没填金额也会被拦下', async () => {
    const res = await validateTransactionForm({
      form: makeForm({
        amount: '',
        accountId,
        splits: [
          { subjectId: 0, amount: '100' },
          { subjectId: expenseSubjectId, amount: '' },
        ],
      }),
      type: 'expense',
      splitMode: true,
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('未选择科目'))).toBe(true)
    expect(res.errors.some(e => e.includes('未填金额'))).toBe(true)
  })
})

describe('UI-06 重复提交守卫', () => {
  it('双击只提交一次，成功后锁不放', async () => {
    let saving = false
    let calls = 0
    const submit = async () => {
      calls++
      await new Promise(r => setTimeout(r, 10))
    }
    const base = {
      form: makeForm({ subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      isSaving: () => saving,
      setSaving: (v: boolean) => { saving = v },
      submit,
    }

    const p1 = submitTransactionForm(base)
    const p2 = submitTransactionForm(base) // 同一 tick 内的第二次点击
    const [r1, r2] = await Promise.all([p1, p2])

    expect(r1.status).toBe('saved')
    expect(r2.status).toBe('busy')
    expect(calls).toBe(1)
    // 关键：导航完成前不移除锁，否则 1 秒窗口里能再记一笔
    expect(saving).toBe(true)

    // 导航结束后放锁，才允许下一笔
    saving = false
    const r3 = await submitTransactionForm(base)
    expect(r3.status).toBe('saved')
    expect(calls).toBe(2)
  })

  it('校验失败会立刻放锁，不会卡住表单', async () => {
    let saving = false
    const res = await submitTransactionForm({
      form: makeForm({ amount: '', subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      isSaving: () => saving,
      setSaving: (v: boolean) => { saving = v },
      submit: realSubmit(),
    })
    expect(res.status).toBe('invalid')
    expect(saving).toBe(false)
  })

  it('提交抛错时放锁并返回 error', async () => {
    let saving = false
    const res = await submitTransactionForm({
      form: makeForm({ subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      isSaving: () => saving,
      setSaving: (v: boolean) => { saving = v },
      submit: async () => { throw new Error('数据库炸了') },
    })
    expect(res.status).toBe('error')
    expect(res.message).toBe('数据库炸了')
    expect(saving).toBe(false)
  })
})

describe('接住 WP-C 在 builder 层主动抛的业务错', () => {
  const builderErrors = [
    '科目不能为空',
    '分拆合计 500 与交易金额 1000 不一致',
    '估值未发生变化（成本 9000），无需调整',
    '已归档的交易无法修改',
    '卖出数量超过持仓',
  ]

  it.each(builderErrors)('「%s」原样返回给页面（不吞成通用文案）', async (msg) => {
    const res = await submitTransactionForm({
      form: makeForm({ subjectId: expenseSubjectId, accountId }),
      type: 'expense',
      ctx: { subjectIds, accountIds },
      submit: async () => { throw new Error(msg) },
    })
    expect(res.status).toBe('error')
    expect(res.message).toBe(msg)
  })

  it('add.vue 用 res.message 弹 toast，而不是通用「保存失败」文案', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/pages/transactions/add.vue'), 'utf8')
    expect(src).toContain('String(res.message')
    expect(src).toContain("uni.showToast({ title: msg, icon: 'none'")
    expect(src).not.toContain("title: '保存失败: ' + (res.message")
  })
})

describe('类型专属校验', () => {
  it('转账转入与转出账户相同 → 拦下', () => {
    const res = validateTransactionForm({
      form: makeForm({ amount: '100', accountId, toAccountId: accountId }),
      type: 'transfer',
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('不能与转出账户相同'))).toBe(true)
  })

  it('还款：本金 + 利息 ≠ 总额 → 拦下', () => {
    const res = validateTransactionForm({
      form: makeForm({
        amount: '1050', accountId, subjectId: assetSubjectId,
        principalAmount: '900', interestAmount: '50',
      }),
      type: 'loan_repay',
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('本金 + 利息'))).toBe(true)
  })

  it('工资用税前总额作为金额字段', () => {
    const res = validateTransactionForm({
      form: makeForm({
        txDate: '2026-06-10', amount: '', grossAmount: '12000',
        taxAmount: '800', socialAmount: '1500',
        subjectId: incomeSubjectId, accountId,
      }),
      type: 'salary',
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(true)
    expect(res.amount).toBe(12000)
  })

  it('工资：个税 + 社保 ≥ 税前 → 拦下', () => {
    const res = validateTransactionForm({
      form: makeForm({
        amount: '', grossAmount: '3000', taxAmount: '2000', socialAmount: '1500',
        subjectId: incomeSubjectId, accountId,
      }),
      type: 'salary',
      ctx: { subjectIds, accountIds },
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some(e => e.includes('小于税前总额'))).toBe(true)
  })

  it('估值调整用 marketValue，并且必须选三级明细', () => {
    const bad = validateTransactionForm({
      form: makeForm({ amount: '', marketValue: '9000', l3SubjectId: null }),
      type: 'valuation_adjust',
      ctx: { subjectIds, accountIds },
    })
    expect(bad.ok).toBe(false)
    expect(bad.errors.some(e => e.includes('三级明细'))).toBe(true)

    const good = validateTransactionForm({
      form: makeForm({ amount: '', marketValue: '9000', l3SubjectId: accountId }),
      type: 'valuation_adjust',
      ctx: { subjectIds, accountIds },
    })
    expect(good.ok).toBe(true)
    expect(good.amount).toBe(9000)
  })
})
