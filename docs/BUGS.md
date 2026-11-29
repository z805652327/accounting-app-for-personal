# FinBook Bug 台账与修复契约 v1

> 本文件是修复工作的唯一事实源。所有修 bug 的 agent 必须先读完本文件，只在分配给自己的「写作用域」内改文件。
> 行号会随修改漂移，一律按 **文件 + 符号名**定位。

## 0. 全局约束

1. **不要 git commit / push。**
2. 只在分配给你的写作用域内改文件。发现作用域外的问题，写进 `docs/BUGS-REPORT-<你的WP编号>.md`，不要动别人的文件。
3. 每个工作包结束必须：`npx vitest run <你改到的测试文件>` 绿；新增测试放在 `src/__tests__/<WP>-*.test.ts`。
4. **不许为了让测试变绿而改断言的期望值**。如果原断言本身就是 bug（见 RG-07），先在本文件和 PR 说明里标注，再改，并在新测试里锁死正确行为。
5. 会计恒等式是最高约束：任何 txType 生成的 `journal_entries` 必须满足 `Σdebit === Σcredit`（误差 < 0.005）。
6. 金额一律用 `Math.round(x * 100) / 100` 收口后再入账；比较用整数分。
7. 日期：数据库里所有日期字段**必须是 `YYYY-MM-DD`**（10 字符全日期）。

## 1. Schema v2 契约（WP-A 负责实现，其他人按此编码）

```sql
-- 新增列
ALTER TABLE transactions ADD COLUMN deleted_at TEXT;          -- 软删除时间（YYYY-MM-DD），NULL=未删

-- 重建表放开频率约束
CREATE TABLE recurring_rules_new (...频率 CHECK 改为 5 值: daily/weekly/monthly/quarterly/yearly...);

-- 重建 amortization_schedules：transaction_id 保留 NOT NULL + FK(transactions.id)，
--   l3_subject_id 的 FK 从 accounting_subjects(id) 改为 accounts(id)（与 investment_lots 对齐）
--   start_date 语义改为 YYYY-MM-DD

-- 新增索引
CREATE INDEX idx_je_account   ON journal_entries(account_id);
CREATE INDEX idx_tx_archived  ON transactions(archived);
CREATE INDEX idx_split_tx     ON split_transactions(transaction_id);
CREATE INDEX idx_eh_tx        ON edit_history(transaction_id);
CREATE INDEX idx_acc_subject  ON accounts(subject_id);
CREATE INDEX idx_tx_deleted   ON transactions(is_deleted, deleted_at);
```

`DB_VERSION = 2`，迁移必须**幂等**（重复执行安全），且不能丢用户数据。
新库直接建 v2 结构；老库（db_version=1）走 ALTER/重建。重建表流程：建新表→`INSERT INTO new SELECT`→drop 旧表→rename→重建索引，全包在一个事务里。

---

## 2. 逐条清单

### WP-A 持久化与 Schema — 写作用域 `src/database/`（`sqlite-h5.ts` / `sqlite-capacitor.ts` 已由 Lead 修完，不要回退）

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| DB-01 | P0 | `migrations.ts:runMigrations` | 版本判断在 schema/seed 之后，且版本块内一行升级逻辑都没有 → 加列对老库永不生效 | 实现 v1→v2 迁移；`SCHEMA_SQL` 拆成 `base` + `v2`；迁移幂等 ✅ 已修 (WP-A) |
| DB-02 | P0 | `schema.ts:204` | `frequency CHECK` 只允许 3 值，UI 提供 5 个 → 每周/每天规则保存失败 | 重建表，CHECK 改 5 值 ✅ 已修 (WP-A) |
| DB-03 | P0 | `schema.ts:84,93` | `amortization_schedules.transaction_id` 建计划时写 0 → FK 违规；`l3_subject_id` FK 指向错误表 | 重建表，FK 对齐 `accounts(id)` ✅ 已修 (WP-A) |
| DB-04 | P1 | `factory.ts:19-37` | `getDatabase()` 先赋值后 `await init()`，并发调用拿到半初始化实例 / 造两个实例互相覆盖 | 缓存 Promise 而不是实例；`init` 失败要清缓存 ✅ 已修 (WP-A) |
| DB-05 | P1 | `schema.ts:65-80` 等 | 缺 6 个索引（见 §1） | 按 §1 加 ✅ 已修 (WP-A) |
| DB-06 | P1 | `sqlite-app.ts` / `sqlite-electron.ts` | 与 h5/capacitor 行为不一致（PRAGMA、camelCase 映射、落盘时机） | 抽出共用基类/工具，四端语义对齐；`foreign_keys` 每端都 ON ✅ 已修 (WP-A) |
| DB-07 | P2 | `schema.ts:3` | 每次启动无条件跑整段 `SCHEMA_SQL` + 重新 seed | 只在版本升级时跑；`seed` 改为 `INSERT OR IGNORE` 并确认不会覆盖用户改动 ✅ 已修 (WP-A) |
| DB-08 | P2 | `schema.ts` 多处 | 金额用 REAL；`account_type`/`tx_type` 无 CHECK | 不改列类型（迁移风险大），在仓储层加白名单校验 ✅ 已修 (WP-A，列类型刻意不变；白名单常量在 `src/config/index.ts`，由仓储层强制) |
### WP-B 仓储层 — 写作用域 `src/repositories/`

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| RP-01 | P0 | `transaction-repo.ts:softDelete` | 只改主表，不写 `deleted_at`；30 天判定用的是 `tx_date` | 写 `deleted_at = todayStr()`；`findDeleted`/`purgeExpired` 改按 `deleted_at` ✅ 已修 (WP-B) |
| RP-02 | P1 | `transaction-repo.ts:permanentDelete` | 无 `isDeleted` 守卫（活跃交易可被硬删）；5 条 DELETE 非原子；缺 `split_transactions`/`amortization_schedules`/`pending_items` 级联；`:112-123` 的"归档冲回分录"写进同一 tx 后被 `:125` 全删，是死代码 | 加守卫；包 `db.transaction`；补级联；删掉死代码 ✅ 已修 (WP-B) |
| RP-03 | P1 | `transaction-repo.ts:findDetails` | 只传 `offset` 不传 `limit` → `OFFSET` 无 `LIMIT` 语法错误 | `offset` 时必须补 `LIMIT -1` ✅ 已修 (WP-B) |
| RP-04 | P1 | `account-repo.ts:getBalance` / `getAllWithBalances` | 把已软删除的交易算进余额；N+1 | `getBalance` 加 `is_deleted = 0`（join transactions）；`getAllWithBalances` 改一条聚合 SQL ✅ 已修 (WP-B) |
| RP-05 | P1 | `account-repo.ts:update` | 调用方对象键直拼 SQL；`update(id,{})` → `SET WHERE` 语法错；无列白名单；`undefined ?? null` 静默清空 | 加白名单 + 空对象守卫，与 `transaction-repo.update` 对齐 ✅ 已修 (WP-B) |
| RP-06 | P2 | `account-repo.ts:117` vs `getBalance:59` | 方向判定两套硬编码白名单，口径不一 | 抽一个 `isAssetAccountType()` 共用 ✅ 已修 (WP-B) |
| RP-07 | P2 | `subject-repo.ts:getNextSubjectCode` | 编码分配无并发保护，可能撞 UNIQUE | 冲突重试 ✅ 已修 (WP-B) 🌟注：`getNextSubjectCode` 实际在 `account-repo.ts`，已在 `account-repo.create()` 与 `subject-repo.createL3()` 两处插入点加重试 |
| RP-08 | — | `__tests__/transaction-repo.test.ts` | 2 个红测试是"日期腐烂"（写死 2026-05-15），根因是 RP-01 | 修完 RP-01 后改成相对日期，必须绿 ✅ 已修 (WP-B) |

### WP-C 分录构建 — 写作用域 `src/services/journal-entry-builder.ts`、`subject-resolver.ts`、`split-transaction.service.ts`

**硬约束：`buildEntries()` 必须变成纯函数（不写库）。所有副作用（`investment_lots`、`depreciation_configs`、`amortization_schedules`）挪到 `persistSideEffects(txId, input)`，在 `db.transaction` 内、拿到 txId 之后执行。** 这是 C 与 E 的分界：**C 负责写这三张表的行，E 只负责读取/消费。**

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| JE-01 | P0 | `buildInvestmentSell` | 储备回冲只写一边 → 借贷差恒等于 revAmt（实测 dr14000 / cr12000）；且回冲分录没带 `l3SubjectId`，`getValuationReserve` 永远看不见 → 每次卖都重复冲 | 回冲成对：`dr 303 revAmt / cr 40201 revAmt` 并带 l3；`gain = amount - (sellCost + revAmt)`；校验 `quantity ≤ totalQty` | ✅ 已修 (WP-C)
| JE-02 | P0 | `update()` | 先删全部分录再重建；archived/deleted 的抛错发生在删除之后 → 归档交易被清空；build 抛错则交易剩 0 条分录 | 先 `buildEntries` 成功 → 再在 `db.transaction` 内删旧写新回填；全部包事务 | ✅ 已修 (WP-C)
| JE-03 | P0 | `process()` / `update()` | 全程无事务 | 包 `db.transaction` | ✅ 已修 (WP-C)
| JE-04 | P0 | `buildValuationAdjust` | 用「市值 − 原始成本」的累计差，重复提交同一市值就重复入账（实测两次 → 资产 12000）；`diff===0` 时返回空分录但交易照建 | 用增量 = 目标市值 − 当前账面（成本 + 已调整）；为 0 时不建交易 | ✅ 已修 (WP-C)
| JE-05 | P1 | `buildLoanRepay` | 本金缺省取 `amount`（还款总额，含利息）→ 利息记两遍（实测 还1050/息50 → 现金多扣50） | 本金缺省 `amount - interest`；三者相加不符则抛错 | ✅ 已修 (WP-C)
| JE-06 | P1 | `buildPrepaidAmortize` | `amortization_schedules.transaction_id` 硬编码 0；且 `prepaid>0 && !l3SubjectId` 时根本不建计划（14100 只增不减） | 建计划挪到 `persistSideEffects`，用真实 txId；`l3SubjectId` 可空但要能归集 | ✅ 已修 (WP-C)
| JE-07 | P1 | `buildAssetPurchase` | 编辑一次就重复创建固定资产账户 + 折旧配置 + lot | `update` 时先清理该 tx 产生的旧配置；或按 (txId) 唯一约束去重 | ✅ 已修 (WP-C)
| JE-08 | P1 | `process/update` + `transactions.amount` | `amount` 存表单原值，与分录脱钩：工资/分拆/资产处置显示 ¥0 或错的数 | `amount` 取该类型明确的语义金额（工资=税前、分拆=分项合计、处置=实收），并校验分拆合计 | ✅ 已修 (WP-C)
| JE-09 | P1 | `buildIncome/buildExpense/...` | `subjectId=0` 时 `saveTransaction` 走 fallback，但分录仍写 0 → 孤儿科目 | 统一在 `process` 入口解析，`subjectId<=0` 直接抛错 | ✅ 已修 (WP-C)
| JE-10 | P1 | `buildExpense` 分拆 | 分录贷方用 splits 合计，`transactions.amount` 用表单值，两者可以不等且都不校验 | 校验相等；不等抛错 | ✅ 已修 (WP-C)
| JE-11 | P2 | 全局 | 金额浮点未收口 | 统一 `round2()` | ✅ 已修 (WP-C)
| JE-12 | P1 | `getSubjectBalance` / `buildAssetDispose` | 按整个 151xx 科目取累计折旧，不按具体资产 | 按该资产的账户（l3SubjectId）聚合（与 WP-E 的 DP-02 对齐） | ✅ 已修 (WP-C)

### WP-D 报表与期间 — 写作用域 `report-generator.ts`、`balance-calculator.ts`、`indicator.service.ts`、`excel-export.service.ts`、`saved-report.service.ts`、`src/utils/format.ts`

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| RG-01 | P0 | `report-generator.ts:162-179,211-212` | 资产负债表：`fixedDetail`（原值）与「固定资产（净值）」同时计入 → 原值算两遍；`depTotal` 是负数，`原值 - depTotal` 变相加 → 净值>原值（实测 12000→14000）；`isBalanced` 恒 false | 汇总只加净值行；`depTotal` 取 `Math.abs` 再减 ✅ 已修 (WP-D) |
| RG-02 | P0 | `report-generator.ts:227-233,255` + `balance-calculator.ts:includeOpening` | 利润表用 `closingBalance`（累计余额）当本期发生额 → 6 月报表含 1–5 月（实测 收入 10000→10500） | 利润表用 `debitAmount/creditAmount`（期间发生额） ✅ 已修 (WP-D) |
| RG-03 | P0 | `balance-calculator.ts:49-66`、`report-generator.ts:325-334,391-397` | 报表不排除软删除交易 | 统一 `JOIN transactions t ... AND t.is_deleted = 0` ✅ 已修 (WP-D) |
| RG-04 | P1 | `balance-calculator.ts:47-97` | 每科目 2 条 SQL（~120 科目 × 2），三张报表都调 → 手机端卡顿 | 改成 1–2 条聚合 SQL 在 JS 里分组 ✅ 已修 (WP-D) |
| RG-05 | P1 | `report-generator.ts:326,344` | 查了 `cash_flow_category` 却不用，按 txType 硬分类 | 优先用科目配置，未配置才回落 txType ✅ 已修 (WP-D) |
| RG-06 | P2 | `report-generator.ts:279-283` | L1 标题 `unshift` 到顶部、顺序反了 | 按 code 有序合并 ✅ 已修 (WP-D) |
| RG-07 | P2 | `utils/format.ts:formatMoney` | `Math.abs` 吞负号；`__tests__/utils-config.test.ts:17` 把 bug 锁成期望 | 去 `Math.abs`，用 `Intl.NumberFormat`；同步改断言 ✅ 已修 (WP-D) |
| RG-08 | P2 | `utils/format.ts:5-8,19-21` + `App.vue:58-60`、`stores/accounts.ts:59-61` | 纯日期串走 `new Date()` 按 UTC 解析，`toISOString().slice(0,10)` → 负时区差一天 | 新增 `localDateString(d)`、`addDays(str,n)`，纯日期串不再过 `new Date()` ✅ 已修 (WP-D) |
| RG-09 | P2 | `utils/format.ts:addMonths` | 返回 7 字符 `YYYY-MM` | 改为返回 `YYYY-MM-DD`（末月取该月最后一天），**所有人改用它** ✅ 已修 (WP-D) |

> **WP-D 备注（RG-01..RG-09 已修，供 WP-C/E 对齐）**
> - `addMonths(date, months)` 现在**总是返回目标月最后一天的 `YYYY-MM-DD`**：`addMonths('2026-01', 1) === '2026-02-28'`、`addMonths('2026-01-15', 1) === '2026-02-28'`、`addMonths('2024-01', 1) === '2024-02-29'`、`addMonths('2026-01', -1) === '2025-12-31'`。入参仍是 `YYYY-MM` 或 `YYYY-MM-DD`。WP-C/E 直接用它填 `entry_date` / `due_date`（永远 10 字符）。
> - 新增 `localDateString(d: Date | string)`、`addDays(str, n)`；`formatDate` 已改为 `localDateString` 的别名，纯日期串不再经过 `new Date(string)`（RG-08）。
> - RG-07 是**唯一**允许改断言的例外：`__tests__/utils-config.test.ts` 的 `formatMoney(-50)` 期望由 `'¥50.00'` 改为 `'-¥50.00'`，并新增 `formatMoney(-0.001) === '¥0.00'`。
> - WP-D 新增测试：`src/__tests__/WD-period.test.ts`（期间隔离 / 软删除 / 资产负债平衡 / 日期工具 / 查询次数上限）。
> - `BalanceCalculator.calculate(year, month, includeOpening=false)` 现在只返回**期间发生额**（opening=0、closing=期间净额）；利润表用它，资产负债表用 `true`。
> - **独立审查 A 的两条 P2 已修（WP-D 第二轮）**：
>   ① 指标口径（`indicator.service.ts`）：income/expense **改用期间发生额**（income = `creditAmount − debitAmount`，expense = `debitAmount − creditAmount`），asset/liability/equity 仍用期末余额。6 月 `TOTAL_INCOME` 不再含 1–5 月。软删除过滤未变。
>   ② Excel 导出行结构（`excel-export.service.ts`）：金额列只放**计入合计**的行——`StatementRow.isHeader=true` 的 L1 表头、资产负债表的分组标题与 L2 明细（原值/累计折旧）都不进金额列（明细金额挪到第三列）。导出 `incomeStatementRows()/balanceSheetRows()` 是纯函数，可单测；金额列求和 === 合计行。现金流量表在 `excel-export.service.ts` 里**没有**导出路径，不存在同类问题。
> - 给 WP-E 的接口：`classifyCashFlow()` 已新增 `opening → null`、`TX_TYPE_NAMES.opening = '期初余额'`。若按审查 A「期初余额被算成经营流入」改用独立 `tx_type = 'opening'`，报表侧无需再改（改 note 过滤则与报表无关）。
> - 第二轮新增测试：`src/__tests__/WD-export-indicator.test.ts`（指标期间口径 / 导出行相加 === 合计 / 资产负债表明细不进合计）。
> - **独立审查 C 的 P1 已修（WP-D 第三轮，C-3 现金流量表）**：
>   ① `closingCash` 改为 `getCashBalance(cashAccounts, periodEnd)` 的**真实余额**（不再 `opening + netIncrease` 推算），`openingCash` / `closingCash` 永远与账户余额一致，相邻月份「上月期末 = 本月期初」恒成立。
>   ② 新增字段 `unclassifiedNet = closingCash − openingCash − netIncrease`，把"没进入任何分类的现金变动"显式暴露（正常为 0），`netIncrease` 仍是三大分类合计。
>   ③ **转账口径判断**：`classifyCashFlow('transfer')` 保持 `null`（现金↔现金内部搬运、净额 0），但**现金 → 负债账户**（还信用卡/还款，`add.vue` 转账目标可直接选负债账户）按对方科目/账户性质归为 **financing**；对方是资产账户 → investing；对方科目配了 `cash_flow_category` 则以配置为准（RG-05 优先）。行名显示为「转账（招行信用卡）」。
> - 第三轮新增测试：`src/__tests__/WD-cashflow.test.ts`（转账还卡 `opening + netIncrease === closingCash`、未分类差额 `unclassifiedNet`、现金↔现金转账不计、3 月期末 === 4 月期初、跨年 12 月期末 === 1 月期初）。
> - 给 WP-F 的提示：`pages/reports/cash-flow.vue` 目前只显示 `netIncrease`；若 `unclassifiedNet !== 0`，建议加一行「未分类现金变动」说明差额，否则用户会看到"净增加额 0 但期末余额变了"。
> - **【P0，桌面端实测】年末结账后资产负债表不平 — 已修（WP-D 第五轮）**：
>   - 根因：`report-generator.ts` 把权益里「本期结余」整行**无条件覆盖**成 `incomeTotal − expenseTotal`（累计损益）。结账分录是 `Dr 302 / Cr 301`，结完账 301=11800、302=−6800，覆盖后 302 的 −6800 被丢掉 → 净资产 11800+6800=18600（资产 11800）→ 不平。
>   - 口径（Lead 定，外部 SQL 实证）：**报表「本期结余」= 累计损益 + 302 账面余额**。结账前 6800+0=6800；结账后 6800+(−6800)=0。恒等式：`净资产合计 === 301余额 + 302余额 + 累计损益`（其余权益行如 303 按账面值相加）`=== 资产合计`。
>   - `pages/settings/year-end-close.vue` 同时修 5 处：结账成功后 `await loadData()`（并显示「本轮结转 ¥X」）、整段包 `db.transaction`（不再可能留单腿分录）、分录日期改 `period` 期末（`new Date(y, m, 0)`，不再用"今天"）、按年度 `note='年末结账' AND is_deleted=0` 的重复结账守卫、预览行改为显示「已结转 / 将要结转」而不是恒定的 ¥0。
>   - 新增测试：`src/__tests__/WD-year-end-close.test.ts`（结账前/后平衡、302 真实余额仍计入、连续两年、亏损年度方向相反、利润表不受影响、交易层只 1 笔平衡 transfer 且日期=期末，外加页面 5 项修复的源码契约）。

### WP-E 折旧/摊销/定期/待办/初始化 — 写作用域 `depreciation.service.ts`、`amortization.service.ts`、`recurring.service.ts`、`pending.service.ts`、`setup.service.ts`

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| DP-01 | P0 | `depreciation.service.ts:168-172` | 计提的贷方分录 `l3_subject_id` 写死 NULL，而 `getAccumulatedDepreciation` 按 l3 反查 → 恒返回 0 | 贷方写入资产账户 id **✅ 已修 (WP-E)** |
| DP-02 | P1 | `depreciation.service.ts:terminate` | accumulated=0 → `netValue=原值`，已提折旧被再记一次损失；且分录差 residualValue（实测 贷6000/借5400） | 修 DP-01 后重算；金额改为 `原值-累计折旧` 并与累计折旧借方凑平 **✅ 已修 (WP-E)**（`Dr 处置损益(账面净值) + Dr 累计折旧 = Cr 原值`） |
| DP-03 | P1 | `depreciation.service.ts:update` | `is_active` 缺省填 1 → 已终止配置改参数就复活；`newMonthlyDep` 算完不用 | 保留原 is_active；把月额落库或从"剩余可折旧额/剩余月数"推导 **✅ 已修 (WP-E)**（保留原值并 `return` 推导出的月折旧额） |
| DP-04 | P1 | `depreciation.service.ts:132` | 循环上界只有 `monthsElapsed`，从不与 `usefulMonths` 比 → 提满后继续无限计提；末期不倒挤余数 | 上界 `min(monthsElapsed, usefulMonths)`；末期倒挤 **✅ 已修 (WP-E)** |
| DP-05 | P0 | `depreciation/amortization/recurring.generatePendingItems` + `utils/format.ts:addMonths` | `dueDate` 是 `YYYY-MM` → 落到 `entry_date` 后报表按字符串比较永久归错月 | 统一 `YYYY-MM-DD` **✅ 已修 (WP-E)**（三个 service 落库前统一 `localDateString()`，weekly 分支不再 `toISOString()`） |
| DP-06 | P1 | `amortization.service.ts:78-85` | 把 account id 当 subject id 查 `accounting_subjects` → 恒失败 → 摊销永远记 50101 | 按 §1 修正语义；摊销科目用 50702 **✅ 已修 (WP-E)**（归集账户从 `accounts.subject_id` 取，费用科目优先 50702） |
| DP-07 | P1 | `recurring.service.ts:141-161,215-263` | 生成的分录可能只有一边（账户为空）甚至 0 条；`isLiability` 声明未用；未覆盖所有 txType；无事务 | 生成前校验账户/科目齐全，缺则抛错；补全分支或复用 `JournalEntryBuilder`；包事务 **✅ 已修 (WP-E)**（10 种类型有完整模板 + 借贷平衡校验 + 事务；需要批次/摊销副作用的 4 种类型明确拒绝） |
| DP-08 | P1 | `recurring.service.ts:201-212` | 隔多月只补最近一期，中间月份永久缺失 | 循环补齐所有到期期次 **✅ 已修 (WP-E)**（`dueDates()` 返回 `(lastGenerated, today]` 全部期次，`last_generated` 只前进） |
| DP-09 | P1 | `pending.service.ts:dismiss` | `generateAll` 先删未完成项再重建 → 忽略的项每次刷新都回来 | 加 `dismissed` 状态位 **✅ 已修 (WP-E)**（复用 `is_done = -1`，按 `(item_type, reference_id, due_date)` 去重，不改 schema） |
| DP-10 | P2 | `setup.service.ts:37-40` | `setDate(0)` + `toISOString()` → 时区差一天 | 用 RG-08 的本地日期工具 **✅ 已修 (WP-E)** |
| DP-11 | P1 | `setup.service.ts:44` | 整个向导包在事务里，靠 Lead 已修的 txDepth 互斥才安全；仍要确认 payload 校验 | 加输入校验（余额可负、名称非空） **✅ 已修 (WP-E)**（先全量校验再入库：名称非空/余额有限数/科目存在；空行跳过；事务回滚有测试锁定） |

> **WP-E 备注（DP-01..DP-11 已修，供 Lead / 审查对齐）**
> - **DP-09 实现选择**：不改 schema，复用 `pending_items.is_done` 三态 —— `0` 待处理、`1` 已执行、`-1` 已忽略。
>   `dismiss()` 改为 `UPDATE ... SET is_done = -1`（不再 DELETE）；`generateAll()` 只清理 `is_done = 0` 的行，
>   重建时按 `(item_type, reference_id, due_date)` 跳过 `is_done <> 0` 的键 —— 已忽略/已执行都不会复活，也不会重复入账。
> - **折旧期次生成改为「返回全部到期期次 + 按到期日去重」**：不再用 `COUNT(is_done=1)` 当游标，
>   否则"忽略中间某一期"会把期次游标算错。已执行/已忽略的期次由 `PendingService` 按 due_date 精确去重。
> - **DP-07 支持范围**：`income / salary / expense / transfer / loan_receive / loan_repay /
>   credit_card_spend / credit_card_repay / asset_purchase / valuation_adjust` 可独立生成完整分录；
>   `investment_buy / investment_sell / asset_dispose / prepaid_amortize` 需要投资批次/折旧/摊销副作用（WP-C 负责），
>   规则校验阶段直接标注"暂不支持"并跳过，执行阶段抛错 —— 不再产生空交易。
>   `valuation_adjust` 在定期规则里语义为「本期公允价值调整额」（正=增值 → Dr 资产/Cr 30300，负=减值反向）。
> - **`amortization_schedules.l3_subject_id` 语义**：账户 id。`src/__tests__/coverage-gaps.test.ts`
>   原用例 `should fallback to 50101 when L3 subject type is not expense` 拿 `accounting_subjects.id` 当 l3 传，
>   前提本身就是 DP-06 的 bug；已按新语义重写为 `should fall back to the default expense subject when the linked
>   account's subject is not an expense`（断言 50702、l3=账户 id、分录成对），断言只增不减。
> - 新增测试：`src/__tests__/WE-depreciation.test.ts`、`WE-amortization.test.ts`、`WE-recurring.test.ts`、
>   `WE-pending-setup.test.ts`（共 32 条）。
>
> **WP-E 二轮（独立审查 A / 会计正确性）**
> - **A-P1（P1）折旧改期超额**：期次金额现在只有**一个算法** `buildSchedule()`
>   （`update()` / `generatePendingItems()` / `nextPeriodAmount()` 共用）：理论月额 → 末期倒挤 →
>   **再夹「剩余可折旧额 =（原值−残值）− 已提累计」上界**，预算耗尽即停；`update()` 的返回值就是生成器下一期金额。
>   `executePending()` 另加一道防线：金额超过剩余可折旧额直接抛错。已提满再改 `useful_months` 也不会把净值折穿。
>   ⚠️ 需跟随调整的文案（不在 WP-E 作用域）：`src/pages/settings/depreciation.vue` 弹窗提示
>   「剩余期间月折旧额将重新计算」→ 建议改为「已提折旧不受影响，剩余期间按新的剩余可折旧额平均分摊」。
> - **A-P2-1**：折旧 / 摊销生成待办时都加了 `dueDate <= today` 门槛（`generatePendingItems(now?)` 支持注入"今天"便于测试）。
> - **A-P2-2**：`pending.execute()` 先查该行 `is_done` —— `-1` 报「已忽略」、`1` 报「已执行过」、行不存在报错，杜绝重复入账。
> - **A-P2-3**：`SetupService.isSetupComplete()` 改看 `app_settings.setup_completed`（与写入同事务），
>   兼容老库（有 30100 分录 / 已有账户）；「资产 = 负债」净资产 0 时不再永远 false。
> - **A-P2-4**：期初余额交易改用 `tx_type = 'transfer'`（与 `year-end-close.vue` 同一"非现金结转"约定），
>   现金流分类器对它返回 `null` → 期初只落在 `openingCash`，不再算成「经营活动流入」。
>   备注：`src/stores/accounts.ts:60-76`（新增账户时的期初余额）仍是 `income`/`expense`，同一问题，属 WP-F 作用域。
> - 新增测试：`src/__tests__/WE-review-a.test.ts`（11 条）。
>
> **WP-E 三轮（审查 C / 会计与数据正确性）**
> - **C-1 摊销末期倒挤**：每期金额由 `periodAmount()` 产出（理论月额 → **末期 = 应摊总额 − 已摊累计**），
>   Σ各期 === `total_amount`，14100 精确归零（100/3、100/6、100/7、1000/3 均有实测）；`executePending`
>   落账金额以计划为准，并再夹一次「14100 归集账户的剩余借方余额」——摊满后再执行直接抛错，不会摊成负资产。
> - **C-2 编辑预付不重摊**：已摊期数取 `max(表内 periods − remaining_periods, 账本里 14100 贷方分录期数)`；
>   计划被 WP-C 重建、`remaining_periods` 复位成全部期数时仍能识别已摊进度（保守口径：宁可少摊也不摊成负数）。
>   `executePending` 的用户名写回也改成 `remaining = periods − (已摊+1)`，可自愈历史脏 `remaining_periods`。
> - **C-3 重复终止守卫**：`terminate()` 入口 `if (!config.isActive) throw '该折旧配置已终止，不能重复终止'`。
> - **C-4 折旧参数校验**：`create()` 拒绝 `usefulMonths` 非正整数、`原值 <= 0`、`残值 < 0`、`残值 >= 原值`
>   （旧实现会退化成「1 期提完全部原值」或静默产 0 期待办）。
> - **C-5 setup 边界**：余额取绝对值、方向按「类型基准方向 × 余额符号」决定（负数资产 → 贷资产科目，
>   负数负债 → 借负债科目），不再出现负金额分录/负 `transactions.amount`；余额 0 只建账户不写 0 元凭证；
>   `execute()` 入口加 `isSetupComplete()` 幂等守卫，重复执行直接拒绝。
> - 新增测试：`src/__tests__/WE-review-c.test.ts`（14 条）。
> - ⚠️ 两处随行为变更同步更新的**旧断言**（原断言锁的是 bug，不是放宽）：
>   `WE-pending-setup.test.ts` 的负余额用例由「`transactions.amount === -1200`」改为「金额 1200 + 借方 + 全表无负金额」；
>   `WE-amortization.test.ts` 的「摊完」用例改为走新的计划推导金额（仍断言 remaining=0、is_active=0、待办 0）。

### WP-F 页面/组件/store/shim — 写作用域 `src/pages/**`、`src/components/**`、`src/stores/**`、`src/uni-shim.ts`、`src/App.vue`
| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| UI-01 | P0 | `App.vue:76-81` | `prompt()` 在 Android WebView 返回 null → 设了密码就永久白屏；校验在数据渲染之后；PIN 明文 | 新建 `PinDialog` 组件（可重试、带"忘记密码"逃生口）；闸门移到路由守卫/首屏前；PIN 存加盐哈希 **✅ 已修 (WP-F1)** |
| UI-02 | P0 | `uni-shim.ts:38-47` + `export.vue:76-89`、`settings/index.vue:109-115` | `showModal` 不支持 `editable`/`content` → 设 PIN 后导出恒失败；"清空数据"确认形同虚设 | `ModalDialog` 支持输入并回传 `content`；两处改用 **✅ 已修 (WP-F1)**（组件/shim 侧已修，页面侧待 WP-F 页面负责人跟进） |
| UI-03 | P0 | 7 处 `<span name="close">` | 零尺寸空元素，不可见不可点 → 5 个页面删不掉东西 | 新建 `IconClose.vue` 或直接 `✕` 文本 + 点击热区 **✅ 已修 (WP-F3)**（统一 `.del-btn`：inline-flex 28×28 热区；顺带修掉 setup 的 `name="plus"` 与 settings/reports 的 `name="arrow-right"`） |
| UI-04 | P0 | `add.vue:585,604-612` | 记账零校验：空→0、负数、NaN、日期任意字符串 | 提交前校验金额>0、科目必选、日期合法 ✅ 已修 (WP-F2) |
| UI-05 | P0 | `add.vue:586` | 未选科目静默回填"第一个二级支出科目" | 未选则报错，不猜 ✅ 已修 (WP-F2) |
| UI-06 | P1 | `add.vue:614` + `finally` | 保存后有 1 秒窗口可重复提交 | 用 `if (saving.value) return` 守卫 + 导航前不复位 ✅ 已修 (WP-F2) |
| UI-07 | P0 | `import.vue:139-181` | 无字段白名单/版本/外键校验；逐条直写无事务；`subject_id=0`；**无 journalEntries 时只写交易不写分录（幽灵账）** | 全量预校验 → 事务内一次性写入；缺分录的数据拒绝导入并说明 ✅ 已修 (WP-F2) |
| UI-08 | P1 | `import.vue:chooseFile` | 取消选文件后 Promise 不 resolve → loading 永久卡死 | `onchange` + `oncancel`/超时兜底 ✅ 已修 (WP-F2) |
| UI-09 | P1 | `export.vue` | 未 await `downloadBlob`；固定文件名互相覆盖 | await + 文件名带时间戳 ✅ 已修 (WP-F2) |
| UI-10 | P1 | `search.vue` / `balance-sheet.vue` / `subject-balance.vue` | 不读首页传入的 `?type=` / `?period=` | 读 `onLoad` 参数 **✅ 已修 (WP-F3)**（balance-sheet/subject-balance 已接 `onLoad` + `normalizePeriod`；`search.vue` 属 `src/pages/transactions/`，不在 WP-F3 作用域）。`search.vue` 的 `?type=` ✅ 已修 (WP-F2)（`onLoad` → `parseTxTypeParam` → `buildSearchQuery`，非法值忽略；测试 `WF2-search.test.ts`） |
| UI-11 | P1 | `index.vue:270,286,290` | `loadRecent()` 未 await → 标签永不显示；`Math.max(0, closingBalance)` 吞掉负数收入 | await；去掉 `Math.max(0,…)` **✅ 已修 (WP-F3)**（`await txStore.loadRecent()` + 收支合计直接用有符号 `closingBalance` 并 `round2` 收口） |
| UI-12 | P1 | `stores/subjects.ts:74-79` | 用蛇形 `r.subject_code` 读已被转成 camelCase 的行 → 科目树账户节点永不显示 | 改 `r.subjectCode`/`r.subjectId` **✅ 已修 (WP-F1)** |
| UI-13 | P1 | `accounts/detail.vue` / `accounts/index.vue` | 未 load 就 `getById`；弹窗状态不重置、无提交锁 | 补齐 **✅ 已修 (WP-F3)**（detail 先 `await accountStore.load()` 再 `getById` 并加空账户/异常兜底；index 加 `blankAcc/resetForm` + `saving` 提交锁 + 名称校验） |
| UI-14 | P2 | `stores/dialogs.ts:22-29,56-64` | 弹窗单例，后一次覆盖前一次 resolve → 前一个 await 永不返回 | 新调用先 resolve 旧值或拒绝并发 **✅ 已修 (WP-F1)** |

### WP-G 构建与平台 — 写作用域 `vite.config.ts`、`package.json`、`index.html`、`capacitor.config.json`、`.github/workflows/`、`build/`、`electron/`

| ID | 严重度 | 位置 | 问题 | 修法 |
|---|---|---|---|---|
| BF-01 | P0 | `build/electron-main.cjs:189,192` | 入口指向不存在的 `dist/build/h5/index.html`；`package.json` 无 `main` | 统一指向 `dist/index.html`（`INDEX_HTML` 常量 + 缺失时打日志）；`package.json` 补 `"main": "build/electron-main.cjs"` ✅ 已修 (WP-G) |
| BF-02 | P0 | `vite.config.ts` | 缺 `base`，产物用绝对 `/assets/`，`file://` 下 404 → 白屏 | `base: './'` ✅ 已修 (WP-G)（实测 `dist/index.html` 为 `./assets/index-*.js`；CI 加「Verify relative asset paths (BF-02)」守门） |
| BF-03 | P1 | `capacitor.config.json:13-19` | `android.permissions` 不是合法键，整段被忽略；`MANAGE_EXTERNAL_STORAGE` 从未进 manifest | 删掉整段无效配置 ✅ 已修 (WP-G)；导出改走 App 私有目录 `Directory.Data` + 系统分享，见 `docs/BUGS-REPORT-WP-G.md` §2（`src/pages/settings/export.vue` 的 `Directory.ExternalStorage` 分支 ✅ 已由 WP-F2 收口：去掉 ExternalStorage，改 Documents→Data 计划 + `@capacitor/share` 动态 import 优雅降级） |
| BF-04 | P1 | `capacitor.config.json:5-7` | `server.androidScheme: "http"` → 非安全上下文，且数据锁死在该 origin | 改回 `"https"` ✅ 已修 (WP-G)（同时删掉无意义的 `android.allowMixedContent`） |
| BF-05 | P1 | `index.html:8-10` | Google Fonts 渲染阻塞，国内丢包时 splash 都画不出来 | `media="print" onload="this.media='all'"` + `<noscript>` 兜底；`#splash` 字体栈改为纯本地 ✅ 已修 (WP-G) |
| BF-06 | P1 | `.github/workflows/build-apk.yml:46-54` | 只装 SDK 34，Capacitor 8 模板要 36 + AGP 8.13；`cap add` 每次重生成工程 | 装 `platforms;android-36 build-tools;36.0.0`（模板 `variables.gradle` 实测 compileSdk/targetSdk=36、AGP 8.13.0、Gradle 8.14.3）✅ 已修 (WP-G)；4 个 `@capacitor/*` 依赖锁成精确版本 |
| BF-07 | P2 | `package.json` | devDependencies 无 `typescript` → 14.6k 行 TS 从未类型检查 | 加 `typescript@5.9.3` + `@dcloudio/types@3.4.32` + `"typecheck": "tsc --noEmit"` ✅ 已修 (WP-G)；首次全量检查 19 个 error，全在别人作用域，逐条记在 `docs/BUGS-REPORT-WP-G.md` §3 |
| BF-08 | P2 | `build/electron-main.cjs.map` | 发布物含主进程 sourcemap（含 sql.js 源码） | 删除 121KB 遗留 map + `build/.gitignore` 忽略 `*.map` + 测试锁死 build/ 下无 map ✅ 已修 (WP-G) |
| BF-09 | P0 | `build/electron-main.cjs:saveDatabase` | `db.export()` 是 close+reopen 语义，连接级 PRAGMA 全归零；`saveDatabase()` 只 export+写文件不重设 → `db-execute`/`db-insert` 的**第一次落盘就把 init 下发的 `foreign_keys=ON` 抹成 OFF**，Electron 端外键只在事务窗口内生效（审查 A / WP-A 实测：init 后 1 → export 后 0 → 孤儿行可插入） | 抽 `REQUIRED_PRAGMAS` + `applyPragmas(db)`（与 `sqlite-h5.ts` 同源清单），`initDatabase()` 与 `saveDatabase()`（export 之后、写文件之前）两处都调；测试锁死调用顺序 ✅ 已修 (WP-G)（实测修复后 export+applyPragmas → `foreign_keys=1`，孤儿行被 `FOREIGN KEY constraint failed` 挡住；与 DB-06 四端对齐一致） |
| BF-10 | **P1** | `electron/preload.js` + `build/electron-main.cjs` 三个 db 通道 + `Menu` + CSP | 审查 E：preload 把**任意 SQL** 暴露给渲染进程（无白名单/无参数校验）。真 electron + 生产产物实测：**锁着的状态下**能 `SELECT` 出全部备注、`DROP TABLE tags`、多语句 `PRAGMA foreign_keys=OFF; BEGIN; DELETE …; COMMIT;`、删掉 `app_settings` 的 PIN 两行；生产构建还留着 DevTools 菜单且无 CSP。`nodeIntegration:false`/`contextIsolation:true` 有效（不是 RCE），但这个桥等于把整库 root 交给渲染进程 | 新增 `build/sql-guard.cjs`：①单语句（渲染端 `splitStatements` 拆包）；②DDL「形状 + 表名」白名单（`DROP TABLE` 仅 `recurring_rules`/`amortization_schedules` 及其 `__v2_new`/`_orphans`）+ 60s 初始化窗口；③PRAGMA 仅 `foreign_keys=ON`/`table_info(<已知表>)`/`user_version`；④PIN 键保护（锁定时禁写、禁明文 `app_pin`、禁整表清空 `app_settings`）；⑤只读模式 `db-lock-state`（锁定期间只放行 `app_settings` 的 SELECT）。生产 `devTools:false` + 菜单按 `isDev` 移除 DevTools + `finbook://` 自定义协议下发 CSP（`wasm-unsafe-eval` 兼容 sql.js，`file://` 回落保留）✅ 已修 (WP-G)；真机复测：12 条攻击全部 `[CODE]` 拦截，2 笔备注在锁定态读不到、解锁后正常，库 20 表/13 索引/用户数据零变化。详见 `docs/BUGS-REPORT-WP-G.md` §7 |
| BF-11 | P0（加固） | `build/electron-main.cjs:initDatabase` / `saveDatabase` | 收窄过程中发现：`app.on('activate')` 会再跑一次 `createWindow()` → `initDatabase()`，与 `saveDatabase()` 的「export → 写文件」交错时，init 可能读到正在被写的半截文件（SQLite 把零长/截断文件当空库打开），随后空库被写回 → **账本可能被清空**（CDP 压测里抓到过一次磁盘上 0 表的库） | 所有 db 操作串行化（`withDbLock` promise 队列）+ 落盘改「写 `.tmp` → `renameSync`」原子替换 + 0 字节文件当空库不覆盖老库 ✅ 已修 (WP-G)；修复后同一压测（12 条攻击 + 锁/解锁 + 写入）磁盘库始终 20 表、数据完好 |
| BF-12 | **P0** | `build/electron-main.cjs` 的 CSP `connect-src` + `src/pages/settings/import.vue` 的 `fetch(blobUrl)` | **桌面端真跑（真 Electron 生产构建 + CDP）发现：JSON 备份导入 100% 不可用。** 点「选择文件并导入」→ 选完文件后页面**毫无反应**（无 toast、无进度、无报告）。控制台实测：`Connecting to 'blob:finbook://app/…' violates the following CSP directive: "connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com"` —— `connect-src` 没有 `blob:`，而导入要靠 `fetch(blobUrl)` 读用户选的文件 | ① `uni-shim.ts` 把选中的原始 `File` 按 URL 登记，`readPickedFileText()` 优先 `file.text()`（读内存、不经网络栈，不受 `connect-src` 约束），登记不到才回落 `fetch`；② CSP 补 `blob:`（`connect-src` 与 `img-src`），顺手收掉两个已无用的 Google 域名、补 `worker-src 'self'` / `frame-src 'none'` 钉死边界 ✅ 已修 (Lead + WP-G)；真 Electron 复测：「正在导入 63/63 笔，新增 0、跳过 63、失败 0」，账本行数不变。回归锁 `src/__tests__/WX-desktop-import-csp.test.ts`(6) + `WG2-csp-capacitor.test.ts` |
| BF-13 | **P0** | `src/services/report-generator.ts:317-344` + `src/pages/settings/year-end-close.vue` | **桌面端真跑发现：年末结账之后资产负债表立刻不平**，页面自己打出 `✗资产 = 负债 + 净资产`（实测 资产 ¥11800 vs 净资产 ¥18600）。根因：报表把权益里「本期结余」这一行**无条件覆盖**成 `incomeTotal − expenseTotal`（累计损益），把 302 的真实期末余额扔了。结账分录是 `Dr 302 / Cr 301`，结完账 301 已吸收利润（11800）、302 变 −6800，再叠一遍 +6800 就多算一次。**只在「302 从未被结转过」时这条覆盖才碰巧成立** | 口径改为 **`本期结余 = 累计损益 + 302 期末余额`**（结账前 6800+0=6800，结账后 6800−6800=0），`301`/`303` 等其余权益行仍用真实余额。不变量断言锁死：`净资产合计 === 301 + 302 + 累计损益 (+303) === 资产合计`。页面同时修 5 处：结账后重新 `loadData`（原来显示旧值，用户会以为没生效）、整段包 `db.transaction()`（原来可能留单腿分录）、分录日期改**期间末日**（原来用「今天」，12 月结账在 1 月点会记到新年度）、按年度查重拦截重复结账、预览改为「累计损益 / 302 账面 / 已结转 / 将要结转 / 结转后…」✅ 已修 (WP-D)；真 Electron 复测：结账后 `✓资产 = 负债 + 净资产`（资产 10630 / 本期结余 0）。回归锁 `src/__tests__/WD-year-end-close.test.ts`(12) |
| BF-14 | **P0** | `build/sql-guard.cjs` 的 `mainVerb()` 只取第一个词 | **R5 独立审查实测走通的绕过：`WITH` 被算进 READ_VERBS，CTE 前缀被当成「读」。** 锁定态下 `WITH x AS (SELECT 1) UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'` 一路放行到 `db.run()` → PIN 哈希被改成攻击者的值；`WITH x AS (SELECT 1) DELETE FROM app_settings WHERE key IN ('app_pin_hash','app_pin_salt')` → PIN 两行被删 → 下次启动 `readPinState` 返回 `enabled:false`，**应用锁凭空消失**。同族的第二处空子：PIN 键用 `char()/`\|\|`/LIKE/substr()/x''` 拼出来时，原来的字面量匹配看不见 | ① `mainVerb()` 改为**depth-aware 词法扫描**：取 depth 0 的第一个 DML/SELECT 动词（CTE 体都在括号里），`WITH … UPDATE/DELETE/INSERT` → 写；括号内出现 DML（data-modifying CTE）→ 升级为写；解析不出主语句 → 保守抛 `CTE_UNRESOLVED`。② app_settings 写语句加**键白名单**（`db_version`/`setup_completed`/`app_pin*`）+ **禁动态拼键**（`char(/||/substr(/upper(/LIKE/GLOB/…`）+ 禁 `INSERT … SELECT` + 键位置必须是字面量或 `?`（`x'…'` 十六进制也没戏）✅ 已修 (WP-G)；真 sql.js 复现「改前 PIN 被改/被删、改后抛 `LOCKED_WRITE` 且库不变」，`WG4-cte-pin-bypass.test.ts`(39) 锁死；合法 app_settings 写语句（迁移/初始化/设 PIN/清 PIN/恢复出厂）7 种形状全部放行 |

---

## 3. 验收标准（Lead 与审查 agent 用）

1. `npx vitest run` 全绿（248 条原有 + 新增），**不许 skip、不许改弱断言**。
2. `npx vite build` 成功。
3. 新增「借贷平衡」不变量测试：遍历 14 种 txType，`Σdebit === Σcredit`。
4. 新增「期间隔离」测试：跨月记三笔，各月利润表只含本月。
5. 新增「软删除」测试：删除后余额与报表立即变化。
6. 新增「持久化」测试：事务中不 flush、flush 后 `foreign_keys=1`、base64 快照往返一致。
7. 新增「日期」测试：所有生成的分录 `entry_date` 长度为 10。
8. 每修一个 P0，必须在 `docs/BUGS.md` 对应行追加 `✅ 已修 (WP-x)`。

---

## 4. 变更记录（按工作包）

- **WP-F2**（记账表单 + 导入导出）：UI-04 / UI-05 / UI-06 / UI-07 / UI-08 / UI-09 已修；UI-10 的 `search.vue` 部分已修。
- **WP-F2 追加**：`security.vue` / `export.vue` / `settings-index` 的 PIN 迁移已跟进 —— 三处全部改走 `@/stores/security` 的 `isPinEnabled` / `setPin` / `clearPin`（`security.vue`）、`isPinEnabled` + `verifyPinFromDb`（`export.vue` 的 `checkPin`）、`editable` + `isResetConfirmed(res3.content)`（`settings/index.vue` 清空数据的第三次确认）。不再直接读写明文 `app_pin`。
- **WP-F2 追加（BF-03 src 侧）**：`export.vue` 去掉 `Directory.ExternalStorage` 分支，改为 `Documents → Data` 私有目录 + `@capacitor/share` 动态 import（未安装时优雅降级，只提示真实路径）；**遗留**：需要安装 `@capacitor/share` 才能弹系统分享面板。
- **WP-F2 追加（WP-C 协同）**：`add.vue` 的 `save()` 把 builder 抛出的业务错（科目为空 / 分拆合计不一致 / 估值未变化 / 已归档不可改 / 卖出超持仓）用 `res.message` 原样弹 toast。
- **WP-F2 修复（审查 B P1，会丢数据）**：导入去重从「集合」改为「多重集」——按指纹统计条数，只补「备份次数 − 库内次数」的差额。同一天同金额同备注的多笔合法交易不再被吞（旧实现源库 2 笔 → 目标库 1 笔、报告 `added=1 skipped=1`）。`skipped` 语义改为「库内已存在」。
- **WP-F2 文案改进**：导入拒绝时除逐条 id 外补一条文件级说明「请先在目标库建好同名账户/科目，或改用同一台设备导出后导入（本次未写入任何数据）」。（后续 P1-B 修复后，这条只在「备份依赖段与目标库都没有」时才会出现。）
- **WP-F2 修复（审查 B P1-A，阻塞级）**：「恢复出厂设置」原先先删 `transactions` → 被 5 张子表外键拦下，100% 失败且一行没删。现抽成 `src/pages/settings/factory-reset.ts`：子表优先的删除顺序 + `db.transaction` + 清理 `<table>_orphans` / `<table>__v2_new` 归档表 + 用户科目按 level 倒序删 + `app_settings` 保留 `db_version` + 重建预置科目/指标；失败弹真实原因。测试 `WF2-factory-reset.test.ts`。
- **WP-F2 修复（审查 B P1-B，阻塞级）**：备份无法跨设备恢复。导入前先补齐依赖实体：`subjects` 按 `code`、`accounts` 按 `subject_code` 判重插入/复用，建 `备份id → 目标库id` 映射；交易与分录的所有外键通过映射翻译，不再照抄备份 id；同一事务内，失败整体回滚。端到端测试见 `WF2-import-export.test.ts`「P1-B 跨设备恢复」。报告新增 `createdSubjects`/`createdAccounts`。
- **WP-F2 修复（REVIEW-E / task-10，安全类）**：
  1. 金额上界与 NaN 绕过：`checkAmount()` 要求有限、>0、≤ `1e12`、能安全收口到分；借贷平衡检查改为「先判有限再判差值」，`NaN >= 0.005` 恒 false 的绕过被堵死；`round2` 对非有限/非安全整数返回 `NaN`。
  2. 交易 id / 分录 id 唯一性：重复 id 直接拒绝（旧行为会让分录被写两遍，100 → 700）。
  3. 金额一致性：`AMOUNT_EQUALS_DEBIT_TYPES`（11 类）强校验 `amount == Σdebit`；`investment_sell` / `asset_dispose` 按语义只校验 `amount ≤ Σdebit`；`valuation_adjust` 的 amount 是目标市值，不参与该检查。
  4. CSV 公式注入：`escapeCsv()` 对以 `= + - @ \t \r` 开头的文本单元格前置 `'`，金额列保持纯数值。
  5. 文件名净化：`sanitizeFilenameSegment()` / `sanitizeExtension()` 去掉路径分隔符、引号、控制字符、`..`，基名截断 80；`export.vue` 的日期输入先过 `YYYY-MM-DD` 白名单。
  6. 附带：备份里的 `is_system` 一律强制 0（系统科目只由 seed 产生）；`subjects`/`accounts` 段上限 500/100。测试 `WF2-import-security.test.ts`（26 条）。
- **WP-F2 修复（REVIEW-E P2 / task-16 / E-3）**：XLSX 导出不是 well-formed XML。`xmlEscape()` 先经 `stripInvalidXmlChars()` 剔除 XML 1.0 非法码点（`0x00-0x08`、`0x0B`、`0x0C`、`0x0E-0x1F`、`0x7F`、`FFFE/FFFF`、孤立代理项），保留 `\t \n \r` 与 emoji 代理对；CSV 侧 `escapeCsv()` 同样先过 `stripInvalidCsvChars()`（保留 `\t \n \r`，由加引号逻辑保护），公式中和不变。测试 `WF2-export-xml.test.ts`（11 条）。
- 细节与格式约定见 `docs/BUGS-REPORT-WP-F2.md`。
