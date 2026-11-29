/**
 * WJ-PERSIST-2 —— Capacitor 端落盘合批
 *
 * 与 h5 同一口径（REVIEW-D §P0）：`chainFlush()` 原来是"每次写都链一次 flush"，
 * 而 Capacitor 每次 flush 要把整库 base64 过桥写文件、再写一份 localStorage。
 * 改成 250ms 时间窗后，一次交互最多落一次。
 *
 * 安全边界同样不推迟：
 *   - `transaction()` 退出 `await flushNow()` → await 返回 ⇒ 文件与 localStorage 都已写完；
 *   - `beforeunload` / `pagehide` / 切后台 走同步 `flushSync()`（只写 localStorage）；
 *   - 落盘失败照样派发 `finbook:save-failed`。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { resolve } from 'node:path'

const ROOT = process.cwd()
const DIST = resolve(ROOT, 'node_modules/sql.js/dist')
const LEGACY_KEY = 'accounting_db_capacitor'

/** 真计时器（vi.useFakeTimers 之后仍然可用来"让出事件循环"） */
const realSetTimeout = setTimeout
/** 让所有微任务/IO 回调跑完：Capacitor 的落盘链里有多次 await（含动态 import） */
async function drain(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise<void>(resolve => realSetTimeout(resolve, 0))
  }
}

type CapMod = typeof import('@/database/sqlite-capacitor')

interface FileWrites {
  count: number
  last: string | null
}

async function loadCapacitor(fileWrites: FileWrites, opts: { failWriteFile?: boolean } = {}) {
  vi.resetModules()

  vi.doMock('sql.js', async () => {
    const real = await vi.importActual<any>('sql.js')
    return {
      ...real,
      default: (o: any = {}) =>
        real.default({ ...o, locateFile: (f: string) => resolve(DIST, f) }),
    }
  })

  vi.doMock('@capacitor/filesystem', () => ({
    Directory: { Data: 'DATA' },
    Encoding: { UTF8: 'utf8' },
    Filesystem: {
      readFile: async () => {
        // 首次启动：文件不存在
        throw new Error('ENOENT')
      },
      writeFile: async (options: { data: string }) => {
        if (opts.failWriteFile) throw new Error('disk full')
        fileWrites.count++
        fileWrites.last = options.data
        return { uri: 'file:///DATA/accounting.db' }
      },
    },
  }))

  return (await import('@/database/sqlite-capacitor')) as CapMod
}

interface Harness {
  fileWrites: FileWrites
  setItemCount: number
  events: string[]
  handlers: Record<string, Array<(e?: any) => void>>
  documentHidden: boolean
}

function installStubs(fileWrites: FileWrites): {
  h: Harness
  restore: () => void
} {
  const h: Harness = {
    fileWrites,
    setItemCount: 0,
    events: [],
    handlers: {},
    documentHidden: false,
  }

  const storage = globalThis.localStorage as any
  const realSetItem = storage.setItem
  storage.setItem = (k: string, v: string) => {
    h.setItemCount++
    realSetItem(k, v)
  }

  const win = globalThis.window as any
  const origWinAdd = win.addEventListener
  win.addEventListener = (type: string, fn: (e?: any) => void) => {
    ;(h.handlers[type] ||= []).push(fn)
  }
  const origDispatch = win.dispatchEvent
  win.dispatchEvent = (e: any) => {
    h.events.push(String(e?.type ?? 'unknown'))
    return true
  }

  const hadDocument = 'document' in globalThis
  const origDocument = (globalThis as any).document
  ;(globalThis as any).document = {
    get hidden() { return h.documentHidden },
    addEventListener: (type: string, fn: (e?: any) => void) => {
      ;(h.handlers[type] ||= []).push(fn)
    },
  }

  return {
    h,
    restore: () => {
      storage.setItem = realSetItem
      win.addEventListener = origWinAdd
      win.dispatchEvent = origDispatch
      if (hadDocument) (globalThis as any).document = origDocument
      else delete (globalThis as any).document
    },
  }
}

describe('WJ-PERSIST-2 Capacitor 落盘合批（250ms 时间窗）', () => {
  let h: Harness
  let restore: () => void
  let db: any = null
  let mod: CapMod

  beforeEach(() => {
    globalThis.localStorage.removeItem(LEGACY_KEY)
    const stub = installStubs({ count: 0, last: null })
    h = stub.h
    restore = stub.restore
  })

  afterEach(async () => {
    vi.useRealTimers()
    try { await db?.close() } catch { /* 已关闭 */ }
    db = null
    restore()
    vi.doUnmock('@capacitor/filesystem')
    globalThis.localStorage.removeItem(LEGACY_KEY)
  })

  async function freshDb(opts: { failWriteFile?: boolean } = {}) {
    mod = await loadCapacitor(h.fileWrites, opts)
    const instance = new mod.CapacitorDatabase()
    await instance.init()
    await instance.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await instance.flushNow()
    // 基线已写：把计数清零，后面只看新增
    h.fileWrites.count = 0
    h.setItemCount = 0
    db = instance
    return instance
  }

  const stored = () => globalThis.localStorage.getItem(LEGACY_KEY)

  it('窗口内 30 次写只落盘一次（文件 1 次 + localStorage 1 次）', async () => {
    const instance = await freshDb()
    const baseline = stored()
    vi.useFakeTimers()

    for (let i = 0; i < 30; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['x' + i])
    expect(h.fileWrites.count).toBe(0)
    expect(stored()).toBe(baseline)

    await vi.advanceTimersByTimeAsync(250)
    // 让计时器触发的那次落盘跑完：等串行链本身（比固定次数的 macrotask 轮询稳定，
    // 并行跑全量时不会因为 import/IO 慢一拍而误判）
    await ((instance as any).flushChain as Promise<void>)
    await drain()

    expect(h.fileWrites.count).toBe(1)
    expect(h.setItemCount).toBe(1)
    expect(stored()).not.toBe(baseline)
  })

  it('transaction() 退出 await 完成后即已落盘（不看窗口）', async () => {
    const instance = await freshDb()

    await instance.transaction(async () => {
      for (let i = 0; i < 5; i++) await instance.execute('INSERT INTO t (v) VALUES (?)', ['tx' + i])
      expect(h.fileWrites.count).toBe(0) // 事务内不落盘
    })

    expect(h.fileWrites.count).toBe(1)
    expect(h.setItemCount).toBe(1)

    // 用文件副本重新打开：数据完整
    const reopened = new mod.CapacitorDatabase()
    await reopened.init()
    try {
      const rows = await reopened.query<{ c: number }>('SELECT COUNT(*) AS c FROM t')
      expect(rows[0].c).toBe(5)
    } finally {
      await reopened.close()
    }
  })

  it('beforeunload 走同步 flushSync：只写 localStorage，不等文件', async () => {
    const instance = await freshDb()
    const baseline = stored()
    vi.useFakeTimers()
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['unload'])
    expect(stored()).toBe(baseline)

    for (const fn of h.handlers['beforeunload'] ?? []) fn()

    expect(stored()).not.toBe(baseline) // localStorage 已有
    expect(h.setItemCount).toBe(1)
    expect(h.fileWrites.count).toBe(0) // 同步路径不碰异步文件写
  })

  it('pagehide / visibilitychange(hidden) 也是同步兜底', async () => {
    const instance = await freshDb()
    vi.useFakeTimers()

    await instance.execute('INSERT INTO t (v) VALUES (?)', ['pagehide'])
    for (const fn of h.handlers['pagehide'] ?? []) fn()
    expect(h.setItemCount).toBe(1)

    h.documentHidden = true
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['hidden'])
    for (const fn of h.handlers['visibilitychange'] ?? []) fn()
    expect(h.setItemCount).toBe(2)

    // 可见状态变化不该触发落盘
    h.documentHidden = false
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['visible'])
    for (const fn of h.handlers['visibilitychange'] ?? []) fn()
    expect(h.setItemCount).toBe(2)
  })

  it('文件写失败：saveFailed=true + 派发 finbook:save-failed，localStorage 副本仍在', async () => {
    const instance = await freshDb({ failWriteFile: true })
    await instance.execute('INSERT INTO t (v) VALUES (?)', ['fail'])

    await instance.flushNow()

    expect(instance.saveFailed).toBe(true)
    expect(h.events).toContain('finbook:save-failed')
    // 文件写失败但 localStorage 副本写成功 → 下次启动仍能恢复
    expect(stored()).not.toBeNull()
  })

  it('每个事务各落一次盘（事务边界不受合批影响）', async () => {
    const instance = await freshDb()

    await instance.transaction(async () => {
      await instance.execute('INSERT INTO t (v) VALUES (?)', ['a'])
    })
    await instance.transaction(async () => {
      await instance.execute('INSERT INTO t (v) VALUES (?)', ['b'])
    })

    expect(h.fileWrites.count).toBe(2)
  })
})
