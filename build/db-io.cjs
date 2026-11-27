'use strict'

/**
 * 主进程侧的 DB 文件 IO（BF-11 的落地模块）。
 *
 * 从 `build/electron-main.cjs` 抽出来的唯一目的：让「串行化 + 原子落盘」这两件事
 * 能被**纯文件/纯函数**地测到，不用 require electron、也不起真进程
 * （见 src/__tests__/WG2-db-concurrency.test.ts）。
 *
 * 两个不变量：
 *  1. `withLock(fn)`：所有 db 操作串行跑。`app.on('activate')` 会重走 createWindow →
 *     initDatabase，如果它和 `saveDatabase()` 交错，init 可能读到写了一半的文件。
 *  2. `writeAtomic(bytes)`：先写 `<db>.tmp` 再 `renameSync`。rename 在同一卷上是原子的，
 *     读者只会看到「完整的旧库」或「完整的新库」，永远不会看到 0 字节/半截文件。
 *     （SQLite 不校验长度，会把 0 字节当空库打开 —— 再写回去就是账本被清空。）
 */

const fs = require('fs')
const path = require('path')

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
   * 读整库字节。
   *  · 文件不存在 → null（全新库）
   *  · 0 字节文件 → null（当作全新库，但**绝不**用空库覆盖已有数据：
   *    调用方拿到 null 会新建内存库，只有真正发生写入时才会落盘）
   */
  function loadBytes() {
    try {
      if (!fs.existsSync(dbPath)) return null
      const bytes = fs.readFileSync(dbPath)
      return bytes.length === 0 ? null : bytes
    } catch {
      return null
    }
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

module.exports = { createLock, createDbIo }
