# WP-A 报告 —— 持久化与 Schema v2/v3（DB-01..DB-08 + 投资批次归属）

> 按 `docs/BUGS.md` §0.2：作用域之外发现的问题写在本文件，**不改别人的文件**。
> 改动的文件：`src/database/{schema,migrations,factory,sqlite-app,sqlite-electron,seed}.ts` + 新增 `src/__tests__/WA-*.test.ts`。
> 未触碰：`sqlite-h5.ts`、`sqlite-capacitor.ts`（Lead 已修）、`src/repositories/`、`src/services/`、`src/pages/`。

## 0. 版本链

| 版本 | 内容 |
|---|---|
| v1 | 首版（`transactions` 无 `deleted_at`；频率 CHECK 3 值；`amortization_schedules.l3_subject_id → accounting_subjects`；`investment_lots` 无归属列） |
| **v2** | DB-01/02/03/05：`deleted_at` + 回填、频率 5 值（重建表）、amort FK→`accounts`（重建表）、6 索引 |
| **v3** | `investment_lots.transaction_id`（可空、**不加 FK**、不回填）+ `idx_lots_tx` |

迁移链：`v1 → v2 → v3` 与 `v2 → v3` 都支持（v1 库连走两步），每一步都幂等；新库直接建成 v3。

## 1. 验证

```
npx vitest run src/__tests__/WA- src/__tests__/database-layer.test.ts src/__tests__/platform-db.test.ts
 ✓ WA-schema (8)  ✓ WA-migration (18)  ✓ WA-factory (12)  ✓ database-layer (20)  ✓ platform-db (20)
 Test Files  5 passed (5) | Tests  78 passed (78)

npx tsc --noEmit → 无输出（全项目 0 error）
```

全量 `npx vitest run` 采样：`Tests 3 failed | 655 passed (658)`，3 条都在别人正在改的文件里
（`WE-depreciation`、`WE-review-a`、`WF2-factory-reset`），单独跑 `WF2-factory-reset` 是 5/5 绿，
属并行改造期间的抖动。

## 2. 关键设计决定（含取舍，以及一处被审查推翻后的修正）

### 2.1 【修正】迁移**不再依赖 `PRAGMA foreign_keys=OFF`**
第一版实现按 SQLite 官方"表重建"流程在 BEGIN 之前关外键、结束后恢复。审查 B 的 P0 探针
（`ZZ-reviewB-db.test.ts`）证明这条路在 H5 端**根本不成立**，实测输出：

```
[probe] setForeignKeys(false) 之后的返回值 = 1        ← OFF 没生效
[probe] v1 迁移结果：版本(前) = 1 错误 = FOREIGN KEY constraint failed
```

原因链（两层，都与我无关但都决定了我能不能用这个前提）：
1. `H5Database.execute()` 会排队一次防抖 `flush()`；
2. `flush()` 调 `export()`，而 **sql.js 的 `export()` 内部是 close+reopen 连接**（实测：`after export(): foreign_keys = 0`），
   随后 `applyPragmas()` 重设 `PRAGMA foreign_keys=ON`。
   → 任何一次 `await` 之后外键必然回到 ON；而事务内设置 PRAGMA 又是无效的。

**结论：迁移必须在「外键开着」的前提下也正确。** 现在的做法（与 PRAGMA 状态无关，四端结果一致）：
- 外键目标缺失的**孤儿行** → 归档到 `<table>_orphans`（`CREATE TABLE AS SELECT ... WHERE 0` 建表，结构与旧表一致、
  不带约束），**不删除**；`console.warn` 记录条数与表名。
- 可空外键**悬空值** → 归一成 `NULL`（v1 的 `l3_subject_id` 存的是科目 id，改指 `accounts` 后必然悬空）。
- 事务边界不变（DDL + 版本号写入同一个事务），断电/强杀整段回滚，下次启动重跑（每步幂等）。

`WA-migration.test.ts` 里锁死了这条：真实 v1 快照（含 `transaction_id = 0` 的孤儿行）经 `H5Database + runMigrations`
必须不抛 `FOREIGN KEY`，且孤儿行原样出现在 `amortization_schedules_orphans`。

### 2.2 结构拆分
`SCHEMA_BASE_SQL`（v3 表结构 + v1 索引）/ `SCHEMA_V2_SQL`（6 索引）/ `SCHEMA_V3_SQL`（`idx_lots_tx`）/
`SCHEMA_SQL`（= base+v2+v3，新库直接 v3）/ `SCHEMA_V1_SQL`、`SCHEMA_V2_SNAPSHOT_SQL`（冻结快照，运行时永不执行，
仅供迁移测试造 v1/v2 老库）。`recurringRulesDdl()` / `amortizationSchedulesDdl()` / `investmentLotsDdl()`
让迁移重建表与新库共用同一份 DDL，避免漂移。

### 2.4 v3 的三个刻意决定（`investment_lots.transaction_id`）
1. **可空**：v3 之前的历史批次无法推断归属。
2. **不回填**：同一天同账户可能有多笔买入，任何"猜"都会算错成本；历史行一律留 `NULL`，
   应用层（WP-C）对 `NULL` 行走旧兜底启发式。
3. **不加外键**：历史行是 NULL；删除交易由应用层 `clearSideEffects` 显式清理更可控。
   `ON DELETE SET NULL` 会把批次静默变成孤儿行，比显式清理更难排查（成本合计会莫名少一块）。

### 2.3 其余取舍
| 决定 | 理由 |
|---|---|
| `transactions` 用 `ALTER TABLE ADD COLUMN deleted_at`，**不重建** | 被 4 张表外键引用，重建风险远大于收益。代价：升级库里该列排在末尾（列集合一致，读取全按列名） |
| 只重建 `recurring_rules` / `amortization_schedules` | 这两张表不是任何表的外键目标，`DROP + RENAME` 安全；升级后 DDL 与新库逐字一致（有断言，仅表名双引号是 SQLite 的等价重写） |
| `deleted_at` 回填 `= tx_date`（`is_deleted = 1 AND deleted_at IS NULL`） | 让 RP-01 的 `COALESCE(deleted_at, tx_date)` 可以收敛成纯 `deleted_at` |
| `amortization_schedules.l3_subject_id` 放宽为可空 | §1 只要求 `transaction_id` 保持 NOT NULL；JE-06 需要"可无归集账户" |
| `seedDatabase` 只对空科目表 seed + `INSERT OR IGNORE` | 先试过"按 code 补缺"，实测会**复活用户删掉的预置科目**（95→96）。seed 跑在迁移事务内，失败整体回滚，所以"空表"= 从未成功 seed 过 |
| `PlatformSqlDatabase` 基类放在 `sqlite-app.ts` 内导出，**不新建文件** | 严格守住写作用域；`sqlite-electron.ts` 继承它 |
| 版本号双写 `app_settings.db_version` + `PRAGMA user_version` | 前者是 v1 起的既有约定（测试也读它），后者随事务原子生效；检测时前者优先 |

## 3. 作用域外发现（记录，不修）

### 3.1 `src/services/amortization.service.ts`（WP-E / DP-06）
`create()` 仍把**科目 id** 写进 `l3_subject_id`，v2 后该列外键指向 `accounts(id)` → `FOREIGN KEY constraint failed`。
`coverage-gaps.test.ts:320` 的用例名（`should fallback to 50101 when L3 subject type is not expense`）说明
**这条断言本身编码了旧语义**，DP-06 修完后必须改语义，不能靠放宽断言变绿（§0.4）。

### 3.2 `build/electron-main.cjs`（WP-G）—— Electron 端外键会在第一次落盘后静默关闭
实证（node + sql.js 实测）：
```
default after open: 0
after ON: 1
after export(): 0        ← export() 内部 close + reopen，所有 per-connection PRAGMA 归零
```
主进程 `saveDatabase()`（`:24-30`）只做 `db.export()` + 写文件，**没有在 export 之后重设 `PRAGMA foreign_keys=ON`**
（只在 `initDatabase()` `:21` 设过一次）。而 `db-execute` / `db-insert` 在非事务语句之后都会调 `saveDatabase()`。
→ 第一条持久化语句之后，Electron 主进程连接的外键就是 OFF，直到下一次有人显式再设 `PRAGMA foreign_keys=ON`。
建议：`saveDatabase()` 里 `export()` 之后补一句 `db.run('PRAGMA foreign_keys=ON')`（和 h5/capacitor 的 `applyPragmas()` 对齐）。
另：主进程用 SQL 字符串判断事务边界（`sql === 'BEGIN'`），我这边的基类保证嵌套事务不重复下发 `BEGIN`，配合正常。

### 3.3 DB-08 的白名单归属
金额列保持 `REAL`（§1 明确不做列类型迁移），`account_type` / `tx_type` 不加 `CHECK`。白名单常量的唯一事实源在
`src/config/index.ts` 与 `src/repositories/account-repo.ts`，不在 `src/database/` 作用域内，因此这里不再造第二套。

### 3.4 `src/__tests__/WF1-pin-security.test.ts`（WP-F）—— 仅剩的 3 条 tsc error
`PinState` 是判别联合（`{enabled:false}` | `{enabled:true; legacy:false; …}` | `{enabled:true; legacy:true; …}`），
测试只对 `enabled` 做了窄化就去读 `.legacy`。属类型窄化问题，不在 WP-A。

### 3.5 已知良性差异
升级库 `transactions.deleted_at` 在列末尾、新库在第 12 位；列集合一致，仓储/报表全按列名取值。
