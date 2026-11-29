'use strict'

/**
 * 主进程侧的 DB 文件 IO（BF-11 的落地模块）。
 *
 * 从 `build/electron-main.cjs` 抽出来的唯一目的：让「串行化 + 原子落盘」这两件事
 * 能被**纯文件/纯函数**地测到，不用 require electron、也不起真进程
 * （见 src/__tests__/WG2-db-concurrency.test.ts 与 src/__tests__/WJ2-ledger-failclosed.test.ts）。
 *
 * 三个不变量：
 *  1. `withLock(fn)`：所有 db 操作串行跑。`app.on('activate')` 会重走 createWindow →
 *     initDatabase，如果它和 `saveDatabase()` 交错，init 可能读到写了一半的文件。
 *  2. `writeAtomic(bytes)`：先写 `<db>.tmp` 再 `renameSync`。rename 在同一卷上是原子的，
 *     读者只会看到「完整的旧库」或「完整的新库」，永远不会看到 0 字节/半截文件。
 *  3. **`loadBytes()` 只对「文件真的不存在」返回 null**（R2-02 fail-closed）：
 *       - `ENOENT`            → null（全新库，合法）
 *       - 0 字节              → 抛 `ELEDGEREMPTY`（账本文件为空，绝不静默当空库）
 *       - `EBUSY`/`EACCES`/… → 抛原错误码（读不清就拒绝启动）
 *     旧实现把这三件事都折成 `null`，于是「文件被占用」的机器上会新建一个空库并在
 *     第一次落盘时把 16KB 的真账本写成 96 字节（R2 审查实测：16384 → 96）。
 */

const fs = require('fs')
const path = require('path')

/** 账本文件层错误：带上 `code` 让上层/渲染端能区分"不存在"与"读不清" */
class LedgerFileError extends Error {
  constructor(message, code, cause) {
    super(message)
    this.name = 'LedgerFileError'
    this.code = code || 'ELEDGER'
    if (cause) this.cause = cause
  }
}

/** 串行队列：不依赖 dbPath，主进程在拿到路径之前就能用它包住 initDatabase */
function createLock() {
  let tail = Promise.resolve()
  return function withLock(fn) {
    const run = tail.then(fn, fn)
    // 队列本身不能因为某次失败而中断
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

function createDbIo(options) {
  const dbPath = options && options.dbPath
  if (!dbPath) throw new Error('createDbIo 需要 dbPath')

  /**
   * 读整库字节。**fail-closed**：
   *  · 文件不存在（ENOENT）        → null（唯一允许的"全新库"入口）
   *  · 0 字节 / 读出来是空          → 抛 ELEDGEREMPTY
   *  · EBUSY / EACCES / EPERM / …  → 抛出带 code 的 LedgerFileError
   * 上层拿到异常必须"不清库、不落盘、把错误交给 UI"，绝不能退化成"新建空库"。
   */
  function loadBytes() {
    let stat
    try {
      stat = fs.statSync(dbPath)
    } catch (e) {
      if (e && e.code === 'ENOENT') return null // 真的不存在 → 全新库
      throw new LedgerFileError(
        `无法访问账本文件（${(e && e.code) || 'unknown'}）：${dbPath}`,
        (e && e.code) || 'ESTATFAIL',
        e,
      )
    }
    if (!stat.isFile()) {
      throw new LedgerFileError(`账本路径不是普通文件：${dbPath}`, 'ENOTFILE')
    }
    if (stat.size === 0) {
      throw new LedgerFileError(
        `账本文件为空（0 字节）：${dbPath}。已停止启动，避免用空库覆盖可能还能抢救的数据。`,
        'ELEDGEREMPTY',
      )
    }

    let bytes
    try {
      bytes = fs.readFileSync(dbPath)
    } catch (e) {
      throw new LedgerFileError(
        `读取账本文件失败（${(e && e.code) || 'unknown'}）：${dbPath}`,
        (e && e.code) || 'EREADFAIL',
        e,
      )
    }
    if (!bytes || bytes.length === 0) {
      throw new LedgerFileError(
        `账本文件读取结果为空：${dbPath}。已停止启动，避免用空库覆盖。`,
        'ELEDGEREMPTY',
      )
    }
    return bytes
  }

  /** 原子落盘：写 .tmp → rename。失败时 .tmp 可能残留，但目标文件永远完好 */
  function writeAtomic(bytes) {
    const dir = path.dirname(dbPath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${dbPath}.tmp`
    fs.writeFileSync(tmpPath, Buffer.from(bytes))
    fs.renameSync(tmpPath, dbPath)
  }

  return { dbPath, loadBytes, writeAtomic }
}

module.exports = { createLock, createDbIo, LedgerFileError }
