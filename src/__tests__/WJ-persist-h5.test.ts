/**
 * WJ-PERSIST-1 —— H5 端落盘合批（REVIEW-D §P0「每次写都整库序列化落盘」）
 *
 * 这一组测试锁的不是"更快"，而是"更快且**不更晚才安全**"：
 *   - 窗口内多次写只落盘一次（次数直接从 localStorage.setItem 数出来）；
 *   - 但 `transaction()` 的 await 返回时数据一定已经在存储里；
 *   - `beforeunload` / `pagehide` / 切后台 一律同步兜底；
 *   - 落盘失败照样派发 `finbook:save-failed`（App.vue 的横幅依赖它），不会被合批吞掉。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { resolve } from 'node:path'

const ROOT = process.cwd()
const DIST = resolve(ROOT, 'node_modules/sql.js/dist')

type H5Mod = typeof import('@/database/sqlite-h5')

/** 用真实的 sql.js + 绝对 wasm 路径加载 H5Database（不依赖 cwd 里有没有 wasm） */
async function loadH5(): Promise<H5Mod> {
  vi.resetModules()
  vi.doMock('sql.js', async () => {
    const real = await vi.importActual<any>('sql.js')
    return {
      ...real,
      default: (opts: any = {}) =>
        real.default({ ...opts, locateFile: (f: string) => resolve(DIST, f) }),
    }
  })
  return (await import('@/database/sqlite-h5')) as H5Mod
}

describe('WJ-PERSIST-1 H5 落盘合批（250ms 时间窗）', () => {
  let mod: H5Mod
  let db: InstanceType<H5Mod['H5Database']> | null
  let dbName: string
  let setItemCount: number
  let events: string[]
  let winHandlers: Record<string, Array<(e?: any) => void>>
  let realSetItem: (k: string, v: string) => void
  let failNextSetItem: Error | null

  beforeEach(async () => {
    mod = await loadH5()
    dbName = 'wj_h5_' + Math.random().toString(36).slice(2, 10)

    setItemCount = 0
    events = []
    winHandlers = {}
    failNextSetItem = null

    const storage = globalThis.localStorage as any
    realSetItem = storage.setItem
    storage.setItem = (k: string, v: string) => {
      setItemCount++
      if (failNextSetItem) {
        const err = failNextSetItem
        failNextSetItem = null
        throw err
      }
      realSetItem(k, v)
    }

    const win = globalThis.window as any
    win.addEventListener = (type: string, fn: (e?: any) => void) => {
      ;(winHandlers[type] ||= []).push(fn)
    }
    win.dispatchEvent = (e: any) => {
      events.push(String(e?.type ?? 'unknown'))
      return true
    }
  })

  afterEach(async () => {
    vi.useRealTimers()
    try { await db?.close() } catch { /* 已关闭 */ }
    db = null
    ;(globalThis.localStorage as any).setItem = realSetItem
    globalThis.localStorage.removeItem('accounting_db_' + dbName)
  })

  /** 当前存储里的快照字符串（null = 从没落过盘） */
  const stored = () => globalThis.localStorage.getItem('accounting_db_' + dbName)

  /** 建库 + 落一次基线快照（顺便清掉 CREATE TABLE 排队的那次），返回基线字符串 */
  async function freshDb() {
    const instance = new mod.H5Database(dbName)
    await instance.init()
    await instance.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    instance.flushNow()
    db = instance
    const baseline = stored()
    setItemCount = 0
    return { instance, baseline }
  }

  it('写 10 次：内存态立刻正确，但存储里仍是上一次的快照（等到窗口或显式 flush）', async () => {
    const { instance, baseline } = await freshDb()
    vi.useFakeTimers()

    for (let i = 0; i < 10; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['r' + i])

    // 内存态（sql.js 已经是新数据）——读自己的写必须立刻可见
    const rows = await instance.query<{ v: string }>('SELECT v FROM t ORDER BY id')
    expect(rows).toHaveLength(10)
    expect(rows[9].v).toBe('r9')

    // 合批窗口内：一次都没落盘（存储里还是基线那份旧快照）
    expect(setItemCount).toBe(0)
    expect(stored()).toBe(baseline)

    await vi.advanceTimersByTimeAsync(249)
    expect(setItemCount).toBe(0)
    expect(stored()).toBe(baseline)

    await vi.advanceTimersByTimeAsync(1)
    expect(setItemCount).toBe(1)
    expect(stored()).not.toBe(baseline)
  })

  it('窗口内多次写只落盘一次（旧实现是每次写都落）', async () => {
    const { instance, baseline } = await freshDb()
    vi.useFakeTimers()

    for (let i = 0; i < 30; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['x' + i])
    await vi.advanceTimersByTimeAsync(250)

    expect(setItemCount).toBe(1)
    expect(stored()).not.toBe(baseline)
    const rows = await instance.query<{ c: number }>('SELECT COUNT(*) AS c FROM t')
    expect(rows[0].c).toBe(30)
  })

  it('flushNow() 立即落盘，且落的内容能被重新打开的库读回', async () => {
    const { instance, baseline } = await freshDb()
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['durable'])
    expect(stored()).toBe(baseline)

    instance.flushNow()
    expect(setItemCount).toBe(1)
    expect(stored()).not.toBe(baseline)

    // 用同一份快照重新打开：数据还在（这是"落盘"的定义）
    const reopened = new mod.H5Database(dbName)
    await reopened.init()
    try {
      const rows = await reopened.query<{ v: string }>('SELECT v FROM t')
      expect(rows).toHaveLength(1)
      expect(rows[0].v).toBe('durable')
    } finally {
      await reopened.close()
    }
  })

  it('transaction() 退出时同步落盘：await 返回 ⇒ 已落盘（不看窗口）', async () => {
    const { instance, baseline } = await freshDb()

    await instance.transaction(async () => {
      for (let i = 0; i < 5; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['tx' + i])
      // 事务内不能落盘（export 会摧毁事务）
      expect(setItemCount).toBe(0)
    })

    // 关键断言：await 返回那一刻就已经落盘了，不需要等 250ms
    expect(setItemCount).toBe(1)
    expect(stored()).not.toBe(baseline)

    const reopened = new mod.H5Database(dbName)
    await reopened.init()
    try {
      const rows = await reopened.query<{ c: number }>('SELECT COUNT(*) AS c FROM t')
      expect(rows[0].c).toBe(5)
    } finally {
      await reopened.close()
    }
  })

  it('beforeunload 同步兜底：窗口还没到期也不会丢', async () => {
    const { instance, baseline } = await freshDb()
    vi.useFakeTimers()
    for (let i = 0; i < 3; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['u' + i])
    expect(stored()).toBe(baseline)

    // 注意：这里不推进计时器，直接模拟卸载
    for (const fn of winHandlers['beforeunload'] ?? []) fn()
    expect(stored()).not.toBe(baseline)
    expect(setItemCount).toBe(1)

    // 排队的那次不该再重复落一次
    await vi.advanceTimersByTimeAsync(300)
    expect(setItemCount).toBe(1)
  })

  it('pagehide 同步兜底', async () => {
    const { instance, baseline } = await freshDb()
    vi.useFakeTimers()
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['page'])
    for (const fn of winHandlers['pagehide'] ?? []) fn()
    expect(stored()).not.toBe(baseline)
    expect(setItemCount).toBe(1)
  })

  it('落盘失败：saveFailed=true + 派发 finbook:save-failed（合批不吞事件）', async () => {
    const { instance, baseline } = await freshDb()
    failNextSetItem = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })

    instance.flushNow()

    expect(instance.saveFailed).toBe(true)
    expect(events).toContain('finbook:save-failed')
    expect(stored()).toBe(baseline) // 失败就是失败，不能假装写成功
  })

  it('失败之后再次落盘能恢复（saveFailed 复位 + 事件不重复刷屏 + 失败期间的写入不丢）', async () => {
    const { instance } = await freshDb()
    failNextSetItem = new Error('QuotaExceededError')
    instance.flushNow()
    expect(instance.saveFailed).toBe(true)
    expect(events.filter(e => e === 'finbook:save-failed')).toHaveLength(1)

    // 失败之后继续写（用户不会因为落盘失败就停手），下一次成功落盘必须把这些写带进存储
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['after-fail'])
    instance.flushNow()
    expect(instance.saveFailed).toBe(false)
    expect(events.filter(e => e === 'finbook:save-failed')).toHaveLength(1)

    const reopened = new mod.H5Database(dbName)
    await reopened.init()
    try {
      const rows = await reopened.query<{ v: string }>('SELECT v FROM t')
      expect(rows).toHaveLength(1)
      expect(rows[0].v).toBe('after-fail')
    } finally {
      await reopened.close()
    }
  })

  it('实测：合批 10 次写 vs 旧实现逐次落盘（同一份库、同一台机）', async () => {
    const { instance } = await freshDb()

    // 造一个接近真实规模的库：1500 笔 × 3 行、每行 ~90B 文本 → 快照约 0.5MB base64
    await instance.transaction(async () => {
      for (let i = 0; i < 1500; i++) {
        const pad = 'x'.repeat(60)
        await instance.execute('INSERT INTO t (v) VALUES (?)', [`tx-${i}-${pad}`])
        await instance.execute('INSERT INTO t (v) VALUES (?)', [`je-${i}-${pad}`])
        await instance.execute('INSERT INTO t (v) VALUES (?)', [`je2-${i}-${pad}`])
      }
    })

    // 一次完整落盘的代价
    setItemCount = 0
    const t0 = performance.now()
    instance.flushNow()
    const perFlush = performance.now() - t0
    expect(setItemCount).toBe(1)

    // 合批：10 次写 + 窗口到期
    setItemCount = 0
    vi.useFakeTimers()
    const t1 = performance.now()
    for (let i = 0; i < 10; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['batch' + i])
    const writeCost = performance.now() - t1
    await vi.advanceTimersByTimeAsync(250)

    const snapshotChars = stored()!.length
    // eslint-disable-next-line no-console
    console.log(
      `[WJ-PERSIST-1] 快照=${snapshotChars} 字符 | 单次落盘=${perFlush.toFixed(2)}ms | ` +
      `合批后 10 次写落盘=${setItemCount} 次、写本身=${writeCost.toFixed(2)}ms | ` +
      `旧实现逐次落盘估≈${(perFlush * 10).toFixed(0)}ms`
    )

    expect(setItemCount).toBe(1) // 合批：10 次写 → 1 次落盘
    expect(perFlush).toBeGreaterThan(0)
  })
})
