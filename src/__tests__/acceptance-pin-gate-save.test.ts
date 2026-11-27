/**
 * 审查 E 的 P0 回归锁：应用锁必须真的挡住 DOM，落盘失败必须可见，PIN 记录残缺必须 fail-closed。
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')

describe('审查 E：应用锁与落盘可见性', () => {
  it('E-P0-1 router-view 只在 ready 状态挂载（locked 不能落进 v-else）', () => {
    const src = read('src/App.vue')
    const tpl = src.slice(0, src.indexOf('</template>'))

    // 每个非 ready 状态都必须有显式分支，否则就会落进 v-else 把路由挂起来
    for (const s of ['booting', 'locked', 'locked-out', 'error']) {
      expect(tpl).toContain(`status === '${s}'`)
    }

    // router-view 必须位于最后一个 v-else 之后（此时只剩 ready）
    const routerViewIdx = tpl.indexOf('<router-view />')
    const lastElseIdx = tpl.lastIndexOf('<template v-else>')
    expect(routerViewIdx).toBeGreaterThan(-1)
    expect(lastElseIdx).toBeGreaterThan(-1)
    expect(routerViewIdx).toBeGreaterThan(lastElseIdx)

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
    expect(src).toMatch(/if \(state\.corrupted\) return false/)
    // 不能再出现"只有一半就当成未启用"的分支
    expect(src).not.toMatch(/\n\s*if \(hash \|\| salt\)\s*return \{ enabled: false \}/)
  })

  it('E-P2 启动失败必须进显式错误页，不能吞掉后进 ready', () => {
    const src = read('src/App.vue')
    expect(src).toContain(`status.value = 'error'`)
    expect(src).toContain('bootError.value')
    expect(src).toContain('无法打开账本')
  })
})
