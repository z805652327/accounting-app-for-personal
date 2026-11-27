/**
 * Lead 集成补丁的回归锁：编辑交易的 side-effect 告警必须能到达用户。
 *
 * 背景：`JournalEntryBuilder.update()` 在历史投资批次无法唯一归属时会保留全部旧行、
 * 返回 `{ warnings }`（结构化，带稳定 code）并在 `edit_history` 落 `side_effect_unresolved`。
 * 但如果 store 丢掉返回值、页面不消费，这个不确定性对用户就是不可见的
 * （审查 A/B 都强调过："静默的数字错"比报错更糟）。
 *
 * 边界：本文件只断言 **Lead 改的两处接线**（store 与 add.vue）。
 * builder 侧的返回值形状与告警语义由 WP-C 的 `WC-balance-invariant.test.ts` 在运行时覆盖，
 * 不在这里做源文本断言 —— 否则会和 owner 的并行编辑赛跑，产生假红。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('编辑交易告警的透出链路（Lead 接线部分）', () => {
  it('store 的 updateTx 接住并返回 warnings（不再丢弃）', () => {
    const src = read('src/stores/transactions.ts')
    // 只要求「warnings 被解构出来并把 builder.update 的结果接住」，不锁定外层是
    // 直接 await 还是被 atomic() 包了一层（WP 重构后包了一层事务，语义没变）。
    expect(/const\s*\{\s*warnings\s*\}\s*=\s*await\s+(atomic\(|builder\.update\()/.test(src)).toBe(true)
    expect(/await\s+builder\.update\(/.test(src) || /const\s*\{\s*warnings\s*\}\s*=\s*await\s+builder\.update\(/.test(src)).toBe(true)
    expect(src.includes('return warnings')).toBe(true)
    // 仍然要刷新列表、保留标签写入
    expect(src.includes('await loadRecent()')).toBe(true)
  })

  it('add.vue 保存成功后按 warnings 分支提示，而不是一律报"成功"', () => {
    const src = read('src/pages/transactions/add.vue')

    // 接住 store 的返回值
    expect(src.includes('sideEffectWarnings = warnings ?? []')).toBe(true)

    // 有告警时必须走另一条 toast，且不能同时弹绿勾
    const warnStart = src.indexOf('if (sideEffectWarnings.length > 0)')
    expect(warnStart).toBeGreaterThan(-1)
    const warnBranch = src.slice(warnStart, src.indexOf('} else {', warnStart))
    expect(warnBranch).toContain("icon: 'none'")
    expect(warnBranch).not.toContain("icon: 'success'")
    expect(warnBranch).toContain('需人工核对')

    // 无告警时保持原样
    expect(/else\s*\{[\s\S]{0,200}?'(保存成功|修改成功)'/.test(src)).toBe(true)

    // 保存与导航行为不受影响
    expect(src.includes('navigated.value = true')).toBe(true)
    expect(src.includes('uni.navigateBack()')).toBe(true)
  })

  it('告警类型来自 builder 的导出，页面不自己瞎猜形状', () => {
    const src = read('src/pages/transactions/add.vue')
    expect(src.includes("import type { SideEffectWarning } from '@/services/journal-entry-builder'")).toBe(true)
    expect(src.includes('let sideEffectWarnings: SideEffectWarning[] = []')).toBe(true)
  })
})
