// WF1 / UI-12 — 科目树必须能显示「账户/三级编码」节点（snake_case vs camelCase）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import initSqlJs from 'sql.js'
import { SCHEMA_SQL } from '@/database/schema'
import { seedDatabase } from '@/database/seed'
import type { IDatabase } from '@/database'

class MemoryDB implements IDatabase {
  db: any = null
  async init() {
    if (this.db) return
    const SQL = await initSqlJs()
    this.db = new SQL.Database()
    this.db.run('PRAGMA foreign_keys = ON')
    await this.execute(SCHEMA_SQL)
    await seedDatabase(this)
  }
  async close() { this.db?.close(); this.db = null }
  async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
  async query<T>(sql: string, params?: any[]): Promise<T[]> {
    const stmt = this.db.prepare(sql)
    if (params) stmt.bind(params)
    const rows: T[] = []
    while (stmt.step()) {
      const raw = stmt.getAsObject() as Record<string, unknown>
      const mapped: Record<string, unknown> = {}
      for (const k of Object.keys(raw)) {
        mapped[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = raw[k]
      }
      rows.push(mapped as T)
    }
    stmt.free()
    return rows
  }
  async queryOne<T>(sql: string, params?: any[]): Promise<T | null> {
    const r = await this.query<T>(sql, params)
    return r.length ? r[0] : null
  }
  async insert(sql: string, params?: any[]): Promise<number> {
    this.db.run(sql, params)
    return (this.db.exec('SELECT last_insert_rowid() as id')[0]?.values[0]?.[0] as number) ?? 0
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.run('BEGIN')
    try { const r = await fn(); this.db.run('COMMIT'); return r }
    catch (e) { this.db.run('ROLLBACK'); throw e }
  }
}

let sharedDB: MemoryDB | null = null
// 与四个真实数据库实现一致：行被映射成 camelCase
vi.mock('@/database/factory', () => ({
  getDatabase: async () => {
    if (!sharedDB) {
      sharedDB = new MemoryDB()
      await sharedDB.init()
    }
    return sharedDB
  },
  closeDatabase: async () => {
    if (sharedDB) { await sharedDB.close(); sharedDB = null }
  },
}))

import { useSubjectStore } from '@/stores/subjects'

describe('WF1 UI-12 科目树账户节点', () => {
  let accountId = 0
  let parentSubjectId = 0
  const ACCOUNT_CODE = '1020099'

  beforeEach(async () => {
    setActivePinia(createPinia())
    const db = await (await import('@/database/factory')).getDatabase()
    if (!accountId) {
      const parent = await db.queryOne<{ id: number }>(
        "SELECT id FROM accounting_subjects WHERE code = '10200'",
      )
      expect(parent).not.toBeNull()
      parentSubjectId = parent!.id
      accountId = await db.insert(
        `INSERT INTO accounts (name, subject_code, account_type, subject_id, is_active)
         VALUES (?, ?, ?, ?, 1)`,
        ['工资卡', ACCOUNT_CODE, 'bank', parentSubjectId],
      )
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('loadWithAccounts maps rows to camelCase fields', async () => {
    const store = useSubjectStore()
    await store.loadWithAccounts()

    expect(store.accounts.length).toBeGreaterThan(0)
    const acc = store.accounts.find((a) => a.id === accountId)
    expect(acc).toBeDefined()
    expect(acc!.name).toBe('工资卡')
    expect(acc!.subjectCode).toBe(ACCOUNT_CODE)
    expect(acc!.subjectId).toBe(parentSubjectId)
    // 回归锁：snake_case 读取会得到 undefined
    for (const a of store.accounts) {
      expect(typeof a.subjectCode).toBe('string')
      expect(typeof a.subjectId).toBe('number')
    }
  })

  it('tree shows the account node under its parent subject', async () => {
    const store = useSubjectStore()
    await store.loadWithAccounts()

    const parent = store.tree.find((n) => n.id === parentSubjectId)
    expect(parent).toBeDefined()

    const node = parent!.children.find((c) => c.code === ACCOUNT_CODE)
    expect(node).toBeDefined()
    expect(node!.name).toBe('工资卡')
    expect(node!.level).toBe(3)
    expect(node!.id).toBe(-accountId) // 负数 ID 用于和真科目区分
    expect(node!.parentId).toBe(parentSubjectId)
    expect(node!.subjectType).toBe(parent!.subjectType)
  })

  it('load() (without accounts) still produces a usable tree', async () => {
    const store = useSubjectStore()
    await store.load()
    expect(store.tree.length).toBeGreaterThan(0)
    expect(store.accounts.length).toBe(0)
  })
})
