/**
 * WP-A — DB-04（factory 并发竞态）与 DB-06（四端语义对齐）
 *
 * DB-04 想钉死的行为：
 *   - 并发 getDatabase() 共享**同一次** init + migration（旧实现会返回半初始化实例）
 *   - 所有调用者拿到同一个实例
 *   - init/迁移失败时缓存被清掉，下一次调用可以重试（不会永远拿到 rejected Promise）
 *   - closeDatabase() 之后重新建实例
 *
 * DB-06 想钉死的行为（App 端 plus.sqlite / Electron 端 preload 桥）：
 *   - init 时每个连接都 `PRAGMA foreign_keys=ON`
 *   - 查询结果 snake_case → camelCase（对已 camelCase 的行幂等）
 *   - 嵌套 transaction 只 BEGIN 一次，异常由最外层统一 ROLLBACK
 *   - 每条语句一条原生调用（无缓冲，落盘时机与真 SQLite 一致）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// ============================================================
// 可观测的 plus.sqlite / electronDB 假实现
// ============================================================
interface Call { kind: 'execute' | 'select' | 'insert' | 'open' | 'close'; sql?: string; params?: any[] }

function createRecordingPlusSqlite() {
  const calls: Call[] = []
  let lastId = 0
  const rows: Record<string, any[]> = {}

  return {
    calls,
    /** 预置 selectSql 的返回（sql 片段 → 行数组） */
    setRows(fragment: string, data: any[]) { rows[fragment] = data },
    api: {
      isOpenDatabase: () => true,
      openDatabase: () => { calls.push({ kind: 'open' }) },
      closeDatabase: () => { calls.push({ kind: 'close' }) },
      executeSql: async (p: { name: string; sql: string; values?: any[] }) => {
        calls.push({ kind: 'execute', sql: p.sql, params: p.values })
        if (p.sql.trim().toUpperCase().startsWith('INSERT')) lastId++
        return { type: 'success' as const }
      },
      selectSql: async (p: { name: string; sql: string; values?: any[] }) => {
        calls.push({ kind: 'select', sql: p.sql, params: p.values })
        if (p.sql.toUpperCase().includes('LAST_INSERT_ROWID')) {
          return { type: 'success' as const, data: [{ id: lastId }] }
        }
        for (const [frag, data] of Object.entries(rows)) {
          if (p.sql.includes(frag)) return { type: 'success' as const, data }
        }
        return { type: 'success' as const, data: [] }
      },
    },
  }
}

function createRecordingElectronDB(opts: { failFirstPragma?: boolean } = {}) {
  const calls: Call[] = []
  let lastId = 0
  let failing = opts.failFirstPragma ?? false
  let alreadyCamel = false

  return {
    calls,
    setAlreadyCamel(v: boolean) { alreadyCamel = v },
    setQueryRows(_rows: any[]) { /* 通过 rows 字段直接控制 */ },
    api: {
      execute: async (sql: string, params?: any[]) => {
        calls.push({ kind: 'execute', sql, params })
        if (failing && sql.trim().toUpperCase().startsWith('PRAGMA')) {
          failing = false
          throw new Error('boom: PRAGMA failed')
        }
      },
      query: async (sql: string, params?: any[]) => {
        calls.push({ kind: 'select', sql, params })
        return alreadyCamel
          ? [{ id: 7, subjectType: 'asset', isSystem: 1 }]
          : [{ id: 7, subject_type: 'asset', is_system: 1 }]
      },
      queryOne: async (sql: string, params?: any[]) => {
        calls.push({ kind: 'select', sql, params })
        return null
      },
      insert: async (sql: string, params?: any[]) => {
        calls.push({ kind: 'insert', sql, params })
        return ++lastId + 100
      },
    },
  }
}

// ============================================================
// DB-04：factory
// ============================================================
describe('WP-A DB-04 factory 并发与失败缓存', () => {
  beforeEach(() => {
    vi.resetModules()
    if (!(globalThis as any).window) {
      ;(globalThis as any).window = { addEventListener: () => {}, removeEventListener: () => {} }
    }
  })

  afterEach(() => {
    delete (globalThis as any).window.electronDB
    delete (globalThis as any).plus
  })

  it('并发 getDatabase() 只初始化一次，且返回同一实例', async () => {
    const mock = createRecordingElectronDB()
    ;(globalThis as any).window.electronDB = mock.api

    const { getDatabase, closeDatabase } = await import('@/database/factory')
    const [a, b, c] = await Promise.all([getDatabase(), getDatabase(), getDatabase()])

    expect(a).toBe(b)
    expect(b).toBe(c)
    expect(a.constructor.name).toBe('ElectronDatabase')

    // init 里的 PRAGMA 只发了一次 —— 说明 init + 迁移只跑了一遍
    const pragmas = mock.calls.filter(c => c.kind === 'execute' && /PRAGMA foreign_keys/i.test(c.sql!))
    expect(pragmas).toHaveLength(1)

    await closeDatabase()
  })

  it('init 失败会清缓存：第二次调用可以重试成功（不会拿到永久 rejected 的 Promise）', async () => {
    const mock = createRecordingElectronDB({ failFirstPragma: true })
    ;(globalThis as any).window.electronDB = mock.api

    const { getDatabase, closeDatabase } = await import('@/database/factory')

    await expect(getDatabase()).rejects.toThrow('boom')

    const db = await getDatabase()
    expect(db.constructor.name).toBe('ElectronDatabase')
    // 重试成功后才真正跑完 init（PRAGMA 第二次成功）
    const pragmas = mock.calls.filter(c => c.kind === 'execute' && /PRAGMA foreign_keys/i.test(c.sql!))
    expect(pragmas).toHaveLength(2)

    await closeDatabase()
  })

  it('closeDatabase 之后 getDatabase 建新实例；重复 close 不报错', async () => {
    const mock = createRecordingElectronDB()
    ;(globalThis as any).window.electronDB = mock.api

    const { getDatabase, closeDatabase } = await import('@/database/factory')
    const first = await getDatabase()
    await closeDatabase()
    await closeDatabase() // 幂等

    const second = await getDatabase()
    expect(second).not.toBe(first)
    await closeDatabase()
  })
})

// ============================================================
// DB-06：App 端（plus.sqlite）
// ============================================================
describe('WP-A DB-06 AppDatabase 语义', () => {
  let mock: ReturnType<typeof createRecordingPlusSqlite>

  beforeEach(() => {
    mock = createRecordingPlusSqlite()
    ;(globalThis as any).plus = { sqlite: mock.api }
  })

  afterEach(() => { delete (globalThis as any).plus })

  it('init 时打开库并设置 PRAGMA foreign_keys=ON', async () => {
    mock.api.isOpenDatabase = () => false // 首次启动：连接还没打开
    const { AppDatabase } = await import('@/database/sqlite-app')
    const db = new AppDatabase('wp_a_test')
    await db.init()

    expect(mock.calls.filter(c => c.kind === 'open')).toHaveLength(1)
    const pragmas = mock.calls.filter(c => c.kind === 'execute' && /PRAGMA foreign_keys=ON/i.test(c.sql!))
    expect(pragmas).toHaveLength(1)
    await db.close()
  })

  it('连接已打开时不重复 openDatabase', async () => {
    const { AppDatabase } = await import('@/database/sqlite-app')
    const db = new AppDatabase('wp_a_test')
    await db.init()
    expect(mock.calls.some(c => c.kind === 'open')).toBe(false)
    await db.close()
  })

  it('查询结果统一 camelCase', async () => {
    mock.setRows('FROM accounts', [{ subject_type: 'asset', is_system: 1, card_last_four: '1234' }])
    const { AppDatabase } = await import('@/database/sqlite-app')
    const db = new AppDatabase('wp_a_test')
    await db.init()

    const row = await db.queryOne<Record<string, unknown>>('SELECT * FROM accounts')
    expect(row!.subjectType).toBe('asset')
    expect(row!.isSystem).toBe(1)
    expect(row!.cardLastFour).toBe('1234')
    expect((row as any).subject_type).toBeUndefined()
    await db.close()
  })

  it('嵌套 transaction 只 BEGIN/COMMIT 一次；内层异常由最外层统一 ROLLBACK', async () => {
    const { AppDatabase } = await import('@/database/sqlite-app')
    const db = new AppDatabase('wp_a_test')
    await db.init()

    const txnSql = () => mock.calls
      .filter(c => c.kind === 'execute')
      .map(c => (c.sql || '').trim().toUpperCase())
      .filter(s => s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK')

    await db.transaction(async () => {
      await db.execute("INSERT INTO app_settings (key, value) VALUES ('a', '1')")
      await db.transaction(async () => {
        await db.execute("INSERT INTO app_settings (key, value) VALUES ('b', '2')")
      })
    })
    expect(txnSql()).toEqual(['BEGIN', 'COMMIT'])

    mock.calls.length = 0
    await expect(db.transaction(async () => {
      await db.execute("INSERT INTO app_settings (key, value) VALUES ('c', '3')")
      await db.transaction(async () => {
        throw new Error('内层炸了')
      })
    })).rejects.toThrow('内层炸了')
    expect(txnSql()).toEqual(['BEGIN', 'ROLLBACK'])
    expect(db.inTransaction).toBe(false)

    await db.close()
  })

  it('execute 逐条下发（不缓冲），落盘时机与真 SQLite 一致', async () => {
    const { AppDatabase } = await import('@/database/sqlite-app')
    const db = new AppDatabase('wp_a_test')
    await db.init()
    mock.calls.length = 0

    await db.execute('UPDATE t SET a = 1')
    await db.execute('UPDATE t SET a = 2')

    const execs = mock.calls.filter(c => c.kind === 'execute')
    expect(execs.map(c => c.sql)).toEqual(['UPDATE t SET a = 1', 'UPDATE t SET a = 2'])
    await db.close()
  })
})

// ============================================================
// DB-06：Electron 端（preload 桥）
// ============================================================
describe('WP-A DB-06 ElectronDatabase 语义', () => {
  let mock: ReturnType<typeof createRecordingElectronDB>

  beforeEach(() => {
    mock = createRecordingElectronDB()
    ;(globalThis as any).window.electronDB = mock.api
  })

  afterEach(() => { delete (globalThis as any).window.electronDB })

  it('init 设置 PRAGMA foreign_keys=ON', async () => {
    const { ElectronDatabase } = await import('@/database/sqlite-electron')
    const db = new ElectronDatabase()
    await db.init()
    expect(mock.calls.filter(c => c.kind === 'execute' && /PRAGMA foreign_keys=ON/i.test(c.sql!)))
      .toHaveLength(1)
  })

  it('查询结果 camelCase，且对主进程已 camelCase 的行幂等', async () => {
    const { ElectronDatabase } = await import('@/database/sqlite-electron')
    const db = new ElectronDatabase()

    const snake = await db.query<Record<string, unknown>>('SELECT * FROM accounting_subjects')
    expect(snake[0].subjectType).toBe('asset')
    expect(snake[0].isSystem).toBe(1)

    mock.setAlreadyCamel(true)
    const camel = await db.query<Record<string, unknown>>('SELECT * FROM accounting_subjects')
    expect(camel[0]).toEqual({ id: 7, subjectType: 'asset', isSystem: 1 })
  })

  it('insert 直接采用主进程返回的 lastInsertRowid（不在渲染端重复查）', async () => {
    const { ElectronDatabase } = await import('@/database/sqlite-electron')
    const db = new ElectronDatabase()
    const id = await db.insert("INSERT INTO tags (name) VALUES ('x')")
    expect(id).toBe(101)
    expect(mock.calls.filter(c => c.kind === 'insert')).toHaveLength(1)
    expect(mock.calls.some(c => c.kind === 'select')).toBe(false)
  })

  it('嵌套 transaction 只 BEGIN/COMMIT 一次；异常统一 ROLLBACK', async () => {
    const { ElectronDatabase } = await import('@/database/sqlite-electron')
    const db = new ElectronDatabase()

    const txnSql = () => mock.calls
      .filter(c => c.kind === 'execute')
      .map(c => (c.sql || '').trim().toUpperCase())
      .filter(s => s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK')

    await db.transaction(async () => {
      await db.execute('UPDATE t SET a = 1')
      await db.transaction(async () => { await db.execute('UPDATE t SET a = 2') })
    })
    expect(txnSql()).toEqual(['BEGIN', 'COMMIT'])

    mock.calls.length = 0
    await expect(db.transaction(async () => {
      await db.transaction(async () => { throw new Error('rollback') })
    })).rejects.toThrow('rollback')
    expect(txnSql()).toEqual(['BEGIN', 'ROLLBACK'])
  })
})
