'use strict'

/**
 * FinBook Electron 主进程 —— SQL 能力收窄守卫（REVIEW-E 的 P1「裸 SQL 桥」）。
 *
 * 背景：preload 通过 contextBridge 把 `execute/query/insert` 暴露给渲染进程，主进程
 * 原来直接 `db.run(sql, params)`。`nodeIntegration:false` + `contextIsolation:true` 挡住了
 * RCE，但没挡住「整库 root」：上锁状态下能 SELECT 全部备注、能 DROP TABLE、能多语句
 * `PRAGMA foreign_keys=OFF; BEGIN; DELETE …; COMMIT;`、能删掉 app_settings 里的 PIN 两行。
 *
 * 本模块是纯函数 / 纯状态机，不 require electron，所以可以直接被 vitest 单测（真攻击用例见
 * src/__tests__/WG-electron-guard.test.ts）。策略：
 *
 *  1. 只允许**单条**语句（分号后还有语句 → 拒）。语句切分在渲染端 sqlite-electron.ts 里做，
 *     主进程这里只负责拒绝——两边同一套 splitStatements，语义一致。
 *  2. DDL 只允许「本次 schema 真正用到的形状 + 表名白名单」：
 *     CREATE TABLE <已知表|已知表_orphans|已知表__v2_new>、CREATE [UNIQUE] INDEX ON <已知表>、
 *     ALTER TABLE <已知表> ADD COLUMN、ALTER TABLE <已知表>__v2_new RENAME TO <已知表>、
 *     DROP TABLE <仅重建白名单里的表 或 派生表>。
 *     → `DROP TABLE tags` / `DROP TABLE transactions` / `CREATE TABLE evil` / `ALTER TABLE … DROP COLUMN`
 *       全部拒绝；迁移（recurring_rules / amortization_schedules 重建）照常通过。
 *     再叠一层时间窗（DDL_WINDOW_MS，默认 60s）：窗口关闭后任何 DDL 一律拒绝。
 *  3. PRAGMA 只允许 `foreign_keys[=ON]` / `table_info(<已知表>)` / `user_version[=<整数>]`。
 *     → `PRAGMA foreign_keys=OFF`、`PRAGMA writable_schema=ON` 拒绝。
 *  4. PIN 键保护：写 app_settings 且 key 命中 /^app_pin/i 时——
 *       · 处于 locked → 拒（`PIN_LOCKED`）；
 *       · 写的是明文遗留键 `app_pin` → 拒（REVIEW-E 3c 的「自己设一个 PIN 并覆盖真哈希」后门）；
 *     另：对 app_settings 的 UPDATE/DELETE 缺 WHERE（整表清空）一律拒。
 *  5. 只读模式：`locked === true` 时只放行 SELECT/P RAGMA 读，且 SELECT 只允许读 app_settings
 *     （应用锁校验需要），其余业务表（transactions / journal_entries / …）拒绝（`LOCKED_READ`）。
 *     锁状态由主进程的 `db-lock-state` IPC 驱动（默认 unlocked = 不改变现有行为）。
 */

// ---------------------------------------------------------------------------
// 表名清单（与 src/database/schema.ts 的 CREATE TABLE 一一对应）
// ---------------------------------------------------------------------------
const KNOWN_TABLES = [
  'accounting_subjects',
  'accounts',
  'amortization_schedules',
  'app_settings',
  'budget_overall',
  'budget_thresholds',
  'depreciation_configs',
  'edit_history',
  'investment_lots',
  'investment_valuations',
  'journal_entries',
  'pending_items',
  'recurring_rules',
  'saved_reports',
  'split_transactions',
  'tags',
  'transaction_tags',
  'transactions',
  'user_indicators',
]

/** 只有这两张表在 migrations.ts 里走「建新表→DROP 旧表→RENAME」的重建流程 */
const REBUILDABLE_TABLES = ['recurring_rules', 'amortization_schedules']

const KNOWN_TABLE_SET = new Set(KNOWN_TABLES)
const REBUILDABLE_SET = new Set(REBUILDABLE_TABLES)

/** 应用锁仪表能读的表（locked 状态下唯一允许的 SELECT 目标） */
const LOCKED_READABLE_TABLES = new Set(['app_settings'])

const PIN_KEY_RE = /^app_pin/i
/** 明文 PIN 遗留键：只允许删，不允许写（REVIEW-E 3c 后门） */
const PLAINTEXT_PIN_KEY = 'app_pin'

const TX_VERBS = new Set(['BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'END'])
const DDL_VERBS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'ANALYZE'])
const WRITE_VERBS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE'])
const READ_VERBS = new Set(['SELECT', 'VALUES', 'EXPLAIN', 'WITH'])

const DEFAULT_DDL_WINDOW_MS = 60_000

class GuardError extends Error {
  constructor(code, message, detail) {
    // 消息里带 machine code：渲染端只能看到 message（IPC 会丢掉自定义属性），
    // 前缀让 [MULTI_STATEMENT] / [PIN_LOCKED] 这类原因直接显示在控制台和错误提示里。
    super(`[${code}] ${message}`)
    this.name = 'GuardError'
    this.code = code
    if (detail) this.detail = detail
  }
}

/** 去掉标识符上的引号：`"x"` / `` `x` `` / `[x]` */
function normIdent(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const first = s[0]
  const last = s[s.length - 1]
  if ((first === '"' && last === '"') || (first === '`' && last === '`') || (first === '[' && last === ']')) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * 语句切分：只在引号/注释之外的 `;` 上切，返回去空白的语句数组。
 * 与渲染端 sqlite-electron.ts 用的是同一份逻辑（那边按同一规则拆包再逐条发送）。
 */
function splitStatements(sql) {
  const text = String(sql || '')
  const out = []
  let buf = ''
  let i = 0
  let quote = null // ' " ` [
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]

    if (quote) {
      buf += ch
      if (ch === quote) {
        if (next === quote && (quote === "'" || quote === '"')) {
          buf += next
          i += 2
          continue
        }
        quote = null
      }
      i += 1
      continue
    }

    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') { buf += text[i]; i += 1 }
      continue
    }
    if (ch === '/' && next === '*') {
      buf += ch
      buf += next
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { buf += text[i]; i += 1 }
      if (i < text.length) { buf += '*/'; i += 2 }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch === '[' ? ']' : ch
      buf += ch
      i += 1
      continue
    }
    if (ch === ';') {
      out.push(buf)
      buf = ''
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  out.push(buf)
  return out.map((s) => s.trim()).filter((s) => s.length > 0)
}

/** 把 SQL 规整成「去注释、压缩空白」的分析用文本（保留字符串字面量，便于识别表名/键名） */
function normalize(sql) {
  const parts = splitStatements(sql)
  if (parts.length === 0) return ''
  return parts.join(' ; ').replace(/\s+/g, ' ').trim()
}

/** 取出 SQL 里的所有字符串字面量（含未闭合的），用于 PIN 键探测 */
function extractLiterals(sql) {
  const text = String(sql || '')
  const out = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'") {
      let val = ''
      i += 1
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") { val += "'"; i += 2; continue }
        if (text[i] === "'") { i += 1; break }
        val += text[i]
        i += 1
      }
      out.push(val)
      continue
    }
    i += 1
  }
  return out
}

function isKnownTable(name) {
  const n = normIdent(name).toLowerCase()
  if (KNOWN_TABLE_SET.has(n)) return true
  const m = /^(.+?)(_orphans|__v2_new)$/.exec(n)
  return !!(m && KNOWN_TABLE_SET.has(m[1]))
}

function isDroppableTable(name) {
  const n = normIdent(name).toLowerCase()
  if (REBUILDABLE_SET.has(n)) return true
  const m = /^(.+?)(_orphans|__v2_new)$/.exec(n)
  return !!(m && KNOWN_TABLE_SET.has(m[1]))
}

function mainVerb(text) {
  const m = /^\s*([A-Za-z]+)/.exec(text)
  return m ? m[1].toUpperCase() : ''
}

/** DML 的目标表 */
function targetTable(verb, text) {
  if (verb === 'INSERT' || verb === 'REPLACE') {
    const m = /^\s*(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO\s+([\w"'`[\].]+)/i.exec(text)
    return m ? normIdent(m[1]) : ''
  }
  if (verb === 'UPDATE') {
    const m = /^\s*UPDATE(?:\s+OR\s+\w+)?\s+([\w"'`[\].]+)/i.exec(text)
    return m ? normIdent(m[1]) : ''
  }
  if (verb === 'DELETE') {
    const m = /^\s*DELETE\s+FROM\s+([\w"'`[\].]+)/i.exec(text)
    return m ? normIdent(m[1]) : ''
  }
  return ''
}

/** SELECT 读取到的表（FROM / JOIN 后面的标识符） */
function readTables(text) {
  const names = []
  const re = /\b(?:FROM|JOIN)\s+([\w"'`[\].]+)/gi
  let m
  while ((m = re.exec(text)) !== null) names.push(normIdent(m[1]))
  return names
}

function hasWhereClause(text) {
  return /\bWHERE\b/i.test(text)
}

/** PIN 键是否出现在语句里（含绑定参数） */
function touchesPinKey(text, params) {
  for (const lit of extractLiterals(text)) {
    if (PIN_KEY_RE.test(String(lit).trim())) return { hit: true, key: String(lit).trim() }
  }
  if (Array.isArray(params)) {
    for (const p of params) {
      if (typeof p === 'string' && PIN_KEY_RE.test(p.trim())) return { hit: true, key: p.trim() }
    }
  }
  // `key LIKE 'app_pin%'` 已由字面量分支覆盖；这里再兜一层无引号的裸键名
  const bare = /\b(app_pin\w*)\b/i.exec(text)
  if (bare) return { hit: true, key: bare[1] }
  return { hit: false, key: '' }
}

/**
 * 分类 + 判定。返回 { kind, verb, tables } 或在违规时抛 GuardError。
 * kind: read | write | ddl | pragma | tx | empty
 */
function classify(sql) {
  const statements = splitStatements(sql)
  if (statements.length === 0) {
    throw new GuardError('EMPTY_STATEMENT', 'SQL 为空')
  }
  if (statements.length > 1) {
    throw new GuardError(
      'MULTI_STATEMENT',
      `一次只允许一条语句（收到 ${statements.length} 条）。多语句可以把 PRAGMA/事务/删除打包绕过检查。`,
      { statements: statements.length },
    )
  }
  const text = normalize(statements[0])
  const verb = mainVerb(text)
  if (!verb) throw new GuardError('EMPTY_STATEMENT', '无法识别的 SQL')

  let kind = 'other'
  if (READ_VERBS.has(verb)) kind = 'read'
  else if (WRITE_VERBS.has(verb)) kind = 'write'
  else if (verb === 'PRAGMA') kind = 'pragma'
  else if (TX_VERBS.has(verb)) kind = 'tx'
  else if (DDL_VERBS.has(verb)) kind = 'ddl'

  if (kind === 'other') {
    throw new GuardError('UNSUPPORTED_STATEMENT', `不支持的语句类型：${verb || '(未知)'}`)
  }

  return {
    kind,
    verb,
    text,
    statements: statements.length,
    table: targetTable(verb, text),
    tables: kind === 'read' ? readTables(text) : [],
  }
}

/** PRAGMA 白名单 */
function checkPragma(text) {
  if (/^PRAGMA\s+foreign_keys\s*=\s*(ON|1|TRUE)\s*$/i.test(text)) return
  if (/^PRAGMA\s+foreign_keys\s*$/i.test(text)) return
  const tableInfo = /^PRAGMA\s+table_info\s*\(\s*([\w"'`[\]]+)\s*\)\s*$/i.exec(text) ||
    /^PRAGMA\s+table_info\s*=\s*([\w"'`[\]]+)\s*$/i.exec(text)
  if (tableInfo) {
    if (!isKnownTable(tableInfo[1])) {
      throw new GuardError('PRAGMA_FORBIDDEN', `PRAGMA table_info 只允许查已知表：${normIdent(tableInfo[1])}`)
    }
    return
  }
  if (/^PRAGMA\s+user_version\s*$/i.test(text)) return
  if (/^PRAGMA\s+user_version\s*=\s*\d{1,9}\s*$/i.test(text)) return
  throw new GuardError(
    'PRAGMA_FORBIDDEN',
    'PRAGMA 只允许 foreign_keys=ON / table_info(<已知表>) / user_version；' +
      'foreign_keys=OFF、writable_schema 等都会改变库的安全属性，必须拒绝。',
  )
}

/** DDL 形状白名单（即使时间窗还开着，也只放行这些） */
function checkDdlShape(verb, text) {
  if (verb === 'CREATE') {
    const idx = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w"'`[\].]+)\s+ON\s+([\w"'`[\].]+)/i.exec(text)
    if (idx) {
      if (!isKnownTable(idx[2])) {
        throw new GuardError('DDL_FORBIDDEN', `CREATE INDEX 只允许建在已知表上：${normIdent(idx[2])}`)
      }
      return
    }
    const tbl = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w"'`[\].]+)/i.exec(text)
    if (tbl) {
      if (!isKnownTable(tbl[1])) {
        throw new GuardError('DDL_FORBIDDEN', `CREATE TABLE 只允许建已知表或其 _orphans/__v2_new 派生表：${normIdent(tbl[1])}`)
      }
      return
    }
    throw new GuardError('DDL_FORBIDDEN', 'CREATE 只允许 CREATE TABLE（已知表）与 CREATE [UNIQUE] INDEX（已知表）')
  }

  if (verb === 'ALTER') {
    const addCol = /^ALTER\s+TABLE\s+([\w"'`[\].]+)\s+ADD\s+(?:COLUMN\s+)?[\w"'`[\]]+/i.exec(text)
    if (addCol) {
      if (!isKnownTable(addCol[1])) {
        throw new GuardError('DDL_FORBIDDEN', `ALTER TABLE 只允许改已知表：${normIdent(addCol[1])}`)
      }
      if (/\bDROP\s+COLUMN\b/i.test(text)) {
        throw new GuardError('DDL_FORBIDDEN', 'ALTER TABLE … DROP COLUMN 会破坏账本结构，禁止')
      }
      return
    }
    const rename = /^ALTER\s+TABLE\s+([\w"'`[\].]+)\s+RENAME\s+TO\s+([\w"'`[\].]+)/i.exec(text)
    if (rename) {
      const from = normIdent(rename[1]).toLowerCase()
      const to = normIdent(rename[2]).toLowerCase()
      // 只允许迁移的「临时表 → 正式表」那一步
      if (/^(.*)__v2_new$/.test(from) && isKnownTable(to) && !/__v2_new$/.test(to)) return
      throw new GuardError('DDL_FORBIDDEN', `ALTER TABLE … RENAME 只允许 <表>__v2_new → <已知表>（收到 ${from} → ${to}）`)
    }
    throw new GuardError('DDL_FORBIDDEN', 'ALTER TABLE 只允许 ADD COLUMN 与 <表>__v2_new RENAME TO <已知表>')
  }

  if (verb === 'DROP') {
    const tbl = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\w"'`[\].]+)\s*$/i.exec(text)
    if (tbl) {
      if (!isDroppableTable(tbl[1])) {
        throw new GuardError(
          'DDL_FORBIDDEN',
          `DROP TABLE 只允许重建白名单（${REBUILDABLE_TABLES.join(' / ')}）及其 __v2_new/_orphans 派生表；` +
            `${normIdent(tbl[1])} 不在白名单里`,
        )
      }
      return
    }
    throw new GuardError('DDL_FORBIDDEN', '只允许 DROP TABLE <重建白名单表>')
  }

  throw new GuardError('DDL_FORBIDDEN', `不允许的 DDL：${verb}`)
}

function createGuard(options) {
  const opts = options || {}
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const ddlWindowMs = Number.isFinite(opts.ddlWindowMs) ? opts.ddlWindowMs : DEFAULT_DDL_WINDOW_MS
  const enforce = opts.enforce !== false

  const state = {
    /** 应用锁状态：默认 false（不改变现有行为，由 db-lock-state 驱动） */
    locked: false,
    /** DDL 时间窗：进程启动后 ddlWindowMs 内允许（schema/migrations 都要跑） */
    ddlWindowOpenedAt: now(),
    ddlWindowOpen: true,
  }

  /** 关闭 DDL 窗口（渲染端 db-bootstrap-complete 或超时） */
  function closeDdlWindow() {
    state.ddlWindowOpen = false
  }

  function tick() {
    if (state.ddlWindowOpen && now() - state.ddlWindowOpenedAt > ddlWindowMs) {
      state.ddlWindowOpen = false
    }
  }

  function assertDdlAllowed() {
    tick()
    if (!state.ddlWindowOpen) {
      throw new GuardError(
        'DDL_LOCKED',
        '数据库结构初始化窗口已关闭：运行期不允许任何 DDL（CREATE/ALTER/DROP）。',
      )
    }
  }

  function checkAppSettingsWrite(verb, info, params) {
    if (info.table.toLowerCase() !== 'app_settings') return
    // 整表清空式 DML 一律拒绝（clearPin 是 WHERE key IN (?,?,?)，有 WHERE）
    if ((verb === 'DELETE' || verb === 'UPDATE') && !hasWhereClause(info.text)) {
      throw new GuardError(
        'UNSCOPED_APP_SETTINGS',
        `${verb} app_settings 必须带 WHERE；整表清空会顺带删掉应用锁配置。`,
      )
    }
    const pin = touchesPinKey(info.text, params)
    if (!pin.hit) return
    if (state.locked) {
      throw new GuardError(
        'PIN_LOCKED',
        `应用锁处于锁定状态，禁止改动 ${pin.key}（删除/覆盖 PIN 键等于绕过应用锁）。`,
      )
    }
    if (verb !== 'DELETE' && normIdent(pin.key).toLowerCase() === PLAINTEXT_PIN_KEY) {
      throw new GuardError(
        'PIN_PLAINTEXT_FORBIDDEN',
        '禁止写明文 app_pin：这是 REVIEW-E 3c 的后门（谁写这一行谁就能设自己的 PIN 并覆盖真哈希）。',
      )
    }
  }

  /**
   * 主检查入口。channel: 'query' | 'execute' | 'insert'
   * @returns {{ kind: string, verb: string, table: string, tables: string[] }}
   */
  function check(sql, params, channel) {
    if (!enforce) {
      // 收窄前的行为：仅用于测试里复现「改前」的攻击效果
      const info = { kind: 'legacy', verb: mainVerb(normalize(sql)), text: normalize(sql), table: '', tables: [] }
      return info
    }

    const info = classify(sql)

    if (info.kind === 'tx') return info

    if (info.kind === 'pragma') {
      checkPragma(info.text)
      return info
    }

    if (info.kind === 'read') {
      if (state.locked) {
        for (const t of info.tables) {
          if (!LOCKED_READABLE_TABLES.has(normIdent(t).toLowerCase())) {
            throw new GuardError(
              'LOCKED_READ',
              `应用锁处于锁定状态，禁止读取业务表 ${t}（锁定期间只允许读 app_settings）。`,
            )
          }
        }
      }
      if (channel === 'query' || channel === 'execute' || channel === 'insert') return info
      return info
    }

    if (info.kind === 'ddl') {
      if (state.locked) {
        throw new GuardError('DDL_FORBIDDEN', '应用锁处于锁定状态，禁止任何 DDL。')
      }
      assertDdlAllowed()
      checkDdlShape(info.verb, info.text)
      return info
    }

    // kind === 'write'
    if (channel === 'query') {
      throw new GuardError('CHANNEL_MISMATCH', `${info.verb} 是写语句，不能走只读的 db-query 通道。`)
    }
    if (state.locked) {
      throw new GuardError('LOCKED_WRITE', '应用锁处于锁定状态，禁止任何写操作。')
    }
    checkAppSettingsWrite(info.verb, info, params)
    return info
  }

  return {
    check,
    setLocked(value) {
      state.locked = !!value
      return state.locked
    },
    isLocked() {
      return state.locked
    },
    closeDdlWindow,
    isDdlWindowOpen() {
      tick()
      return state.ddlWindowOpen
    },
    /** 仅供测试/排障：当前状态快照 */
    snapshot() {
      tick()
      return { locked: state.locked, ddlWindowOpen: state.ddlWindowOpen, enforce }
    },
  }
}

module.exports = {
  GuardError,
  createGuard,
  classify,
  splitStatements,
  normalize,
  extractLiterals,
  isKnownTable,
  isDroppableTable,
  KNOWN_TABLES,
  REBUILDABLE_TABLES,
  LOCKED_READABLE_TABLES,
  PIN_KEY_RE,
  DEFAULT_DDL_WINDOW_MS,
}
