// @vitest-environment happy-dom
/**
 * WI2 — 「切后台超过 60 秒回前台立刻重锁」的回归锁。
 *
 * 覆盖：
 *   a) 隐藏 5 秒回来**不锁**（不误锁）
 *   b) 隐藏 90 秒回来**锁**
 *   c) 锁后 `document.body.innerText` 不含任何账本文本（gate + 控制器联合，真 DOM）
 *   d) PIN 未启用时不上锁
 *   e) 不做轮询：纯时间戳差，后台期间不产生任何定时器
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createApp, h, ref, nextTick } from 'vue'
import fs from 'node:fs'
import path from 'node:path'
import {
  BACKGROUND_LOCK_DELAY_MS,
  createBackgroundLockController,
  refreshPinEnabledFlag,
  shouldRelockOnResume,
  shouldRenderLedger,
} from '@/stores/security'
import type { AppGateStatus } from '@/stores/security'
import type { IDatabase } from '@/database'

const ROOT = path.resolve(__dirname, '../..')
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const appSrc = read('src/App.vue')

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-28T09:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('WI2 常量与纯判据', () => {
  it('阈值是可配置的导出常量（60 秒）', () => {
    expect(BACKGROUND_LOCK_DELAY_MS).toBe(60_000)
    expect(typeof BACKGROUND_LOCK_DELAY_MS).toBe('number')
  })

  it('shouldRelockOnResume：只在「隐藏时长 ≥ 阈值」时返回 true', () => {
    const t0 = 1_000_000
    expect(shouldRelockOnResume(null, t0)).toBe(false)
    expect(shouldRelockOnResume(undefined, t0)).toBe(false)
    expect(shouldRelockOnResume(t0, t0)).toBe(false)                 // 0ms
    expect(shouldRelockOnResume(t0, t0 + 59_999)).toBe(false)        // 差 1ms
    expect(shouldRelockOnResume(t0, t0 + 60_000)).toBe(true)         // 正好 60s
    expect(shouldRelockOnResume(t0, t0 + 90_000)).toBe(true)
    expect(shouldRelockOnResume(t0, t0 + 90_000, 120_000)).toBe(false) // 阈值可配置
    // 时钟被回拨（now < hiddenAt）不锁，否则会误锁
    expect(shouldRelockOnResume(t0, t0 - 5_000)).toBe(false)
    // 脏数据不炸
    expect(shouldRelockOnResume(Number.NaN, t0)).toBe(false)
    expect(shouldRelockOnResume(t0, Number.NaN)).toBe(false)
  })

  it('shouldRenderLedger 是 fail-closed 的：只有 ready 放行', () => {
    expect(shouldRenderLedger('ready')).toBe(true)
    const blocked: AppGateStatus[] = ['booting', 'locked', 'locked-out', 'error']
    for (const s of blocked) expect(shouldRenderLedger(s)).toBe(false)
    // 未来新增但忘了登记的状态同样不放行
    expect(shouldRenderLedger('relocking')).toBe(false)
    expect(shouldRenderLedger('')).toBe(false)
  })
})

describe('WI2-a 隐藏 5 秒回来不锁', () => {
  it('short hide → 不触发 onLock', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()
    vi.advanceTimersByTime(5_000)
    expect(c.hiddenFor()).toBe(5_000)

    expect(c.noteVisible()).toBe(false)
    expect(onLock).not.toHaveBeenCalled()
    expect(c.isHidden()).toBe(false)
  })

  it('多个短周期不会累加成「锁」', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    for (let i = 0; i < 5; i++) {
      c.noteHidden()
      vi.advanceTimersByTime(30_000) // 每次 30s，累计 150s
      expect(c.noteVisible()).toBe(false)
    }
    expect(onLock).not.toHaveBeenCalled()
  })
})

describe('WI2-b 隐藏 90 秒回来必须锁', () => {
  it('long hide → onLock 恰好一次', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()
    vi.advanceTimersByTime(90_000)

    expect(c.noteVisible()).toBe(true)
    expect(onLock).toHaveBeenCalledTimes(1)
    // 同一周期内不会重复上锁
    expect(c.noteVisible()).toBe(false)
    expect(onLock).toHaveBeenCalledTimes(1)
  })

  it('正好 60 秒（阈值边界）也锁', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })
    c.noteHidden()
    vi.advanceTimersByTime(BACKGROUND_LOCK_DELAY_MS)
    expect(c.noteVisible()).toBe(true)
    expect(onLock).toHaveBeenCalledTimes(1)
  })

  it('阈值可注入（例如测试里改成 1 秒）', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock, thresholdMs: 1_000 })
    c.noteHidden()
    vi.advanceTimersByTime(1_500)
    expect(c.noteVisible()).toBe(true)
  })
})

describe('WI2-d PIN 未启用时不上锁', () => {
  it('isEnabled=false → 隐藏 10 分钟也不锁', () => {
    const onLock = vi.fn()
    const enabled = ref(false)
    const c = createBackgroundLockController({ onLock, isEnabled: () => enabled.value })

    c.noteHidden()
    vi.advanceTimersByTime(600_000)
    expect(c.noteVisible()).toBe(false)
    expect(onLock).not.toHaveBeenCalled()
  })

  it('运行中开启 PIN 后立即生效', () => {
    const onLock = vi.fn()
    const enabled = ref(false)
    const c = createBackgroundLockController({ onLock, isEnabled: () => enabled.value })

    c.noteHidden()
    vi.advanceTimersByTime(90_000)
    enabled.value = true
    expect(c.noteVisible()).toBe(true)
    expect(onLock).toHaveBeenCalledTimes(1)
  })
})

describe('WI2-e 不轮询：纯时间戳差', () => {
  it('控制器从不注册定时器（后台期间 setInterval/setTimeout 调用数为 0）', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()
    vi.advanceTimersByTime(10 * 60_000) // 后台 10 分钟
    expect(vi.getTimerCount()).toBe(0)   // 没有挂起的定时器
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(setTimeoutSpy).not.toHaveBeenCalled()

    expect(c.noteVisible()).toBe(true)
    expect(onLock).toHaveBeenCalledTimes(1) // 一次性结算，不是每 N 秒触发
  })

  it('定时器被后台节流/冻结也不影响判定（时间戳跨越整个后台时长）', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })
    c.noteHidden()
    // 模拟「定时器在后台完全没跑」：一次性把时钟往前跳
    vi.setSystemTime(new Date('2026-11-28T09:05:00Z'))
    expect(c.hiddenFor()).toBe(300_000)
    expect(c.noteVisible()).toBe(true)
  })
})

describe('WI2-c 锁后 DOM 里没有任何账本文本', () => {
  /** 用 h() 复刻 App.vue 的分支：只有 shouldRenderLedger 为真才渲染账本内容 */
  function makeHarness(initial: AppGateStatus = 'ready', pinOn = true) {
    const status = ref<AppGateStatus>(initial)
    const pinEnabled = ref(pinOn)
    const relock = createBackgroundLockController({
      thresholdMs: BACKGROUND_LOCK_DELAY_MS,
      isEnabled: () => pinEnabled.value,
      onLock: () => { status.value = 'locked' },
    })
    const Ledger = {
      name: 'Ledger',
      setup: () => () => h('div', { class: 'ledger' }, ['房租 88.88', '工资 12000.00']),
    }
    const Host = {
      name: 'Host',
      setup: () => () => (shouldRenderLedger(status.value) ? h(Ledger) : h('div', { class: 'gate' }, '请输入密码解锁')),
    }
    const root = document.createElement('div')
    document.body.appendChild(root)
    const app = createApp(Host)
    app.mount(root)
    return { status, relock, app, root }
  }

  it('隐藏 90 秒回前台：账本文本从 DOM 里彻底消失，只剩解锁提示', async () => {
    const { relock } = makeHarness()
    expect(document.body.innerText).toContain('房租 88.88')

    relock.noteHidden()
    vi.advanceTimersByTime(90_000)
    relock.noteVisible()
    await nextTick()

    const text = document.body.innerText
    expect(text).not.toContain('房租')
    expect(text).not.toContain('88.88')
    expect(text).not.toContain('工资')
    expect(text).not.toContain('12000')
    expect(text).toContain('请输入密码解锁')
    // 账本容器节点本身也不在 DOM 里（不是靠 display:none 遮住）
    expect(document.querySelector('.ledger')).toBeNull()
  })

  it('隐藏 5 秒回前台：账本仍在 DOM 里（不误锁）', async () => {
    const { relock } = makeHarness()
    relock.noteHidden()
    vi.advanceTimersByTime(5_000)
    relock.noteVisible()
    await nextTick()
    expect(document.body.innerText).toContain('房租 88.88')
    expect(document.querySelector('.ledger')).not.toBeNull()
  })

  it('没设 PIN 时隐藏 90 秒：账本仍在', async () => {
    const { relock } = makeHarness('ready', false)
    relock.noteHidden()
    vi.advanceTimersByTime(90_000)
    relock.noteVisible()
    await nextTick()
    expect(document.body.innerText).toContain('房租 88.88')
  })
})

describe('WI2-f 多路事件双投递幂等（visibilitychange + appStateChange 同时来）', () => {
  it('noteHidden ×2 保留最早的时间戳（否则永远算不到阈值）', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()                    // T+0   ← visibilitychange
    vi.advanceTimersByTime(30_000)
    c.noteHidden()                    // T+30  ← appStateChange（第二路投递）
    expect(c.isHidden()).toBe(true)
    expect(c.hiddenFor()).toBe(30_000) // 起点没有被刷新成 T+30

    vi.advanceTimersByTime(60_000)     // 距**最早**那次共 90s
    expect(c.noteVisible()).toBe(true)
    expect(onLock).toHaveBeenCalledTimes(1)
  })

  it('显式时间戳同理：后到的 hidden 不会覆盖先到的', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden(1_000)
    c.noteHidden(5_000)          // 第二路
    expect(c.hiddenFor(1_000)).toBe(0)
    expect(c.hiddenFor(5_000)).toBe(4_000) // 起点仍是 1_000
    expect(c.noteVisible(60_999)).toBe(false) // 59.999s < 60s
    expect(onLock).not.toHaveBeenCalled()
  })

  it('双投递后阈值判定与单路投递完全一致', () => {
    const run = (deliver: 'single' | 'double', hideMs: number) => {
      const onLock = vi.fn()
      const c = createBackgroundLockController({ onLock })
      c.noteHidden()
      if (deliver === 'double') { vi.advanceTimersByTime(100); c.noteHidden() }
      vi.advanceTimersByTime(hideMs)
      const locked = c.noteVisible()
      return { locked, calls: onLock.mock.calls.length }
    }

    // 单路隐藏 90s
    const single = run('single', 90_000)
    vi.setSystemTime(new Date('2026-11-28T09:00:00Z'))
    // 双路隐藏（第二路晚 100ms）→ 仍按最早的算，结果必须一致
    const double = run('double', 90_000)
    expect(double).toEqual(single)
    expect(double.locked).toBe(true)

    // 短隐藏（59s）单双路都不锁
    vi.setSystemTime(new Date('2026-11-28T09:00:00Z'))
    expect(run('single', 59_000).locked).toBe(false)
    vi.setSystemTime(new Date('2026-11-28T09:00:00Z'))
    expect(run('double', 59_000).locked).toBe(false)
  })

  it('noteVisible ×2 只结算一次、只锁一次', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()
    vi.advanceTimersByTime(90_000)
    expect(c.noteVisible()).toBe(true)
    expect(c.noteVisible()).toBe(false)  // 第二路 visible 是 no-op
    expect(onLock).toHaveBeenCalledTimes(1)
  })

  it('四路混合投递（hidden×2 → visible×2）也不重复上锁', () => {
    const onLock = vi.fn()
    const c = createBackgroundLockController({ onLock })

    c.noteHidden()  // visibilitychange
    vi.advanceTimersByTime(1_000)
    c.noteHidden()  // appStateChange
    vi.advanceTimersByTime(89_000)
    expect(c.noteVisible()).toBe(true)   // visibilitychange
    expect(c.noteVisible()).toBe(false)  // appStateChange
    expect(onLock).toHaveBeenCalledTimes(1)
  })
})

describe('WI2-g 回前台刷新 PIN 启用状态（pinEnabled 快照不能过期）', () => {
  /** 只实现 readPinState 会用到的那条 query 的假库；enabled 可随时改，probe 可置为抛错 */
  function pinDb(initial: boolean) {
    const state = { enabled: initial, throwing: false }
    const db = {
      query: async (sql: string) => {
        if (state.throwing) throw new Error('db down')
        if (!sql.includes('app_settings')) return []
        return state.enabled
          ? [{ key: 'app_pin_hash', value: 'deadbeef' }, { key: 'app_pin_salt', value: 'cafe' }]
          : []
      },
    } as unknown as IDatabase
    return { db, state }
  }

  /**
   * 复刻 App.vue 的 handleVisible()：先刷新快照（写入同一个可变持有者），再结算重锁周期。
   * `pinEnabled.value = await refresh...` 必须在 `noteVisible()` 之前完成，否则判据会读到旧值。
   */
  async function foregroundOnce(
    db: IDatabase,
    box: { enabled: boolean },
    controller: ReturnType<typeof createBackgroundLockController>,
  ): Promise<void> {
    box.enabled = await refreshPinEnabledFlag(db, box.enabled)
    controller.noteVisible()
  }

  it('a) 启动时没设 PIN → 用户不重启就开了锁 → 切后台 90s 回前台必须锁', async () => {
    const { db, state } = pinDb(false)
    const onLock = vi.fn()
    const box = { enabled: await refreshPinEnabledFlag(db, false) } // bootstrap 时的快照 = false
    expect(box.enabled).toBe(false)

    const c = createBackgroundLockController({ onLock, isEnabled: () => box.enabled })
    c.noteHidden()
    vi.advanceTimersByTime(90_000)

    // 用户在设置页开了锁（直接写库），没有重启
    state.enabled = true

    await foregroundOnce(db, box, c)

    expect(box.enabled).toBe(true)          // 快照被刷新
    expect(onLock).toHaveBeenCalledTimes(1) // 真的锁了
  })

  it('a-对照) 不刷新快照就会漏锁（这条证明上面的用例确实咬得住）', async () => {
    const { db, state } = pinDb(false)
    const onLock = vi.fn()
    const stale = await refreshPinEnabledFlag(db, false) // 旧值 false 一直不刷新
    const c = createBackgroundLockController({ onLock, isEnabled: () => stale })

    c.noteHidden()
    vi.advanceTimersByTime(90_000)
    state.enabled = true
    expect(c.noteVisible()).toBe(false)     // 旧行为：按「没设密码」放行
    expect(onLock).not.toHaveBeenCalled()
  })

  it('b) 启动时设了 PIN → 用户不重启就关了锁 → 切后台 90s 回前台不应再弹框', async () => {
    const { db, state } = pinDb(true)
    const onLock = vi.fn()
    const box = { enabled: await refreshPinEnabledFlag(db, false) }
    expect(box.enabled).toBe(true)

    const c = createBackgroundLockController({ onLock, isEnabled: () => box.enabled })
    c.noteHidden()
    vi.advanceTimersByTime(90_000)

    state.enabled = false // 用户在设置页关掉应用锁

    await foregroundOnce(db, box, c)

    expect(box.enabled).toBe(false)
    expect(onLock).not.toHaveBeenCalled()
  })

  it('c) readPinState 抛错：保留旧值，且不会因此变成「不锁」（fail-closed）', async () => {
    const { db, state } = pinDb(true)
    const onLock = vi.fn()
    const box = { enabled: await refreshPinEnabledFlag(db, false) }
    expect(box.enabled).toBe(true)

    const c = createBackgroundLockController({ onLock, isEnabled: () => box.enabled })
    c.noteHidden()
    vi.advanceTimersByTime(90_000)

    state.throwing = true // 读库炸了
    await foregroundOnce(db, box, c)

    expect(box.enabled).toBe(true)           // 保留旧值，绝不置 false
    expect(onLock).toHaveBeenCalledTimes(1)  // 照样锁（fail-closed）

    // 反例：如果实现把异常当 false，就会变成「锁凭空消失」
    const wrong = await refreshPinEnabledFlag(db, true).catch(() => false)
    expect(wrong, 'refreshPinEnabledFlag 必须自己吞异常并返回旧值').toBe(true)
  })

  it('没有 db（引导/锁定态）时返回旧值，不抛', async () => {
    await expect(refreshPinEnabledFlag(null, true)).resolves.toBe(true)
    await expect(refreshPinEnabledFlag(undefined, false)).resolves.toBe(false)
  })
})

describe('WI2-g App.vue：刷新只在一个入口里、且只在 ready 时做', () => {
  const script = appSrc.slice(appSrc.indexOf('<script setup'))

  it('三路事件共用 handleVisible() 单一入口', () => {
    expect(script).toMatch(/async function handleVisible\(\)/)
    // visibilitychange 的 visible 分支
    expect(script).toMatch(/else void handleVisible\(\)/)
    // focus
    expect(script).toMatch(/function onWindowFocus\(\) \{ void handleVisible\(\) \}/)
    // appStateChange → isActive=true
    expect(script).toMatch(/state\?\.isActive === true\) void handleVisible\(\)/)
    // 原生回调里不能再直接 noteVisible（否则会绕过刷新）
    const nativeCb = script.slice(script.indexOf("'appStateChange'"), script.indexOf('async function unwireNativeAppState'))
    expect(nativeCb).not.toMatch(/relock\.noteVisible\(\)/)
  })

  it('handleVisible 先刷新再结算（顺序写死在代码里）', () => {
    const body = script.slice(script.indexOf('async function handleVisible()'), script.indexOf('async function refreshPinEnabled()'))
    const refreshIdx = body.indexOf('await refreshPinEnabled()')
    const settleIdx = body.indexOf('relock.noteVisible()')
    expect(refreshIdx).toBeGreaterThan(-1)
    expect(settleIdx).toBeGreaterThan(refreshIdx)
  })

  it('只在 status === ready 时刷新（锁定态/引导态不拿 db）', () => {
    const body = script.slice(script.indexOf('async function refreshPinEnabled()'), script.indexOf('function onVisibilityChange()'))
    expect(body).toContain("if (status.value !== 'ready') return")
    expect(body).toContain('refreshPinEnabledFlag(dbRef, pinEnabled.value)')
    // 不许直接 isPinEnabled（它抛错会把旧值覆盖成 false = fail-open）
    expect(body).not.toContain('isPinEnabled')
  })

  it('仍然没有任何定时器（刷新不是轮询）', () => {
    expect(script).not.toContain('setInterval')
    expect(script).not.toContain('setTimeout(refreshPinEnabled')
  })
})

describe('WI2 App.vue 接线（SFC 不能挂载，锁源码契约）', () => {
  // 模板里有嵌套 <template v-else-if>，按 <script setup 切，不能按第一个 </template> 切
  const tpl = appSrc.slice(0, appSrc.indexOf('<script setup'))
  const script = appSrc.slice(appSrc.indexOf('<script setup'))

  it('router-view 只有一处，且挂在 shouldRenderLedger(status) 分支里', () => {
    expect(tpl.match(/<router-view\s*\/>/g)?.length).toBe(1)
    const gateIdx = tpl.indexOf('shouldRenderLedger(status)')
    const routerIdx = tpl.indexOf('<router-view />')
    expect(gateIdx).toBeGreaterThan(-1)
    expect(routerIdx).toBeGreaterThan(gateIdx)
    // 不许再有裸 v-else 把未知状态兜进账本分支
    expect(tpl).not.toMatch(/<template\s+v-else\s*>/)
    // 兜底分支不含 router-view
    const fallback = tpl.slice(tpl.indexOf('data-gate="unknown"'), tpl.indexOf('<PinDialog'))
    expect(fallback).not.toContain('router-view')
  })

  it('走 document.visibilitychange（Electron 最小化同样命中），并有 blur/focus 补强', () => {
    expect(script).toContain("document.addEventListener('visibilitychange'")
    expect(script).toContain('document.visibilityState')
    expect(script).toContain("window.addEventListener('blur'")
    expect(script).toContain("window.addEventListener('focus'")
    // 不依赖主进程通道判断前后台
    expect(script).not.toContain('lock-state-changed')
  })

  it('用的是可配置阈值与同一个控制器，且不做轮询', () => {
    expect(script).toContain('createBackgroundLockController')
    expect(script).toContain('thresholdMs: BACKGROUND_LOCK_DELAY_MS')
    expect(script).not.toContain('setInterval')
  })

  it('重锁复用启动闸门的分支（status = locked）', () => {
    expect(script).toMatch(/async function lockApp\(\)[\s\S]*?status\.value = 'locked'[\s\S]*?requestPinUnlock\(\)/)
  })

  it('PIN 未启用时不锁（isEnabled 接到 pinEnabled）', () => {
    expect(script).toContain('pinEnabled')
    expect(script).toContain('isEnabled: () => pinEnabled.value')
  })

  it('卸载时解绑监听（否则热重载/切页会叠加多份控制器）', () => {
    expect(script).toContain("document.removeEventListener('visibilitychange'")
    expect(script).toContain('relock.reset()')
  })

  it('接 @capacitor/app 的 appStateChange，且与 visibilitychange 共用同一个控制器', () => {
    expect(script).toContain("'appStateChange'")
    expect(script).toContain("'@capacitor/app'")
    // 只有一个控制器实例（第二套计时会把阈值算乱）
    expect(script.match(/createBackgroundLockController\s*\(/g)?.length).toBe(1)
    // 原生回调里也只是喂给同一个 relock / 同一个回前台入口
    const nativeCb = script.slice(
      script.indexOf("'appStateChange'"),
      script.indexOf('async function unwireNativeAppState'),
    )
    expect(nativeCb).toContain('relock.noteHidden()')
    expect(nativeCb).toContain('handleVisible()')
    expect(nativeCb).not.toContain('createBackgroundLockController')
  })

  it('用可被打包的字面量 dynamic import，且有 try/catch 兜底', () => {
    // 必须是字面量：`import(/* @vite-ignore */ variable)` 不会被打包，
    // 浏览器运行期解析不到 bare specifier → 监听静默失效（功能等于没接）
    expect(script).toContain("await import('@capacitor/app')")
    expect(script).not.toContain('@vite-ignore')
    // 拿不到插件时静默降级，不能抛到 setup 里
    expect(script).toMatch(/catch \{[\s\S]{0,200}?\}/)
  })

  it('守卫：package.json 必须声明 @capacitor/app（依赖被删 → 这条红，而不是静默 no-op）', () => {
    const pkg = JSON.parse(read('package.json')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    expect(deps['@capacitor/app'], '@capacitor/app 缺失时 App.vue 的 import 会构建失败，必须显式声明').toBeTruthy()
  })

  it('插件 API 面确实存在（App.addListener 可调用）', async () => {
    const mod: any = await import('@capacitor/app')
    const nativeApp = mod?.App ?? mod?.default
    expect(typeof nativeApp?.addListener).toBe('function')
  })

  it('只在真机注册（H5 / Electron 不装这个监听）', () => {
    expect(script).toContain('isNativePlatform')
    expect(script).toMatch(/if \(!capacitor\.isNativePlatform\(\)\) return/)
    // 拿不到插件要静默降级，不能抛
    expect(script).toMatch(/catch \{[\s\S]{0,80}?\}/)
  })

  it('卸载时移除原生监听（handle.remove + removeAllListeners）', () => {
    expect(script).toContain('removeAllListeners')
    expect(script).toContain('nativeAppStateHandle?.remove?.()')
    expect(script).toContain('unwireNativeAppState')
  })
})
