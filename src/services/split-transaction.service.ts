import type { IDatabase } from '@/database'

export interface SplitItem {
  id: number
  transactionId: number
  subjectId: number
  l3SubjectId: number | null
  amount: number
  note: string | null
  sortOrder: number
}

/** 分拆项输入（表单 → 服务层） */
export interface SplitInput {
  subjectId: number
  l3SubjectId?: number | null
  amount: number
  note?: string
}

const round2 = (x: number): number => Math.round((Number(x) || 0) * 100) / 100

/** 分拆合计（已收口到分） */
export function splitTotal(splits: SplitInput[]): number {
  return round2(splits.reduce((sum, s) => sum + (Number(s.amount) || 0), 0))
}

/**
 * JE-10: 分拆合计必须等于表单金额，否则拒绝入账。
 * 顺带守住 JE-09：分拆项科目不能为空，否则分录会写到孤儿科目上。
 */
export function assertSplitAmount(splits: SplitInput[], amount: number, tolerance = 0.005): void {
  if (!splits || splits.length === 0) return
  for (const s of splits) {
    if (!(Number(s.subjectId) > 0)) throw new Error('分拆项科目不能为空')
    if (!(Number(s.amount) > 0)) throw new Error(`分拆项金额必须大于 0：${s.amount}`)
  }
  const total = splitTotal(splits)
  if (Math.abs(total - round2(amount)) >= tolerance) {
    throw new Error(`分拆合计 ${total} 与交易金额 ${round2(amount)} 不一致`)
  }
}

export class SplitTransactionService {
  constructor(private db: IDatabase) {}

  async findByTransaction(txId: number): Promise<SplitItem[]> {
    return this.db.query<SplitItem>(
      `SELECT id, transaction_id as transactionId, subject_id as subjectId,
        l3_subject_id as l3SubjectId, amount, note, sort_order as sortOrder
       FROM split_transactions
       WHERE transaction_id = ?
       ORDER BY sort_order`,
      [txId]
    )
  }

  async create(data: {
    transactionId: number
    subjectId: number
    l3SubjectId?: number | null
    amount: number
    note?: string | null
    sortOrder?: number
  }): Promise<number> {
    return this.db.insert(
      `INSERT INTO split_transactions (transaction_id, subject_id, l3_subject_id, amount, note, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [data.transactionId, data.subjectId, data.l3SubjectId ?? null,
       round2(data.amount), data.note ?? null, data.sortOrder ?? 0]
    )
  }

  async deleteByTransaction(txId: number): Promise<void> {
    await this.db.execute(
      'DELETE FROM split_transactions WHERE transaction_id = ?', [txId]
    )
  }

  async saveSplits(txId: number, splits: SplitInput[]): Promise<void> {
    await this.deleteByTransaction(txId)
    for (let i = 0; i < splits.length; i++) {
      const s = splits[i]
      await this.create({
        transactionId: txId, subjectId: s.subjectId,
        l3SubjectId: s.l3SubjectId ?? null, amount: s.amount,
        note: s.note, sortOrder: i,
      })
    }
  }
}
