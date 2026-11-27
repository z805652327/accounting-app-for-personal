import type { IDatabase } from '@/database'
import { getPeriodStart, getPeriodEnd } from '@/utils/format'

export interface SubjectBalance {
  subjectId: number
  subjectCode: string
  subjectName: string
  level: number
  parentId: number | null
  subjectType: string
  expenseType: string | null
  openingBalance: number  // debit - credit before period (normalised to the subject's normal direction)
  debitAmount: number     // period debit total
  creditAmount: number    // period credit total
  closingBalance: number
}

interface SubjectRow {
  id: number; code: string; name: string; level: number;
  parentId: number | null; subjectType: string; expenseType: string | null
}

interface PeriodRow { subjectId: number; dr: number | null; cr: number | null }
interface OpeningRow { subjectId: number; bal: number | null }

/** Round to cents and normalise `-0` to `0` so reports never print "-0". */
const round2 = (n: number): number => {
  const v = Math.round(n * 100) / 100
  return v === 0 ? 0 : v
}

/**
 * Calculates subject balances for a given period.
 * Used by all three financial statements.
 *
 * Two aggregate queries only (GROUP BY subject_id) — no per-subject round trips
 * (RG-04). Every query drops soft-deleted transactions (RG-03).
 */
export class BalanceCalculator {
  constructor(private db: IDatabase) {}

  async calculate(
    year: number,
    month: number,
    includeOpening: boolean = true
  ): Promise<SubjectBalance[]> {
    const periodStart = getPeriodStart(year, month)
    const periodEnd = getPeriodEnd(year, month)

    // All subjects (DB auto-converts snake_case columns to camelCase)
    const subjects = await this.db.query<SubjectRow>(
      'SELECT id, code, name, level, parent_id, subject_type, expense_type FROM accounting_subjects ORDER BY sort_order, code'
    )

    // 1) Period activity for every subject at once
    const periodRows = await this.db.query<PeriodRow>(
      `SELECT je.subject_id AS subject_id,
              SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE 0 END) AS dr,
              SUM(CASE WHEN je.direction = 'credit' THEN je.amount ELSE 0 END) AS cr
         FROM journal_entries je
         JOIN transactions t ON t.id = je.transaction_id
        WHERE t.is_deleted = 0
          AND je.entry_date >= ? AND je.entry_date < ?
        GROUP BY je.subject_id`,
      [periodStart, periodEnd]
    )
    const periodMap = new Map<number, { dr: number; cr: number }>()
    for (const row of periodRows) {
      periodMap.set(Number(row.subjectId), { dr: row.dr ?? 0, cr: row.cr ?? 0 })
    }

    // 2) Opening balance (all activity before this period) — only when asked for
    const openingMap = new Map<number, number>()
    if (includeOpening) {
      const openingRows = await this.db.query<OpeningRow>(
        `SELECT je.subject_id AS subject_id,
                SUM(CASE WHEN je.direction = 'debit' THEN je.amount ELSE -je.amount END) AS bal
           FROM journal_entries je
           JOIN transactions t ON t.id = je.transaction_id
          WHERE t.is_deleted = 0
            AND je.entry_date < ?
          GROUP BY je.subject_id`,
        [periodStart]
      )
      for (const row of openingRows) {
        openingMap.set(Number(row.subjectId), row.bal ?? 0)
      }
    }

    const result: SubjectBalance[] = []
    for (const sub of subjects) {
      const act = periodMap.get(sub.id)
      const dr = act?.dr ?? 0
      const cr = act?.cr ?? 0

      // SQL opening is SUM(debit) - SUM(credit) (debit-normal convention).
      // For credit-normal subjects negate it so the opening shows positive.
      const isDebitNormal = sub.subjectType === 'asset' || sub.subjectType === 'expense'
      const rawOpening = openingMap.get(sub.id) ?? 0
      const normalOpening = isDebitNormal ? rawOpening : -rawOpening
      const closingBalance = isDebitNormal
        ? normalOpening + dr - cr
        : normalOpening - dr + cr

      result.push({
        subjectId: sub.id,
        subjectCode: sub.code,
        subjectName: sub.name,
        level: sub.level,
        parentId: sub.parentId,
        subjectType: sub.subjectType,
        expenseType: sub.expenseType,
        openingBalance: round2(normalOpening),
        debitAmount: round2(dr),
        creditAmount: round2(cr),
        closingBalance: round2(closingBalance),
      })
    }

    // Roll up L3 balances into L2 parents
    // L3 subjects are detailed categories; L2 parents should show the aggregate
    const l3ToL2 = new Map<number, number>()
    for (const sub of subjects) {
      if (sub.level === 3 && sub.parentId) {
        l3ToL2.set(sub.id, sub.parentId)
      }
    }

    if (l3ToL2.size > 0) {
      const byId = new Map<number, SubjectBalance>()
      for (const r of result) byId.set(r.subjectId, r)
      for (const [l3Id, l2Id] of l3ToL2) {
        const l3 = byId.get(l3Id)
        const l2 = byId.get(l2Id)
        if (l3 && l2) {
          l2.openingBalance = round2(l2.openingBalance + l3.openingBalance)
          l2.debitAmount = round2(l2.debitAmount + l3.debitAmount)
          l2.creditAmount = round2(l2.creditAmount + l3.creditAmount)
          l2.closingBalance = round2(l2.closingBalance + l3.closingBalance)
        }
      }
    }

    return result
  }
}
