import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { TestDatabase } from './setup'
import { TransactionRepository } from '@/repositories/transaction-repo'
import {
  escapeLike,
  normalizeKeyword,
  likePattern,
  MAX_KEYWORD_LENGTH,
} from '@/utils/like'
import { normalizeDateInput, isValidDateInput, validateDateRange } from '@/utils/date-input'

const SEARCH_VUE = resolvePath(process.cwd(), 'src/pages/transactions/search.vue')

// ============================================================
// 纯函数：LIKE 转义 / 关键词规范化 / 日期归一化
// ============================================================
describe('escapeLike — 通配符必须转义', () => {
  it('转义 % _ \\ 三个元字符', () => {
    expect(escapeLike('50%')).toBe('50\\%')
    expect(escapeLike('a_b')).toBe('a\\_b')
    expect(escapeLike('c\\d')).toBe('c\\\\d')
    expect(escapeLike('%_\\')).toBe('\\%\\_\\\\')
  })

  it('普通文本原样返回', () => {
    expect(escapeLike('房租')).toBe('房租')
    expect(escapeLike('')).toBe('')
  })

  it('likePattern 生成 %关键词%（空关键词返回空串，不拼 LIKE）', () => {
    expect(likePattern('50%')).toBe('%50\\%%')
    expect(likePattern('  房租 ')).toBe('%房租%')
    expect(likePattern('   ')).toBe('')
    expect(likePattern('')).toBe('')
  })
})

describe('normalizeKeyword — 去空白 + 截断', () => {
  it('去首尾空白', () => {
    expect(normalizeKeyword('  房租  ')).toBe('房租')
    expect(normalizeKeyword('\t\n工资 ')).toBe('工资')
  })

  it('空 / 纯空白 → 空串（调用方据此不加条件）', () => {
    expect(normalizeKeyword('')).toBe('')
    expect(normalizeKeyword('    ')).toBe('')
    expect(normalizeKeyword(null)).toBe('')
    expect(normalizeKeyword(undefined)).toBe('')
  })

  it(`超过 ${MAX_KEYWORD_LENGTH} 字符截断（选择"截断"而不是"拒绝"）`, () => {
    const long = '房'.repeat(MAX_KEYWORD_LENGTH + 1)
    expect(normalizeKeyword(long)).toHaveLength(MAX_KEYWORD_LENGTH)
    expect(normalizeKeyword(long)).toBe('房'.repeat(MAX_KEYWORD_LENGTH))
  })
})

describe('normalizeDateInput — 手打日期归一化（R4 的 D11）', () => {
  it('2026-5-1 → 2026-05-01', () => {
    expect(normalizeDateInput('2026-5-1')).toBe('2026-05-01')
    expect(normalizeDateInput('2026-05-01')).toBe('2026-05-01')
    expect(normalizeDateInput('2026/5/1')).toBe('2026-05-01')
    expect(normalizeDateInput('2026.5.1')).toBe('2026-05-01')
    expect(normalizeDateInput('20260501')).toBe('2026-05-01')
    expect(normalizeDateInput(' 2026-5-1 ')).toBe('2026-05-01')
  })

  it('空输入 → 空串（= 不限）', () => {
    expect(normalizeDateInput('')).toBe('')
    expect(normalizeDateInput('   ')).toBe('')
    expect(normalizeDateInput(null)).toBe('')
    expect(isValidDateInput('')).toBe(true)
  })

  it('非法输入返回空串', () => {
    expect(normalizeDateInput('abc')).toBe('')
    expect(normalizeDateInput('2026-13-01')).toBe('')
    expect(normalizeDateInput('2026-02-30')).toBe('')   // 不存在的日历日
    expect(normalizeDateInput('2026-04-31')).toBe('')
    expect(normalizeDateInput('2026-5')).toBe('')
    expect(normalizeDateInput('1800-01-01')).toBe('')
    expect(isValidDateInput('2026-13-01')).toBe(false)
  })

  it('validateDateRange：区间倒置 / 格式非法给提示，不静默 0 结果', () => {
    expect(validateDateRange('2026-5-1', '2026-5-31')).toEqual({ ok: true, start: '2026-05-01', end: '2026-05-31' })
    expect(validateDateRange('', '')).toEqual({ ok: true, start: '', end: '' })

    const inverted = validateDateRange('2026-06-01', '2026-05-31')
    expect(inverted.ok).toBe(false)
    expect((inverted as { message: string }).message).toContain('不能晚于')

    const bad = validateDateRange('2026-13-01', '2026-05-31')
    expect(bad.ok).toBe(false)
    expect((bad as { message: string }).message).toContain('格式无效')
  })
})

// ============================================================
// 仓库层：备注 / 标签关键词搜索
// ============================================================
describe('findDetails / countDetails — 关键词搜索', () => {
  let db: TestDatabase
  let repo: TransactionRepository
  let subjectExpense: number
  let subjectHousing: number

  /** 20 笔基础数据：备注里埋了「房租」「房租押金」「50%折扣」「50元打车」「a_b」「axb」「工资」 */
  const BASE_NOTES = [
    '房租', '房租押金', '50%折扣', '50元打车', 'a_b', 'axb', '工资',
    '午餐', '打车', '水电费', '话费', '买菜', '看电影', '理发', '运动', '药费', '订阅', '保险', '快递', '其他',
  ]

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)

    const subs = await db.query<{ id: number; code: string }>(
      "SELECT id, code FROM accounting_subjects WHERE code IN ('50201','50101')"
    )
    subjectExpense = subs.find(s => s.code === '50201')!.id
    subjectHousing = subs.find(s => s.code === '50101')!.id

    // 前 7 笔打在 5 月、其余打在 6 月；前 10 笔用 50201（其中「房租押金」故意放 50101，
    // 好让"关键词 + 科目"的组合筛选有区分力）
    for (let i = 0; i < BASE_NOTES.length; i++) {
      const date = i < 7 ? '2026-05-15' : '2026-06-15'
      const subjectId = (i < 10 && i !== 1) ? subjectExpense : subjectHousing
      await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
         VALUES ('expense', ?, ?, ?, ?)`,
        [date, 10 + i, subjectId, BASE_NOTES[i]]
      )
    }

    // 两个标签：「日常」挂在 3 笔上，「大额」挂在 2 笔上
    const daily = await db.insert("INSERT INTO tags (name) VALUES ('日常')")
    const big = await db.insert("INSERT INTO tags (name) VALUES ('大额')")
    const ids = await db.query<{ id: number }>(
      'SELECT id FROM transactions ORDER BY id LIMIT 5'
    )
    for (let i = 0; i < 5; i++) {
      await db.execute(
        'INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
        [ids[i].id, i < 3 ? daily : big]
      )
    }
  })

  afterEach(async () => await db.close())

  async function count(filters: Parameters<TransactionRepository['findDetails']>[0], page = {}): Promise<number> {
    const rows = await repo.findDetails(filters, page)
    return rows.length
  }

  it('「房租」命中 2 笔（含「房租押金」）', async () => {
    const rows = await repo.findDetails({ keyword: '房租' })
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.note).sort()).toEqual(['房租', '房租押金'].sort())
  })

  it('「50%」只命中真正的「50%折扣」一笔（% 被转义，不会吞掉「50元打车」）', async () => {
    const rows = await repo.findDetails({ keyword: '50%' })
    expect(rows).toHaveLength(1)
    expect(rows[0].note).toBe('50%折扣')

    // 对照：未转义时 `%50%%` 会把「50元打车」也吞进来（说明这条测试有区分力）
    expect(await count({ keyword: '50元' })).toBe(1)
  })

  it('「a_b」只命中 a_b 一笔（_ 被转义，不会匹配 axb）', async () => {
    const rows = await repo.findDetails({ keyword: 'a_b' })
    expect(rows).toHaveLength(1)
    expect(rows[0].note).toBe('a_b')
    // 通配符语义下 `a_b` 本会匹配 'axb'；已转义所以不会
    expect(await count({ keyword: 'axb' })).toBe(1)
  })

  it('标签名也可搜：「日常」命中打了该标签的 3 笔', async () => {
    const rows = await repo.findDetails({ keyword: '日常' })
    expect(rows).toHaveLength(3)
    // 备注里没有"日常"字样，命中完全来自 transaction_tags JOIN
    expect(rows.every(r => !String(r.note ?? '').includes('日常'))).toBe(true)
  })

  it('空关键词 / 纯空白 → 不加条件，返回全部 20 笔', async () => {
    expect(await count({ keyword: '' })).toBe(20)
    expect(await count({ keyword: '   ' })).toBe(20)
    expect(await count({})).toBe(20)
  })

  it('超长关键词（101 字符）被截断到 100，不抛错、不返回脏结果', async () => {
    const long = '房'.repeat(101)
    const rows = await repo.findDetails({ keyword: long })
    expect(rows).toHaveLength(0)
    expect(await repo.countDetails({ keyword: long })).toBe(0)
    // 截断后的 100 个"房"仍然是个合法 LIKE 模式（不炸 SQL）
    expect(normalizeKeyword(long)).toHaveLength(100)
  })

  it('注入串被参数化，不会破坏 SQL', async () => {
    const rows = await repo.findDetails({ keyword: "'; DROP TABLE transactions; --" })
    expect(rows).toHaveLength(0)
    // 表还在
    expect(await repo.countDetails()).toBe(20)
  })

  it('关键词 + 日期范围 + 科目 组合筛选，且 countDetails 与 findDetails 条数相等', async () => {
    const filters = {
      keyword: '房租',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      subjectId: subjectExpense,
    }
    const rows = await repo.findDetails(filters)
    expect(rows).toHaveLength(1)
    expect(rows[0].note).toBe('房租')
    expect(await repo.countDetails(filters)).toBe(rows.length)

    // 换一个科目 → 只剩「房租押金」，两边仍然一致
    const other = { ...filters, subjectId: subjectHousing }
    const otherRows = await repo.findDetails(other)
    expect(otherRows).toHaveLength(1)
    expect(otherRows[0].note).toBe('房租押金')
    expect(await repo.countDetails(other)).toBe(otherRows.length)
  })

  it('软删除的交易不出现在关键词结果里', async () => {
    await db.execute("UPDATE transactions SET is_deleted = 1, deleted_at = '2026-06-20' WHERE note = '房租押金'")
    const rows = await repo.findDetails({ keyword: '房租' })
    expect(rows).toHaveLength(1)
    expect(rows[0].note).toBe('房租')
    expect(await repo.countDetails({ keyword: '房租' })).toBe(1)
  })
})

// ============================================================
// 关键词 + 分页
// ============================================================
describe('关键词搜索与分页一致', () => {
  let db: TestDatabase
  let repo: TransactionRepository

  beforeEach(async () => {
    db = new TestDatabase()
    await db.init()
    repo = new TransactionRepository(db)
    for (let i = 0; i < 60; i++) {
      await db.insert(
        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, note)
         VALUES ('expense', '2026-05-20', ?, 1, ?)`,
        [i + 1, `月租笔数-${i}`]
      )
    }
  })

  afterEach(async () => await db.close())

  it('命中 60 条：首屏 50 条 + 加载更多 10 条，计数一致', async () => {
    const total = await repo.countDetails({ keyword: '月租笔数' })
    expect(total).toBe(60)

    const first = await repo.findDetails({ keyword: '月租笔数' })
    expect(first).toHaveLength(50)

    const rest = await repo.findDetails({ keyword: '月租笔数' }, { offset: 50 })
    expect(rest).toHaveLength(10)

    const ids = new Set([...first, ...rest].map(r => r.id))
    expect(ids.size).toBe(60)
  })
})

// ============================================================
// 页面接线（.vue 无法在 harness 挂载：vitest 未装 plugin-vue）
// ============================================================
describe('search.vue 接线契约', () => {
  const src = readFileSync(SEARCH_VUE, 'utf8')

  it('关键词输入框：placeholder + 回车即搜', () => {
    expect(src).toContain('搜索备注 / 标签')
    expect(src).toContain('@keyup.enter="doSearch"')
    expect(src).toContain('filters.keyword')
  })

  it('日期改成 el-date-picker，值仍是 YYYY-MM-DD 字符串', () => {
    expect(src).toContain('<el-date-picker')
    expect(src.match(/value-format="YYYY-MM-DD"/g)?.length).toBe(2)
    expect(src).toContain('clearable')
    // 日期不再用自由文本 el-input 绑定
    expect(src).not.toMatch(/<el-input[^>]*v-model="filters\.startDate"/)
    expect(src).not.toMatch(/<el-input[^>]*v-model="filters\.endDate"/)
  })

  it('搜索前归一化日期并校验区间（不静默 0 结果）', () => {
    expect(src).toContain('normalizeFilterDates')
    expect(src).toContain('validateDateRange')
    expect(src).toContain('uni.showToast')
  })
})
