/**
 * WF6 — R4 审出的两个"半成品入口"：
 *   1. 自定义报表只能存不能看 → 「查看」把 parseFilters() 的条件拼成搜索页 URL；
 *      解析失败必须**明确报错**（不能崩、也不能静默给一份别的条件）；
 *   2. 待办「稍后提醒」是假按钮 → 真的调 PendingService.dismiss()（is_done = -1），
 *      并且 generateAll() 不能把它重新造出来（DP-09 核心保证）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import initSqlJs from 'sql.js'
import type { IDatabase } from '@/database'
import {
  SavedReportService,
  buildSearchUrl,
  dateRangeToBounds,
  SAVED_REPORT_TX_TYPES,
} from '@/services/saved-report.service'
import { PendingService } from '@/services/pending.service'
import { DepreciationService } from '@/services/depreciation.service'
import { AmortizationService } from '@/services/amortization.service'
import { RecurringService } from '@/services/recurring.service'
import type { SavedReport } from '@/types'

/** 只建这两张表的最小库（够这两个用例用，跑得快） */
const DDL = `
CREATE TABLE IF NOT EXISTS saved_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  filters TEXT NOT NULL DEFAULT '{}',
  sort_field TEXT NOT NULL DEFAULT 'tx_date DESC',
  display_fields TEXT NOT NULL DEFAULT '[]',
  is_pinned INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_type TEXT NOT NULL,
  reference_id INTEGER NOT NULL,
  description TEXT NOT NULL,
  amount REAL NOT NULL,
  due_date TEXT NOT NULL,
  is_done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`

class MiniDb implements IDatabase {
  db: any = null
  async init() {
    const SQL = await initSqlJs()
    this.db = new SQL.Database()
    await this.execute(DDL)
  }
  async close() { this.db?.close(); this.db = null }
  async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const out: T[] = []
    while (stmt.step()) {
      const raw = stmt.getAsObject() as Record<string, unknown>
      const mapped: Record<string, unknown> = {}
      for (const k of Object.keys(raw)) {
        mapped[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = raw[k]
      }
      out.push(mapped as T)
    }
    stmt.free()
    return out
  }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const rows = await this.query<T>(sql, params)
    return rows.length ? rows[0] : null
  }
  async insert(sql: string, params?: any[]): Promise<number> {
    this.db.run(sql, params)
    return Number(this.db.exec('SELECT last_insert_rowid() as id')[0]?.values[0]?.[0] ?? 0)
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.run('BEGIN')
    try { const r = await fn(); this.db.run('COMMIT'); return r }
    catch (e) { this.db.run('ROLLBACK'); throw e }
  }
}

let db: MiniDb
let svc: SavedReportService

beforeEach(async () => {
  db = new MiniDb()
  await db.init()
  svc = new SavedReportService(db)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.close()
})

function asReport(partial: Partial<SavedReport> & { filters: string }): SavedReport {
  return {
    id: 1,
    name: '测试报表',
    sortField: 'tx_date DESC',
    displayFields: '["date","amount"]',
    isPinned: 0,
    ...partial,
  } as SavedReport
}

// ---------------------------------------------------------------------------
// 任务 1：自定义报表「能看」
// ---------------------------------------------------------------------------
describe('WF6 保存报表 → parseFilters 逐字段还原', () => {
  it('存进去什么，解析出来就是什么', async () => {
    const filters = { subjects: ['50404', '50405'], dateRange: 'thisMonth', type: 'expense' }
    const id = await svc.create({ name: '本月旅游', filters, sortField: 'amount DESC' })
    const row = (await svc.findById(id))!
    const parsed = svc.parseFilters(row)

    expect(parsed.ok).toBe(true)
    expect(parsed.error).toBeUndefined()
    expect(parsed.subjects).toEqual(['50404', '50405'])
    expect(parsed.dateRange).toBe('thisMonth')
    expect(parsed.type).toBe('expense')
    // 不认识的字段不会被塞进来（ok/error 是解析结果，不属于筛选条件）
    expect(Object.keys(parsed).filter(k => k !== 'ok' && k !== 'error').sort())
      .toEqual(['dateRange', 'subjects', 'type'])
  })

  it('新字段（keyword / subjectIds / accountId / 显式日期）也能原样还原', async () => {
    const filters = {
      keyword: '宠物医院',
      subjectIds: [42],
      accountId: 7,
      startDate: '2026-03-01',
      endDate: '2026-03-31',
      txType: 'expense',
    }
    const id = await svc.create({ name: '宠物开销', filters })
    const parsed = svc.parseFilters((await svc.findById(id))!)

    expect(parsed.ok).toBe(true)
    const { ok: _ok, error: _err, ...fields } = parsed
    expect(fields).toEqual(filters)
  })
})

describe('WF6 坏数据必须明确失败（不崩、不静默）', () => {
  it('非法 JSON → ok=false + 明确原因，不抛异常', () => {
    const rpt = asReport({ filters: '{not json,,,' })
    let result: ReturnType<SavedReportService['parseFilters']> | undefined
    expect(() => { result = svc.parseFilters(rpt) }).not.toThrow()
    expect(result!.ok).toBe(false)
    expect(result!.error).toMatch(/JSON|损坏/)
    // 失败时不返回任何筛选字段（不会静默给一份"默认筛选"）
    const { ok: _ok, error: _err, ...fields } = result!
    expect(fields).toEqual({})
  })

  it('字段类型不对（subjectId: "abc"）→ ok=false 且指出是科目 id', () => {
    const rpt = asReport({ filters: JSON.stringify({ subjectId: 'abc' }) })
    const parsed = svc.parseFilters(rpt)
    expect(parsed.ok).toBe(false)
    expect(parsed.error).toContain('科目')
  })

  it('其它类型错误也逐条拦住', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ subjects: '50404' }, /科目编码/],
      [{ subjects: [42] }, /科目编码/],
      [{ accountId: 'x' }, /账户/],
      [{ txType: 'nope' }, /不认识/],
      [{ startDate: '2026/03/01' }, /YYYY-MM-DD/],
      [{ keyword: 5 }, /keyword/],
      [{ dateRange: 5 }, /dateRange/],
      [[1, 2, 3], /对象/],
    ]
    for (const [v, re] of cases) {
      const parsed = svc.parseFilters(asReport({ filters: JSON.stringify(v) }))
      expect(parsed.ok, `应拒绝 ${JSON.stringify(v)}`).toBe(false)
      expect(parsed.error).toMatch(re)
    }
  })

  it('空值 = 无筛选（合法状态，等同于"全部交易"）', () => {
    for (const raw of ['', '{}', null, undefined]) {
      const parsed = svc.parseFilters(asReport({ filters: raw as any }))
      expect(parsed.ok).toBe(true)
      const { ok: _ok, error: _err, ...fields } = parsed
      expect(fields).toEqual({})
    }
  })
})

describe('WF6 buildSearchUrl（与搜索页的契约）', () => {
  const codeToId = new Map([['50404', 42], ['50405', 43]])

  it('参数名固定：keyword / startDate / endDate / subjectId / accountId / txType', () => {
    const built = buildSearchUrl(
      {
        keyword: '宠物',
        dateRange: 'thisMonth',
        subjects: ['50404'],
        accountId: 7,
        type: 'expense',
      },
      { subjectCodeToId: codeToId, now: new Date(2026, 2, 15) }, // 2026-03-15
    )
    expect(built.ok).toBe(true)
    expect(built.dropped).toEqual([])

    const url = built.url
    expect(url.startsWith('/pages/transactions/search?')).toBe(true)
    const qs = new URLSearchParams(url.split('?')[1])
    expect(qs.get('keyword')).toBe('宠物')
    expect(qs.get('startDate')).toBe('2026-03-01')
    expect(qs.get('endDate')).toBe('2026-03-31')
    expect(qs.get('subjectId')).toBe('42') // code → id
    expect(qs.get('accountId')).toBe('7')
    expect(qs.get('txType')).toBe('expense') // type → txType
    // 约定之外不得夹带
    expect([...qs.keys()].sort()).toEqual(['accountId', 'endDate', 'keyword', 'startDate', 'subjectId', 'txType'])
  })

  it('显式日期优先于 dateRange', () => {
    const built = buildSearchUrl(
      { dateRange: 'thisMonth', startDate: '2026-01-05', endDate: '2026-01-20' },
      { now: new Date(2026, 2, 15) },
    )
    const qs = new URLSearchParams(built.url.split('?')[1])
    expect(qs.get('startDate')).toBe('2026-01-05')
    expect(qs.get('endDate')).toBe('2026-01-20')
  })

  it('subjectIds 优先于 subjects；多科目只带第一个并说明丢了什么', () => {
    const built = buildSearchUrl(
      { subjectIds: [9, 10], subjects: ['50404'] },
      { subjectCodeToId: codeToId },
    )
    const qs = new URLSearchParams(built.url.split('?')[1])
    expect(qs.get('subjectId')).toBe('9')
    expect(built.dropped.join()).toMatch(/1 个科目/)
  })

  it('科目编码在账本里找不到 → 不带该条件，但明确进 dropped', () => {
    const built = buildSearchUrl({ subjects: ['99999'] }, { subjectCodeToId: codeToId })
    const qs = new URLSearchParams(built.url.split('?')[1])
    expect(qs.get('subjectId')).toBeNull()
    expect(built.dropped[0]).toContain('99999')
  })

  it('空条件 → 干净的搜索页 URL（不带 ?）', () => {
    expect(buildSearchUrl({}).url).toBe('/pages/transactions/search')
  })

  it('交易类型白名单是 14 种', () => {
    expect(SAVED_REPORT_TX_TYPES.length).toBe(14)
    expect(new Set(SAVED_REPORT_TX_TYPES).size).toBe(14)
  })
})

describe('WF6 dateRangeToBounds（本地时区，不差一天）', () => {
  const now = new Date(2026, 0, 15) // 2026-01-15

  it('thisMonth / lastMonth 跨年也对', () => {
    expect(dateRangeToBounds('thisMonth', now)).toEqual({ startDate: '2026-01-01', endDate: '2026-01-31' })
    expect(dateRangeToBounds('lastMonth', now)).toEqual({ startDate: '2025-12-01', endDate: '2025-12-31' })
    expect(dateRangeToBounds('thisMonth', new Date(2026, 1, 10))).toEqual({ startDate: '2026-02-01', endDate: '2026-02-28' })
    expect(dateRangeToBounds('thisMonth', new Date(2024, 1, 10))).toEqual({ startDate: '2024-02-01', endDate: '2024-02-29' })
  })

  it('thisYear / lastYear / all / 未知值', () => {
    expect(dateRangeToBounds('thisYear', now)).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' })
    expect(dateRangeToBounds('lastYear', now)).toEqual({ startDate: '2025-01-01', endDate: '2025-12-31' })
    expect(dateRangeToBounds('all', now)).toEqual({})
    expect(dateRangeToBounds('whatever', now)).toEqual({})
    expect(dateRangeToBounds(undefined, now)).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// 任务 2：待办「忽略」真的生效，且不会被重新生成
// ---------------------------------------------------------------------------
describe('WF6 待办 dismiss（DP-09：忽略 = is_done -1，不是删除）', () => {
  const baseItem = {
    itemType: 'depreciation' as const,
    referenceId: 7,
    description: '电脑 12 月折旧',
    amount: 100,
    dueDate: '2026-12-01',
  }

  function stubGenerators(items = [baseItem]) {
    vi.spyOn(DepreciationService.prototype, 'generatePendingItems').mockResolvedValue(items as any)
    vi.spyOn(AmortizationService.prototype, 'generatePendingItems').mockResolvedValue([] as any)
    vi.spyOn(RecurringService.prototype, 'generatePendingItems').mockResolvedValue([] as any)
  }

  it('dismiss(id) 之后 getAll() 不含它，"待处理数"减 1', async () => {
    stubGenerators()
    const service = new PendingService(db)
    await service.generateAll()

    const before = await service.getAll()
    expect(before.length).toBe(1)
    expect(before[0].description).toBe('电脑 12 月折旧')

    await service.dismiss(before[0].id!)

    const after = await service.getAll()
    expect(after.length).toBe(before.length - 1)
    expect(after.some(i => i.id === before[0].id)).toBe(false)
    // 行还在，只是状态变成 -1（不是 DELETE）
    const row = await db.queryOne<{ isDone: number }>('SELECT is_done as isDone FROM pending_items WHERE id = ?', [before[0].id])
    expect(Number(row?.isDone)).toBe(-1)
  })

  it('dismiss 之后再 generateAll() 不会把它重新造出来（DP-09 核心）', async () => {
    stubGenerators()
    const service = new PendingService(db)
    await service.generateAll()
    const [first] = await service.getAll()
    await service.dismiss(first.id!)

    // 生成器仍然会产出同一条（同一 item_type/reference_id/due_date）
    await service.generateAll()

    const after = await service.getAll()
    expect(after.length).toBe(0)
    // 库里仍然只有那一条被忽略的记录
    const rows = await db.query<{ isDone: number }>('SELECT is_done as isDone FROM pending_items')
    expect(rows.length).toBe(1)
    expect(Number(rows[0].isDone)).toBe(-1)
  })

  it('已忽略的待办不能再被执行（否则忽略只是从列表里消失）', async () => {
    stubGenerators()
    const service = new PendingService(db)
    await service.generateAll()
    const [item] = await service.getAll()
    await service.dismiss(item.id!)

    await expect(service.execute(item)).rejects.toThrow(/已忽略/)
  })

  it('"重新生成"（generateAll）不会复活已忽略项，但新到期的会进来', async () => {
    stubGenerators()
    const service = new PendingService(db)
    await service.generateAll()
    const [first] = await service.getAll()
    await service.dismiss(first.id!)

    // 下个月又有新的待办到期
    stubGenerators([{ ...baseItem, dueDate: '2027-01-01', description: '电脑 1 月折旧' }])
    await service.generateAll()

    const after = await service.getAll()
    expect(after.length).toBe(1)
    expect(after[0].description).toBe('电脑 1 月折旧')
  })
})
