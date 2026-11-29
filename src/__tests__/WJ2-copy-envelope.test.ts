/**
 * WJ2-2 —— 双副本版本信封（R2-01/R2-03）与空载荷拒绝（R2-07）
 *
 * 被修的真实事故：Capacitor 端 init 只认文件；磁盘满导致文件写失败后，
 * localStorage 里更新的快照在重启时被无视 → 那段时间记的账全丢（R2 实测 `新3` 丢失）。
 * 现在两份副本都读、按信封 `seq` 取最大（相同再比 savedAt），解析失败的那份降级为
 * "不可用"而不是"空库"。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { resolve } from 'node:path'

const DIST = resolve(process.cwd(), 'node_modules/sql.js/dist')
const KEY = 'accounting_db_capacitor'
const storage = () => globalThis.localStorage as any

/** 假磁盘：可切换"磁盘满"，可读到当前文件内容 */
const disk = { raw: null as string | null, failWrite: false, writes: 0 }

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    readFile: async () => {
      if (disk.raw === null) throw new Error('ENOENT: no such file')
      return { data: disk.raw }
    },
    writeFile: async (o: { data: string }) => {
      if (disk.failWrite) throw new Error('No space left on device')
      disk.writes++
      disk.raw = o.data
      return { uri: 'file:///DATA/accounting.db' }
    },
  },
}))

vi.mock('sql.js', async () => {
  const real = await vi.importActual<any>('sql.js')
  return {
    ...real,
    default: (o: any = {}) => real.default({ ...o, locateFile: (f: string) => resolve(DIST, f) }),
  }
})

async function loadMods() {
  vi.resetModules()
  const cap = await import('@/database/sqlite-capacitor')
  const h5 = await import('@/database/sqlite-h5')
  return { cap, h5 }
}

function installWindow() {
  const handlers: Record<string, Array<(e?: any) => void>> = {}
  const events: string[] = []
  const win = globalThis.window as any
  win.addEventListener = (t: string, fn: (e?: any) => void) => { (handlers[t] ||= []).push(fn) }
  win.dispatchEvent = (e: any) => { events.push(String(e?.type ?? '')); return true }
  ;(globalThis as any).document = { addEventListener: () => {}, get hidden() { return true } }
  return { handlers, events }
}

describe('WJ2-2 Capacitor 双副本：按 seq 取最新', () => {
  beforeEach(() => { storage().clear(); disk.raw = null; disk.failWrite = false; disk.writes = 0 })
  afterEach(() => { vi.resetModules(); storage().clear() })

  /** 造一份只含一行 label 的合法快照（信封） */
  async function makeSnapshot(h5: any, label: string, seq: number): Promise<string> {
    const name = 'seed_' + Math.random().toString(36).slice(2, 8)
    const db = new h5.H5Database(name)
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await db.execute('INSERT INTO t (v) VALUES (?)', [label])
    // 从存储里取出真实字节，再按指定 seq 重新封装（避免伪造 base64）
    db.flushNow()
    const raw = storage().getItem('accounting_db_' + name) as string
    const meta = h5.decodeSnapshotMeta(raw)
    storage().removeItem('accounting_db_' + name)
    await db.close()
    return h5.encodeSnapshotMeta(meta.bytes, { seq, savedAt: 1000 + seq, writer: 'seed' })
  }

  it('文件 seq=5、localStorage seq=6 → 必须选 localStorage（旧实现会选文件）', async () => {
    const { cap, h5 } = await loadMods()
    installWindow()
    disk.raw = await makeSnapshot(h5, '文件里的旧数据', 5)
    storage().setItem(KEY, await makeSnapshot(h5, '备份里的新数据', 6))

    const db = new cap.CapacitorDatabase()
    await db.init()
    const rows = await db.query<{ v: string }>('SELECT v FROM t ORDER BY id')
    console.log('[WJ2-2] 文件 seq=5 / 备份 seq=6 → 读到 =', JSON.stringify(rows.map(r => r.v)))
    expect(rows.map(r => r.v)).toEqual(['备份里的新数据'])
    await db.close()
  })

  it('seq 相同 → 比 savedAt；都相同 → 优先文件', async () => {
    const { cap, h5 } = await loadMods()
    installWindow()
    const fileSnap = await makeSnapshot(h5, '文件', 7)
    const backupSnap = await makeSnapshot(h5, '备份', 7)
    // savedAt：文件 1007、备份 1008（makeSnapshot 里 savedAt = 1000+seq）
    disk.raw = fileSnap
    storage().setItem(KEY, backupSnap)
    const db1 = new cap.CapacitorDatabase()
    await db1.init()
    const rows1 = await db1.query<{ v: string }>('SELECT v FROM t')
    console.log('[WJ2-2] seq 相同(savedAt 也相同) → 读到 =', JSON.stringify(rows1.map(r => r.v)), '（应优先文件）')
    expect(rows1.map(r => r.v)).toEqual(['文件'])
    await db1.close()
  })

  it('磁盘满：文件写失败 / localStorage 成功 → 重启后新数据还在（R2-01 原始事故）', async () => {
    const { cap } = await loadMods()
    installWindow()
    const db = new cap.CapacitorDatabase()
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await db.execute('INSERT INTO t (v) VALUES (?)', ['旧1'])
    await db.flushNow()

    disk.failWrite = true
    await db.execute('INSERT INTO t (v) VALUES (?)', ['新2-磁盘满期间记的账'])
    await db.flushNow()
    console.log('[WJ2-2] 磁盘满后 saveFailed =', db.saveFailed, '| 文件 seq 仍是旧的 =', disk.raw !== null)
    await db.close()

    disk.failWrite = false
    const db2 = new cap.CapacitorDatabase()
    await db2.init()
    const rows = await db2.query<{ v: string }>('SELECT v FROM t ORDER BY id')
    console.log('[WJ2-2] 重启后 =', JSON.stringify(rows.map(r => r.v)))
    expect(rows.map(r => r.v)).toEqual(['旧1', '新2-磁盘满期间记的账'])
    await db2.close()
  })

  it('pagehide 只写 localStorage：重启后也能救回（R2-03 兜底失效已修）', async () => {
    const { cap } = await loadMods()
    const { handlers } = installWindow()
    const db = new cap.CapacitorDatabase()
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await db.execute('INSERT INTO t (v) VALUES (?)', ['旧1'])
    await db.flushNow()

    await db.execute('INSERT INTO t (v) VALUES (?)', ['新2-切后台时记的账'])
    for (const fn of handlers['pagehide'] ?? []) fn()   // 同步兜底：只写 localStorage（seq+1）
    const fileRawBefore = disk.raw
    console.log('[WJ2-2] pagehide 后 localStorage 已更新 =', (storage().getItem(KEY) ?? '').length > 0,
      '| 文件未变 =', disk.raw === fileRawBefore)

    const db2 = new cap.CapacitorDatabase()
    await db2.init()
    const rows = await db2.query<{ v: string }>('SELECT v FROM t ORDER BY id')
    console.log('[WJ2-2] 重启后 =', JSON.stringify(rows.map(r => r.v)))
    expect(rows.map(r => r.v)).toEqual(['旧1', '新2-切后台时记的账'])
    await db2.close(); await db.close()
  })

  it('两份都损坏 → 抛错，绝不当空库启动', async () => {
    const { cap } = await loadMods()
    installWindow()
    disk.raw = 'b64:'
    storage().setItem(KEY, '[]')
    const db = new cap.CapacitorDatabase()
    let err: any = null
    try { await db.init() } catch (e) { err = e }
    console.log('[WJ2-2] 两份都坏 →', err?.message)
    expect(err).toBeTruthy()
    expect(String(err.message)).toMatch(/损坏/)
  })

  it('文件损坏但备份可用 → 用备份（不因单份坏而拒绝启动）', async () => {
    const { cap, h5 } = await loadMods()
    installWindow()
    disk.raw = 'b64:this-is-not-sqlite'
    storage().setItem(KEY, await makeSnapshot(h5, '备份可用', 3))
    const db = new cap.CapacitorDatabase()
    await db.init()
    const rows = await db.query<{ v: string }>('SELECT v FROM t')
    console.log('[WJ2-2] 文件坏 + 备份好 → 读到 =', JSON.stringify(rows.map(r => r.v)))
    expect(rows.map(r => r.v)).toEqual(['备份可用'])
    await db.close()
  })

  it('两份副本都写失败两次 → 只读降级；腾出空间后自动恢复', async () => {
    const { cap } = await loadMods()
    installWindow()
    const db = new cap.CapacitorDatabase()
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')

    disk.failWrite = true
    const realSetItem = storage().setItem
    storage().setItem = () => { throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' }) }
    await db.flushNow()
    console.log('[WJ2-2] 第 1 轮双失败 → readOnly =', db.readOnly)
    await db.flushNow()
    console.log('[WJ2-2] 第 2 轮双失败 → readOnly =', db.readOnly)

    let writeErr: any = null
    try { await db.execute('INSERT INTO t (v) VALUES (?)', ['x']) } catch (e) { writeErr = e }
    console.log('[WJ2-2] 只读期间写 →', writeErr?.code, '|', writeErr?.message)
    expect(db.readOnly).toBe(true)
    expect(writeErr?.code).toBe('ELEDGERREADONLY')

    // 腾出空间 → flushNow 成功 → 自动恢复可写
    disk.failWrite = false
    storage().setItem = realSetItem
    await db.flushNow()
    console.log('[WJ2-2] 空间恢复后 readOnly =', db.readOnly)
    expect(db.readOnly).toBe(false)
    await expect(db.execute('INSERT INTO t (v) VALUES (?)', ['y'])).resolves.toBeUndefined()
    await db.close()
  })
})

describe('WJ2-2 H5：空载荷 / legacy 格式（R2-07）', () => {
  beforeEach(() => { storage().clear() })
  afterEach(() => { vi.resetModules() })

  it('`b64:` / `[]` / 纯空白 → init 抛「账本数据损坏」，不当空库', async () => {
    const { h5 } = await loadMods()
    for (const payload of ['b64:', '[]', '   ']) {
      storage().clear()
      storage().setItem('accounting_db_x', payload)
      const db = new h5.H5Database('x')
      let err: any = null
      try { await db.init() } catch (e) { err = e }
      console.log(`[WJ2-2] payload=${JSON.stringify(payload)} →`, err?.message)
      expect(err, `payload=${payload} 必须抛错`).toBeTruthy()
      expect(String(err.message)).toMatch(/损坏/)
    }
  })

  it('正常快照用信封写入，seq 单调递增，且能读回', async () => {
    const { h5 } = await loadMods()
    const db = new h5.H5Database('seqtest')
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await db.execute('INSERT INTO t (v) VALUES (?)', ['一'])
    db.flushNow()
    const raw1 = storage().getItem('accounting_db_seqtest') as string
    const meta1 = h5.decodeSnapshotMeta(raw1)
    await db.execute('INSERT INTO t (v) VALUES (?)', ['二'])
    db.flushNow()
    const meta2 = h5.decodeSnapshotMeta(storage().getItem('accounting_db_seqtest') as string)
    console.log('[WJ2-2] 信封前缀 =', raw1.slice(0, 6), '| seq', meta1.seq, '→', meta2.seq,
      '| writer =', meta2.writer, '| savedAt>0 =', meta2.savedAt > 0)
    expect(raw1.startsWith('b64v2:')).toBe(true)
    expect(meta2.seq).toBe(meta1.seq + 1)
    expect(meta2.writer).toBe('h5')
    expect(meta2.savedAt).toBeGreaterThan(0)

    const reopened = new h5.H5Database('seqtest')
    await reopened.init()
    const rows = await reopened.query<{ v: string }>('SELECT v FROM t ORDER BY id')
    expect(rows.map(r => r.v)).toEqual(['一', '二'])
    expect(reopened.snapshotSeq).toBe(meta2.seq)
    await reopened.close(); await db.close()
  })

  it('老的 `b64:` 快照仍能读（升级不丢数据），读进来 seq 视为 0', async () => {
    const { h5 } = await loadMods()
    const db = new h5.H5Database('legacy')
    await db.init()
    await db.execute('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)')
    await db.execute('INSERT INTO t (v) VALUES (?)', ['老数据'])
    db.flushNow()
    const bytes = h5.decodeSnapshotMeta(storage().getItem('accounting_db_legacy') as string).bytes
    storage().setItem('accounting_db_legacy', h5.encodeSnapshot(bytes))   // 降级成老格式
    const reopened = new h5.H5Database('legacy')
    await reopened.init()
    const rows = await reopened.query<{ v: string }>('SELECT v FROM t')
    console.log('[WJ2-2] legacy b64 读回 =', JSON.stringify(rows.map(r => r.v)), '| seq =', reopened.snapshotSeq)
    expect(rows.map(r => r.v)).toEqual(['老数据'])
    expect(reopened.snapshotSeq).toBe(0)
    await reopened.close(); await db.close()
  })
})
