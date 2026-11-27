/**
 * WF3 · UI-13 回归测试
 *
 * accounts/detail.vue: onLoad 里直接 accountStore.getById(id)，但 store 还是空的
 *   → 打开就空白。必须先 await accountStore.load()。
 * accounts/index.vue: 弹窗状态不重置（上次选的账户带过来）、没有提交锁
 *   （双击建两个账户）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const repo = (p: string) => readFileSync(`${SRC}/pages/${p}`, 'utf8')

function extractBody(text: string, name: string): string {
  const decl = text.indexOf(`function ${name}(`)
  expect(decl, `源码里找不到 function ${name}(`).toBeGreaterThan(-1)
  const open = text.indexOf('{', decl)
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return text.slice(open + 1, i)
    }
  }
  throw new Error(`function ${name} 的花括号没配平`)
}

describe('UI-13 · 账户详情：先 load 再 getById', () => {
  const text = repo('accounts/detail.vue')

  it('onLoad 里 await accountStore.load() 在 getById 之前', () => {
    const idxLoad = text.indexOf('await accountStore.load()')
    const idxGet = text.indexOf('accountStore.getById(')
    expect(idxLoad, 'onLoad 里没有 await accountStore.load()').toBeGreaterThan(-1)
    expect(idxGet).toBeGreaterThan(-1)
    expect(idxLoad, 'load() 必须早于 getById()').toBeLessThan(idxGet)
  })

  it('account 取不到时有兜底提示并返回，不会停在空白页', () => {
    expect(text).toMatch(/if \(!account\.value\)/)
    expect(text).toMatch(/账户不存在或已删除/)
    expect(text).toMatch(/uni\.navigateBack\(\)/)
  })

  it('加载异常被捕获，不会抛到渲染层', () => {
    expect(text).toMatch(/Account detail load error/)
  })

  it('account 为空时删除动作有守卫（不会解引用 null）', () => {
    const body = extractBody(text, 'doDelete')
    expect(body).toMatch(/if \(!account\.value\)/)
  })
})

describe('UI-13 · 账户列表：弹窗状态重置 + 提交锁', () => {
  const text = repo('accounts/index.vue')

  it('blankAcc() 返回的是真正的空表单（真跑一遍）', () => {
    const body = extractBody(text, 'blankAcc').replace(/\s+as\s+[^,\n]+/g, '')
    const blankAcc = new Function(body) as () => Record<string, any>
    const a = blankAcc()

    expect(a.name).toBe('')
    expect(a.bankName).toBe('')
    expect(a.cardLastFour).toBe('')
    expect(a.notes).toBe('')
    expect(a.initialBalance).toBe('')
    expect(a.originalValue).toBe('')
    expect(a.residualValue).toBe('')
    expect(a.usefulMonths).toBe('')
    expect(a.subjectId).toBe(0)
    // 两次调用必须是两个独立对象，不能共享引用
    expect(blankAcc()).not.toBe(a)
  })

  it('resetForm 把名称/科目录入全部清空，且类型下拉与 accountType 对齐', () => {
    const body = extractBody(text, 'resetForm')
    expect(body).toMatch(/newAcc\.value = blankAcc\(\)/)
    expect(body).toMatch(/subjectIndex\.value = 0/)

    // typeIndex 必须指向 accountTypes 里 blankAcc 的默认类型，否则下拉显示的类型和实际不同
    const typesSrc = text.match(/const accountTypes = (\[[\s\S]*?\])/)
    expect(typesSrc, '找不到 accountTypes 常量').not.toBeNull()
    const accountTypes = new Function(`return ${typesSrc![1].replace(/\s+as\s+[^,\n]+/g, '')}`)() as string[]
    const blankType = (new Function(extractBody(text, 'blankAcc').replace(/\s+as\s+[^,\n]+/g, '')) as () => any)().accountType
    const expectedIdx = accountTypes.indexOf(blankType)
    expect(expectedIdx, `${blankType} 不在 accountTypes 里`).toBeGreaterThan(-1)
    expect(body, `resetForm 应该把 typeIndex 设成 ${expectedIdx}`).toMatch(
      new RegExp(`typeIndex\\.value = ${expectedIdx}\\b`)
    )
  })

  it('openAddPopup 打开前先 resetForm（上次选的账户不会带过来）', () => {
    const body = extractBody(text, 'openAddPopup')
    expect(body).toMatch(/resetForm\(\)/)
    const idxReset = body.indexOf('resetForm()')
    const idxOpen = body.indexOf('showAdd.value = true')
    expect(idxReset).toBeGreaterThan(-1)
    expect(idxOpen).toBeGreaterThan(-1)
    expect(idxReset, 'resetForm 必须在 showAdd 打开之前').toBeLessThan(idxOpen)
  })

  it('addAccount 有提交锁（双击不会建两个账户）', () => {
    const body = extractBody(text, 'addAccount')
    expect(body).toMatch(/if \(saving\.value\) return/)
    const idxGuard = body.indexOf('if (saving.value) return')
    const idxCreate = body.indexOf('accountStore.create')
    expect(idxGuard).toBeGreaterThan(-1)
    expect(idxCreate).toBeGreaterThan(-1)
    expect(idxGuard, '守卫必须在 create 之前').toBeLessThan(idxCreate)
    // 必须真的加锁 + 解锁
    expect(body).toMatch(/saving\.value = true/)
    expect(body).toMatch(/finally\s*\{[\s\S]*saving\.value = false/)
  })

  it('提交按钮绑定 loading/disabled，双击点不动', () => {
    expect(text).toMatch(/@click="addAccount"\s+:loading="saving"\s+:disabled="saving"/)
  })

  it('名称为空直接拒绝，不再创建无名账户', () => {
    const body = extractBody(text, 'addAccount')
    expect(body).toMatch(/if \(!newAcc\.value\.name\.trim\(\)\)/)
  })

  it('创建成功后关闭弹窗并重置表单', () => {
    const body = extractBody(text, 'addAccount')
    const idxClose = body.indexOf('showAdd.value = false')
    expect(idxClose).toBeGreaterThan(-1)
    expect(body.indexOf('resetForm()', idxClose)).toBeGreaterThan(idxClose)
  })

  it('onShow 会加载账户与科目（否则科目下拉为空、subjectId 恒为 0）', () => {
    expect(text).toMatch(/await Promise\.all\(\[accountStore\.load\(\), subjectStore\.load\(\)\]\)/)
  })
})
