/**
 * WP-E · 折旧（DP-01 / DP-02 / DP-03 / DP-04 / DP-05）
 *
 * 关键不变量：
 *   ① 计提折旧的**贷方**分录必须带 `l3_subject_id = 资产账户 id`，否则累计折旧恒 0；
 *   ② 提满 `usefulMonths` 后不再产生待办，且 Σ计提 == 原值 − 残值（除不尽也成立）；
 *   ③ 提前终止：`Dr 处置损益 + Dr 累计折旧 = Cr 原值`，借贷必须相等；
 *   ⑤ 所有 `entry_date` 都是 10 字符 `YYYY-MM-DD`。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { DepreciationService } from '@/services/depreciation.service'
import { PendingService } from '@/services/pending.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { localDateString } from '@/utils/format'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/** n 个月前的某天（本地时区，10 字符） */
function monthsAgo(n: number, day = 1): string {
  const now = new Date()
  return localDateString(new Date(now.getFullYear(), now.getMonth() - n, day))
}

const DATE10 = /^\d{4}-\d{2}-\d{2}$/

async function entrySums(db: TestDatabase, transactionId: number) {
  const rows = await db.query<any>(
    'SELECT direction, amount, subject_id FROM journal_entries WHERE transaction_id = ?',
    [transactionId]
  )
  const debit = round2(rows.filter(r => r.direction === 'debit').reduce((s, r) => s + r.amount, 0))
  const credit = round2(rows.filter(r => r.direction === 'credit').reduce((s, r) => s + r.amount, 0))
  return { rows, debit, credit }
}

describe('WP-E 折旧', () => {
  let db: TestDatabase
  let svc: DepreciationService
  let resolve: SubjectResolver
  let repo: AccountRepository
  let depSubjectId: number
  let lossSubjectId: number
  let seq = 0

  /** 每个用例一个独立资产账户（depreciation_configs.account_id 是 UNIQUE） */
  async function makeAssetAccount(name = '设备'): Promise<number> {
    seq++
    return repo.create({
      name: `${name}${seq}`,
      subjectCode: `1310${seq}${String(Date.now()).slice(-3)}`,
      accountType: 'fixed_asset',
      subjectId: await resolve.id('13103'),
    })
  }

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    svc = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    repo = new AccountRepository(db)
    depSubjectId = await resolve.id('15103')
    lossSubjectId = await resolve.id('50703')
  })

  afterEach(async () => { await db.close() })

  it('DP-01: 贷方分录带资产账户 id，累计折旧能取回（不再恒 0）', async () => {
    const accountId = await makeAssetAccount('笔记本')
    const cfgId = await svc.create({
      accountId, assetName: '笔记本',
      originalValue: 10000, residualValue: 1000, usefulMonths: 36,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(2),
    })

    const items = await svc.generatePendingItems()
    expect(items.length).toBeGreaterThan(0)
    const first = items[0]
    expect(first.amount).toBe(250)
    expect(first.dueDate).toMatch(DATE10)

    await svc.executePending(first)

    const credit = await db.queryOne<any>(
      `SELECT * FROM journal_entries WHERE direction = 'credit' AND subject_id = ?`, [depSubjectId]
    )
    expect(credit, '累计折旧贷方分录缺失').not.toBeNull()
    expect(credit.l3SubjectId, 'DP-01: 贷方 l3 必须是资产账户 id').toBe(accountId)

    // 旧实现写 NULL → 这条断言会拿到 0
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(250)

    const orphan = await db.queryOne<any>(
      `SELECT COUNT(*) as cnt FROM journal_entries
       WHERE l3_subject_id IS NULL AND subject_id = ?`, [depSubjectId]
    )
    expect(orphan.cnt, '不应再出现 l3 为 NULL 的累计折旧分录').toBe(0)

    // 借贷相等
    const { debit, credit: cr } = await entrySums(db, credit.transactionId)
    expect(debit).toBe(cr)
    expect(debit).toBe(250)

    // 期次配置仍在
    expect((await svc.findById(cfgId))!.isActive).toBe(1)
  })

  it('DP-04: 提满后不再产生待办，累计折旧 == 原值 − 残值（除不尽）', async () => {
    const accountId = await makeAssetAccount('打印机')
    await svc.create({
      accountId, assetName: '打印机',
      originalValue: 1000, residualValue: 0, usefulMonths: 3,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(6),   // 已过 6 个月 > 3 期
    })

    const pending = new PendingService(db)
    const items = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    // DP-04 上界：min(6, 3) = 3 期，不是 6 期
    expect(items.length).toBe(3)
    expect(items.map(i => i.amount)).toEqual([333.33, 333.33, 333.34])
    const sum = round2(items.reduce((s, i) => s + i.amount, 0))
    expect(sum, '末期倒挤后应精确等于 原值 − 残值').toBe(1000)

    const result = await pending.executeAll()
    expect(result.failed).toEqual([])
    expect(result.executed).toBe(3)
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(1000)

    // 提满后：重新生成不应再有折旧待办
    await pending.generateAll()
    const after = (await pending.getAll()).filter(i => i.itemType === 'depreciation')
    expect(after.length, '提满后不应继续计提').toBe(0)
    // service 层也不再返回任何期次（期次已被处理 + 预算为 0）
    expect((await svc.generatePendingItems()).length, 'service 层不应再产期次').toBe(0)
    // 不会出现净值变负
    expect(await svc.getAccumulatedDepreciation(accountId)).toBeLessThanOrEqual(1000)
  })

  it('DP-04: 残值非 0 时末期同样精确收口', async () => {
    const accountId = await makeAssetAccount('空调')
    await svc.create({
      accountId, assetName: '空调',
      originalValue: 1000, residualValue: 100, usefulMonths: 3,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(4),
    })

    const items = await svc.generatePendingItems()
    expect(items.length).toBe(3)
    expect(round2(items.reduce((s, i) => s + i.amount, 0))).toBe(900)

    const pending = new PendingService(db)
    await pending.generateAll()
    const result = await pending.executeAll()
    expect(result.failed).toEqual([])
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(900)  // == 1000 - 100
  })

  it('DP-02: 未提过折旧就终止 → 借贷相等（不再差一个残值）', async () => {
    const accountId = await makeAssetAccount('相机')
    const cfgId = await svc.create({
      accountId, assetName: '相机',
      originalValue: 6000, residualValue: 600, usefulMonths: 12,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(1),
    })

    await svc.terminate(cfgId)

    const tx = await db.queryOne<any>(
      `SELECT * FROM transactions WHERE note LIKE '%提前终止折旧%'`
    )
    expect(tx).not.toBeNull()
    const { rows, debit, credit } = await entrySums(db, tx.id)

    // 旧实现：贷 6000 / 借 5400（差 600 = 残值）
    expect(debit).toBe(6000)
    expect(credit).toBe(6000)
    expect(debit).toBe(credit)

    const loss = rows.find((r: any) => r.subjectId === lossSubjectId)!
    expect(loss, '缺少处置损益分录').toBeDefined()
    expect(loss.amount, '损失 = 账面净值（原值 − 累计折旧），不是 净值 − 残值').toBe(6000)

    expect((await svc.findById(cfgId))!.isActive).toBe(0)
  })

  it('DP-02: 已提过折旧后终止 → 冲销累计折旧后仍然借贷相等', async () => {
    const accountId = await makeAssetAccount('投影仪')
    const cfgId = await svc.create({
      accountId, assetName: '投影仪',
      originalValue: 6000, residualValue: 600, usefulMonths: 12,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(3),
    })

    const pending = new PendingService(db)
    const items = (await pending.generateAll()).filter(i => i.itemType === 'depreciation')
    await pending.execute(items[0])          // 已提一期：(6000-600)/12 = 450
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(450)

    await svc.terminate(cfgId)

    const tx = await db.queryOne<any>(`SELECT * FROM transactions WHERE note LIKE '%提前终止折旧%'`)
    const { rows, debit, credit } = await entrySums(db, tx.id)
    expect(debit).toBe(6000)
    expect(credit).toBe(6000)

    const loss = rows.find((r: any) => r.subjectId === lossSubjectId)!
    expect(loss.amount).toBe(5550)           // 6000 - 450
    // 累计折旧被冲销 → 归零
    expect(await svc.getAccumulatedDepreciation(accountId)).toBe(0)
  })

  it('DP-03: 已终止的配置改参数不会复活，update 返回推导月折旧额', async () => {
    const accountId = await makeAssetAccount('服务器')
    const cfgId = await svc.create({
      accountId, assetName: '服务器',
      originalValue: 12000, residualValue: 1200, usefulMonths: 24,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(2),
    })
    await svc.terminate(cfgId)
    expect((await svc.findById(cfgId))!.isActive).toBe(0)

    await svc.update(cfgId, { usefulMonths: 12 })
    expect((await svc.findById(cfgId))!.isActive, 'DP-03: 改参数不能把 is_active 写回 1').toBe(0)

    // 活跃配置：返回「剩余可折旧额 / 剩余月数」，并且同样不复活/不篡改 is_active
    const accountId2 = await makeAssetAccount('交换机')
    const cfg2 = await svc.create({
      accountId: accountId2, assetName: '交换机',
      originalValue: 12000, residualValue: 1200, usefulMonths: 24,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(2),
    })
    const monthly = await svc.update(cfg2, { residualValue: 0 })
    expect(monthly).toBeGreaterThan(0)
    expect((await svc.findById(cfg2))!.isActive).toBe(1)

    // 残值高于剩余可折旧额 → 报错，不写库
    await expect(svc.update(cfg2, { residualValue: 999999 })).rejects.toThrow('不能高于剩余可折旧额')
    expect((await svc.findById(cfg2))!.residualValue).toBe(0)
  })

  it('DP-05: dueDate / entry_date 一律 10 字符 YYYY-MM-DD', async () => {
    const accountId = await makeAssetAccount('工位')
    await svc.create({
      accountId, assetName: '工位',
      originalValue: 1200, residualValue: 0, usefulMonths: 6,
      depreciationSubjectId: depSubjectId, startDate: monthsAgo(3, 15),
    })

    const items = await svc.generatePendingItems()
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) {
      expect(item.dueDate).toMatch(DATE10)
      expect(item.dueDate.length).toBe(10)
    }

    // 旧数据可能是 7 字符 'YYYY-MM'，落库前必须补全
    await svc.executePending({
      ...items[0],
      dueDate: items[0].dueDate.slice(0, 7),
    })
    const entries = await db.query<any>('SELECT entry_date FROM journal_entries')
    expect(entries.length).toBeGreaterThan(0)
    for (const e of entries) {
      expect(e.entryDate.length, `entry_date=${e.entryDate}`).toBe(10)
      expect(e.entryDate).toMatch(DATE10)
    }
    const tx = await db.query<any>('SELECT tx_date FROM transactions')
    for (const t of tx) expect(t.txDate.length).toBe(10)
  })
})
