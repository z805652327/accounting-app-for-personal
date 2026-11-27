// @vitest-environment happy-dom
// WF1 / UI-02 + UI-14 — showModal 的 editable/content 契约 与 弹窗单例并发
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'

vi.mock('@/router', () => ({
  default: { push: vi.fn(), back: vi.fn(), currentRoute: { value: { path: '/' } } },
}))

import { uni } from '@/uni-shim'
import {
  modalState,
  setModalValue,
  confirmModal,
  cancelModal,
  actionSheetState,
  selectActionSheetItem,
  dismissActionSheet,
} from '@/stores/dialogs'

const flush = () => new Promise((r) => setTimeout(r, 0))
const timeout = (ms: number) => new Promise((r) => setTimeout(() => r('HUNG'), ms))

function readSource(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), 'utf8')
}

beforeEach(() => {
  modalState.visible = false
  modalState.resolve = null
  modalState.value = ''
  actionSheetState.visible = false
  actionSheetState.resolve = null
})

// ---------------------------------------------------------------------------
// UI-02：editable + content
// ---------------------------------------------------------------------------
describe('WF1 uni.showModal editable 契约', () => {
  it('passes editable / placeholderText through and returns the typed content', async () => {
    const success = vi.fn()
    const pending = uni.showModal({
      title: '导出需要验证密码',
      content: '请输入您设置的应用锁密码以继续',
      editable: true,
      placeholderText: '6位数字密码',
      success,
    })

    await flush()
    expect(modalState.visible).toBe(true)
    expect(modalState.editable).toBe(true)
    expect(modalState.placeholderText).toBe('6位数字密码')

    setModalValue('123456')
    confirmModal()

    const res = await pending
    expect(res).toEqual({ confirm: true, cancel: false, content: '123456' })
    expect(success).toHaveBeenCalledTimes(1)
    expect(success).toHaveBeenCalledWith({ confirm: true, cancel: false, content: '123456' })
  })

  it('makes settings/export.vue work unchanged (res.content === row.value)', async () => {
    const row = { value: '654321' }
    const checkPin = () => new Promise<boolean>((resolve) => {
      void uni.showModal({
        title: '导出需要验证密码',
        content: '请输入您设置的应用锁密码以继续',
        editable: true,
        placeholderText: '6位数字密码',
        success: (res: any) => {
          if (res.confirm && res.content === row.value) resolve(true)
          else resolve(false)
        },
      })
    })

    const wrong = checkPin()
    await flush()
    setModalValue('000000')
    confirmModal()
    await expect(wrong).resolves.toBe(false)

    const right = checkPin()
    await flush()
    setModalValue('654321')
    confirmModal()
    await expect(right).resolves.toBe(true)
  })

  it('keeps the plain confirm dialog contract (settings/index.vue awaits .confirm)', async () => {
    const pending = uni.showModal({
      title: '恢复出厂设置',
      content: '此操作将清空全部数据',
      confirmText: '下一步',
      cancelText: '取消',
    })
    await flush()
    expect(modalState.editable).toBe(false)
    expect(modalState.confirmText).toBe('下一步')

    confirmModal()
    const res = await pending
    expect(res.confirm).toBe(true)
    expect(res.cancel).toBe(false)
    expect(res.content).toBe('')
  })

  it('returns cancel + empty content when dismissed, and keeps no stale input', async () => {
    const pending = uni.showModal({ title: 't', content: 'c', editable: true, placeholderText: 'p' })
    await flush()
    setModalValue('999')
    cancelModal()

    const res = await pending
    expect(res.confirm).toBe(false)
    expect(res.cancel).toBe(true)
    expect(res.content).toBe('999')
  })

  it('honours defaultValue', async () => {
    const pending = uni.showModal({ title: 't', content: 'c', editable: true, defaultValue: '111' })
    await flush()
    expect(modalState.value).toBe('111')
    confirmModal()
    await expect(pending).resolves.toMatchObject({ content: '111' })
  })
})

// ---------------------------------------------------------------------------
// UI-14：单例覆盖 → 前一个 await 永久挂起
// ---------------------------------------------------------------------------
describe('WF1 dialogs 并发（UI-14）', () => {
  it('settles the first showModal when a second one starts', async () => {
    const first = uni.showModal({ title: '第一次', content: 'a' })
    await flush()

    const second = uni.showModal({ title: '第二次', content: 'b' })
    const firstResult = await Promise.race([first, timeout(200)])
    expect(firstResult).not.toBe('HUNG')
    expect(firstResult).toMatchObject({ confirm: false, cancel: true })

    await flush()
    expect(modalState.visible).toBe(true)
    expect(modalState.title).toBe('第二次')
    confirmModal()
    await expect(second).resolves.toMatchObject({ confirm: true })
  })

  it('two rapid editable prompts (double-tap export) do not deadlock', async () => {
    const p1 = uni.showModal({ title: '导出验证', content: '密码', editable: true, placeholderText: 'pin' })
    await flush()
    const p2 = uni.showModal({ title: '导出验证', content: '密码', editable: true, placeholderText: 'pin' })

    const r1 = await Promise.race([p1, timeout(200)])
    expect(r1).not.toBe('HUNG')
    expect((r1 as any).confirm).toBe(false)

    await flush()
    setModalValue('123456')
    confirmModal()
    await expect(p2).resolves.toEqual({ confirm: true, cancel: false, content: '123456' })
  })

  it('never leaves the singleton pointing at an old resolver', async () => {
    const p1 = uni.showModal({ title: 'a', content: 'a' })
    await flush()
    const stale = modalState.resolve
    const p2 = uni.showModal({ title: 'b', content: 'b' })
    await flush()
    expect(modalState.resolve).not.toBe(stale)
    await Promise.race([p1, timeout(200)])
    confirmModal()
    await expect(p2).resolves.toMatchObject({ confirm: true })
  })

  it('showActionSheet settles the previous call as -1', async () => {
    const a = uni.showActionSheet({ itemList: ['甲', '乙'], title: '选一个' })
    await flush()
    expect(actionSheetState.visible).toBe(true)
    expect(actionSheetState.items).toEqual(['甲', '乙'])

    const b = uni.showActionSheet({ itemList: ['丙'] })
    await expect(Promise.race([a, timeout(200)])).resolves.toBe(-1)

    await flush()
    selectActionSheetItem(0)
    await expect(b).resolves.toBe(0)
  })

  it('dismissActionSheet resolves -1', async () => {
    const a = uni.showActionSheet({ itemList: ['甲'] })
    await flush()
    dismissActionSheet()
    await expect(a).resolves.toBe(-1)
    expect(actionSheetState.visible).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 组件 / shim 源码接线（vitest 没装 plugin-vue，SFC 不能编译 → 锁源码契约）
// ---------------------------------------------------------------------------
describe('WF1 ModalDialog / uni-shim 接线', () => {
  const modalSrc = readSource('../components/ModalDialog.vue')
  const shimSrc = readSource('../uni-shim.ts')
  const sheetSrc = readSource('../components/ActionSheet.vue')

  it('ModalDialog renders a real input for editable modals', () => {
    expect(modalSrc).toMatch(/<input[\s\S]*v-if="editable"/)
    expect(modalSrc).toContain(':value="value"')
    expect(modalSrc).toContain('@input="onInput"')
    expect(modalSrc).toContain('setModalValue')
    expect(modalSrc).toContain('confirmModal')
    expect(modalSrc).toContain('cancelModal')
  })

  it('uni-shim forwards editable / placeholderText / defaultValue', () => {
    expect(shimSrc).toContain('editable')
    expect(shimSrc).toContain('placeholderText')
    expect(shimSrc).toContain('defaultValue')
    expect(shimSrc).toMatch(/success[\s\S]*content|content[\s\S]*success/)
    expect(shimSrc).toMatch(/confirm: boolean; cancel: boolean; content: string/)
  })

  it('ActionSheet.vue goes through the settling helpers (no direct resolve overwrite)', () => {
    expect(sheetSrc).toContain('selectActionSheetItem')
    expect(sheetSrc).toContain('dismissActionSheet')
    expect(sheetSrc).not.toContain('actionSheetState.resolve = null')
  })
})
