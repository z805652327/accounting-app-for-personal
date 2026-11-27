import type { IDatabase } from '@/database'

/**
 * Resolves subject codes (e.g. 50101, 30300) to their actual database IDs.
 * The subject code and auto-increment ID are different numbers — this utility
 * bridges the gap so services can reference subjects by their stable code.
 */
export class SubjectResolver {
  private cache = new Map<string, number>()

  constructor(private db: IDatabase) {}

  async id(code: string | number): Promise<number> {
    const key = String(code)
    if (this.cache.has(key)) return this.cache.get(key)!

    const row = await this.db.queryOne<{ id: number }>(
      'SELECT id FROM accounting_subjects WHERE code = ?', [key]
    )
    if (!row) throw new Error(`科目编码 ${key} 不存在`)
    this.cache.set(key, row.id)
    return row.id
  }

  /** 可空解析：科目不存在时返回 null，供"有就写、没有就跳过"的可选科目使用 */
  async optional(code: string | number): Promise<number | null> {
    try {
      return await this.id(code)
    } catch {
      return null
    }
  }

  /** 缓存里是否已有该科目编码 */
  has(code: string | number): boolean {
    return this.cache.has(String(code))
  }

  /** 预加载（WS: 新 seed / 迁移后必须重新预加载，避免拿到过期 id） */
  async preload(): Promise<void> {
    const rows = await this.db.query<{ id: number; code: string }>(
      'SELECT id, code FROM accounting_subjects'
    )
    // 科目编码是 UNIQUE，但库被整体重建后自增 id 会变 —— 清空重填而不是叠加
    this.cache.clear()
    for (const r of rows) {
      this.cache.set(r.code, r.id)
    }
  }

  clear(): void {
    this.cache.clear()
  }
}
