import type { IDatabase } from './index'
import { H5Database } from './sqlite-h5'
import { AppDatabase } from './sqlite-app'
import { ElectronDatabase } from './sqlite-electron'
import { CapacitorDatabase } from './sqlite-capacitor'
import { runMigrations } from './migrations'

/**
 * DB-04：缓存的是「初始化中的 Promise」，不是实例。
 *
 * 旧实现的顺序是 `dbInstance = new XxxDatabase()` 然后 `await dbInstance.init()`，
 * 于是并发调用 getDatabase() 时：
 *   - 第二次调用看到 dbInstance 非空，直接返回**半初始化**的实例（还没建表、没迁移）；
 *   - 两个不同平台分支同时进（HMR / 重入）会互相覆盖 dbInstance。
 * 现在把「实例 + init + 迁移」整体收敛进一个 Promise：所有并发调用共享同一次初始化，
 * 失败时清空缓存，下一次调用重新来过（不会拿到永久 rejected 的 Promise）。
 */
let dbPromise: Promise<IDatabase> | null = null

function detectPlatform(): 'electron' | 'capacitor' | 'app' | 'h5' {
  if (typeof window !== 'undefined' && (window as any).electronDB) return 'electron'
  // Detect Capacitor runtime (native bridge available)
  if (typeof window !== 'undefined' && (window as any).Capacitor?.isNativePlatform()) return 'capacitor'
  // @ts-ignore
  if (typeof plus !== 'undefined' && plus.sqlite) return 'app'
  return 'h5'
}

/** 选平台实现 → init → 跑迁移。三步都在同一个 Promise 里。 */
async function openDatabase(): Promise<IDatabase> {
  const platform = detectPlatform()
  let db: IDatabase
  if (platform === 'electron') {
    db = new ElectronDatabase()
  } else if (platform === 'capacitor') {
    db = new CapacitorDatabase()
  } else if (platform === 'app') {
    db = new AppDatabase()
  } else {
    db = new H5Database()
  }

  await db.init()
  try {
    await runMigrations(db)
  } catch (e) {
    // 迁移失败必须关掉半初始化的连接：否则下一次 getDatabase() 拿到的是
    // 一个结构残缺的库，写进去的数据会在下次迁移时变得难以收拾。
    try { await db.close() } catch { /* 关不掉也不能掩盖原始错误 */ }
    throw e
  }
  return db
}

export function getDatabase(): Promise<IDatabase> {
  if (!dbPromise) {
    const pending = openDatabase()
    dbPromise = pending
    // init/迁移失败 → 清缓存，允许重试（DB-04）
    pending.catch(() => {
      if (dbPromise === pending) dbPromise = null
    })
  }
  return dbPromise
}

export async function closeDatabase(): Promise<void> {
  const pending = dbPromise
  dbPromise = null // 先摘牌：close 期间的新调用会重新建实例
  if (!pending) return
  try {
    const db = await pending
    await db.close()
  } catch {
    // 初始化就失败了，没有连接可关
  }
}
