/**
 * B2 / B4 回归：`versionCode` 必须严格单调、tag 必须等于 package.json 版本。
 *
 * 这里测的是 `build/version.cjs` 里的纯函数（CI 与本地共用同一份实现），
 * 外加一组对 workflow 的静态断言 —— 防止有人把 CI 又改回"拼数字算 code"、
 * 或者把 allowBackup / 测试门禁 / tag 校验那几步删掉。
 */
import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const requireCjs = createRequire(import.meta.url)
const ver = requireCjs('../../build/version.cjs') as {
  MAX_PART: number
  MAX_CODE: number
  parseVersion: (v: unknown) => { major: number; minor: number; patch: number }
  versionCode: (v: string) => number
  checkTag: (tag: string, version: string) => { tag: string; version: string; code: number }
}

const REPO = fileURLToPath(new URL('../..', import.meta.url))
const workflow = () => readFileSync(`${REPO}/.github/workflows/build-apk.yml`, 'utf8')

/** 旧算法（B2 的反例）：把三段拼成数字 */
const legacyVersionCode = (version: string) =>
  parseInt(version.split('.').join('').padEnd(3, '0').slice(0, 6), 10)

describe('B2 · versionCode = major*10000 + minor*100 + patch', () => {
  it('关键取值的精确结果', () => {
    expect(ver.versionCode('1.0.0')).toBe(10000)
    expect(ver.versionCode('1.1.0')).toBe(10100)
    expect(ver.versionCode('1.1.1')).toBe(10101)
    expect(ver.versionCode('1.9.0')).toBe(10900)
    expect(ver.versionCode('1.10.0')).toBe(11000)
    expect(ver.versionCode('2.0.0')).toBe(20000)
    expect(ver.versionCode('10.0.0')).toBe(100000)
    expect(ver.versionCode('99.99.99')).toBe(ver.MAX_CODE)
  })

  it('按发布顺序严格递增（含跨大版本、跨两位小版本）', () => {
    const ordered = [
      '1.0.0', '1.0.9', '1.0.10', '1.1.0', '1.2.0', '1.9.0',
      '1.10.0', '1.99.0', '2.0.0', '2.0.1', '10.0.0', '99.99.99',
    ]
    const codes = ordered.map(v => ver.versionCode(v))
    for (let i = 1; i < codes.length; i++) {
      expect(codes[i], `${ordered[i - 1]}(${codes[i - 1]}) → ${ordered[i]}(${codes[i]}) 必须递增`)
        .toBeGreaterThan(codes[i - 1])
    }
  })

  it('旧算法确实会倒退（这就是 B2）：1.10.0 → 2.0.0', () => {
    expect(legacyVersionCode('1.10.0')).toBe(1100)
    expect(legacyVersionCode('2.0.0')).toBe(200)
    expect(legacyVersionCode('2.0.0')).toBeLessThan(legacyVersionCode('1.10.0'))   // 降级安装
    // 新算法在同一对版本上是递增的
    expect(ver.versionCode('2.0.0')).toBeGreaterThan(ver.versionCode('1.10.0'))
  })

  it('中间段越过 9 时新旧算法的差异（1.9.0 → 1.10.0）', () => {
    expect(ver.versionCode('1.10.0')).toBeGreaterThan(ver.versionCode('1.9.0'))
    expect(legacyVersionCode('1.10.0')).toBeGreaterThan(legacyVersionCode('1.9.0'))
  })

  it('非法输入一律抛错（不静默算出怪值）', () => {
    const bad: unknown[] = [
      '1.1', '1', '1.1.0.0', 'v1.1.0', '1.1.', '.1.0',
      'a.b.c', '1.1.c', '', '   ',
      '1.1.100',   // patch 段 > 99
      '1.100.0',   // minor 段 > 99
      '100.0.0',   // major 段 > 99
      '-1.0.0', '1.-1.0', '1.0.-1',
      '1.1.0-beta', '1.1.0 ',   // 第二项会被 trim 成合法值，见下一条用例
      null, undefined, 1.1, {}, [],
    ]
    // '1.1.0 ' 前后空白是被允许的（parseVersion 会 trim），从非法清单里剔除
    for (const v of bad) {
      if (v === '1.1.0 ') continue
      expect(() => ver.versionCode(v as string), `应拒绝 ${JSON.stringify(v)}`).toThrow()
    }
  })

  it('前后空白可以容忍、前导 0 归一', () => {
    expect(ver.versionCode(' 1.1.0 ')).toBe(10100)
    expect(ver.parseVersion('01.01.00')).toEqual({ major: 1, minor: 1, patch: 0 })
  })

  it('MAX_PART / MAX_CODE 与实际边界一致', () => {
    expect(ver.MAX_PART).toBe(99)
    expect(ver.MAX_CODE).toBe(999999)
    expect(() => ver.versionCode('1.1.100')).toThrow(/超过上限/)
    expect(() => ver.versionCode('100.0.0')).toThrow(/超过上限/)
  })
})

describe('B4 · tag 必须等于 package.json 版本', () => {
  it('一致时通过并回传 code', () => {
    const r = ver.checkTag('v1.1.0', '1.1.0')
    expect(r).toEqual({ tag: 'v1.1.0', version: '1.1.0', code: 10100 })
  })

  it('不一致时报错，且把两边的值都写进消息', () => {
    expect(() => ver.checkTag('v1.2.0', '1.1.0')).toThrow(/tag 与 package.json 版本不一致/)
    expect(() => ver.checkTag('v1.2.0', '1.1.0')).toThrow(/v1\.2\.0/)
    expect(() => ver.checkTag('v1.2.0', '1.1.0')).toThrow(/1\.1\.0/)
  })

  it('tag 必须带 v 前缀且是三段语义版本', () => {
    expect(() => ver.checkTag('1.1.0', '1.1.0')).toThrow(/tag 格式非法/)
    expect(() => ver.checkTag('release-1.1.0', '1.1.0')).toThrow(/tag 格式非法/)
    expect(() => ver.checkTag('v1.1', '1.1.0')).toThrow(/tag 格式非法/)
    expect(() => ver.checkTag('', '1.1.0')).toThrow(/tag 为空/)
  })

  it('tag 里的版本号本身也要合法', () => {
    expect(() => ver.checkTag('v1.1.100', '1.1.0')).toThrow(/超过上限/)
  })

  it('当前仓库版本是合法的三段版本（防止 package.json 被写成 1.1）', () => {
    const pkg = JSON.parse(readFileSync(`${REPO}/package.json`, 'utf8'))
    expect(typeof pkg.version).toBe('string')
    expect(ver.versionCode(pkg.version)).toBeGreaterThan(0)
  })
})

describe('workflow 静态断言（防止 CI 被改回旧实现）', () => {
  it('versionCode 走 build/version.cjs，不再拼数字', () => {
    const text = workflow()
    expect(text).toMatch(/node build\/version\.cjs code/)
    expect(text).not.toMatch(/split\('\.'\)\.join\(''\)/)
  })

  it('tag ↔ version 一致性校验在 CI 里', () => {
    const text = workflow()
    expect(text).toMatch(/check-tag/)
    expect(text).toMatch(/refs\/tags\/v\*/)
  })

  it('tag 构建缺 keystore secret 时硬失败（不再只 warning）', () => {
    const text = workflow()
    expect(text).toMatch(/exit 1/)
    expect(text).toMatch(/ANDROID_KEYSTORE_BASE64/)
    // 错误信息里必须讲清"换签名要卸载重装、账本会丢"
    expect(text).toMatch(/卸载重装/)
    expect(text).toMatch(/账本/)
  })

  it('测试门禁 + 时区 + skip 预算', () => {
    const text = workflow()
    expect(text).toMatch(/npm run test:ci/)
    expect(text).toMatch(/TZ:\s*Asia\/Shanghai/)
    // skip 预算必须由机器可读报告判定，不能回头去 grep 人读的汇总行
    // （CI 里 CI=true 会给那行加 ANSI，旧正则永远匹配不到 → 门禁恒红，见 build/check-test-report.mjs）
    expect(text).toMatch(/check-test-report\.mjs/)
    expect(text).not.toMatch(/没解析到 vitest 的 Tests 汇总行/)
    // 测试必须在构建**之后**：11 条断言是拿真实 dist/ 产物验的（相对路径、chunk 体积、
    // 按需引入的组件样式…），它们用 it.skipIf(!existsSync(dist)) 包着。
    // 先测后构建会让它们在 CI 里静默 skip（2026-12-05 实测 skip 12 > 预算 1）。
    expect(text.indexOf('npx vite build')).toBeLessThan(text.indexOf('npm run test:ci'))
  })

  it('allowBackup 必须被改成 false 并断言成功', () => {
    const text = workflow()
    expect(text).toMatch(/android:allowBackup="false"/)
    expect(text).toMatch(/sed -i[^\n]*allowBackup/)
    expect(text).toMatch(/grep -q '[^']*android:allowBackup="false"/)
  })

  it('CI 收尾：concurrency + artifact 保留 30 天', () => {
    const text = workflow()
    expect(text).toMatch(/^concurrency:/m)
    expect(text).toMatch(/cancel-in-progress:\s*true/)
    expect(text).toMatch(/retention-days:\s*30/)
  })
})
