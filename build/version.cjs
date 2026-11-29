'use strict'

/**
 * FinBook 版本工具（B2 / B4）
 * ---------------------------------------------------------------------------
 * B2：`versionCode` 必须**严格单调**，否则 Android 会拒绝覆盖安装
 *     （`INSTALL_FAILED_VERSION_DOWNGRADE`）。旧实现是把版本号三段拼成数字
 *     （`1.0.10 → 1010`、`2.0.0 → 200`），一旦段位出现两位数就会倒退。
 *     现在改成 `major * 10000 + minor * 100 + patch`：
 *         1.1.0   → 10100
 *         1.10.0  → 11000   （旧算法 1100，比 1.1.0 还小）
 *         2.0.0   → 20000   （旧算法 200）
 *         10.0.0  → 100000
 *     每段限 0–99（超过 99 直接报错，而不是算出一个"看起来能用"的怪值）。
 *
 * B4：tag 必须等于 package.json 的 version，否则 Release 的资产名
 *     `FinBook-<version>.apk` 与 tag 对不上，`releases/latest/download/...` 直链会 404。
 *
 * 用法（CI 与本地通用）：
 *   node build/version.cjs 1.1.0                 → 打印 "1.1.0 → versionCode 10100"
 *   node build/version.cjs code 1.1.0            → 只打印 10100（供 GITHUB_OUTPUT 捕获）
 *   node build/version.cjs check-tag v1.1.0 1.1.0 → 一致则 0，否则非 0
 *
 * 失败时：`process.exitCode = 1` + 明确的中文原因（不静默）。
 */

/** 每段版本号的上限：超过就无法用十进制位保证单调 */
const MAX_PART = 99
/** 每段 99 时的最大 code：999999（远低于 Android 的 2,100,000,000） */
const MAX_CODE = MAX_PART * 10000 + MAX_PART * 100 + MAX_PART

/**
 * 解析 `major.minor.patch`。
 * @param {unknown} version
 * @returns {{ major: number, minor: number, patch: number }}
 */
function parseVersion(version) {
  if (typeof version !== 'string') {
    throw new Error(`版本号必须是字符串，收到 ${typeof version}`)
  }
  const raw = version.trim()
  if (raw === '') throw new Error('版本号为空')

  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(raw)
  if (!m) {
    throw new Error(`版本号格式非法：${JSON.stringify(raw)}（要求 major.minor.patch，三段全是数字）`)
  }

  const parts = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (const [idx, key] of ['major', 'minor', 'patch'].entries()) {
    const v = parts[idx]
    if (!Number.isSafeInteger(v)) {
      throw new Error(`版本号 ${key} 段非法：${raw}`)
    }
    if (v > MAX_PART) {
      throw new Error(
        `版本号 ${key} 段 ${v} 超过上限 ${MAX_PART}：${raw} —— ` +
        `versionCode = major*10000+minor*100+patch 依赖每段 <= ${MAX_PART} 才能保证单调`
      )
    }
  }

  return { major: parts[0], minor: parts[1], patch: parts[2] }
}

/**
 * 由语义版本算 Android `versionCode`（严格单调）。
 * @param {string} version 形如 `1.1.0`
 * @returns {number} 1.1.0 → 10100
 */
function versionCode(version) {
  const { major, minor, patch } = parseVersion(version)
  const code = major * 10000 + minor * 100 + patch
  if (!Number.isSafeInteger(code) || code <= 0 || code > MAX_CODE) {
    throw new Error(`算出的 versionCode 越界：${version} → ${code}（允许 1..${MAX_CODE}）`)
  }
  return code
}

/**
 * 校验 tag 与 package.json 版本一致（B4）。
 * tag 允许（且要求）带 `v` 前缀，例如 `v1.1.0`。
 * @param {string} tag
 * @param {string} version
 * @returns {{ tag: string, version: string, code: number }}
 */
function checkTag(tag, version) {
  if (typeof tag !== 'string' || tag.trim() === '') {
    throw new Error('tag 为空：无法校验版本一致性')
  }
  const rawTag = tag.trim()
  const m = /^v(\d+\.\d+\.\d+)$/.exec(rawTag)
  if (!m) {
    throw new Error(
      `tag 格式非法：${JSON.stringify(rawTag)}（要求 v<major>.<minor>.<patch>，例如 v1.1.0）`
    )
  }

  const tagVersion = m[1]
  const code = versionCode(version)     // 顺带校验 package.json 版本合法
  const tagCode = versionCode(tagVersion) // 顺带校验 tag 版本合法

  if (tagVersion !== String(version).trim()) {
    throw new Error(
      `tag 与 package.json 版本不一致：tag=${rawTag}（→${tagCode}） vs package.json=${version}（→${code}）。` +
      ' 不一致会让 Release 的 FinBook-<version>.apk 与 tag 对不上，releases/latest/download 直链会 404。'
    )
  }
  return { tag: rawTag, version: tagVersion, code }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function main(argv) {
  const [action, ...rest] = argv

  // 无子命令：`node build/version.cjs 1.1.0`
  if (!action || !['code', 'check-tag', 'check', 'help'].includes(action)) {
    const version = action
    if (!version) {
      throw new Error(
        '用法：node build/version.cjs <version> | code <version> | check-tag <tag> <version>'
      )
    }
    const code = versionCode(version)
    process.stdout.write(`${version} → versionCode ${code}\n`)
    return 0
  }

  if (action === 'help') {
    process.stdout.write(
      [
        'node build/version.cjs <version>                 打印 <version> 与 versionCode',
        'node build/version.cjs code <version>            只打印 versionCode',
        'node build/version.cjs check-tag <tag> <version> 校验 tag 与版本一致',
      ].join('\n') + '\n'
    )
    return 0
  }

  if (action === 'code') {
    const version = rest[0]
    if (!version) throw new Error('缺少 version 参数：node build/version.cjs code <version>')
    process.stdout.write(`${versionCode(version)}\n`)
    return 0
  }

  // check-tag <tag> <version>
  const [tag, version] = rest
  if (!tag || !version) {
    throw new Error('缺少参数：node build/version.cjs check-tag <tag> <version>')
  }
  const result = checkTag(tag, version)
  process.stdout.write(`OK: tag ${result.tag} == package.json ${result.version}（versionCode ${result.code}）\n`)
  return 0
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`[version.cjs] ${e && e.message ? e.message : String(e)}\n`)
    process.exitCode = 1
  }
}

module.exports = { MAX_PART, MAX_CODE, parseVersion, versionCode, checkTag }
