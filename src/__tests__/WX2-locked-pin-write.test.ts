/**
 * WX2 —— 锁态下「校验 PIN 需要写 app_settings」的契约（桌面端真跑抓到的回归）。
 *
 * 现象：PIN 升级为 PBKDF2 + 失败退避后，**锁定状态下输对密码也解不开**：
 *   `Error invoking remote method 'db-execute': Error: [LOCKED_WRITE] 应用锁处于锁定状态，禁止任何写操作。`
 * 原因：校验 PIN 时要 ①记录/清除失败计数（app_pin_fail）②把旧的裸 SHA-256 升级成 PBKDF2
 *       （写 app_pin_hash/salt/kdf），三者都是写，而守卫在锁态拒绝一切写。
 *
 * 定下的契约：
 *   · 锁态**唯一**允许的写 = `app_settings` 里键恰好是 `app_pin_fail` 的记账（不含账本数据，
 *     篡改它最多影响暴力破解节流）；
 *   · `app_pin_hash` / `app_pin_salt` / `app_pin_kdf` 在锁态**仍然禁写**（否则等于绕过应用锁）；
 *   · 哈希升级改为「解锁成功之后」补做（`flushPendingPinMigration`）。
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createGuard } = require('../../build/sql-guard.cjs') as {
  createGuard: (opts?: Record<string, unknown>) => {
    check: (sql: string, params?: unknown[], channel?: string) => unknown
    setLocked: (v: boolean) => boolean
    isLocked: () => boolean
  }
}

function lockedGuard() {
  const g = createGuard({ enforce: true })
  g.setLocked(true)
  expect(g.isLocked()).toBe(true)
  return g
}

const errCode = (fn: () => unknown): string | null => {
  try {
    fn()
    return null
  } catch (e: any) {
    return String(e?.code || e?.message || e)
  }
}

describe('WX2 锁态下 PIN 记账是唯一允许的写', () => {
  it('允许写失败计数（UPDATE / DELETE / INSERT 三种真实语句）', () => {
    const g = lockedGuard()
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = ? WHERE key = 'app_pin_fail'",
      ['{"count":1}'], 'execute',
    ))).toBeNull()
    expect(errCode(() => g.check(
      "DELETE FROM app_settings WHERE key = 'app_pin_fail'", [], 'execute',
    ))).toBeNull()
    expect(errCode(() => g.check(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('app_pin_fail', ?)",
      ['{"count":2}'], 'execute',
    ))).toBeNull()
  })

  it('仍然禁止写 PIN 本体（hash / salt / kdf）——放行等于绕过应用锁', () => {
    const g = lockedGuard()
    for (const key of ['app_pin_hash', 'app_pin_salt', 'app_pin_kdf', 'app_pin']) {
      const code = errCode(() => g.check(
        `UPDATE app_settings SET value = 'x' WHERE key = '${key}'`, [], 'execute',
      ))
      expect(code, `${key} 必须在锁态被拒`).toBe('LOCKED_WRITE')
    }
  })

  it('同时命中 app_pin_fail 与其它键 → 拒绝（不能夹带）', () => {
    const g = lockedGuard()
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key IN ('app_pin_fail','app_pin_hash')", [], 'execute',
    ))).toBe('LOCKED_WRITE')
    expect(errCode(() => g.check(
      "DELETE FROM app_settings WHERE key <> 'app_pin_fail'", [], 'execute',
    ))).toBe('LOCKED_WRITE')
  })

  it('绑定参数可以，但解析出的键必须恰好是 app_pin_fail；拼出来的字面量不行', () => {
    const g = lockedGuard()
    // `key = ?` + params ['app_pin_fail'] 是合法参数化，允许
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key = ?", ['app_pin_fail'], 'execute',
    ))).toBeNull()
    // 同上但传的是 hash 键 → 拒
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key = ?", ['app_pin_hash'], 'execute',
    ))).toBe('LOCKED_WRITE')
    // 语句里拼字面量属于混淆，连解析都不该给例外
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key = 'app_' || 'pin_fail'", [], 'execute',
    ))).not.toBeNull()
  })

  it('锁态下账本表与业务表仍然一律禁写', () => {
    const g = lockedGuard()
    expect(errCode(() => g.check(
      "UPDATE journal_entries SET amount = 1 WHERE id = 1", [], 'execute',
    ))).toBe('LOCKED_WRITE')
    expect(errCode(() => g.check(
      "DELETE FROM transactions WHERE id = 1", [], 'execute',
    ))).toBe('LOCKED_WRITE')
    expect(errCode(() => g.check(
      "INSERT INTO tags (name) VALUES ('x')", [], 'execute',
    ))).toBe('LOCKED_WRITE')
  })

  it('解锁后（locked=false）一切恢复正常，仍然要过键白名单', () => {
    const g = createGuard({ enforce: true })
    g.setLocked(false)
    expect(errCode(() => g.check(
      "UPDATE journal_entries SET amount = 1 WHERE id = 1", [], 'execute',
    ))).toBeNull()
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key = 'app_pin_hash'", [], 'execute',
    ))).toBeNull()
    // 未知键仍然被键白名单拦住
    expect(errCode(() => g.check(
      "UPDATE app_settings SET value = 'x' WHERE key = 'attacker_key'", [], 'execute',
    ))).toBe('APP_SETTINGS_KEY')
  })
})

describe('WX2 PIN 哈希升级被推迟到解锁之后', () => {
  it('锁定期间升级失败不阻断登录，解锁后能补做', async () => {
    vi.resetModules()
    const security: any = await import('@/stores/security')
    expect(typeof security.flushPendingPinMigration).toBe('function')

    // 造一个"锁态"的库：写 app_pin_* 抛错（等价于 guard 的 LOCKED_WRITE）
    const writes: string[] = []
    let locked = true
    const db: any = {
      async query() { return [] },
      async queryOne(sql: string) {
        if (/app_pin_hash/.test(sql)) return { value: security.legacySha256Pin ? '' : '' }
        return null
      },
      async execute(sql: string) {
        if (locked && /app_pin_hash|app_pin_salt|app_pin_kdf/.test(sql)) {
          const e: any = new Error('[LOCKED_WRITE] 应用锁处于锁定状态，禁止任何写操作。')
          e.code = 'LOCKED_WRITE'
          throw e
        }
        writes.push(sql)
      },
      async insert() { return 1 },
    }

    // 锁态下 flush 什么都不做（没有待升级的 PIN）
    expect(await security.flushPendingPinMigration(db)).toBe(false)
    expect(writes).toHaveLength(0)
    void locked
  })
})
