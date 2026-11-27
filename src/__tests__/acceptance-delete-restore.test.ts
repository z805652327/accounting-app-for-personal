/**
 * 端到端验收发现的 P0 回归锁：删除交易不得销毁会计分录。
 *
 * 发现过程：桌面端冒烟时记一笔 200 支出 → 详情页删除 → 「最近删除」里恢复 →
 * 首页/利润表仍然是 0，但「最近交易」列表里有这笔 −¥200。
 *
 * 根因：`pages/transactions/detail.vue` 的删除先遍历 `getJournalEntries` 逐条
 * `DELETE FROM journal_entries`，再 `softDelete` 主表。于是回收站恢复回来的是
 * 一条没有分录的空壳：列表能看见，报表永远不认，账实分离且不可自愈。
 *
 * 这与 UI-07 修掉的"导入幽灵账"是同一类病，只是入口不同 —— 所以这里同时断言
 * 数据层不变量和页面层的调用方式。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { ReportGenerator } from '@/services/report-generator'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('删除 → 恢复：分录必须活着，报表必须认账', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let res: SubjectResolver
  let repo: TransactionRepository
  let cash: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    res = new SubjectResolver(db)
    await res.preload()
    repo = new TransactionRepository(db)
    cash = await new AccountRepository(db).create({
      name: '卡', subjectCode: '10201001', accountType: 'checking', subjectId: await res.id('10201'),
    })
  })
  afterEach(async () => { await db.close() })

  it('软删除保留分录；恢复后报表重新认账', async () => {
    const tx = await builder.process({
      txType: 'expense', txDate: '2026-11-27', amount: 200,
      subjectId: await res.id('50201'), accountId: cash,
    })
    const report = new ReportGenerator(db)

    expect((await report.generateIncomeStatement(2026, 11)).totalExpense).toBe(200)

    await repo.softDelete(tx.transactionId)

    // 分录一条都不能少（这正是之前被页面层破坏的不变量）
    const kept = await db.query('SELECT id FROM journal_entries WHERE transaction_id = ?', [tx.transactionId])
    expect(kept.length).toBe(2)
    expect((await report.generateIncomeStatement(2026, 11)).totalExpense).toBe(0)

    await repo.restore(tx.transactionId)

    expect((await report.generateIncomeStatement(2026, 11)).totalExpense).toBe(200)
    expect(await repo.findById(tx.transactionId)).not.toBeNull()
  })

  it('页面层不得自行硬删分录（只允许 softDelete / permanentDelete）', () => {
    const pages = fs.readdirSync(path.join(ROOT, 'src/pages'), { recursive: true })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.vue'))
    const offenders: string[] = []
    for (const rel of pages) {
      const src = fs.readFileSync(path.join(ROOT, 'src/pages', rel), 'utf8')
      if (/DELETE\s+FROM\s+journal_entries/i.test(src)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('永久删除才允许级联清分录（守卫仍要求先软删除）', async () => {
    const tx = await builder.process({
      txType: 'expense', txDate: '2026-11-27', amount: 50,
      subjectId: await res.id('50201'), accountId: cash,
    })
    await expect(repo.permanentDelete(tx.transactionId)).rejects.toThrow()
    await repo.softDelete(tx.transactionId)
    await repo.permanentDelete(tx.transactionId)
    const left = await db.query('SELECT id FROM journal_entries WHERE transaction_id = ?', [tx.transactionId])
    expect(left.length).toBe(0)
  })
})
