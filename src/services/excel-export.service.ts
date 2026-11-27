import type { IDatabase } from '@/database'
import { TransactionRepository } from '@/repositories/transaction-repo'
import {
  ReportGenerator,
  type BalanceSheet,
  type BalanceSheetItem,
  type IncomeStatement,
  type StatementRow,
} from './report-generator'
import { IndicatorService } from './indicator.service'

export interface ExportOptions {
  format: 'csv' | 'xlsx'
  startDate?: string
  endDate?: string
  subjectId?: number
  accountId?: number
  txType?: string
}

// ---------------------------------------------------------------------------
// 控制字符清理（REVIEW-E P2 / task-16）
// ---------------------------------------------------------------------------

/**
 * 剔除 **XML 1.0 不允许**的码点，产出 guaranteed well-formed 的文本。
 *
 * XML 1.0 的 Char 产生式只允许：
 *   `#x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]`
 * 其余（`0x00-0x08`、`0x0B`、`0x0C`、`0x0E-0x1F`、`0x7F`、`0xFFFE/0xFFFF`、孤立代理项）
 * 一律非法 —— 一条备注里混进 `\x01` 就足以让整份 XLSX 变成 "文件已损坏"。
 *
 * 用 `for...of` 按**码点**遍历：代理对（emoji 等）原样保留，孤立代理项被丢掉。
 */
export function stripInvalidXmlChars(input: unknown): string {
  const s = input === null || input === undefined ? '' : String(input)
  let out = ''
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) { out += ch; continue } // \t \n \r 保留
    if (cp < 0x20) continue                    // 其余 C0 控制字符
    if (cp === 0x7f) continue                  // DEL
    if (cp <= 0xd7ff) { out += ch; continue }
    if (cp < 0xe000) continue                  // 孤立代理项（D800-DFFF）
    if (cp <= 0xfffd) { out += ch; continue }
    if (cp <= 0xffff) continue                 // FFFE / FFFF
    if (cp <= 0x10ffff) { out += ch; continue } // 合法补充平面（含 emoji）
  }
  return out
}

/**
 * 剔除会破坏 CSV 结构 / 渲染的控制字符；**保留 `\t \n \r`**（它们由加引号逻辑保护）。
 * 定点：`0x00-0x08`、`0x0B`、`0x0C`、`0x0E-0x1F`、`0x7F`。
 */
export function stripInvalidCsvChars(input: unknown): string {
  const s = input === null || input === undefined ? '' : String(input)
  return s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
}

/**
 * 导出行结构（P2-2）：金额列只放**计入合计**的行，明细行/表头行把金额挪到第三列。
 * 这样 Excel 里对金额列求和 === 合计行，不会重复计一次。
 */
function incomeRows(rows: StatementRow[]): any[][] {
  return rows.map(r => (r.isHeader
    ? [r.name, '', r.category]          // L1 表头：标题行，金额=子项合计，不计入
    : [r.name, r.amount, r.category]))  // L2 明细 / 无子项的 L1：计入合计
}

/** 利润表导出行（金额列求和 === 收入合计 / 支出合计） */
export function incomeStatementRows(stmt: IncomeStatement): any[][] {
  return [
    ['利润表', '', ''],
    ['期间', stmt.period, ''],
    ['', '', ''],
    ['收入项目', '金额', '类别'],
    ...incomeRows(stmt.incomes),
    ['收入合计', stmt.totalIncome, ''],
    ['', '', ''],
    ['支出项目', '金额', '类别'],
    ...incomeRows(stmt.expenses),
    ['支出合计', stmt.totalExpense, ''],
    ['', '', ''],
    ['本月结余', stmt.netSurplus, ''],
    ['固定支出', stmt.fixedExpense, ''],
    ['弹性支出', stmt.variableExpense, ''],
  ]
}

function balanceRows(rows: BalanceSheetItem[]): any[][] {
  return rows.map(r => {
    if (r.isGroup || r.level === 0) return [r.name, '', '']       // 分组标题
    if (r.level === 1) return [r.name, r.amount, '']              // L1：计入合计
    return [r.name, '', r.amount]                                 // L2 明细：金额挪到明细列，不进合计
  })
}

/** 资产负债表导出行（金额列求和 === 资产合计 / 负债合计 / 净资产合计） */
export function balanceSheetRows(bs: BalanceSheet): any[][] {
  return [
    ['资产负债表', '', ''],
    ['日期', bs.date, ''],
    ['', '', ''],
    ['资产', '金额', '明细'],
    ...balanceRows(bs.assets),
    ['资产合计', bs.totalAssets, ''],
    ['', '', ''],
    ['负债', '金额', '明细'],
    ...balanceRows(bs.liabilities),
    ['负债合计', bs.totalLiabilities, ''],
    ['', '', ''],
    ['净资产', '金额', '明细'],
    ...balanceRows(bs.equity),
    ['净资产合计', bs.totalEquity, ''],
    ['', '', ''],
    ['平衡校验', bs.isBalanced ? '✓ 平衡' : '✗ 不平', ''],
  ]
}

/**
 * Export service supporting CSV (up to 10k rows) and Excel (up to 65k rows).
 * Excel uses the Office Open XML format built without external dependencies.
 */
export class ExcelExportService {
  constructor(private db: IDatabase) {}

  /** Export transactions as CSV (UTF-8 BOM) */
  async exportTransactionsCSV(opts: ExportOptions): Promise<string> {
    const repo = new TransactionRepository(this.db)
    const rows = await repo.findDetails({
      startDate: opts.startDate, endDate: opts.endDate,
      subjectId: opts.subjectId, accountId: opts.accountId,
      txType: opts.txType, limit: 10000,
    })

    const txTypeNames: Record<string, string> = {
      income:'收入', expense:'支出', transfer:'转账', salary:'发工资',
      investment_buy:'投资买入', investment_sell:'投资卖出', valuation_adjust:'估值调整',
      loan_receive:'借款', loan_repay:'还款', prepaid_amortize:'预付摊提',
      asset_purchase:'购置固定资产', asset_dispose:'资产处置',
      credit_card_spend:'信用卡消费', credit_card_repay:'信用卡还款',
    }
    const headers = ['日期', '交易方式', '二级科目', '金额', '账户', '对方账户', '备注']
    const csvRows = [headers.join(',')]

    for (const tx of rows) {
      csvRows.push([
        this.escapeCsv(tx.txDate),
        this.escapeCsv(txTypeNames[tx.txType] || tx.txType),
        this.escapeCsv(tx.subjectName),
        // 金额列是纯数值：负号是数值符号，不能当公式前缀加 `'`
        Number.isFinite(tx.amount) ? tx.amount.toFixed(2) : '',
        this.escapeCsv(tx.accountName || ''),
        this.escapeCsv(tx.toAccountName || ''),
        this.escapeCsv(tx.note || ''),
      ].join(','))
    }

    // UTF-8 BOM for Excel compatibility
    return '﻿' + csvRows.join('\n')
  }

  /** Export transactions as a minimal XLSX (inline XML) */
  async exportTransactionsXLSX(opts: ExportOptions): Promise<Uint8Array> {
    const repo = new TransactionRepository(this.db)
    const rows = await repo.findDetails({
      startDate: opts.startDate, endDate: opts.endDate,
      subjectId: opts.subjectId, accountId: opts.accountId,
      txType: opts.txType, limit: 65000,
    })

    const headers = ['日期', '类型', '科目', '金额', '账户', '备注']
    return this.buildXlsx('交易明细', headers, rows.map(tx => [
      tx.txDate, tx.txType, tx.subjectName,
      tx.amount, tx.accountName || '', tx.note || '',
    ]))
  }

  /** Export income statement as XLSX */
  async exportIncomeStatement(year: number, month: number): Promise<Uint8Array> {
    const gen = new ReportGenerator(this.db)
    const stmt = await gen.generateIncomeStatement(year, month)
    return this.buildXlsx('利润表', ['A', 'B', 'C'], incomeStatementRows(stmt))
  }

  /** Export balance sheet as XLSX */
  async exportBalanceSheet(year: number, month: number): Promise<Uint8Array> {
    const gen = new ReportGenerator(this.db)
    const bs = await gen.generateBalanceSheet(year, month)
    return this.buildXlsx('资产负债表', ['A', 'B', 'C'], balanceSheetRows(bs))
  }

  /** Export indicators as XLSX */
  async exportIndicators(year: number, month: number): Promise<Uint8Array> {
    const svc = new IndicatorService(this.db)
    const results = await svc.evaluate(year, month)

    const rows: any[][] = [
      ['指标名称', '结果值', '公式', '期间'],
      ...results.map(r => [
        r.indicator.name,
        r.value.toFixed(r.indicator.decimalPlaces),
        r.indicator.formula,
        `${year}-${String(month).padStart(2, '0')}`,
      ]),
    ]

    return this.buildXlsx('财务指标', ['指标名称', '结果值', '公式', '期间'], rows)
  }

  // --- Minimal XLSX builder (XML Spreadsheet 2003 format) ---
  private buildXlsx(sheetName: string, headers: string[], rows: any[][]): Uint8Array {
    let tableRows = ''

    // Header row
    tableRows += '<Row>' + headers.map(h =>
      `<Cell><Data ss:Type="String">${this.xmlEscape(h)}</Data></Cell>`
    ).join('') + '</Row>'

    // Data rows
    for (const row of rows) {
      tableRows += '<Row>'
      for (const cell of row) {
        const val = cell === null || cell === undefined ? '' : String(cell)
        tableRows += `<Cell><Data ss:Type="String">${this.xmlEscape(val)}</Data></Cell>`
      }
      tableRows += '</Row>'
    }

    const fullXml = `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Worksheet ss:Name="${this.xmlEscape(sheetName)}">
<Table>
${tableRows}
</Table>
</Worksheet>
</Workbook>`

    return new TextEncoder().encode(fullXml)
  }

  /**
   * XML 转义。**先清控制字符再转义**：XML 1.0 不允许 `0x00-0x08/0x0B/0x0C/0x0E-0x1F`
   * 等码点，原样写进去会让整份 XLSX 不是 well-formed（Excel 打开即报"文件已损坏"）。
   * `\t \n \r` 保留，`& < > "` 仍然转义。
   */
  private xmlEscape(s: string): string {
    return stripInvalidXmlChars(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  /**
   * CSV 单元格：先中和公式注入，再处理分隔符/引号。
   *
   * REVIEW-E P1：`=cmd|' /C calc'!A0` 这类值原样落盘后，用户「导出 → 用 Excel/WPS
   * 打开」就等于执行账本里的内容（DDE / 外部引用）。以 `= + - @ \t \r` 开头的文本
   * 单元格必须前置 `'`（Excel 视为文本），并对引号做双写转义。
   *
   * 注意：纯数值列（金额）由调用方直接写入，不走这里——负号是数值符号，不是公式前缀。
   */
  private escapeCsv(s: string): string {
    // 先剔破坏结构的控制字符（\t \n \r 保留，由下面的加引号逻辑保护）
    let value = stripInvalidCsvChars(s)
    if (/^[=+\-@\t\r]/.test(value)) {
      value = "'" + value
    }
    if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
      return `"${value.replace(/"/g, '""')}"`
    }
    return value
  }
}
