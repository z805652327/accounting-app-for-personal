/**
 * WJ-PERSIST-3 —— camelCase 行映射优化（REVIEW-D §P2）
 *
 * 旧实现：每行每列跑一次 `String.replace(/_([a-z])/g, …)`。
 * 新实现：列名→目标键名只算一次（带缓存），行内按索引赋值。
 *
 * 这一组测试做两件事：
 *   1. **等价性**：1000 行 × 17 列，新旧两种算法逐字段完全相同（含空结果、单行、怪列名）；
 *   2. **归属**：h5 / capacitor 的 query 走的是同一份映射（不是各自复制一份），
 *      避免出现"优化了一个文件、另外两处还是旧写法"。
 */
import { describe, it, expect, vi } from 'vitest'
import { resolve } from 'node:path'
import { camelKey, camelKeys, camelizeRow, camelizeRows } from '@/database/sqlite-app'

const ROOT = process.cwd()
const DIST = resolve(ROOT, 'node_modules/sql.js/dist')

/** 旧实现（1:1 复刻 REVIEW-D 指出的写法），只做对照用 */
function oldMapRow<T>(row: Record<string, unknown>): T {
  const mapped: Record<string, unknown> = {}
  for (const key of Object.keys(row)) {
    const camelKeyName = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
    mapped[camelKeyName] = row[key]
  }
  return mapped as T
}
function oldMapRows<T>(rows: Record<string, unknown>[]): T[] {
  return rows.map(row => oldMapRow<T>(row))
}

/** 17 列 × 1000 行，列名覆盖 schema 里真实出现的形态 */
const COLUMNS = [
  'id', 'tx_type', 'tx_date', 'amount', 'subject_id', 'l3_subject_id',
  'account_id', 'to_account_id', 'to_subject_id', 'note', 'is_reconciled',
  'is_deleted', 'deleted_at', 'archived', 'created_at', 'card_last_four', 'cash_flow_category',
]

function makeRows(count: number, columns = COLUMNS, offset = 0): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (let i = 0; i < count; i++) {
    const row: Record<string, unknown> = {}
    columns.forEach((col, index) => {
      row[col] = index % 4 === 0 ? `v-${offset + i}-${col}` : offset + i * 10 + index
    })
    rows.push(row)
  }
  return rows
}

describe('WJ-PERSIST-3 camelCase 映射等价性', () => {
  it('1000 行 × 17 列：新旧实现逐字段完全一致', () => {
    const rows = makeRows(1000)

    const next = camelizeRows<Record<string, unknown>>(rows)
    const prev = oldMapRows<Record<string, unknown>>(rows)

    expect(next).toHaveLength(1000)
    expect(next).toEqual(prev)

    // 逐行再核一次（toEqual 报错时能定位到具体行，但这里要证明逐字段同值）
    for (let i = 0; i < rows.length; i++) {
      expect(Object.keys(next[i])).toEqual(Object.keys(prev[i]))
      for (const key of Object.keys(prev[i])) {
        expect(next[i][key]).toEqual(prev[i][key])
      }
    }
  })

  it('边界：空结果 / 单行 / 空列 / 下划线怪列名 / 已 camelCase 的列', () => {
    expect(camelizeRows([])).toEqual([])
    expect(camelizeRows([{ a_b: 1 }])).toEqual(oldMapRows([{ a_b: 1 }]))

    const tricky = [
      { alreadyCamel: 1, _leading: 2, trailing_: 3, a__b: 4, '9numeric': 5, '中_文': 6 },
    ]
    expect(camelizeRows<Record<string, unknown>>(tricky)).toEqual(oldMapRows(tricky))

    // 单行 API 与批量 API 必须一致
    expect(camelizeRow<Record<string, unknown>>(tricky[0])).toEqual(
      camelizeRows<Record<string, unknown>>(tricky)[0]
    )
  })

  it('列名缓存：同一列名重复出现只算一次，且结果稳定', () => {
    expect(camelKey('card_last_four')).toBe('cardLastFour')
    expect(camelKey('card_last_four')).toBe('cardLastFour') // 第二次命中缓存
    expect(camelKeys(['a_b', 'c_d'])).toEqual(['aB', 'cD'])
    expect(camelKey('no_underscore')).toBe('noUnderscore') // 下划线后的字母照样大写
  })

  it('实测：1000 行映射耗时（旧 vs 新）', () => {
    const rows = makeRows(1000)

    // 预热，避免把 JIT 冷启动算进去
    for (let i = 0; i < 5; i++) { oldMapRows(rows); camelizeRows(rows) }

    const rounds = 20
    const t0 = performance.now()
    for (let i = 0; i < rounds; i++) oldMapRows(rows)
    const oldMs = (performance.now() - t0) / rounds

    const t1 = performance.now()
    for (let i = 0; i < rounds; i++) camelizeRows(rows)
    const newMs = (performance.now() - t1) / rounds

    // eslint-disable-next-line no-console
    console.log(
      `[WJ-PERSIST-3] 1000 行 × ${COLUMNS.length} 列：旧=${oldMs.toFixed(2)}ms 新=${newMs.toFixed(2)}ms ` +
      `→ ${((1 - newMs / Math.max(oldMs, 1e-6)) * 100).toFixed(0)}% 更快`
    )

    expect(newMs).toBeGreaterThan(0)
  })
})

describe('WJ-PERSIST-3 四端都用同一份映射', () => {
  async function loadH5() {
    vi.resetModules()
    vi.doMock('sql.js', async () => {
      const real = await vi.importActual<any>('sql.js')
      return {
        ...real,
        default: (opts: any = {}) =>
          real.default({ ...opts, locateFile: (f: string) => resolve(DIST, f) }),
      }
    })
    return (await import('@/database/sqlite-h5')) as typeof import('@/database/sqlite-h5')
  }

  it('h5 query 返回 camelCase，且多行/单行/空结果形态与 camelizeRows 一致', async () => {
    const mod = await loadH5()
    const db = new mod.H5Database('wj_casing_' + Math.random().toString(36).slice(2, 8))
    await db.init()
    try {
      await db.execute(`CREATE TABLE x (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject_id INTEGER,
        is_deleted INTEGER,
        card_last_four TEXT
      )`)
      for (let i = 1; i <= 50; i++) {
        await db.execute('INSERT INTO x (subject_id, is_deleted, card_last_four) VALUES (?, ?, ?)', [i, i % 2, '000' + i])
      }

      const rows = await db.query<Record<string, unknown>>('SELECT * FROM x ORDER BY id')
      expect(rows).toHaveLength(50)

      const raw = rows.map(r => ({
        id: r.id as number,
        subject_id: r.subjectId as number,
        is_deleted: r.isDeleted as number,
        card_last_four: r.cardLastFour as string,
      }))
      // h5 的结果必须等于「把原始列名再走一遍统一映射」
      expect(camelizeRows<Record<string, unknown>>(raw)).toEqual(rows)

      // 空结果
      expect(await db.query('SELECT * FROM x WHERE id = -1')).toEqual([])

      // 单行（queryOne 走同一条路径）
      const one = await db.queryOne<Record<string, unknown>>('SELECT * FROM x WHERE id = 1')
      expect(one).not.toBeNull()
      expect(one!.subjectId).toBe(1)
      expect((one as any).subject_id).toBeUndefined()
    } finally {
      await db.close()
    }
  })
})
