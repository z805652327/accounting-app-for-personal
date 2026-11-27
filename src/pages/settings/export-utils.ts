/**
 * WP-F2 — 导出文件名与落盘收口（UI-09）
 *
 * 原 `export.vue` 两个问题：
 *   1. `downloadBlob(...)` 没有 await → 导出流程提前宣布成功，文件可能没写完；
 *   2. 文件名写死（`accounting_full_backup.json` / `transactions_all.csv`）→ 连续导出互相覆盖。
 *
 * 这里把「生成带时间戳的文件名」与「await 落盘」做成可测的小函数。
 */

const pad = (n: number, len = 2): string => String(n).padStart(len, '0')

/** 文件名基名长度上限（Windows/macOS/Android 都安全） */
export const MAX_FILENAME_BASE = 80

/**
 * 文件名净化（REVIEW-E P2）：
 * `startDate` 之类是自由文本，能拼出 `../`、引号、换行；在 Android 上这串会直接交给
 * `Filesystem.writeFile({ path })`，等于把路径拼接权交给用户输入。
 *
 * 规则：把所有路径分隔符与保留字符替换为 `_`、折叠 `..`、去掉首尾的点/空格/下划线、
 * 截断到 80 字符；结果为空时用 `unknown`。
 */
export function sanitizeFilenameSegment(raw: unknown, max = MAX_FILENAME_BASE): string {
  let s = String(raw ?? '')
    // 路径分隔符 + Windows 保留字符 + 控制字符
    .replace(/[\\/:*?"<>|\x00-\x1F\x7F]/g, '_')
    // 连续的点折叠（`..` 是目录穿越的唯一手段）
    .replace(/\.{2,}/g, '.')
    // 首尾的「点 / 空格 / 下划线」都不要（Windows 不允许结尾点；下划线开头难看）
    .replace(/^[.\s_]+/, '')
    .replace(/[.\s_]+$/, '')
  if (s.length > max) s = s.slice(0, max).replace(/[.\s_]+$/, '')
  return s || 'unknown'
}

/** 扩展名只保留字母数字（防止 `csv/../../x` 之类混进来） */
export function sanitizeExtension(ext: unknown): string {
  const cleaned = String(ext ?? '').replace(/^\./, '').replace(/[^A-Za-z0-9]/g, '')
  return cleaned || 'dat'
}

/** `YYYYMMDD-HHmmss-SSS`，精确到毫秒，保证同一秒内连续导出也不撞名。 */
export function timestampSlug(date: Date = new Date()): string {
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}` +
    `-${pad(date.getMilliseconds(), 3)}`
  )
}

export function buildExportName(base: string, ext: string, date: Date = new Date()): string {
  return `${sanitizeFilenameSegment(base)}_${timestampSlug(date)}.${sanitizeExtension(ext)}`
}

/** 交易明细导出的文件名：前缀带格式与起始日期，尾部带时间戳。 */
export function transactionExportName(
  format: 'csv' | 'xlsx' | 'json',
  startDate?: string,
  date: Date = new Date()
): string {
  if (format === 'json') return buildExportName('accounting_full_backup', 'json', date)
  const scope = startDate || 'all'
  return buildExportName(`transactions_${scope}`, format, date)
}

/** 报表导出文件名：月份 + 时间戳。 */
export function reportExportName(kind: 'balance' | 'income' | 'indicators', month: string, date: Date = new Date()): string {
  const base = kind === 'balance' ? 'balance_sheet' : kind === 'income' ? 'income_statement' : 'indicators'
  return buildExportName(`${base}_${month}`, 'xlsx', date)
}

export type DownloadBlob = (data: Uint8Array | string, filename: string, mime: string) => Promise<void> | void

export interface SaveExportArgs {
  data: Uint8Array | string
  filename: string
  mime: string
  downloadBlob: DownloadBlob
}

/**
 * 落盘并等待完成。返回真正写下去的文件名。
 * `downloadBlob` 抛错会向上抛，调用方不能提前弹「导出成功」。
 */
export async function saveExport(args: SaveExportArgs): Promise<string> {
  await args.downloadBlob(args.data, args.filename, args.mime)
  return args.filename
}

// ---------------------------------------------------------------------------
// Android 落盘位置（BF-03 的 src 侧收口）
// ---------------------------------------------------------------------------

export interface StorageWriteStep {
  /** Capacitor `Directory` 的键名（由页面映射成真实枚举） */
  directory: 'Documents' | 'Data'
  label: string
}

/**
 * Android 上**不再写 ExternalStorage**：
 *   - `@capacitor/filesystem` 在 Android 11+ 已无法写 `Directory.ExternalStorage`；
 *   - `MANAGE_EXTERNAL_STORAGE` 从未进过 AndroidManifest（WP-G 实证），
 *     所以旧实现那句「已保存到 /Download/FinBook/xxx.csv」是假提示，
 *     文件实际掉进私有目录，用户在文件管理器里永远找不到。
 *
 * 改为：先写 app 专属 Documents 目录（系统「文件」里可见于 Android/data 之外的 app 目录），
 * 失败再退到 Data 目录；随后用系统分享面板让用户决定另存到哪里。
 */
export function androidStoragePlan(): StorageWriteStep[] {
  return [
    { directory: 'Documents', label: '应用文档目录' },
    { directory: 'Data', label: '应用数据目录' },
  ]
}

/** 落盘 + 分享后的真实提示文案（不再谎报 /Download 路径）。 */
export function shareResultToast(shared: boolean, savedLabel: string, filename: string): string {
  if (shared) return `已生成 ${filename}，请在分享面板中选择保存位置`
  return `已保存到${savedLabel}: ${filename}（可通过系统分享另存）`
}

