/**
 * 审查 E 的 P0 回归锁：应用锁必须真的挡住 DOM，落盘失败必须可见，PIN 记录残缺必须 fail-closed。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('审查 E：应用锁与落盘可见性', () => {
  it('E-P0-1 router-view 只在 ready 状态挂载（locked 不能落进兜底分支）', () => {
    const src = read('src/App.vue')
    // 注意：模板里有嵌套 <template v-else-if>，不能用 indexOf('</template>') 截断
    const tpl = src.slice(0, src.indexOf('<script setup'))

    // 每个非 ready 状态都必须有显式分支，否则就会落进兜底把路由挂起来
    for (const s of ['booting', 'locked', 'locked-out', 'error']) {
      expect(tpl).toContain(`status === '${s}'`)
    }

    // WI2：账本分支改成显式判据 shouldRenderLedger(status)，而不是裸 v-else。
    // （以后新增状态忘了登记 → 落到空兜底，不会静默渲染账本）
    expect(tpl).toContain('shouldRenderLedger(status)')
    expect(tpl).not.toMatch(/<template\s+v-else\s*>/)

    const routerViewIdx = tpl.indexOf('<router-view />')
    const gateIdx = tpl.indexOf('shouldRenderLedger(status)')
    expect(routerViewIdx).toBeGreaterThan(-1)
    expect(gateIdx).toBeGreaterThan(-1)
    expect(routerViewIdx).toBeGreaterThan(gateIdx)

    // 未知状态的兜底分支里绝不能出现 router-view
    const fallbackStart = tpl.indexOf('data-gate="unknown"')
    expect(fallbackStart).toBeGreaterThan(-1)
    const fallback = tpl.slice(fallbackStart, tpl.indexOf('<PinDialog'))
    expect(fallback).not.toContain('router-view')

    // locked 分支里绝不能出现 router-view，也不含任何账目容器
    const lockedStart = tpl.indexOf(`status === 'locked'`)
    const lockedEnd = tpl.indexOf('</div>', tpl.indexOf('请输入密码解锁'))
    const lockedBlock = tpl.slice(lockedStart, lockedEnd)
    expect(lockedBlock).not.toContain('router-view')
  })

  it('E-P0-2 落盘失败事件真的有人监听，并且有可见提示', () => {
    const app = read('src/App.vue')
    expect(app).toContain("addEventListener('finbook:save-failed'")
    expect(app).toContain('saveFailed.value = true')
    expect(app).toContain('save-banner')
    expect(app).toContain('本地保存失败')

    // 两端数据库都要真的派发这个事件
    for (const f of ['src/database/sqlite-h5.ts', 'src/database/sqlite-capacitor.ts']) {
      expect(read(f)).toContain('finbook:save-failed')
    }
  })

  it('E-P1 PIN 记录残缺必须 fail-closed（删 salt 不能让锁消失）', () => {
    const src = read('src/stores/security.ts')
    expect(src).toContain('corrupted: true')
    expect(src).toMatch(/if \(hash \|\| salt\)/)
    // R5 起校验逻辑收敛到 verifyPinFromDbDetailed：corrupted 分支必须落到「不放行」，
    // 不能再写成 `if (state.corrupted) return false` 那种单行形态，所以按语义断言。
    // 行为级锁在 src/__tests__/WI3-pin-kdf.test.ts 的「fail-closed 语义不许退化」三条。
    expect(src).toMatch(/state\.corrupted\)\s*\{[\s\S]{0,240}?ok = false/)
    // 不能再出现"只有一半就当成未启用"的分支
    expect(src).not.toMatch(/\n\s*if \(hash \|\| salt\)\s*return \{ enabled: false \}/)
    // KDF 加固后仍然不允许把明文 PIN 当密码直接比对（必须有哈希校验路径）
    expect(src).toMatch(/verifyPin\(input, state\.record, state\.kdf\)/)
  })

  it('E-P2 启动失败必须进显式错误页，不能吞掉后进 ready', () => {
    const src = read('src/App.vue')
    expect(src).toContain(`status.value = 'error'`)
    expect(src).toContain('bootError.value')
    expect(src).toContain('无法打开账本')
  })
})
