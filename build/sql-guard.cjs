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

/**
 * 在 migrations.ts 里走「建新表→DROP 旧表→RENAME」重建流程的表。
 * （v6 起 edit_history 也要重建：transaction_id 改可空 + ON DELETE SET NULL）
 */
const REBUILDABLE_TABLES = ['recurring_rules', 'amortization_schedules', 'edit_history']

/**
 * 只追加的审计表：`UPDATE`/`DELETE`/`REPLACE` 一律拒绝。
 * 审计的价值在于完整性 —— 允许改写等于给自己留了一条"改完再删"的路。
 * 需要留痕就再写一条新记录（INSERT 放行）。
 */
const APPEND_ONLY_TABLES = new Set(['edit_history'])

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

/**
 * app_settings 写语句允许出现的键（白名单）。
 * 账本里真实的写点只有这些：db_version（迁移）、setup_completed（初始化向导）、
 * app_pin / app_pin_hash / app_pin_salt（应用锁，另走 PIN 分支：锁态拒绝 + 禁写明文）。
 */
const APP_SETTINGS_KNOWN_KEYS = new Set([
  'db_version',
  'setup_completed',
  'app_pin',
  'app_pin_hash',
  'app_pin_salt',
])

/**
 * 用于**动态构造键名**的语法构造。R5 指出：只匹配字面量 `app_pin_hash` 不够，以下都能
 * 拼出 PIN 键而不出现那个字面量：
 *   char(97,112,…)                        ← char()
 *   'app_' || 'pin_hash'                  ← ||
 *   x'6170705f70696e…'                    ← 十六进制字面量
 *   substr(key,1,7) = 'app_pin'           ← substr()
 *   key LIKE 'app_pin%' / GLOB            ← LIKE / GLOB
 *   upper(…) / replace(…) / printf(…) / format(…) / hex(…) / quote(…) / cast(…)
 * 合法的 app_settings 写语句都是「字面量键 或 绑定参数」，一个都不需要这些构造，
 * 所以 app_settings 的写语句里出现它们就一律拒绝（白名单思路，不猜攻击者怎么写）。
 */
const KEY_EXPRESSION_RE = new RegExp(
  [
    /\bchar\s*\(/.source,
    /\|\|/.source,
    // 注意：不在这里匹配 `x'…'` 十六进制字面量 —— 它会把 `VALUES ('x')` 这种合法写法误判。
    // 十六进制键由 ④ 的「键位置必须是字面量或 ?」兜住（`key = x'…'` → dynamic → 拒绝）。
    /\bsubstr\s*\(/.source,
    /\bsubstring\s*\(/.source,
    /\breplace\s*\(/.source,
    /\bprintf\s*\(/.source,
    /\bformat\s*\(/.source,
    /\bupper\s*\(/.source,
    /\blower\s*\(/.source,
    /\bhex\s*\(/.source,
    /\bquote\s*\(/.source,
    /\bcast\s*\(/.source,
    /\bLIKE\b/.source,
    /\bGLOB\b/.source,
  ].join('|'),
  'i',
)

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

/**
 * 词法扫描：返回每个标识符词元 + 它所在的括号深度。
 *
 * 为什么需要深度：R5 找到的真实绕过是
 *   `WITH x AS (SELECT 1) UPDATE app_settings SET value='…' WHERE key='app_pin_hash'`
 * —— 旧实现只看第一个词（`WITH`）就判成「读」，于是一路放行到 `db.run()`。
 * 现在必须按**主语句**分类：CTE 体在括号里（depth ≥ 1），主语句的动词在 depth 0。
 * 字符串/引号标识符/注释里的词一律不计（避免 `WHERE note = 'delete'` 被误判成写）。
 */
function scanWords(sql) {
  const text = String(sql || '')
  const words = []
  let i = 0
  let depth = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    // 引号串 / 引号标识符 / 方括号标识符：整段跳过
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i += 1
      while (i < text.length) {
        if (text[i] === q && text[i + 1] === q) { i += 2; continue }
        if (text[i] === q) { i += 1; break }
        i += 1
      }
      continue
    }
    if (ch === '[') {
      i += 1
      while (i < text.length && text[i] !== ']') i += 1
      i += 1
      continue
    }
    // 注释
    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '(') { depth += 1; i += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); i += 1; continue }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) i += 1
      words.push({ word: text.slice(start, i), upper: text.slice(start, i).toUpperCase(), depth })
      continue
    }
    i += 1
  }
  return words
}

/** 主语句（depth 0）的动词候选 */
const MAIN_VERBS = new Set(['SELECT', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'VALUES'])

/**
 * 主语句动词。`WITH [RECURSIVE] a AS (…), b AS (…) <主语句>` 时取第一个
 * depth-0 的 DML/SELECT 动词（CTE 体都在括号里，不会出现在 depth 0）。
 * 解析不出来（例如 `WITH` 后面没有可识别动词）就返回 'WITH'，由上层保守拒绝。
 */
function mainVerb(text) {
  const top = scanWords(text).filter((w) => w.depth === 0).map((w) => w.upper)
  if (top.length === 0) return ''
  if (top[0] !== 'WITH') return top[0]
  for (let i = 1; i < top.length; i += 1) {
    if (MAIN_VERBS.has(top[i])) return top[i]
  }
  return 'WITH'
}

/** 语句里是否有**嵌套在括号内**的写操作（data-modifying CTE / 子查询里的 DML） */
function hasNestedWrite(text) {
  return scanWords(text).some((w) => w.depth > 0 && WRITE_VERBS.has(w.upper))
}

/** 锁态唯一允许的写：`app_settings` 里键**恰好**是 `app_pin_fail` 的记账（失败计数/清除） */
function isPinFailBookkeeping(info, params) {
  if (!info) return false
  if (String(info.table || '').toLowerCase() !== 'app_settings') return false
  const verb = String(info.verb || '').toUpperCase()
  if (!WRITE_VERBS.has(verb)) return false
  let keyInfo
  try {
    keyInfo = appSettingsKeyOperands(String(info.text || ''), verb, params)
  } catch {
    return false
  }
  if (!keyInfo || keyInfo.dynamic) return false
  // `key <> 'app_pin_fail'` / `NOT IN (…)` 是**排除**语义：键集合里虽然出现 app_pin_fail，
  // 实际删改的是"其它所有键"（含 app_pin_hash）。这类一律不给例外。
  if (/\bkey\s*(<>|!=)/i.test(String(info.text || ''))) return false
  if (/\bkey\s+NOT\s+IN\b/i.test(String(info.text || ''))) return false
  const keys = (keyInfo.keys || []).map((k) => String(k).toLowerCase())
  return keys.length === 1 && keys[0] === 'app_pin_fail'
}

/**
 * 取出 app_settings 写语句里**键位置**上的操作数。
 *
 * 只认这几种形状（账本里真实存在的那 5 条语句全在覆盖范围内）：
 *   · `INSERT … (key, value) VALUES ('k', …)` / `VALUES (?, ?)`     → 第一个操作数是键
 *   · `… WHERE key = 'k'` / `key = ?` / `key <> 'k'`                 → 该操作数是键
 *   · `… WHERE key IN ('a','b')` / `key IN (?, ?)`                   → 括号内全是键
 * 返回 { keys: string[], dynamic: boolean }。
 * `dynamic=true` 表示键位置不是字面量也不是 `?`（表达式/子查询），一律按混淆处理。
 */
function appSettingsKeyOperands(text, verb, params) {
  const keys = []
  let dynamic = false
  const args = Array.isArray(params) ? params : []

  // INSERT/REPLACE … (key, value) VALUES (第一项, …)
  if (verb === 'INSERT' || verb === 'REPLACE') {
    const values = /\bVALUES\s*\(\s*(?:'((?:[^']|'')*)'|\?|([^,)]+))/i.exec(text)
    if (values) {
      if (typeof values[1] === 'string') keys.push(values[1].replace(/''/g, "'").toLowerCase())
      else if (values[0].includes('?')) keys.push(String(args[0] ?? '').toLowerCase())
      else if (values[2] && values[2].trim()) dynamic = true
    }
  }

  // WHERE key = / <> / IN (…)
  const re = /\bkey\s*(=|<>|!=|IN)\s*/gi
  let m
  while ((m = re.exec(text)) !== null) {
    const op = m[1].toUpperCase()
    const rest = text.slice(m.index + m[0].length)
    if (op === 'IN') {
      const paren = /^\(([^)]*)\)/.exec(rest)
      const body = paren ? paren[1] : ''
      if (!paren) { dynamic = true; continue }
      const lits = extractLiterals(body)
      for (const lit of lits) keys.push(String(lit).replace(/''/g, "'").toLowerCase())
      const placeholders = (body.match(/\?/g) ?? []).length
      for (let i = 0; i < placeholders; i += 1) keys.push(String(args[i] ?? '').toLowerCase())
      // 括号里还有除字面量/?/逗号/空白之外的东西 → 表达式
      const residue = body
        .replace(/'(?:[^']|'')*'/g, '')
        .replace(/\?/g, '')
        .replace(/[,\s]/g, '')
      if (residue) dynamic = true
    } else {
      const lit = /^'((?:[^']|'')*)'/.exec(rest)
      if (lit) keys.push(lit[1].replace(/''/g, "'").toLowerCase())
      else if (/^\?/.test(rest)) keys.push(String(args[0] ?? '').toLowerCase())
      else dynamic = true
    }
  }

  return { keys: keys.filter((k) => k.length > 0), dynamic }
}

/** DML 的目标表（不锚定语句开头：`WITH … DELETE FROM x` 的主语句也要解析出来） */
function targetTable(verb, text) {
  if (verb === 'INSERT' || verb === 'REPLACE') {
    const m = /\b(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO\s+([\w"'`[\].]+)/i.exec(text)
    return m ? normIdent(m[1]) : ''
  }
  if (verb === 'UPDATE') {
    const m = /\bUPDATE(?:\s+OR\s+\w+)?\s+([\w"'`[\].]+)/i.exec(text)
    return m ? normIdent(m[1]) : ''
  }
  if (verb === 'DELETE') {
    const m = /\bDELETE\s+FROM\s+([\w"'`[\].]+)/i.exec(text)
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
  if (verb === 'WITH') {
    // CTE 前缀解析不出主语句动词 → 保守拒绝（R5：`WITH` 曾被当成「读」直接放行）
    throw new GuardError(
      'CTE_UNRESOLVED',
      '无法从 `WITH …` 里解析出主语句（SELECT/INSERT/UPDATE/DELETE）；这种写法一律拒绝。',
    )
  }

  let kind = 'other'
  if (READ_VERBS.has(verb)) kind = 'read'
  else if (WRITE_VERBS.has(verb)) kind = 'write'
  else if (verb === 'PRAGMA') kind = 'pragma'
  else if (TX_VERBS.has(verb)) kind = 'tx'
  else if (DDL_VERBS.has(verb)) kind = 'ddl'

  // 括号里还藏着写操作（data-modifying CTE / 子查询里的 DML）→ 一律按写处理
  const nestedWrite = kind === 'read' && hasNestedWrite(text)
  if (nestedWrite) kind = 'write'

  if (kind === 'other') {
    throw new GuardError('UNSUPPORTED_STATEMENT', `不支持的语句类型：${verb || '(未知)'}`)
  }

  return {
    kind,
    verb,
    text,
    statements: statements.length,
    cte: /^\s*WITH\b/i.test(text),
    nestedWrite,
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

  /**
   * 审计表（edit_history）只追加：`UPDATE` / `DELETE` / `REPLACE` 一律拒绝。
   *
   * 为什么必须在 guard 层拦：仓储层已经没有任何改/删 edit_history 的入口，
   * 但只要有人能拼一句 SQL 打过来（脚本、导入、未来某个 bug），"改完再删"就能把痕迹抹干净。
   * 允许的路径只有 INSERT（留痕），包括"彻底删除交易"时的墓碑 —— v6 起删交易靠
   * `ON DELETE SET NULL` 自动把审计行与交易解绑，**不需要任何 DELETE edit_history**。
   */
  function checkAuditAppendOnly(info) {
    const table = normIdent(info.table || '').toLowerCase()
    if (!APPEND_ONLY_TABLES.has(table)) return
    const verb = String(info.verb || '').toUpperCase()
    if (verb === 'UPDATE' || verb === 'DELETE' || verb === 'REPLACE') {
      throw new GuardError(
        'AUDIT_APPEND_ONLY',
        `edit_history 是只追加的审计表，禁止 ${verb}；需要更正请再写一条新记录（INSERT）。`,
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

    // ② 动态构造键名（char() / || / x'' / substr() / LIKE / upper() …）→ 一律拒绝
    if (KEY_EXPRESSION_RE.test(info.text)) {
      throw new GuardError(
        'PIN_KEY_OBFUSCATED',
        'app_settings 的写语句里不允许动态构造键名（char()/||/x\'\'/substr()/LIKE/upper() …）；' +
          'PIN 键只能用字面量或绑定参数，否则等价于绕过应用锁。',
      )
    }

    // ③ INSERT … SELECT：key 可以由任意表达式/别的表喂进来
    if ((verb === 'INSERT' || verb === 'REPLACE') && /\bSELECT\b/i.test(info.text)) {
      throw new GuardError(
        'APP_SETTINGS_EXPR',
        'app_settings 只接受 `INSERT … (key, value) VALUES (…, …)`；`INSERT … SELECT` 能任意喂 key，禁止。',
      )
    }

    // ④ 键必须落在已知白名单里。只看**键位置**（`key = …` / `key IN (…)` / `(key, value) VALUES (…)`），
    //    不能把 value 字面量也当键（否则 setPin 的哈希值、setup 的 '1' 都会被误伤）。
    const keyInfo = appSettingsKeyOperands(info.text, verb, params)
    if (keyInfo.dynamic) {
      throw new GuardError(
        'PIN_KEY_OBFUSCATED',
        'app_settings 的键必须是字面量或绑定参数，不能是表达式（substr/hex/… 拼出来的键等价于绕过应用锁）。',
      )
    }
    const unknown = keyInfo.keys.filter((k) => !APP_SETTINGS_KNOWN_KEYS.has(k) && !PIN_KEY_RE.test(k))
    if (unknown.length > 0) {
      throw new GuardError(
        'APP_SETTINGS_KEY',
        `app_settings 写语句只允许已知键（${[...APP_SETTINGS_KNOWN_KEYS].join(' / ')}），收到：${unknown.join(', ')}`,
      )
    }

    // ⑤ PIN 分支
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
      // 锁态唯一的写例外：应用锁自身的失败计数字（app_pin_fail）。
      // 校验 PIN 必须能记录/清除失败次数，否则第一次输错就抛 LOCKED_WRITE，
      // 正确密码也跟着失败 —— 升级后用户会被永久锁在门外（实测踩到）。
      // 只放行这**一个**键：它不含任何账本数据，篡改它最多影响暴力破解节流；
      // app_pin_hash / app_pin_salt / app_pin_kdf 仍然禁写（放行等于让人绕过应用锁）。
      if (isPinFailBookkeeping(info, params)) return info
      throw new GuardError('LOCKED_WRITE', '应用锁处于锁定状态，禁止任何写操作。')
    }
    checkAuditAppendOnly(info)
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
