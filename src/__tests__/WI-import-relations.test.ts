/**
 * WI — 换设备恢复：把 4 个关系段（摊销计划 / 分拆明细 / 标签+交易标签 / 投资批次）补进导入链路
 *
 * 归零问题：导出里有这些段、导入只写交易与分录 → 跨设备恢复出来的是「残废账本」
 * （分拆明细、摊销计划、投资批次、标签全丢）。
 *
 * 本文件的 (a) 是核心验收：**真实源库 → buildBackupSnapshot() → 全新空库 → importBackup()**
 * 的闭环，然后逐字段比对四张表（用自然键代替自增 id）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { importBackup, IMPORT_VERSION } from '@/pages/settings/import-pipeline'
import { buildBackupSnapshot } from '@/pages/settings/export-utils'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'

type DbLike = {
  query<T = any>(sql: string, params?: any[]): Promise<T[]>
  queryOne<T = any>(sql: string, params?: any[]): Promise<T | null>
  insert(sql: string, params?: any[]): Promise<number>
  execute(sql: string, params?: any[]): Promise<void>
}

async function count(db: DbLike, table: string): Promise<number> {
  const row = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
  return Number(row?.n ?? 0)
}

/** 关系段的「自然键投影」：去掉自增 id / created_at，把外键换成业务键，便于逐字段比对 */
async function relationProjection(db: DbLike) {
  const amortization = await db.query<any>(
    `SELECT a.total_amount AS totalAmount, a.periods, a.amount_per_period AS perPeriod,
            a.remaining_periods AS remainingPeriods, a.start_date AS startDate, a.is_active AS isActive,
            acc.subject_code AS accountCode, t.note AS txNote
       FROM amortization_schedules a
       LEFT JOIN accounts acc ON acc.id = a.l3_subject_id
       LEFT JOIN transactions t ON t.id = a.transaction_id
      ORDER BY a.start_date, a.total_amount`
  )
  const splits = await db.query<any>(
    `SELECT s.amount, s.note, s.sort_order AS sortOrder,
            sub.code AS subjectCode, t.note AS txNote
       FROM split_transactions s
       LEFT JOIN accounting_subjects sub ON sub.id = s.subject_id
       LEFT JOIN transactions t ON t.id = s.transaction_id
      ORDER BY t.note, s.sort_order`
  )
  const tags = await db.query<any>('SELECT name, color FROM tags ORDER BY name')
  const transactionTags = await db.query<any>(
    `SELECT t.note AS txNote, g.name AS tagName
       FROM transaction_tags tt
       LEFT JOIN transactions t ON t.id = tt.transaction_id
       LEFT JOIN tags g ON g.id = tt.tag_id
      ORDER BY t.note, g.name`
  )
  const lots = await db.query<any>(
    `SELECT l.buy_date AS buyDate, l.quantity, l.unit_cost AS unitCost,
            l.remaining_qty AS remainingQty, l.remaining_cost AS remainingCost,
            acc.subject_code AS accountCode, t.note AS txNote
       FROM investment_lots l
       LEFT JOIN accounts acc ON acc.id = l.l3_subject_id
       LEFT JOIN transactions t ON t.id = l.transaction_id
      ORDER BY l.buy_date, l.quantity`
  )
  // —— 第七轮：配置类 6 张表（同样用自然键） ——
  const indicators = await db.query<any>(
    `SELECT name, formula, decimal_places AS decimalPlaces, is_active AS isActive
       FROM user_indicators ORDER BY name`
  )
  const reports = await db.query<any>(
    `SELECT name, filters, sort_field AS sortField, display_fields AS displayFields, is_pinned AS isPinned
       FROM saved_reports ORDER BY name`
  )
  const budgets = await db.query<any>(
    'SELECT monthly_cap AS monthlyCap, active_month AS activeMonth, is_active AS isActive FROM budget_overall ORDER BY active_month'
  )
  const thresholds = await db.query<any>(
    `SELECT sub.code AS subjectCode, b.amount, b.is_active AS isActive
       FROM budget_thresholds b
       LEFT JOIN accounting_subjects sub ON sub.id = b.subject_id
      ORDER BY sub.code, b.amount`
  )
  const recurringRules = await db.query<any>(
    `SELECT r.name, r.tx_type AS txType, r.amount, sub.code AS subjectCode,
            r.frequency, r.start_date AS startDate, r.end_date AS endDate, r.is_active AS isActive
       FROM recurring_rules r
       LEFT JOIN accounting_subjects sub ON sub.id = r.subject_id
      ORDER BY r.name, r.start_date`
  )
  const pendingItems = await db.query<any>(
    `SELECT p.item_type AS itemType, p.description, p.amount, p.due_date AS dueDate,
            p.is_done AS isDone,
            CASE p.item_type
              WHEN 'amortization' THEN (SELECT a.start_date FROM amortization_schedules a WHERE a.id = p.reference_id)
              WHEN 'depreciation' THEN 'dep' || p.reference_id
              ELSE 'rec' || p.reference_id
            END AS referenceKey
       FROM pending_items p
      ORDER BY p.description`
  )
  return { amortization, splits, tags, transactionTags, lots, indicators, reports, budgets, thresholds, recurringRules, pendingItems }
}

/** 造一个「用过一阵子」的源库：真 builder 写入，不是手搓 JSON */
async function buildSourceDb() {
  const src = new TestDatabase()
  await src.init()

  const subs = await src.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  const cashSubject = byCode.get('10201')!
  const expenseA = byCode.get('50201')!
  const expenseB = byCode.get('50202')!
  const investSubject = byCode.get('12101')!
  const prepaidSubject = byCode.get('14100')!

  const cashId = await src.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['现金', '10201101', 'cash', cashSubject]
  )
  const investId = await src.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['股票账户', '12101101', 'investment', investSubject]
  )
  const prepaidAccountId = await src.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['预付账户', '14100101', 'prepaid', prepaidSubject]
  )

  const builder = new JournalEntryBuilder(src)
  const expense = await builder.process({
    txType: 'expense', txDate: '2026-06-01', amount: 100,
    subjectId: expenseA, accountId: cashId, note: '超市',
    splits: [
      { subjectId: expenseA, amount: 60 },
      { subjectId: expenseB, amount: 40 },
    ],
  })
  await builder.process({
    txType: 'investment_buy', txDate: '2026-06-02', amount: 1000,
    subjectId: investSubject, accountId: cashId, l3SubjectId: investId,
    quantity: 10, unitPrice: 100, note: '买股票',
  })
  await builder.process({
    txType: 'prepaid_amortize', txDate: '2026-06-03', amount: 1200,
    subjectId: byCode.get('50102')!, accountId: prepaidAccountId,
    l3SubjectId: prepaidAccountId, prepaidAmount: 1200, note: '预付房租',
  })

  // 标签 + 交易标签（真表结构，不走备份对象）
  const tagId = await src.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['日常', '#FF9500'])
  await src.insert('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [expense.transactionId, tagId])

  // —— 第七轮：配置类数据 ——
  const presetIndicatorCount = Number(
    (await src.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM user_indicators'))?.n ?? 0
  )
  await src.insert(
    'INSERT INTO user_indicators (name, formula, decimal_places, is_active) VALUES (?, ?, ?, ?)',
    ['自定义-储蓄率', '(income - expense) / income * 100', 1, 1]
  )
  await src.insert(
    'INSERT INTO user_indicators (name, formula, decimal_places, is_active) VALUES (?, ?, ?, ?)',
    ['自定义-日均支出', 'expense / 30', 2, 0]
  )
  await src.insert(
    'INSERT INTO saved_reports (name, filters, sort_field, display_fields, is_pinned) VALUES (?, ?, ?, ?, ?)',
    ['月度餐饮', '{"txType":"expense","subjectId":50}', 'tx_date DESC', '["txDate","amount"]', 1]
  )
  await src.insert(
    'INSERT INTO budget_overall (monthly_cap, active_month, is_active) VALUES (?, ?, ?)',
    [5000, '2026-06', 1]
  )
  await src.insert(
    'INSERT INTO budget_thresholds (subject_id, amount, is_active) VALUES (?, ?, ?)',
    [expenseA, 1500, 1]
  )
  await src.insert(
    'INSERT INTO budget_thresholds (subject_id, amount, is_active) VALUES (?, ?, ?)',
    [expenseB, 800, 1]
  )
  const ruleId = await src.insert(
    `INSERT INTO recurring_rules
       (name, tx_type, amount, subject_id, account_id, frequency, start_date, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['房租', 'expense', 3000, expenseA, cashId, 'monthly', '2026-06-01', 1]
  )
  const scheduleId = Number(
    (await src.queryOne<{ id: number }>('SELECT id FROM amortization_schedules'))?.id ?? 0
  )
  await src.insert(
    'INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done) VALUES (?, ?, ?, ?, ?, ?)',
    ['amortization', scheduleId, '摊销房租', 100, '2026-07-01', 0]
  )
  await src.insert(
    'INSERT INTO pending_items (item_type, reference_id, description, amount, due_date, is_done) VALUES (?, ?, ?, ?, ?, ?)',
    ['recurring', ruleId, '确认房租', 3000, '2026-06-05', 0]
  )

  return {
    src, cashId, investId, prepaidAccountId, expenseTxId: expense.transactionId,
    presetIndicatorCount, ruleId, scheduleId,
  }
}

let target: TestDatabase

beforeEach(async () => {
  target = new TestDatabase()
  await target.init()
})

afterEach(async () => {
  await target.close()
})

describe('(a) 换设备闭环：真源库 → 快照 → 全新空库导入 → 四张表逐字段相等', () => {
  it('摊销计划 / 分拆明细 / 标签 / 交易标签 / 投资批次 全部恢复', async () => {
    const { src, presetIndicatorCount } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    const before = await relationProjection(src)

    // 源库确实有这些数据（防止测试空转）
    expect(before.amortization.length).toBe(1)
    expect(before.splits.length).toBe(2)
    expect(before.tags.length).toBe(1)
    expect(before.transactionTags.length).toBe(1)
    expect(before.lots.length).toBe(1)
    expect(before.reports.length).toBe(1)
    expect(before.budgets.length).toBe(1)
    expect(before.thresholds.length).toBe(2)
    expect(before.recurringRules.length).toBe(1)
    expect(before.pendingItems.length).toBe(2)

    const res = await importBackup(target, snapshot)
    expect(res.ok).toBe(true)
    expect(res.counts.added).toBe(3)

    expect(res.relations.amortizationSchedules).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.splitTransactions).toEqual({ created: 2, skipped: 0 })
    expect(res.relations.tags).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.transactionTags).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.investmentLots).toEqual({ created: 1, skipped: 0 })
    // 预置指标在目标库里同名 → 跳过；两条自定义指标新建
    expect(res.relations.userIndicators).toEqual({
      created: 2,
      skipped: presetIndicatorCount,
    })
    expect(res.relations.savedReports).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.budgets).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.budgetThresholds).toEqual({ created: 2, skipped: 0 })
    expect(res.relations.recurringRules).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.pendingItems).toEqual({ created: 2, skipped: 0 })

    const after = await relationProjection(target)
    expect(after).toEqual(before)

    // 行数也对得上（含主表）
    expect(await count(target, 'transactions')).toBe(await count(src, 'transactions'))
    expect(await count(target, 'journal_entries')).toBe(await count(src, 'journal_entries'))

    await src.close()
  })
})

describe('(b) 来源交易未写入时，摊销计划跳过而不是 NOT NULL 崩', () => {
  it('transaction_id 指向不存在的交易 → 跳过 + warning，0 行写入', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    snapshot.amortizationSchedules[0].transactionId = 999999

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.amortizationSchedules).toEqual({ created: 0, skipped: 1 })
    expect(await count(target, 'amortization_schedules')).toBe(0)
    expect(res.warnings.some(w => w.includes('来源交易未在本次导入中写入'))).toBe(true)

    await src.close()
  })

  it('交易因「库内已存在」被跳过时，其摊销计划也跳过（不重复建计划）', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    await importBackup(target, snapshot)

    // 删掉计划，模拟「目标库少了计划」；再导入同一份备份（交易全部命中库内已有 → 被跳过）
    await target.execute('DELETE FROM amortization_schedules')
    const again = await importBackup(target, snapshot)

    expect(again.ok).toBe(true)
    expect(again.counts.added).toBe(0)
    expect(again.relations.amortizationSchedules).toEqual({ created: 0, skipped: 1 })
    expect(await count(target, 'amortization_schedules')).toBe(0)

    await src.close()
  })
})

describe('(c) 分拆合计 ≠ 父交易金额 → 整笔跳过分拆', () => {
  it('合计 150 vs 交易 100：0 行写入 + warning，交易本身仍导入', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    snapshot.splitTransactions[0].amount = 110 // 60 → 110，合计变成 150

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.splitTransactions).toEqual({ created: 0, skipped: 2 })
    expect(await count(target, 'split_transactions')).toBe(0)
    expect(res.warnings.some(w => w.includes('与交易金额') && w.includes('不一致'))).toBe(true)
    // 交易本身照常导入（不写半套 = 分拆整笔跳过，不影响主表）
    expect(await count(target, 'transactions')).toBe(3)

    await src.close()
  })
})

describe('(d) 同名标签复用目标库已有 id', () => {
  it('目标库已有「日常」→ 不重复插入，关联指向老 id', async () => {
    const existingTagId = await target.insert('INSERT INTO tags (name, color) VALUES (?, ?)', ['日常', '#123456'])
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.tags).toEqual({ created: 0, skipped: 1 })
    expect(await count(target, 'tags')).toBe(1)

    const rows = await target.query<{ id: number; name: string; color: string }>('SELECT id, name, color FROM tags')
    expect(rows).toEqual([{ id: existingTagId, name: '日常', color: '#123456' }]) // 目标库颜色不被覆盖

    const link = await target.query<{ tagId: number }>('SELECT tag_id AS tagId FROM transaction_tags')
    expect(link.map(l => Number(l.tagId))).toEqual([existingTagId])

    await src.close()
  })
})

describe('(e) 投资批次 remaining_qty > quantity → 拒绝', () => {
  it('预校验拦住，整批不写', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    snapshot.investmentLots[0].remainingQty = Number(snapshot.investmentLots[0].quantity) + 1

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.message.includes('remaining_qty') && i.message.includes('不能大于 quantity'))).toBe(true)
    expect(await count(target, 'investment_lots')).toBe(0)
    expect(await count(target, 'transactions')).toBe(0)

    await src.close()
  })
})

describe('(f) 同一份备份导入两次：第二次全部 skipped，四张表行数不变', () => {
  it('幂等', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)

    await importBackup(target, snapshot)
    const before = {
      amort: await count(target, 'amortization_schedules'),
      splits: await count(target, 'split_transactions'),
      tags: await count(target, 'tags'),
      txTags: await count(target, 'transaction_tags'),
      lots: await count(target, 'investment_lots'),
    }

    const again = await importBackup(target, snapshot)

    expect(again.ok).toBe(true)
    expect(again.counts).toEqual({ added: 0, skipped: 3, failed: 0 })
    expect(again.relations.amortizationSchedules.created).toBe(0)
    expect(again.relations.splitTransactions.created).toBe(0)
    expect(again.relations.investmentLots.created).toBe(0)
    expect(again.relations.transactionTags.created).toBe(0)

    expect(await count(target, 'amortization_schedules')).toBe(before.amort)
    expect(await count(target, 'split_transactions')).toBe(before.splits)
    expect(await count(target, 'tags')).toBe(before.tags)
    expect(await count(target, 'transaction_tags')).toBe(before.txTags)
    expect(await count(target, 'investment_lots')).toBe(before.lots)

    await src.close()
  })
})

describe('(g) 版本差异：备份有段、目标库没表 → warning 跳过整段，不报错', () => {
  it('目标库缺 split_transactions / investment_lots 表时整体仍成功', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)

    await target.execute('DROP TABLE split_transactions')
    await target.execute('DROP TABLE investment_lots')

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.warnings.some(w => w.includes('split_transactions'))).toBe(true)
    expect(res.warnings.some(w => w.includes('investment_lots'))).toBe(true)
    expect(await count(target, 'transactions')).toBe(3)

    await src.close()
  })
})

describe('(h) 备份格式兼容：snake_case 段名也能读', () => {
  it('split_transactions / transaction_tags / investment_lots 键名', async () => {
    const { src } = await buildSourceDb()
    const snapshot: any = await buildBackupSnapshot(src)
    snapshot.split_transactions = snapshot.splitTransactions
    snapshot.transaction_tags = snapshot.transactionTags
    snapshot.investment_lots = snapshot.investmentLots
    snapshot.amortization_schedules = snapshot.amortizationSchedules
    delete snapshot.splitTransactions
    delete snapshot.transactionTags
    delete snapshot.investmentLots
    delete snapshot.amortizationSchedules

    const res = await importBackup(target, snapshot)
    expect(res.ok).toBe(true)
    expect(await count(target, 'split_transactions')).toBe(2)
    expect(await count(target, 'investment_lots')).toBe(1)
    expect(await count(target, 'transaction_tags')).toBe(1)
    expect(await count(target, 'amortization_schedules')).toBe(1)

    await src.close()
  })
})

// ---------------------------------------------------------------------------
// 第七轮：配置类 6 张表（指标 / 保存报表 / 预算+阈值 / 定期规则 / 待办）
// ---------------------------------------------------------------------------

describe('(i) 配置类闭环：6 张表逐字段相等', () => {
  it('自定义指标 / 保存报表 / 预算+阈值 / 定期规则 / 待办 全部恢复', async () => {
    const { src, presetIndicatorCount } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)
    const before = await relationProjection(src)

    const res = await importBackup(target, snapshot)
    expect(res.ok).toBe(true)

    // 逐段计数：预置指标同名跳过，其余新建
    expect(res.relations.userIndicators).toEqual({ created: 2, skipped: presetIndicatorCount })
    expect(res.relations.savedReports).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.budgets).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.budgetThresholds).toEqual({ created: 2, skipped: 0 })
    expect(res.relations.recurringRules).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.pendingItems).toEqual({ created: 2, skipped: 0 })

    // 行数一致
    for (const t of ['user_indicators', 'saved_reports', 'budget_overall', 'budget_thresholds', 'recurring_rules', 'pending_items']) {
      expect({ table: t, n: await count(target, t) }).toEqual({ table: t, n: await count(src, t) })
    }

    // 内容逐字段一致（自然键投影）
    const after = await relationProjection(target)
    expect(after.indicators).toEqual(before.indicators)
    expect(after.reports).toEqual(before.reports)
    expect(after.budgets).toEqual(before.budgets)
    expect(after.thresholds).toEqual(before.thresholds)
    expect(after.recurringRules).toEqual(before.recurringRules)
    expect(after.pendingItems).toEqual(before.pendingItems)

    // 待办的软引用必须指向「新导入的那条摊销计划」，而不是旧 id
    const pending = await target.queryOne<{ referenceId: number }>(
      "SELECT reference_id AS referenceId FROM pending_items WHERE item_type = 'amortization'"
    )
    const schedule = await target.queryOne<{ id: number }>('SELECT id FROM amortization_schedules')
    expect(Number(pending?.referenceId)).toBe(Number(schedule?.id))

    // 定期规则的软引用同理
    const pendingRule = await target.queryOne<{ referenceId: number }>(
      "SELECT reference_id AS referenceId FROM pending_items WHERE item_type = 'recurring'"
    )
    const rule = await target.queryOne<{ id: number }>('SELECT id FROM recurring_rules')
    expect(Number(pendingRule?.referenceId)).toBe(Number(rule?.id))

    await src.close()
  })

  it('待办引用的计划/规则未导入时：行保留、reference_id 置 0、记 warning', async () => {
    const { src } = await buildSourceDb()
    const snapshot: any = await buildBackupSnapshot(src)
    // 把摊销计划整段干掉，但仍保留引用它的待办
    snapshot.amortizationSchedules = []

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    const row = await target.queryOne<{ referenceId: number }>(
      "SELECT reference_id AS referenceId FROM pending_items WHERE item_type = 'amortization'"
    )
    expect(row).not.toBe(null)               // 行保留
    expect(Number(row?.referenceId)).toBe(0)  // 软引用置空
    expect(res.warnings.some(w => w.includes('reference_id 已置 0'))).toBe(true)

    await src.close()
  })
})

describe('(j) 预算阈值指向不存在的科目 → 跳过该行，预算本体照常导入', () => {
  it('阈值行级跳过 + warning', async () => {
    const { src } = await buildSourceDb()
    const snapshot: any = await buildBackupSnapshot(src)
    snapshot.budgetThresholds[0].subjectId = 999999 // 目标库与备份科目段都没有

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.budgets).toEqual({ created: 1, skipped: 0 })
    expect(res.relations.budgetThresholds).toEqual({ created: 1, skipped: 1 })
    expect(await count(target, 'budget_overall')).toBe(1)
    expect(await count(target, 'budget_thresholds')).toBe(1)
    expect(res.warnings.some(w => w.includes('科目 id=999999') && w.includes('已跳过'))).toBe(true)

    await src.close()
  })

  it('定期规则映射不到账户 → 跳过该规则 + warning', async () => {
    const { src } = await buildSourceDb()
    const snapshot: any = await buildBackupSnapshot(src)
    snapshot.recurringRules[0].accountId = 888888

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.recurringRules).toEqual({ created: 0, skipped: 1 })
    expect(await count(target, 'recurring_rules')).toBe(0)
    expect(res.warnings.some(w => w.includes('账户 id=888888'))).toBe(true)

    await src.close()
  })
})

describe('(k) 目标库已有同名指标/报表 → 跳过不覆盖', () => {
  it('同名自定义指标与保存报表保留目标库版本', async () => {
    await target.insert(
      'INSERT INTO user_indicators (name, formula, decimal_places, is_active) VALUES (?, ?, ?, ?)',
      ['自定义-储蓄率', 'target_version', 0, 1]
    )
    await target.insert(
      'INSERT INTO saved_reports (name, filters, sort_field, display_fields, is_pinned) VALUES (?, ?, ?, ?, ?)',
      ['月度餐饮', '{"target":true}', 'amount DESC', '[]', 0]
    )
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)

    const res = await importBackup(target, snapshot)

    expect(res.ok).toBe(true)
    expect(res.relations.userIndicators.created).toBe(1) // 另一条不同名的新建
    expect(res.relations.userIndicators.skipped).toBeGreaterThanOrEqual(2) // 预置 + 同名
    expect(res.relations.savedReports).toEqual({ created: 0, skipped: 1 })

    const ind = await target.queryOne<{ formula: string; decimalPlaces: number }>(
      "SELECT formula, decimal_places AS decimalPlaces FROM user_indicators WHERE name = '自定义-储蓄率'"
    )
    expect(ind).toEqual({ formula: 'target_version', decimalPlaces: 0 })

    const rep = await target.queryOne<{ filters: string; sortField: string }>(
      "SELECT filters, sort_field AS sortField FROM saved_reports WHERE name = '月度餐饮'"
    )
    expect(rep).toEqual({ filters: '{"target":true}', sortField: 'amount DESC' })

    await src.close()
  })
})

describe('(l) 同一备份导入两次：配置类 6 张表行数不变', () => {
  it('幂等', async () => {
    const { src } = await buildSourceDb()
    const snapshot = await buildBackupSnapshot(src)

    await importBackup(target, snapshot)
    const tables = ['user_indicators', 'saved_reports', 'budget_overall', 'budget_thresholds', 'recurring_rules', 'pending_items']
    const before: Record<string, number> = {}
    for (const t of tables) before[t] = await count(target, t)

    const again = await importBackup(target, snapshot)
    expect(again.ok).toBe(true)
    expect(again.relations.userIndicators.created).toBe(0)
    expect(again.relations.savedReports.created).toBe(0)
    expect(again.relations.budgets.created).toBe(0)
    expect(again.relations.budgetThresholds.created).toBe(0)
    expect(again.relations.recurringRules.created).toBe(0)
    expect(again.relations.pendingItems.created).toBe(0)

    for (const t of tables) {
      expect({ table: t, n: await count(target, t) }).toEqual({ table: t, n: before[t] })
    }

    await src.close()
  })
})
