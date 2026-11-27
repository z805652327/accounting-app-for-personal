/**
 * WI2 — 把主进程的「应用锁只读模式」接到渲染端（WP-G 留了能力，原来没人调）。
 *
 * 主进程 `db-lock-state` IPC：`guard.setLocked(true)` 之后只放行
 * `SELECT … FROM app_settings`，业务表读取与一切写操作都被拒绝。
 * 渲染端要在「PIN 闸门显示前」置 true、「校验通过后」置 false，并补上
 * `markBootstrapComplete()` 关掉 60s DDL 宽限窗口。
 *
 * 这些方法是**可选**的（只有 Electron 端实现），所以走鸭子类型，不改 IDatabase。
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  syncDbLockState,
  markDbBootstrapComplete,
} from '@/stores/security'
import type { IDatabase } from '@/database'
import { ElectronDatabase } from '@/database/sqlite-electron'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const appSrc = read('src/App.vue')
const script = appSrc.slice(appSrc.indexOf('<script setup'))

/** 最小 IDatabase 替身；setLockState/markBootstrapComplete 按需挂 */
function fakeDb(extra: Record<string, unknown> = {}): IDatabase {
  return {
    init: async () => {},
    close: async () => {},
    execute: async () => {},
    query: async () => [],
    queryOne: async () => null,
    insert: async () => 0,
    transaction: async (fn: () => Promise<unknown>) => fn(),
    ...extra,
  } as unknown as IDatabase
}

describe('WI2 syncDbLockState（Electron 只读模式接线）', () => {
  it('有 setLockState 时透传 true/false 并返回 true', async () => {
    const setLockState = vi.fn(async () => true)
    const db = fakeDb({ setLockState })

    await expect(syncDbLockState(db, true)).resolves.toBe(true)
    await expect(syncDbLockState(db, false)).resolves.toBe(true)
    expect(setLockState.mock.calls).toEqual([[true], [false]])
  })

  it('非 Electron 端（没有该方法）静默 no-op，返回 false 且不抛', async () => {
    const db = fakeDb()
    await expect(syncDbLockState(db, true)).resolves.toBe(false)
  })

  it('主进程 IPC 失败不能拖垮 UI：吞异常并返回 false', async () => {
    const db = fakeDb({ setLockState: async () => { throw new Error('no bridge') } })
    await expect(syncDbLockState(db, true)).resolves.toBe(false)
  })

  it('db 为 null/undefined 时安全返回 false', async () => {
    await expect(syncDbLockState(null, true)).resolves.toBe(false)
    await expect(syncDbLockState(undefined, false)).resolves.toBe(false)
  })

  it('markDbBootstrapComplete 同样走鸭子类型', async () => {
    const mark = vi.fn(async () => ({ ddlWindowOpen: false, locked: false }))
    const db = fakeDb({ markBootstrapComplete: mark })
    await expect(markDbBootstrapComplete(db)).resolves.toBe(true)
    expect(mark).toHaveBeenCalledTimes(1)

    await expect(markDbBootstrapComplete(fakeDb())).resolves.toBe(false)
    await expect(
      markDbBootstrapComplete(fakeDb({ markBootstrapComplete: async () => { throw new Error('x') } })),
    ).resolves.toBe(false)
    await expect(markDbBootstrapComplete(null)).resolves.toBe(false)
  })

  it('ElectronDatabase 真的实现了这两个方法（不是我们凭空造的 API）', () => {
    expect(typeof ElectronDatabase.prototype.setLockState).toBe('function')
    expect(typeof ElectronDatabase.prototype.markBootstrapComplete).toBe('function')
  })

  it('preload / 主进程侧的 IPC 契约确实存在', () => {
    const preload = read('electron/preload.js')
    const main = read('build/electron-main.cjs')
    expect(preload).toContain('setLockState')
    expect(preload).toContain('db-lock-state')
    expect(main).toContain("ipcMain.handle('db-lock-state'")
    expect(main).toContain('guard.setLocked(')
  })
})

describe('WI2 App.vue 的接线顺序', () => {
  it('启动：闸门显示前先置 locked=true，校验通过后置 false', () => {
    const bootstrapBlock = script.slice(
      script.indexOf('async function bootstrap()'),
      script.indexOf('const relock ='),
    )
    const lockIdx = bootstrapBlock.indexOf('await syncDbLockState(db, true)')
    const gateIdx = bootstrapBlock.indexOf('await requestPinUnlock()')
    const unlockIdx = bootstrapBlock.indexOf('await syncDbLockState(db, false)')

    expect(lockIdx).toBeGreaterThan(-1)
    expect(gateIdx).toBeGreaterThan(lockIdx)   // 先关写，再弹输入框
    expect(unlockIdx).toBeGreaterThan(gateIdx)  // 解锁后才放开
  })

  it('首屏初始化完成后关闭主进程的 DDL 宽限窗口', () => {
    const bootstrapBlock = script.slice(
      script.indexOf('async function bootstrap()'),
      script.indexOf('const relock ='),
    )
    const initIdx = bootstrapBlock.indexOf('await initAfterUnlock(db)')
    const completeIdx = bootstrapBlock.indexOf('await markDbBootstrapComplete(db)')
    expect(initIdx).toBeGreaterThan(-1)
    expect(completeIdx).toBeGreaterThan(initIdx)
  })

  it('切后台重锁（lockApp）同样先置 true、解锁后置 false', () => {
    const lockAppBlock = script.slice(
      script.indexOf('async function lockApp()'),
      script.indexOf('async function retryBoot()'),
    )
    expect(lockAppBlock).toContain('await syncDbLockState(dbRef, true)')
    expect(lockAppBlock).toContain('await requestPinUnlock()')
    expect(lockAppBlock).toContain('await syncDbLockState(dbRef, false)')
  })

  it('retryUnlock 也补了解锁后的放开与 bootstrap 完成信号', () => {
    const retryBlock = script.slice(script.indexOf('async function retryUnlock()'))
    expect(retryBlock).toContain('await syncDbLockState(dbRef, false)')
    expect(retryBlock).toContain('await markDbBootstrapComplete(dbRef)')
  })
})
