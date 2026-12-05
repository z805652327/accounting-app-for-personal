/**
 * WA4 —— v6 分录级审计（edit_history 加 before_json / after_json + append-only）
 *
 * 用户抱怨："出事了根本看不出分录被改成什么样，连删了都不留痕。"
 * 这一组测试把「新建 / 编辑 / 软删 / 恢复 / 彻底删除」五条路径的留痕、只追加约束、
 * 以及体积上限全部锁死；迁移幂等用真实 v5 快照验证。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import initSqlJs from 'sql.js'
import { TestDatabase } from './setup'
import { JournalEntryBuilder } from '@/services/journal-entry-builder'
import { TransactionRepository } from '@/repositories/transaction-repo'
import { SubjectResolver } from '@/services/subject-resolver'
import { AccountRepository } from '@/repositories/account-repo'
import { SCHEMA_V5_SNAPSHOT_SQL } from '@/database/schema'
import { seedDatabase } from '@/database/seed'
import { runMigrations, detectVersion, DB_VERSION } from '@/database/migrations'
import type { IDatabase } from '@/database'

const requireCjs = createRequire(resolve(process.cwd(), 'package.json'))
const guardMod = requireCjs(resolve(process.cwd(), 'build/sql-guard.cjs'))

const round2 = (n: number) => Math.round((n || 0) * 100) / 100

/** 把摘要串解析成 {code, dir, amount} 列表，便于与 journal_entries 比对 */
function parseSnapshot(s: string): Array<{ code: string; dir: 'debit' | 'credit'; amount: string }> {
  return s.split('|').map(part => {
    const [code, d, amount] = part.split(':')
    return { code, dir: d === 'D' ? 'debit' as const : 'credit' as const, amount }
  })
}

describe('WA4 分录级审计', () => {
  let db: TestDatabase
  let builder: JournalEntryBuilder
  let repo: TransactionRepository
  let resolveS: SubjectResolver
  let bankId: number
  let expenseId: number
  let foodId: number
  let transportId: number

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    builder = new JournalEntryBuilder(db)
    repo = new TransactionRepository(db)
    resolveS = new SubjectResolver(db)
    await resolveS.preload()
    const accRepo = new AccountRepository(db)
    bankId = await accRepo.create({
      name: '招行活期', subjectCode: '10201901', accountType: 'checking',
      subjectId: await resolveS.id('10201'),
    })
    expenseId = await resolveS.id('50201')
    foodId = await resolveS.id('50201')
    transportId = await resolveS.id('50202')
  })

  afterEach(async () => { await db.close() })

  async function historyOf(txId: number): Promise<any[]> {
    return db.query<any>(
      'SELECT id, transaction_id as transactionId, change_reason as reason, changes, ' +
      'before_json as beforeJson, after_json as afterJson FROM edit_history ' +
      'WHERE transaction_id = ? ORDER BY id', [txId]
    )
  }

  // ① 新建：一条 create，摘要与分录逐字段对应
  it('① 新建 3 腿分拆交易 → 一条 create，摘要与 journal_entries 逐字段对应', async () => {
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-03-01', amount: 128.5, subjectId: expenseId,
      accountId: bankId,
      splits: [
        { subjectId: foodId, amount: 88.5 },
        { subjectId: transportId, amount: 40 },
      ],
    })

    const rows = await historyOf(transactionId)
    expect(rows).toHaveLength(1)
    expect(rows[0].reason).toBe('create')
    expect(rows[0].beforeJson).toBeNull()
    // 期望形态：按 code 升序 → 50201:D:88.50 | 50202:D:40.00 | 10201:C:128.50（10201 最小）
    // eslint-disable-next-line no-console
    console.log('[WA4-①] create 摘要 =', rows[0].afterJson)
    expect(rows[0].afterJson).toBe('10201:C:128.50|50201:D:88.50|50202:D:40.00')

    // 与库里的分录逐字段对照
    const entries = await db.query<any>(
      `SELECT s.code AS code, je.direction AS direction, je.amount AS amount
         FROM journal_entries je JOIN accounting_subjects s ON s.id = je.subject_id
        WHERE je.transaction_id = ? ORDER BY s.code, je.direction, je.amount`, [transactionId]
    )
    const fromDb = entries.map((e: any) => ({
      code: String(e.code),
      dir: e.direction as 'debit' | 'credit',
      amount: Number(e.amount).toFixed(2),
    }))
    expect(parseSnapshot(rows[0].afterJson)).toEqual(fromDb)
    expect(entries.length).toBe(3)
  })

  // ② 编辑：before 含旧金额、after 含新金额，字段 diff 仍在
  it('② 编辑 88.5 → 100：一条 user_edit，before/after 各含 88.50 / 100.00，字段 diff 保留', async () => {
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-03-02', amount: 88.5, subjectId: foodId, accountId: bankId,
    })
    await builder.update(transactionId, {
      txType: 'expense', txDate: '2026-03-02', amount: 100, subjectId: foodId, accountId: bankId,
    }, 'user_edit')

    const rows = await historyOf(transactionId)
    const edits = rows.filter(r => r.reason === 'user_edit')
    expect(edits).toHaveLength(1)
    const e = edits[0]
    // eslint-disable-next-line no-console
    console.log('[WA4-②] user_edit before =', e.beforeJson, '｜after =', e.afterJson)
    expect(e.beforeJson).toContain('88.50')
    expect(e.afterJson).toContain('100.00')
    expect(e.beforeJson).not.toContain('100.00')

    // 老的字段级 diff 不能破坏（现有 UI/消费者依赖）
    const changes = JSON.parse(e.changes)
    expect(changes.amount).toEqual({ old: 88.5, new: 100 })
  })

  // ③ 软删 / 恢复
  it('③ 软删 → delete（before 有 / after null）；恢复 → restore（before null / after 有）', async () => {
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-03-03', amount: 66, subjectId: foodId, accountId: bankId,
    })

    await repo.softDelete(transactionId)
    let rows = await historyOf(transactionId)
    const del = rows.filter(r => r.reason === 'delete')
    expect(del).toHaveLength(1)
    expect(del[0].beforeJson).toContain('66.00')
    expect(del[0].afterJson).toBeNull()

    await repo.restore(transactionId)
    rows = await historyOf(transactionId)
    const res = rows.filter(r => r.reason === 'restore')
    expect(res).toHaveLength(1)
    expect(res[0].beforeJson).toBeNull()
    expect(res[0].afterJson).toContain('66.00')
    // eslint-disable-next-line no-console
    console.log(`[WA4-③] delete.before=${del[0].beforeJson} ｜ restore.after=${res[0].afterJson}`)
  })

  // ④ 彻底删除：审计行留存（transaction_id 置空）、墓碑含删除前分录、分录清干净
  it('④ 彻底删除 → 审计行存活（transaction_id=NULL）且墓碑含删除前分录，分录已清空', async () => {
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-03-04', amount: 45.5, subjectId: foodId, accountId: bankId,
    })
    await repo.softDelete(transactionId)
    await repo.permanentDelete(transactionId)

    // 交易与分录都没了
    expect(await db.queryOne('SELECT id FROM transactions WHERE id = ?', [transactionId])).toBeNull()
    const entries = await db.query('SELECT id FROM journal_entries WHERE transaction_id = ?', [transactionId])
    expect(entries).toHaveLength(0)

    // 审计行还在，但已与交易解绑（ON DELETE SET NULL）
    const orphan = await db.query<any>(
      "SELECT transaction_id as transactionId, change_reason as reason, before_json as beforeJson " +
      'FROM edit_history WHERE change_reason = ? ORDER BY id DESC LIMIT 1', ['permanent_delete']
    )
    expect(orphan).toHaveLength(1)
    expect(orphan[0].transactionId).toBeNull()
    expect(orphan[0].beforeJson).toContain('45.50')
    // eslint-disable-next-line no-console
    console.log('[WA4-④] 墓碑(已解绑) before =', orphan[0].beforeJson)

    // 该交易此前的 create / delete 行也保留（同样被置空）
    const allOrphans = await db.query<any>(
      'SELECT change_reason as reason, before_json as beforeJson, after_json as afterJson ' +
      'FROM edit_history WHERE transaction_id IS NULL ORDER BY id'
    )
    // eslint-disable-next-line no-console
    console.log('[WA4-④] 解绑后的审计行 =', JSON.stringify(allOrphans.map((r: any) => r.reason)))
    expect(allOrphans.map((r: any) => r.reason)).toEqual(
      expect.arrayContaining(['create', 'delete', 'permanent_delete'])
    )

    // 外键一致性没被破坏
    const fk = await db.query('PRAGMA foreign_key_check')
    expect(fk).toEqual([])
  })

  // ⑤ append-only：仓储层 + guard 两条路径
  it('⑤ append-only：仓储层不提供改/删入口；guard 拦住 UPDATE/DELETE 且库无变化', async () => {
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-03-05', amount: 12, subjectId: foodId, accountId: bankId,
    })
    const before = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM edit_history')
    const sample = await db.query<any>('SELECT change_reason as r FROM edit_history LIMIT 1')

    // 仓储层：没有任何 edit_history 的 update/delete 方法
    for (const name of ['updateEditHistory', 'deleteEditHistory', 'clearEditHistory', 'pruneEditHistory']) {
      expect((repo as any)[name], `不应存在 ${name}`).toBeUndefined()
    }

    // guard：enforce=false（改前）能打穿 → enforce=true（改后）拦下
    const loose = guardMod.createGuard({ enforce: false })
    expect(() => loose.check('DELETE FROM edit_history WHERE transaction_id = 1', [], 'execute')).not.toThrow()

    const guard = guardMod.createGuard({ ddlWindowMs: 0 })
    const attempts = [
      'DELETE FROM edit_history WHERE transaction_id = 1',
      "UPDATE edit_history SET change_reason = 'tampered' WHERE id = 1",
      "REPLACE INTO edit_history (id, transaction_id, change_reason, changes) VALUES (1, 1, 'x', '{}')",
    ]
    for (const sql of attempts) {
      let code = ''
      try {
        guard.check(sql, [], 'execute')
        // 万一放行就真的执行，让"库无变化"这条断言暴露问题
        await db.execute(sql)
      } catch (e: any) {
        code = String(e.code ?? '')
      }
      expect(code, `应被 AUDIT_APPENDONLY 拦下：${sql}`).toBe('AUDIT_APPEND_ONLY')
    }

    // INSERT 仍放行（留痕是唯一正确姿势）
    expect(() => guard.check(
      "INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (1, 'note', '{}')",
      [], 'insert'
    )).not.toThrow()

    const after = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM edit_history')
    expect(after!.c).toBe(before!.c)
    expect(await db.query('SELECT change_reason as r FROM edit_history LIMIT 1')).toEqual(sample)
    expect(transactionId).toBeGreaterThan(0)
  })

  // ⑥ 体积：1 万笔交易（每笔 2 腿）+ 1 万条 update 历史 → 文本总量 < 3MB
  it('⑥ 体积：1 万笔 × 2 腿 + 1 万条 update 历史，edit_history 文本总量 < 3MB', async () => {
    const before0 = await db.queryOne<{ c: number }>('SELECT COUNT(*) as c FROM edit_history')
    const baseId = Number(before0!.c)

    await db.transaction(async () => {
      for (let i = 0; i < 10000; i++) {
        const txId = baseId + i + 1
        await db.execute(
          `INSERT INTO transactions (id, tx_type, tx_date, amount, subject_id, account_id, note)
           VALUES (?, 'expense', '2026-04-01', 100, ?, ?, '体积测试')`,
          [txId, foodId, bankId]
        )
        // 每笔 2 腿：借费用 / 贷银行
        await db.insert(
          `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
           VALUES (?, NULL, ?, 'debit', 100, '2026-04-01')`, [txId, foodId]
        )
        await db.insert(
          `INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
           VALUES (?, ?, ?, 'credit', 100, '2026-04-01')`, [txId, bankId, await resolveS.id('10201')]
        )
        // 每笔一条 update 历史（带 before/after 摘要，模拟真实编辑）
        await repo.recordEditHistory(txId, 'user_edit', { amount: { old: 88.5, new: 100 } }, {
          before: '10201:C:88.50|50201:D:88.50',
          after: '10201:C:100.00|50201:D:100.00',
        })
      }
    })

    const agg = await db.queryOne<{ n: number; total: number }>(
      `SELECT COUNT(*) AS n,
              SUM(LENGTH(COALESCE(changes, '')) + LENGTH(COALESCE(before_json, ''))
                  + LENGTH(COALESCE(after_json, ''))) AS total
         FROM edit_history`
    )
    const totalBytes = Number(agg!.total ?? 0)
    const perRow = totalBytes / Number(agg!.n ?? 1)
    // eslint-disable-next-line no-console
    console.log(`[WA4-⑥] edit_history 行数=${agg!.n} 文本总量=${totalBytes} 字节（${(totalBytes / 1024 / 1024).toFixed(2)} MB）`
      + `，平均每行 ${perRow.toFixed(0)} 字节`)
    expect(Number(agg!.n)).toBeGreaterThanOrEqual(10000)
    expect(totalBytes).toBeLessThan(3 * 1024 * 1024)
  }, 120000)

  // ⑧ 摘要串的两条硬性质：稳定（同形分录 → 同字符串）+ 超长截断带计数
  it('⑧ 摘要串稳定可复现；超长（>2000 字符）时截断并以 …(+N 条) 结尾', async () => {
    // 稳定：两笔一模一样的支出 → 同一个 after_json
    const a = await builder.process({
      txType: 'expense', txDate: '2026-06-01', amount: 30, subjectId: foodId, accountId: bankId,
    })
    const b = await builder.process({
      txType: 'expense', txDate: '2026-06-01', amount: 30, subjectId: foodId, accountId: bankId,
    })
    const ha = (await historyOf(a.transactionId)).find(r => r.reason === 'create')!.afterJson
    const hb = (await historyOf(b.transactionId)).find(r => r.reason === 'create')!.afterJson
    expect(ha).toBe(hb)
    expect(ha).toBe('10201:C:30.00|50201:D:30.00')

    // 超长：300 条分拆（+1 条贷方腿）= 301 腿，摘要必然 > 2000 字符
    const splits = Array.from({ length: 300 }, (_, i) => ({
      subjectId: foodId, amount: round2(1), note: `s${i}`,
    }))
    const { transactionId } = await builder.process({
      txType: 'expense', txDate: '2026-06-02', amount: 300, subjectId: foodId,
      accountId: bankId, splits,
    })
    const snap = (await historyOf(transactionId)).find(r => r.reason === 'create')!.afterJson as string
    // eslint-disable-next-line no-console
    console.log(`[WA4-⑧] 超长摘要 长度=${snap.length}（上限 2000）尾部=${snap.slice(-16)}`)
    expect(snap.length).toBeLessThan(2100)
    const tail = /…\(\+(\d+) 条\)$/.exec(snap)
    expect(tail, '截断后必须带条数标注').toBeTruthy()
    // 「可见腿数 + 被截掉的条数」= 完整腿数（300 分拆 + 1 贷方 = 301）
    const visible = parseSnapshot(snap.replace(/…\(\+\d+ 条\)$/, ''))
    expect(visible.length + Number(tail![1])).toBe(301)
  })

  // ⑦ v5 → v6 迁移：幂等 + 老行 before/after 为 NULL
  it('⑦ 真 v5 库 → v6：加列 + transaction_id 可空，老行 before/after 为 NULL，跑三次一致', async () => {
    const mem = new (class implements IDatabase {
      db: any = null
      async init() {
        const SQL = await initSqlJs({ locateFile: (f: string) => resolve(process.cwd(), 'node_modules/sql.js/dist', f) })
        this.db = new SQL.Database()
        this.db.run('PRAGMA foreign_keys = ON')
      }
      async close() { this.db?.close(); this.db = null }
      async execute(sql: string, params?: any[]) { this.db.run(sql, params) }
      async query<T>(sql: string, params?: any[]): Promise<T[]> {
        const stmt = this.db.prepare(sql)
        if (params) stmt.bind(params)
        const out: T[] = []
        while (stmt.step()) {
          const row = stmt.getAsObject() as Record<string, unknown>
          const mapped: Record<string, unknown> = {}
          for (const key of Object.keys(row)) {
            mapped[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = row[key]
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
        return (this.db.exec('SELECT last_insert_rowid() as id')[0]?.values[0]?.[0] as number) ?? 0
      }
      async transaction<T>(fn: () => Promise<T>): Promise<T> {
        this.db.run('BEGIN')
        try { const r = await fn(); this.db.run('COMMIT'); return r }
        catch (e) { this.db.run('ROLLBACK'); throw e }
      }
      raw(sql: string, params?: any[]): any[] {
        const stmt = this.db.prepare(sql)
        if (params) stmt.bind(params)
        const out: any[] = []
        while (stmt.step()) out.push(stmt.getAsObject())
        stmt.free()
        return out
      }
      cols(table: string): any[] { return this.raw(`PRAGMA table_info(${table})`) }
    })()

    await mem.init()
    try {
      // 造真 v5 库
      await mem.execute(SCHEMA_V5_SNAPSHOT_SQL)
      await seedDatabase(mem)
      await mem.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('db_version', '5')")
      await mem.execute('PRAGMA user_version = 5')
      const sid = (await mem.queryOne<{ id: number }>(
        "SELECT id FROM accounting_subjects WHERE code = '50201'"))!.id
      const txId = await mem.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
         VALUES ('expense', '2026-05-01', 88, ?, '老交易')`, [sid])
      await mem.insert(
        `INSERT INTO edit_history (transaction_id, change_reason, changes) VALUES (?, 'user_edit', '{"amount":{"old":80,"new":88}}')`,
        [txId])
      const beforeCols = mem.cols('edit_history').map((c: any) => `${c.name}:${c.type}:notnull=${c.notnull}`)
      const beforeRows = mem.raw('SELECT * FROM edit_history ORDER BY id')

      await runMigrations(mem)

      const afterCols = mem.cols('edit_history').map((c: any) => `${c.name}:${c.type}:notnull=${c.notnull}`)
      // eslint-disable-next-line no-console
      console.log('[WA4-⑦] edit_history 列 v5 =', JSON.stringify(beforeCols))
      // eslint-disable-next-line no-console
      console.log('[WA4-⑦] edit_history 列 v6 =', JSON.stringify(afterCols))
      // eslint-disable-next-line no-console
      console.log('[WA4-⑦] 新增列 =', JSON.stringify(afterCols.filter(c => !beforeCols.includes(c))))

      expect(await detectVersion(mem)).toBe(6)
      expect(DB_VERSION).toBe(6)
      const names = mem.cols('edit_history').map((c: any) => String(c.name))
      expect(names).toContain('before_json')
      expect(names).toContain('after_json')
      // transaction_id 变成可空（否则删交易前必须 DELETE 审计行，与 append-only 冲突）
      const txCol = mem.cols('edit_history').find((c: any) => c.name === 'transaction_id')!
      expect(Number(txCol.notnull)).toBe(0)

      // 老行原样保留、新列为 NULL（不造假数据）
      const rows = mem.raw('SELECT * FROM edit_history ORDER BY id')
      expect(rows).toHaveLength(1)
      expect(rows[0].before_json).toBeNull()
      expect(rows[0].after_json).toBeNull()
      expect(rows[0].changes).toBe(beforeRows[0].changes)
      expect(rows[0].transaction_id).toBe(txId)

      // 三次幂等：结构 + 数据逐字相等
      const snapshot = () => ({
        version: detectVersion(mem),
        ddl: mem.raw("SELECT name, sql FROM sqlite_master WHERE name IN ('edit_history','idx_eh_tx') ORDER BY name"),
        rows: mem.raw('SELECT * FROM edit_history ORDER BY id'),
      })
      const s1 = await snapshot()
      await runMigrations(mem)
      await runMigrations(mem)
      const s3 = await snapshot()
      expect(await s3.version).toBe(6)
      expect(s3.ddl).toEqual(s1.ddl)
      expect(s3.rows).toEqual(s1.rows)
      // 索引没丢
      expect(mem.raw("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_eh_tx'")).toHaveLength(1)
      // 外键整库自检
      expect(mem.raw('PRAGMA foreign_key_check')).toEqual([])
    } finally {
      await mem.close()
    }
  })
})
