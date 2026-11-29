/**
 * WJ2-1 —— 账本文件 IO 的 fail-closed（R2-02）
 *
 * 被修的真实事故：`loadBytes()` 把「读失败」和「0 字节」都折成 `null`，
 * 调用方当成全新库 → 第一次落盘把 16384 字节的真账本写成 96 字节。
 * 这一组用**真临时目录 + fs 桩**验证：出错时既抛错，又**一个字节都没改写**。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require_ = createRequire(import.meta.url)
const DB_IO_PATH = path.resolve(process.cwd(), 'build/db-io.cjs')
const { createDbIo, LedgerFileError } = require_(DB_IO_PATH) as {
  createDbIo: (o: { dbPath: string }) => {
    dbPath: string
    loadBytes: () => Buffer | null
    writeAtomic: (b: Uint8Array | Buffer) => void
  }
  LedgerFileError: new (message: string, code?: string, cause?: unknown) => Error & { code?: string }
}

let dir: string
let dbPath: string

const REAL_LEDGER = (() => {
  const b = Buffer.alloc(16384, 0x11)
  b.write('SQLite format 3\u0000', 0, 'utf8')
  return b
})()

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** 用 fs 桩跑一段代码：返回抛出的错误（没抛返回 null） */
function withFsStub<T>(patch: Record<string, any>, fn: () => T): { error: any; value?: T } {
  const originals: Record<string, any> = {}
  for (const k of Object.keys(patch)) {
    originals[k] = (fs as any)[k]
    ;(fs as any)[k] = patch[k]
  }
  try {
    return { error: null, value: fn() }
  } catch (e) {
    return { error: e }
  } finally {
    for (const k of Object.keys(patch)) (fs as any)[k] = originals[k]
  }
}

const fsError = (code: string, message = code) => {
  const e: any = new Error(message)
  e.code = code
  return e
}

describe('WJ2-1 loadBytes(): 只有 ENOENT 允许返回 null', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wj2-io-'))
    dbPath = path.join(dir, 'accounting.db')
  })
  afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* noop */ } })

  it('文件不存在（ENOENT）→ null（全新库，唯一合法入口）', () => {
    const io = createDbIo({ dbPath })
    console.log('[WJ2-1] 文件不存在 → loadBytes() =', io.loadBytes())
    expect(io.loadBytes()).toBeNull()
  })

  it('正常账本 → 原样返回 16384 字节', () => {
    fs.writeFileSync(dbPath, REAL_LEDGER)
    const io = createDbIo({ dbPath })
    expect(io.loadBytes()!.length).toBe(16384)
  })

  it('0 字节文件 → 抛 ELEDGEREMPTY（不再当空库），且文件不被改写', () => {
    fs.writeFileSync(dbPath, Buffer.alloc(0))
    const before = sha(fs.readFileSync(dbPath))
    const io = createDbIo({ dbPath })
    let err: any = null
    try { io.loadBytes() } catch (e) { err = e }
    const after = sha(fs.readFileSync(dbPath))
    console.log('[WJ2-1] 0 字节 → 抛出 =', err?.name, err?.code, '|', err?.message)
    console.log('[WJ2-1] 文件哈希 before === after =', before === after, '| 大小 =', fs.statSync(dbPath).size)
    expect(err).toBeInstanceOf(LedgerFileError)
    expect(err.code).toBe('ELEDGEREMPTY')
    expect(after).toBe(before)
    expect(fs.statSync(dbPath).size).toBe(0)
  })

  it('EBUSY（文件被占用，Windows 常见）→ 抛 EBUSY，真账本字节不变', () => {
    fs.writeFileSync(dbPath, REAL_LEDGER)
    const before = sha(fs.readFileSync(dbPath))
    const io = createDbIo({ dbPath })
    const { error } = withFsStub({
      statSync: () => { throw fsError('EBUSY', 'EBUSY: resource busy or locked') },
    }, () => io.loadBytes())

    const after = sha(fs.readFileSync(dbPath))
    console.log('[WJ2-1] EBUSY → 抛出 =', error?.name, error?.code, '|', error?.message)
    console.log('[WJ2-1] 真账本哈希不变 =', before === after, '| 大小 =', fs.readFileSync(dbPath).length)
    expect(error).toBeInstanceOf(LedgerFileError)
    expect(error.code).toBe('EBUSY')
    expect(after).toBe(before)
    expect(fs.readFileSync(dbPath).length).toBe(16384)
  })

  it('readFileSync 抛 EACCES/EPERM → 抛错且不改写', () => {
    for (const code of ['EACCES', 'EPERM']) {
      fs.writeFileSync(dbPath, REAL_LEDGER)
      const before = sha(fs.readFileSync(dbPath))
      const io = createDbIo({ dbPath })
      const { error } = withFsStub({
        readFileSync: () => { throw fsError(code) },
      }, () => io.loadBytes())
      const after = sha(fs.readFileSync(dbPath))
      console.log(`[WJ2-1] ${code} → 抛出 code =`, error?.code, '| 哈希不变 =', before === after)
      expect(error?.code).toBe(code)
      expect(after).toBe(before)
    }
  })

  it('端到端复刻 electron-main：读失败 ⇒ 不建库、不落盘 ⇒ 文件字节完全一致', async () => {
    fs.writeFileSync(dbPath, REAL_LEDGER)
    const before = sha(fs.readFileSync(dbPath))
    const sizeBefore = fs.statSync(dbPath).size

    // 复刻 initDatabase 的新逻辑：loadBytes 抛错 → 保持 db=null 并记录 initError，绝不 writeAtomic
    let db: any = null
    let initError: any = null
    const io = createDbIo({ dbPath })
    const { error } = withFsStub({
      statSync: () => { throw fsError('EBUSY') },
    }, () => {
      try {
        const saved = io.loadBytes()
        db = saved ?? 'EMPTY_DB'
      } catch (e) {
        db = null
        initError = e
      }
    })
    // 复刻 saveDatabase()：db 为 null 或 initError 存在时直接 return
    const saveDatabase = () => { if (!db || initError) return; io.writeAtomic(Buffer.from('EMPTY-DB')) }
    saveDatabase()

    const after = sha(fs.readFileSync(dbPath))
    console.log('[WJ2-1] 端到端：initError =', initError?.code, '| db =', db,
      '| 大小', sizeBefore, '→', fs.statSync(dbPath).size, '| 哈希不变 =', before === after)
    expect(error).toBeNull()          // 桩内部自己 catch 了，外层不抛
    expect(initError?.code).toBe('EBUSY')
    expect(db).toBeNull()
    expect(after).toBe(before)
    expect(fs.statSync(dbPath).size).toBe(sizeBefore)
  })

  it('路径是个目录 → 抛 ENOTFILE', () => {
    const io = createDbIo({ dbPath: dir })
    let err: any = null
    try { io.loadBytes() } catch (e) { err = e }
    console.log('[WJ2-1] 目录路径 →', err?.code)
    expect(err?.code).toBe('ENOTFILE')
  })

  it('writeAtomic 仍然原子（写 .tmp → rename，不留 .tmp）', () => {
    const io = createDbIo({ dbPath })
    io.writeAtomic(REAL_LEDGER)
    const left = fs.readdirSync(dir).filter(f => f.endsWith('.tmp'))
    console.log('[WJ2-1] writeAtomic 后 .tmp 残留 =', JSON.stringify(left), '| 目标大小 =', fs.statSync(dbPath).size)
    expect(left).toEqual([])
    expect(fs.statSync(dbPath).size).toBe(16384)
  })
})

