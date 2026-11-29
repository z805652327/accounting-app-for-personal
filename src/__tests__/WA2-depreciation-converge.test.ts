/**
 * WA2-P3 —— R3-F2：改折旧期数 / 改残值后必须收敛到 `原值 − 残值`
 *
 * 修复前实测（`tmp-r3/p4-depreciation.test.ts`）：
 *   6000/12 期提 3 期后改 6 期 → 之后只生成 3 期 ×1000 → 累计 4500（应 6000），
 *   固定资产永久虚高 1500、折旧费用少计 1500，且 `generatePendingItems` 从此返回空。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { DepreciationService } from '@/services/depreciation.service'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

describe('WA2-P3 折旧参数变更后收敛', () => {
  let db: TestDatabase
  let dep: DepreciationService
  let resolve: SubjectResolver
  let assetAccountId: number
  let configId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    dep = new DepreciationService(db)
    resolve = new SubjectResolver(db)
    await resolve.preload()
    const accRepo = new AccountRepository(db)
    const bank = await accRepo.create({
      name: '活期', subjectCode: '10201901', accountType: 'checking',
      subjectId: await resolve.id('10201'),
    })
    assetAccountId = await accRepo.create({
      name: '设备', subjectCode: '13103901', accountType: 'fixed_asset',
      subjectId: await resolve.id('13103'),
    })
    const builder = new JournalEntryBuilder(db)
    await builder.process({
      txType: 'asset_purchase', txDate: '2026-01-15', amount: 6000,
      subjectId: await resolve.id('13103'), accountId: bank, l3SubjectId: assetAccountId,
      depreciationMonths: 12, residualValue: 0,
    })
    configId = (await dep.findAll())[0].id
  })

  afterEach(async () => { await db.close() })

  /** 生成并执行到 now 为止的全部期次，返回本批金额 */
  async function runUntil(now: string): Promise<number[]> {
    const items = await dep.generatePendingItems(now)
    const amounts: number[] = []
    for (const it of items) {
      amounts.push(round2(it.amount))
      await dep.executePending(it)
    }
    return amounts
  }

  async function accumulated(): Promise<number> {
    return round2(await dep.getAccumulatedDepreciation(assetAccountId))
  }

  it('12 期 → 6 期：末期把剩余可折旧额一次提完，累计收敛到 6000', async () => {
    const first3 = await runUntil('2026-04-30')          // 2/28,3/31,4/30 → 3 × 500
    expect(first3).toHaveLength(3)
    expect(await accumulated()).toBe(1500)

    await dep.update(configId, { usefulMonths: 6 }, '2026-04-30')
    const rest: number[] = []
    for (const now of ['2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31', '2026-12-31', '2027-06-30']) {
      rest.push(...await runUntil(now))
    }
    const acc = await accumulated()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P3 12→6] 前 3 期=${JSON.stringify(first3)} 之后=${JSON.stringify(rest)} 累计=${acc}`)
    expect(acc).toBe(6000)
    expect(round2(first3.reduce((s, x) => s + x, 0) + rest.reduce((s, x) => s + x, 0))).toBe(6000)
    // 提满后不再生成
    expect(await dep.generatePendingItems('2028-01-31')).toHaveLength(0)
  })

  it('6 期 → 10 期：重新摊薄，仍收敛到 6000 且不超提', async () => {
    await runUntil('2026-04-30')                          // 3 × 500 = 1500
    await dep.update(configId, { usefulMonths: 6 }, '2026-04-30')
    await runUntil('2026-06-30')                          // 5/31,6/30 → 2 × 1000
    await dep.update(configId, { usefulMonths: 10 }, '2026-06-30')
    const rest: number[] = []
    for (const now of ['2026-07-31', '2026-11-30', '2027-06-30', '2028-06-30']) {
      rest.push(...await runUntil(now))
    }
    const acc = await accumulated()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P3 6→10] 之后=${JSON.stringify(rest)} 累计=${acc}`)
    expect(acc).toBe(6000)
  })

  it('中途改残值（0 → 600）：可折旧基数变成 5400，已提的不会倒超', async () => {
    await runUntil('2026-04-30')                          // 1500
    await dep.update(configId, { residualValue: 600 }, '2026-04-30')
    const rest: number[] = []
    for (const now of ['2026-05-31', '2026-12-31', '2027-12-31']) rest.push(...await runUntil(now))
    const acc = await accumulated()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P3 改残值 0→600] 之后=${JSON.stringify(rest)} 累计=${acc}（应 5400）`)
    expect(acc).toBe(5400)
    expect(await dep.generatePendingItems('2029-01-31')).toHaveLength(0)
  })

  it('改完再改回来（12→6→12）：不重复提、不欠口', async () => {
    await runUntil('2026-04-30')                          // 1500
    await dep.update(configId, { usefulMonths: 6 }, '2026-04-30')
    await runUntil('2026-06-30')                          // 5/31,6/30 → 2×1000 → 3500
    const mid = await accumulated()
    await dep.update(configId, { usefulMonths: 12 }, '2026-06-30')
    const rest: number[] = []
    for (const now of ['2026-07-31', '2026-12-31', '2027-06-30', '2028-01-31']) rest.push(...await runUntil(now))
    const acc = await accumulated()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P3 12→6→12] 中途累计=${mid} 之后=${JSON.stringify(rest)} 最终累计=${acc}`)
    expect(acc).toBe(6000)
    // 每一期金额都必须为正、且累计永远不超过 6000
    expect(rest.every(a => a > 0)).toBe(true)
  })

  it('期数改到「已提过的期数」以内：update() 会拦住；绕过接口直接改库时由收尾补提兜底', async () => {
    // 先提到第 8 期（2/28 … 9/30）
    for (const now of ['2026-04-30', '2026-07-31', '2026-09-30']) await runUntil(now)
    const before = await accumulated()                     // 8 × 500 = 4000
    expect(before).toBe(4000)

    // ① 正规接口：把 12 期改成 6 期（已过 8 个月）会被守卫拦下
    let guard = ''
    try { await dep.update(configId, { usefulMonths: 6 }, '2026-09-30') } catch (e: any) { guard = e.message }
    expect(guard).toContain('剩余期限不足')

    // ② 绕过接口直接改库（导入/老数据/手工改库都可能出现）：
    //    期次已用尽但预算仍有 2000 → 由 buildSchedule 的收尾补提兜底，一次提完
    await db.execute('UPDATE depreciation_configs SET useful_months = 6 WHERE id = ?', [configId])
    const catchUp = await runUntil('2026-09-30')
    const acc = await accumulated()
    // eslint-disable-next-line no-console
    console.log(`[WA2-P3 期数改到已提过范围内] 改前累计=${before} 补提=${JSON.stringify(catchUp)} 累计=${acc}`
      + `（接口守卫：${guard}）`)
    expect(acc).toBe(6000)
    expect(catchUp).toHaveLength(1)
    expect(await dep.generatePendingItems('2027-12-31')).toHaveLength(0)
  })
})
