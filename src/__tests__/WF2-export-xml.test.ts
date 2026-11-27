/**
 * WF2 — XLSX/CSV 控制字符清理（REVIEW-E P2 / task-16 / E-3）
 *
 * 改前（REVIEW-E 实测）：备注里塞 `\x01\x08` → `xmlEscape` 原样写进 XML →
 * `xml.etree` 报 `not well-formed (invalid token)`，整份报表打不开。
 * 改后：`stripInvalidXmlChars()` 按码点剔除 XML 1.0 非法字符（保留 `\t \n \r`），
 * `xmlEscape` 先清洗再转义；CSV 侧同样清洗（保留 `\t \n \r`，由加引号逻辑保护）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TestDatabase } from './setup'
import {
  ExcelExportService,
  stripInvalidXmlChars,
  stripInvalidCsvChars,
} from '@/services/excel-export.service'

let db: TestDatabase
let expenseSubjectId = 0
let cashSubjectId = 0
let accountId = 0

/** XML 1.0 非法码点（含孤立代理项、FFFE/FFFF） */
function illegalXmlPoints(s: string): number[] {
  const bad: number[] = []
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    const ok =
      cp === 0x09 || cp === 0x0a || cp === 0x0d ||
      (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff)
    if (!ok) bad.push(cp)
  }
  return bad
}

// 注意：sql.js 的字符串绑定在 NUL 处会截断（0x00 存不进 DB），
// 所以端到端用例用 0x01 起的控制字符；0x00 由上面的纯函数用例覆盖。
const CONTROL_CHARS = '\x01\x04\x07\x08\x0b\x0c\x0e\x1f\x7f'

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
  const subs = await db.query<{ id: number; code: string }>('SELECT id, code FROM accounting_subjects')
  const byCode = new Map(subs.map(s => [s.code, s.id]))
  expenseSubjectId = byCode.get('50201')!
  cashSubjectId = byCode.get('10201')!
  accountId = await db.insert(
    'INSERT INTO accounts (name, subject_code, account_type, subject_id) VALUES (?, ?, ?, ?)',
    ['钱包', '10201101', 'cash', cashSubjectId]
  )
})

afterEach(async () => {
  await db.close()
})

describe('stripInvalidXmlChars：只保留 XML 1.0 合法码点', () => {
  it('剔除 C0 控制字符与 DEL，保留 \\t \\n \\r', () => {
    const out = stripInvalidXmlChars('a\x00b\x01c\x08d\x0be\x0cf\x0eg\x1fh\x7fi\tj\nk\rl')
    expect(out).toBe('abcdefghi\tj\nk\rl')
    expect(illegalXmlPoints(out)).toEqual([])
  })

  it('中文 / emoji（代理对）原样保留，孤立代理项被丢弃', () => {
    expect(stripInvalidXmlChars('午饭🍜')).toBe('午饭🍜')
    expect(stripInvalidXmlChars('a\ud800b')).toBe('ab')   // 孤立高代理
    expect(stripInvalidXmlChars('a\udc00b')).toBe('ab')   // 孤立低代理
  })

  it('U+FFFE / U+FFFF 被剔除；null/undefined 退化为空串', () => {
    expect(stripInvalidXmlChars('a\ufffeb\uffffc')).toBe('abc')
    expect(stripInvalidXmlChars(null)).toBe('')
    expect(stripInvalidXmlChars(undefined)).toBe('')
  })

  it('不负责转义：& < > 原样返回（转义在 xmlEscape 里做）', () => {
    expect(stripInvalidXmlChars('a&b<c>d')).toBe('a&b<c>d')
  })
})

describe('stripInvalidCsvChars：保留 \\t \\n \\r', () => {
  it('剔除破坏结构的控制字符', () => {
    const out = stripInvalidCsvChars('a\x00b\x01c\x0bd\x0ce\x1ff\x7fg')
    expect(out).toBe('abcdefg')
    expect(stripInvalidCsvChars('x\ty\nz\rw')).toBe('x\ty\nz\rw')
    expect(stripInvalidCsvChars(null)).toBe('')
  })
})

describe('XLSX 产物必须是 well-formed XML', () => {
  it('备注里的 \\x00\\x01\\x0B\\x0C\\x1F\\x7F 不进产物，且结构完整', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-01', 12.5, expenseSubjectId, accountId,
        `${CONTROL_CHARS}坏字符 & <tag> 午饭`]
    )

    const bytes = await new ExcelExportService(db).exportTransactionsXLSX({ format: 'xlsx' })
    const xml = new TextDecoder().decode(bytes)

    // 0) 前提：脏字符确实进了库（证明是导出端清洗掉的，不是根本没写进去）
    const stored = await db.queryOne<{ note: string }>('SELECT note FROM transactions')
    expect(stored!.note).toContain('\x01')
    expect(stored!.note).toContain('\x0b')
    expect(stored!.note).toContain('\x7f')

    // 1) 不再含任何 XML 非法码点
    expect(illegalXmlPoints(xml)).toEqual([])
    for (const ch of ['\x01', '\x04', '\x07', '\x08', '\x0b', '\x0c', '\x0e', '\x1f', '\x7f']) {
      expect(xml.includes(ch)).toBe(false)
    }
    // 2) 原始字节里也没有这些控制字节（0x00-0x08 等）
    const raw = Array.from(bytes)
    expect(raw.some(b => b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)).toBe(false)

    // 3) 业务文本保留，且已正确转义
    expect(xml).toContain('坏字符 &amp; &lt;tag&gt; 午饭')

    // 4) 结构完整：Cell/Row 标签成对、根元素闭合
    const count = (re: RegExp) => (xml.match(re) || []).length
    expect(count(/<Cell>/g)).toBeGreaterThan(0)
    expect(count(/<Cell>/g)).toBe(count(/<\/Cell>/g))
    expect(count(/<Row>/g)).toBe(count(/<\/Row>/g))
    expect(xml.startsWith('<?xml version="1.0"?>')).toBe(true)
    expect(xml.trimEnd().endsWith('</Workbook>')).toBe(true)
  })

  it('合法文本（换行/制表/中文/emoji）不被误删', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-02', 1, expenseSubjectId, accountId, '第一行\n第二行\t制表🍜']
    )
    const xml = new TextDecoder().decode(
      await new ExcelExportService(db).exportTransactionsXLSX({ format: 'xlsx' })
    )
    expect(xml).toContain('第一行\n第二行\t制表🍜')
    expect(illegalXmlPoints(xml)).toEqual([])
  })

  it('多条脏备注混在一起也依然 well-formed（不再一条坏数据毁掉整份报表）', async () => {
    for (let k = 0; k < 5; k++) {
      await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ['expense', '2026-06-0' + (k + 1), 10 + k, expenseSubjectId, accountId,
          String.fromCharCode(k + 1) + `脏${k}`]
      )
    }
    const xml = new TextDecoder().decode(
      await new ExcelExportService(db).exportTransactionsXLSX({ format: 'xlsx' })
    )
    expect(illegalXmlPoints(xml)).toEqual([])
    expect((xml.match(/<Row>/g) || []).length).toBe((xml.match(/<\/Row>/g) || []).length)
  })
})

describe('CSV 侧对同样字符的处理', () => {
  it('控制字符被剔除，行结构与列数不被破坏', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-01', 12.5, expenseSubjectId, accountId, '\x01\x0b\x0c午饭']
    )

    const csv = await new ExcelExportService(db).exportTransactionsCSV({ format: 'csv' })
    expect(csv).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)
    expect(csv).toContain('午饭')

    // 表头 + 1 行数据，每行 7 列（值里没有逗号/换行，不该被拆行）
    const lines = csv.replace(/^\uFEFF/, '').split('\n')
    expect(lines.length).toBe(2)
    const cols = lines[1].split(',')
    expect(cols.length).toBe(7)
    expect(cols[6]).toBe('午饭')
  })

  it('换行仍在（加引号保护），不会被误删也不会拆行', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-02', 1, expenseSubjectId, accountId, '第一行\n第二行']
    )
    const csv = await new ExcelExportService(db).exportTransactionsCSV({ format: 'csv' })
    expect(csv).toContain('"第一行\n第二行"')
    // 引号内的换行属于同一逻辑行：物理 3 行（表头 + 被拆成 2 行的引用字段）
    expect(csv.replace(/^\uFEFF/, '').split('\n').length).toBe(3)
  })

  it('公式中和与清洗可以共存（前缀 \' 仍在）', async () => {
    await db.insert(
      `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['expense', '2026-06-03', 2, expenseSubjectId, accountId, '\x01=cmd|\' /C calc\'!A0']
    )
    const csv = await new ExcelExportService(db).exportTransactionsCSV({ format: 'csv' })
    expect(csv).toContain("'=cmd|' /C calc'!A0")
    expect(csv).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/)
  })
})
