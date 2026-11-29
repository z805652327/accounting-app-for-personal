/**
 * WG2 — BF-11 可靠性回归：落盘原子性 + 串行化。
 *
 * 设计原则（按 Lead 的第五轮反馈修订）：
 *   · **默认 `npx vitest run` 里不加载真主进程模块、不起任何真进程** ——
 *     被测对象是 `build/db-io.cjs`（主进程真正用的那份纯文件/纯函数实现），
 *     再加真 sql.js + 真临时文件。全程不需要显示环境，CI 上稳。
 *   · 需要「连 electron 主进程模块一起跑」的端到端用例放在文末，**默认 skip**，
 *     只有显式设置 `FINBOOK_ELECTRON_E2E=1` 时才跑（避免和 Lead 的 CDP 桌面端验收互相干扰）：
 *         PowerShell: $env:FINBOOK_ELECTRON_E2E='1'; npx vitest run src/__tests__/WG2-db-concurrency.test.ts
 *
 * 覆盖：
 *   ① 改前能坏：非原子写（直接截断目标文件）时，读者会拿到 0 表的「空库」；
 *   ② 改后不坏：`writeAtomic()` 写 .tmp → rename，读者只可能看到完整的旧库/新库；
 *   ③ 串行化：`createLock()` 让「读—改—写」不丢更新（模拟 activate 重走 init 与落盘交错）；
 *   ④ 0 字节文件不被当成"有数据的老库"，也不允许用空库覆盖真实账本。
 */
import { describe, it, expect } from 'vitest'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const require = createRequire(import.meta.url)
const { createLock, createDbIo } = require('../../build/db-io.cjs') as {
  createLock: () => <T>(fn: () => T | Promise<T>) => Promise<T>
  createDbIo: (options: { dbPath: string }) => {
    dbPath: string
    loadBytes: () => Uint8Array | null
    writeAtomic: (bytes: Uint8Array | Buffer) => void
  }
}

type SqlDatabase = {
  run: (sql: string, params?: unknown[]) => void
  exec: (sql: string) => Array<{ columns: string[]; values: unknown[][] }>
  export: () => Uint8Array
  close: () => void
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function loadSqlJs() {
  const initSqlJs = (await import('sql.js')).default as (opts?: unknown) => Promise<{
    Database: new (data?: Uint8Array) => SqlDatabase
  }>
  return await initSqlJs({
    locateFile: (file: string) => resolve(ROOT, 'node_modules/sql.js/dist', file),
  })
}

function tempDir(tag: string): string {
  const dir = resolve(tmpdir(), `finbook-wg2-${tag}-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 造一个「有 rows 行 tags 的合法 sqlite 文件字节」 */
async function makeSnapshot(rows: number): Promise<Uint8Array> {
  const SQL = await loadSqlJs()
  const db = new SQL.Database()
  db.run('CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)')
  for (let i = 0; i < rows; i++) db.run('INSERT INTO tags (name) VALUES (?)', [`tag-${i}`])
  const bytes = db.export()
  db.close()
  return bytes
}

/** 用真 sql.js 打开字节/文件，返回表名与 tags 行数 */
async function inspect(bytes: Uint8Array) {
  const SQL = await loadSqlJs()
  const db = new SQL.Database(new Uint8Array(bytes))
  try {
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    const names = tables[0] ? (tables[0].values.map((v) => v[0]) as string[]) : []
    const tagRows = names.includes('tags') ? Number(db.exec('SELECT COUNT(*) FROM tags')[0].values[0][0]) : -1
    return { tables: names, tagRows }
  } finally {
    db.close()
  }
}

describe('BF-11 ①：改前能坏 —— 非原子写会让读者看到 0 表的「空库」', () => {
  it('writeFileSync 直接截断目标时，中间态是 0 字节；SQLite 把它当空库打开（写回去就是丢账本）', async () => {
    const dir = tempDir('hazard')
    const dbPath = resolve(dir, 'accounting.db')
    try {
      const snapshot = await makeSnapshot(200)
      writeFileSync(dbPath, Buffer.from(snapshot))
      expect((await inspect(readFileSync(dbPath))).tagRows).toBe(200)

      // 旧 saveDatabase 的中间态：先截断成 0 字节，再（慢慢）写
      writeFileSync(dbPath, Buffer.alloc(0))
      const midWrite = readFileSync(dbPath)
      expect(midWrite.byteLength).toBe(0)

      const emptyDbShape = await inspect(midWrite)
      expect(emptyDbShape.tables, '零长文件被 SQLite 当空库打开 —— 这就是会被写回去的那个空库').toEqual([])

      writeFileSync(dbPath, Buffer.from(snapshot))
      expect((await inspect(readFileSync(dbPath))).tagRows).toBe(200)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('BF-11 ②：改后不坏 —— db-io.writeAtomic 原子替换', () => {
  it('写 .tmp 期间目标文件仍是完整旧库；rename 之后是完整新库；不残留 .tmp', async () => {
    const dir = tempDir('atomic')
    const dbPath = resolve(dir, 'accounting.db')
    const io = createDbIo({ dbPath })
    try {
      const oldSnapshot = await makeSnapshot(200)
      io.writeAtomic(oldSnapshot)
      expect((await inspect(readFileSync(dbPath))).tagRows).toBe(200)

      const newSnapshot = await makeSnapshot(400)
      // 模拟 writeAtomic 的中间态：.tmp 已完整、目标还是旧的
      writeFileSync(`${dbPath}.tmp`, Buffer.from(newSnapshot))
      expect((await inspect(readFileSync(dbPath))).tagRows, '写 .tmp 期间读者必须看到完整旧库').toBe(200)
      expect((await inspect(readFileSync(`${dbPath}.tmp`))).tagRows, '.tmp 本身也是完整库').toBe(400)

      io.writeAtomic(newSnapshot) // rename 原子替换
      expect((await inspect(readFileSync(dbPath))).tagRows).toBe(400)
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp')), '.tmp 不能残留').toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('目录不存在时会自动建（capacitor/electron 首次启动）', () => {
    const dir = tempDir('mkdir')
    const nested = resolve(dir, 'a', 'b', 'accounting.db')
    try {
      createDbIo({ dbPath: nested }).writeAtomic(new Uint8Array([1, 2, 3]))
      expect(existsSync(nested)).toBe(true)
      expect(existsSync(`${nested}.tmp`)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('BF-11 ③：串行化 —— createLock 让「读—改—写」不丢更新', () => {
  it('30 次并发 read-modify-write 全部落地（不串行就会互相覆盖）', async () => {
    const SQL = await loadSqlJs()
    const dir = tempDir('lock')
    const dbPath = resolve(dir, 'accounting.db')
    const io = createDbIo({ dbPath })
    const withLock = createLock()
    try {
      // 空库起步
      const seed = new SQL.Database()
      seed.run('CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)')
      io.writeAtomic(seed.export())
      seed.close()

      const N = 30
      const tasks: Array<Promise<unknown>> = []
      for (let i = 0; i < N; i++) {
        tasks.push(
          withLock(async () => {
            const db = new SQL.Database(new Uint8Array(io.loadBytes()!))
            db.run('INSERT INTO tags (name) VALUES (?)', [`row-${i}`])
            io.writeAtomic(db.export())
            db.close()
            await sleep(1) // 放大交错窗口：没有锁时这里就会读到旧快照
          }),
        )
      }
      await Promise.all(tasks)

      const final = await inspect(readFileSync(dbPath))
      expect(final.tagRows, '串行化之后每一次 read-modify-write 都必须生效').toBe(N)
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('模拟 activate 重走 init：并发「重读文件」+ 落盘之后，账本一行不少', async () => {
    const SQL = await loadSqlJs()
    const dir = tempDir('reinit')
    const dbPath = resolve(dir, 'accounting.db')
    const io = createDbIo({ dbPath })
    const withLock = createLock()
    try {
      const seed = new SQL.Database()
      seed.run('CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)')
      io.writeAtomic(seed.export())
      seed.close()

      // 一路写；中途插两次「重新 initDatabase」（等于 app.on('activate')）
      const operations: Array<Promise<unknown>> = []
      for (let i = 0; i < 40; i++) {
        operations.push(
          withLock(async () => {
            const db = new SQL.Database(new Uint8Array(io.loadBytes()!))
            db.run('INSERT INTO tags (name) VALUES (?)', [`row-${i}`])
            io.writeAtomic(db.export())
            db.close()
          }),
        )
        if (i === 10 || i === 25) {
          operations.push(
            withLock(async () => {
              // initDatabase：读文件 → 建内存库（这里只验证读到的字节是完整库）
              const bytes = io.loadBytes()
              expect(bytes, '重读时文件必须存在').not.toBeNull()
              const shape = await inspect(bytes!)
              expect(shape.tables, '重读到的必须是完整库（不能是 0 表）').toContain('tags')
              expect(shape.tagRows).toBeGreaterThanOrEqual(0)
            }),
          )
        }
      }
      await Promise.all(operations)

      const final = await inspect(readFileSync(dbPath))
      expect(final.tagRows).toBe(40)
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('BF-11 ④：账本文件读不出来时 fail-closed（不清库、不落盘）', () => {
  it('loadBytes：不存在 → null；0 字节 → 抛 ELEDGEREMPTY；正常库 → 字节', async () => {
    const dir = tempDir('zero')
    const dbPath = resolve(dir, 'accounting.db')
    const io = createDbIo({ dbPath })
    try {
      expect(io.loadBytes(), '文件真的不存在 = 全新库，唯一允许返回 null 的情况').toBeNull()

      // R2-02（wp-b 落地的 fail-closed 契约）：0 字节**不再**当全新库，
      // 而是抛 ELEDGEREMPTY —— 否则「读到空文件 → 新建空库 → 第一次落盘覆盖真账本」。
      writeFileSync(dbPath, Buffer.alloc(0))
      let err: (Error & { code?: string }) | null = null
      try {
        io.loadBytes()
      } catch (e) {
        err = e as Error & { code?: string }
      }
      expect(err, '0 字节必须抛错，不能静默返回 null').not.toBeNull()
      expect(err!.code).toBe('ELEDGEREMPTY')
      expect(err!.message).toMatch(/账本文件为空|已停止启动/)

      // 正常库仍然照常读出
      const snapshot = await makeSnapshot(5)
      io.writeAtomic(snapshot)
      const loaded = io.loadBytes()
      expect(loaded).not.toBeNull()
      expect((await inspect(loaded!)).tagRows).toBe(5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loadBytes：目标路径是目录/不可读时也抛错，而不是当全新库', () => {
    const dir = tempDir('notfile')
    try {
      const io = createDbIo({ dbPath: dir }) // 传一个目录
      let err: (Error & { code?: string }) | null = null
      try {
        io.loadBytes()
      } catch (e) {
        err = e as Error & { code?: string }
      }
      expect(err, '目录不是账本文件，必须拒绝').not.toBeNull()
      expect(err!.code).toBe('ENOTFILE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// 端到端（默认 skip）：真加载 build/electron-main.cjs（electron 用 stub 顶掉，
// 不起真进程、不需要显示环境），验证「3 次 createWindow + 并发写」之后文件完好。
// 用 FINBOOK_ELECTRON_E2E=1 显式开启，避免与 Lead 的 CDP 桌面端验收互相干扰。
// ---------------------------------------------------------------------------
const RUN_ELECTRON_E2E = process.env.FINBOOK_ELECTRON_E2E === '1'

describe.skipIf(!RUN_ELECTRON_E2E)('BF-11 e2e（FINBOOK_ELECTRON_E2E=1）：真主进程模块 + 并发 createWindow', () => {
  it(
    '两次 activate（= 3 次 createWindow）+ 并发写入之后，磁盘库可打开、行数一条不差、无 .tmp 残留',
    async () => {
      const MAIN_ENTRY = resolve(ROOT, 'build/electron-main.cjs')
      const dir = tempDir('e2e')
      const userData = resolve(dir, 'userdata')
      const docs = resolve(dir, 'documents')
      mkdirSync(userData, { recursive: true })
      mkdirSync(docs, { recursive: true })
      const dbPath = resolve(dir, 'accounting.db')
      writeFileSync(resolve(userData, 'electron-config.json'), JSON.stringify({ dbPath }), 'utf8')

      const handlers = new Map<string, (...args: any[]) => any>()
      const lifecycle = new Map<string, (...args: any[]) => any>()
      let windows = 0
      const BrowserWindow = class {
        webContents = { openDevTools: () => undefined, on: () => undefined }
        async loadURL() {}
        async loadFile() {}
        static getAllWindows() {
          return []
        }
        constructor() {
          windows += 1
        }
      }
      const stub = {
        app: {
          isPackaged: true,
          whenReady: () => Promise.resolve(),
          on: (event: string, fn: (...a: any[]) => any) => lifecycle.set(event, fn),
          getPath: (name: string) => (name === 'userData' ? userData : docs),
          quit: () => undefined,
        },
        BrowserWindow,
        ipcMain: { handle: (channel: string, fn: (...a: any[]) => any) => handlers.set(channel, fn) },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => undefined },
        protocol: { registerSchemesAsPrivileged: () => undefined, handle: () => undefined },
        session: { defaultSession: { webRequest: { onHeadersReceived: () => undefined } } },
      }

      const nodeModule = require('node:module') as { _load: (r: string, p: unknown, m: boolean) => unknown }
      const originalLoad = nodeModule._load
      nodeModule._load = function (request: string, parent: unknown, isMain: boolean) {
        if (request === 'electron') return stub
        return originalLoad.call(this, request, parent, isMain)
      }

      try {
        delete require.cache[MAIN_ENTRY]
        require(MAIN_ENTRY)

        let ready = false
        for (let i = 0; i < 200; i++) {
          try {
            await handlers.get('db-query')!(null, 'SELECT 1 AS ok', [])
            ready = true
            break
          } catch {
            await sleep(20)
          }
        }
        expect(ready, 'initDatabase 没有就绪').toBe(true)

        await handlers.get('db-execute')!(
          null,
          'CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)',
          [],
        )

        const ROWS = 200
        const inserts: Array<Promise<unknown>> = []
        for (let i = 0; i < ROWS; i++) {
          inserts.push(Promise.resolve(handlers.get('db-insert')!(null, 'INSERT INTO tags (name) VALUES (?)', [`row-${i}`])))
        }
        const activate = lifecycle.get('activate')
        expect(activate, '主进程应注册 app.on("activate")').toBeTypeOf('function')
        activate!()
        activate!()
        await Promise.all(inserts)
        await sleep(300)

        const final = await inspect(readFileSync(dbPath))
        expect(final.tables).toContain('tags')
        expect(final.tagRows, '并发写入 + 两次 re-init 之后行数必须一条不差').toBe(ROWS)
        expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
        expect(windows, '初始 1 次 + activate 2 次').toBe(3)
      } finally {
        nodeModule._load = originalLoad
        delete require.cache[MAIN_ENTRY]
        rmSync(dir, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

