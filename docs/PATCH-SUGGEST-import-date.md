# PATCH-SUGGEST：导入的 `entry_date` 与 `tx_date` 月份口径

> 状态：**只做分析，不改 `import-pipeline.ts`**（属 wp-f2-forms 写域）。
> 目标读者：Lead / wp-f2-forms。给结论 + 候选修法 + 影响面，便于直接排期。

## 0. 一句话结论

正常业务写入路径里 **`entry_date` 恒等于 `tx_date`**（builder / 折旧 / 摊销 / 定期 / 期初 全部同源），
所以「列表按 `tx_date`、报表按 `entry_date`」本来不冲突；**唯一能把两者写歪的入口是导入**：
`import-pipeline.ts:770` 会用备份里的 `entryDate`（只在缺失时回落 `txDate`），
预校验只校验它是合法 `YYYY-MM-DD`（`:781`），**不校验它与 `tx_date` 是否同月**，
`:1040-1043` 再原样写库。于是：

- **列表/搜索**（`transactions.tx_date`）把该笔算在 A 月；
- **资产负债表 / 利润表 / 现金流量表 / 指标**（`journal_entries.entry_date`）把它算在 B 月。

结论：**修在导入侧（候选 A）**，而不是把列表或报表整体换口径（候选 B）。

## 1. 两个口径各自被哪些查询使用（file:line）

### 1.1 报表/期间口径 = `journal_entries.entry_date`

| 位置 | 作用 |
|---|---|
| `src/services/balance-calculator.ts:70` | 科目本期发生额（`entry_date >= ? AND < ?`） |
| `src/services/balance-calculator.ts:89` | 期初余额（`entry_date < periodStart`） |
| `src/services/report-generator.ts:503-511` | 现金流明细（`entry_date` 区间 + 排序） |
| `src/services/report-generator.ts:532` | 现金流净额 |
| `src/services/report-generator.ts:619` | 期末真实现金余额（`entry_date < periodEnd`） |
| `src/repositories/transaction-repo.ts:373-374` | `getEntriesByDateRange`（分录区间查询） |
| `src/services/depreciation.service.ts:471` | `handledPeriods`：已提折旧期次（按 `je.entry_date` 反推期号） |
| `src/services/amortization.service.ts:282-287` | `ledgerAmortizedPeriods`：已摊期数（按 `je.entry_date` 计数） |

### 1.2 列表/搜索/去重口径 = `transactions.tx_date`

| 位置 | 作用 |
|---|---|
| `src/repositories/transaction-repo.ts:105` | 列表排序 `ORDER BY t.tx_date DESC, t.id DESC` |
| `src/repositories/transaction-repo.ts:127-128` | 列表/搜索的 `startDate`/`endDate` 过滤 |
| `src/stores/transactions.ts:15` → `search()` | 首页/搜索页走的就是上面这条 |
| `src/services/saved-report.service.ts:34` | 自定义报表默认排序 `tx_date DESC` |
| `src/pages/settings/import-pipeline.ts:257` | 导入时取 `txDate` |
| `src/pages/settings/import-pipeline.ts:947-950` | 导入去重指纹按 `(tx_date, amount, note, tx_type)` 分组 |
| `src/pages/settings/import-pipeline.ts:1028` / `:1040` | 分别写入 `transactions.tx_date` 与 `journal_entries.entry_date` |

### 1.3 两者在同一次写入里是否同源（这是"只有导入会分叉"的依据）

| 写入方 | `tx_date` | `entry_date` | 同源？ |
|---|---|---|---|
| `journal-entry-builder.ts`（14 种 txType） | `input.txDate` | `fullDate(input.txDate)` | ✅ |
| `depreciation.service.ts:355/502` | `entryDate` | `entryDate` | ✅ |
| `amortization.service.ts:215/223/229` | `entryDate` | `entryDate` | ✅ |
| `recurring.service.ts:225/234` | 同一变量 | 同一变量 | ✅ |
| `setup.service.ts:121/127,167/172` | 同一变量 | 同一变量 | ✅ |
| `stores/accounts.ts:71-81`（期初） | `localDateString(上月最后一天)` | 同一变量 | ✅ |
| `account-repo.ts:216-227`（账户余额转移） | `entryDate` | `entryDate` | ✅ |
| **`import-pipeline.ts:1028/1040`** | 备份 `txDate` | 备份 `entryDate`（缺失才回落 `txDate`） | ❌ **可不同** |

## 2. 影响面（用户实际会看到什么）

以「备份里某笔交易 `tx_date=2026-05-31`、分录 `entry_date=2026-06-01`」为例：

1. 列表/搜索/导出 CSV：显示在 **5 月**；
2. 资产负债表/利润表/现金流量表：计入 **6 月**；
3. 折旧 `handledPeriods` / 摊销 `ledgerAmortizedPeriods` 按 `entry_date` 反推期号 → 期次可能整体错 1 期（多提/漏提一期）；
4. 现金流「期初/期末真实现金余额」（`report-generator.ts:619`）与列表金额对不上，用户对账对不齐；
5. 导入去重按 `tx_date` 指纹，同一笔跨月重复导入会被判成"新交易"（`:947`）。

触发面：**手工编辑过的备份 / 第三方工具生成的备份**。本 App 自己导出的备份不会分叉（1.3 表）。

## 3. 候选修法

### 候选 A（推荐）：导入时对齐到 `tx_date`

在 `import-pipeline.ts` 预校验阶段（`:770` 附近）加一条规则，写入阶段保持一致：

```ts
// 预校验：跨月才算问题（同月不同日不影响报表归属）
const jeMonth = entryDate.slice(0, 7)
const txMonth = String(txDate).slice(0, 7)
if (jeMonth !== txMonth) {
  // 变体 A1：直接纠正 + warning（推荐，兼容旧备份）
  warnings.push(`${label2}：分录日期 ${entryDate} 与交易日期 ${txDate} 不同月，已对齐为 ${txDate}`)
  entryDate = txDate
  // 变体 A2：拒绝导入（更严格，需要用户先修备份）
  // rowIssues.push(`${label2}：entryDate ${entryDate} 必须与 txDate ${txDate} 同月`)
}
```

- **A1（纠正 + warning）**：改动约 5 行；历史数据不动；列表与报表立刻一致；对"备份里 entry_date 有特殊含义"的场景会改写日期，但通过 `warnings` 明示（导入结果里已经有 warning 通道）。
- **A2（拒绝）**：更严格，但会让"以前能导入的备份"突然被拒；建议只在 `strict` 模式下用。
- 若担心 A1 误伤"跨月调整分录"（当前产品没有这个概念），可加开关 `allowCrossMonthEntryDate`（默认 false）。

影响面：**只动导入一处**；报表/列表/导出/折旧摊销全部零改动；测试加在 `WF2-import-*` 即可。

### 候选 B（不推荐）：列表与报表统一口径

- B1「列表也按 `entry_date`」：`transaction-repo.findDetails` 要改成按分录聚合（一笔交易可能多条分录），
  需要 `MIN(je.entry_date)` + `GROUP BY t.id`，`idx_tx_date` 失效，`search.vue`/`saved-report` 的排序语义全变；
- B2「报表也按 `tx_date`」：`balance-calculator` / `report-generator` / `indicator.service` 三处都要
  `JOIN transactions`，且 `entry_date` 的全部索引（`idx_je_date`）不再被使用，报表性能（RG-04 已很紧）会退化；
  还会丢掉"分录日期"这一层语义，未来想做调整分录/跨期更正就没有落脚点。

影响面：跨 WP-C/D 多个文件 + 全部报表回归；收益只是"迁就一个错误入口"，代价明显大于候选 A。

## 4. 建议动作

1. **wp-f2-forms**：按候选 A1 在 `import-pipeline.ts` 预校验/写入两处对齐 `entry_date`，并加用例：
   - 备份 `entry_date` 与 `tx_date` 同月 → 原样导入、无 warning；
   - 跨月 → 对齐为 `tx_date`、产生 1 条 warning、导入后该笔在报表与列表同月。
2. **导出侧体检**（可选，`export.vue` 属 WP-F）：导出时附一条自检，若发现跨月就提示"备份存在跨月分录"。
3. **数据体检 SQL**（运维/迁移可用，只读）：

```sql
SELECT t.id, t.tx_date, je.entry_date
FROM transactions t
JOIN journal_entries je ON je.transaction_id = t.id
WHERE substr(je.entry_date, 1, 7) <> substr(t.tx_date, 1, 7);
```

4. 本次不改 `import-pipeline.ts`（写域不属于 WP-C），本文只作建议与影响面说明。
