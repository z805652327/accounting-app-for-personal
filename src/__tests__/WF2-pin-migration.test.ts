/**
 * WF2 — 应用锁 PIN 迁移跟进（security.vue / export.vue / settings/index.vue）
 *
 * WP-F1 把 PIN 从明文 `app_pin` 迁到 `app_pin_hash` + `app_pin_salt`。三个页面必须跟上：
 *  1. security.vue：读写都走 `isPinEnabled` / `setPin` / `clearPin`（只删明文会残留哈希 → 关不掉锁）；
 *  2. export.vue：`checkPin()` 用 `isPinEnabled` + `verifyPinFromDb`（迁移后明文行不存在，
 *     旧的 `!row?.value` 恒真 → 导出等于没有密码）；
 *  3. settings/index.vue：「恢复出厂设置」第三次确认必须 `editable` 且校验输入内容。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { TestDatabase } from './setup'
import {
  PIN_HASH_KEY, PIN_SALT_KEY, LEGACY_PIN_KEY,
  clearPin, isPinEnabled, readPinState, setPin, verifyPinFromDb,
} from '@/stores/security'
import { RESET_CONFIRM_WORD, isResetConfirmed } from '@/pages/settings/reset-confirm'

const SRC = {
  security: resolve(process.cwd(), 'src/pages/settings/security.vue'),
  export: resolve(process.cwd(), 'src/pages/settings/export.vue'),
  settingsIndex: resolve(process.cwd(), 'src/pages/settings/index.vue'),
}
const read = (p: string) => readFileSync(p, 'utf8')

let db: TestDatabase

beforeEach(async () => {
  db = new TestDatabase()
  await db.init()
})

afterEach(async () => {
  await db.close()
})

async function settingRow(key: string): Promise<string | null> {
  const row = await db.queryOne<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', [key])
  return row?.value ?? null
}

describe('迁移后的存储行为（三个页面依赖的语义）', () => {
  it('setPin 只写 hash+salt，不再留明文 app_pin', async () => {
    const rec = await setPin(db, '123456')
    expect(rec.hash.length).toBe(64)
    expect(rec.salt.length).toBe(32)

    expect(await settingRow(LEGACY_PIN_KEY)).toBe(null)
    expect(await settingRow(PIN_HASH_KEY)).toBe(rec.hash)
    expect(await settingRow(PIN_SALT_KEY)).toBe(rec.salt)
    expect(await isPinEnabled(db)).toBe(true)
  })

  it('迁移后：明文行不存在，但 isPinEnabled 仍为 true（旧 checkPin 会误判「没密码」）', async () => {
    await setPin(db, '654321')
    // 这正是 export.vue 旧实现 `if (!row?.value) return true` 的失效点
    expect(await settingRow(LEGACY_PIN_KEY)).toBe(null)
    expect(await isPinEnabled(db)).toBe(true)
    expect(await verifyPinFromDb(db, '654321')).toBe(true)
    expect(await verifyPinFromDb(db, '000000')).toBe(false)
  })

  it('旧明文 PIN 仍可校验，通过后自动升级为哈希', async () => {
    await db.execute('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [LEGACY_PIN_KEY, '111111'])
    expect((await readPinState(db)).enabled).toBe(true)
    expect(((await readPinState(db)) as any).legacy).toBe(true)
    expect(await verifyPinFromDb(db, '000000')).toBe(false)

    expect(await verifyPinFromDb(db, '111111')).toBe(true)
    // 升级后：明文删除、哈希写入、仍然锁着
    expect(await settingRow(LEGACY_PIN_KEY)).toBe(null)
    expect(await settingRow(PIN_HASH_KEY)).not.toBe(null)
    expect(await isPinEnabled(db)).toBe(true)
    expect(await verifyPinFromDb(db, '111111')).toBe(true)
  })

  it('clearPin（关闭应用锁）必须把三个 key 都删掉', async () => {
    await setPin(db, '123456')
    expect(await isPinEnabled(db)).toBe(true)

    await clearPin(db)

    expect(await settingRow(PIN_HASH_KEY)).toBe(null)
    expect(await settingRow(PIN_SALT_KEY)).toBe(null)
    expect(await settingRow(LEGACY_PIN_KEY)).toBe(null)
    expect(await isPinEnabled(db)).toBe(false)
    // 未设 PIN 时校验视为通过（放行），不再把用户挡在门外
    expect(await verifyPinFromDb(db, '随便什么')).toBe(true)
  })

  it('隐藏坑复现：只删明文 → 哈希残留 → 应用锁关不掉', async () => {
    await setPin(db, '123456')
    // 旧 security.vue 的写法
    await db.execute("DELETE FROM app_settings WHERE key = 'app_pin'")
    expect(await isPinEnabled(db)).toBe(true) // 依然锁着 —— 这就是必须改用 clearPin 的原因
  })
})

describe('security.vue 源码：不再直接写明文 app_pin', () => {
  const src = read(SRC.security)

  it('使用 isPinEnabled / setPin / clearPin', () => {
    expect(src).toContain('isPinEnabled')
    expect(src).toMatch(/await setPin\(db, pin\.value\)/)
    expect(src).toMatch(/await clearPin\(db\)/)
  })

  it('没有明文写入 / 明文读取残留', () => {
    expect(src).not.toContain("'app_pin', ?")
    expect(src).not.toContain("key = 'app_pin'")
    expect(src).not.toContain("key = 'app_pin'`")
    expect(src).not.toContain('!!row?.value')
    expect(src).not.toMatch(/INSERT OR REPLACE INTO app_settings/)
    expect(src).not.toMatch(/DELETE FROM app_settings/)
  })

  it('开关关闭时同时清理 hasPin/enabled 状态', () => {
    expect(src).toContain('hasPin.value = false')
    expect(src).toContain('enabled.value = false')
  })
})

describe('export.vue 源码：密码校验走迁移后的 API', () => {
  const src = read(SRC.export)

  it('checkPin 用 isPinEnabled + verifyPinFromDb', () => {
    expect(src).toContain('isPinEnabled')
    expect(src).toContain('verifyPinFromDb')
    expect(src).toMatch(/if \(!await isPinEnabled\(db\)\) return true/)
  })

  it('不再直接比对明文 row.value', () => {
    expect(src).not.toContain('row.value')
    expect(src).not.toContain("key = 'app_pin'")
    expect(src).not.toContain('SELECT value FROM app_settings')
  })

  it('仍然使用 editable 弹窗并读 res.content', () => {
    expect(src).toContain('editable: true')
    expect(src).toContain('res.content')
  })
})

describe('settings/index.vue：清空数据第三次确认必须真输入', () => {
  const src = read(SRC.settingsIndex)

  it('第三次确认带 editable + placeholderText', () => {
    const third = src.slice(src.indexOf('最终确认'))
    expect(third).toContain('editable: true')
    expect(third).toContain('placeholderText')
    expect(third).toContain('RESET_CONFIRM_WORD')
  })

  it('校验输入内容，不匹配就中止', () => {
    expect(src).toContain('isResetConfirmed(res3.content)')
    expect(src).toContain('输入不匹配，已取消')
    expect(src).toContain("from './reset-confirm'")
  })

  it('isResetConfirmed 只认「确认清空」', () => {
    expect(isResetConfirmed('确认清空')).toBe(true)
    expect(isResetConfirmed(' 确认清空 ')).toBe(true)
    expect(isResetConfirmed('清空')).toBe(false)
    expect(isResetConfirmed('确认清空啊')).toBe(false)
    expect(isResetConfirmed('')).toBe(false)
    expect(isResetConfirmed(null)).toBe(false)
    expect(isResetConfirmed(undefined)).toBe(false)
    expect(RESET_CONFIRM_WORD).toBe('确认清空')
  })
})
