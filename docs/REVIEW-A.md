# 审查报告 A —— 会计正确性（第三人对抗式复核）

> 审查员：A（独立审查，未参与 WP-C / WP-D / WP-E 的任何实现）
> 审查对象：WP-C `journal-entry-builder.ts` / `split-transaction.service.ts` / `subject-resolver.ts`；
> WP-D `report-generator.ts` / `balance-calculator.ts` / `indicator.service.ts` / `utils/format.ts`；
> WP-E `depreciation.service.ts` / `amortization.service.ts` / `recurring.service.ts` / `pending.service.ts` / `setup.service.ts`
> 立场：**假定它们是错的，用可执行证据去证伪**。只读产品代码，未修改任何产品文件。
> 环境：2026-11-28，`D:\accounting app`，schema v2（`transactions.deleted_at`），`TestDatabase`（sql.js 内存库 + 真实 seed）。

## 0. 审查方法与可复现性

探针文件（临时，审完已删除）：`src/__tests__/ZZ-reviewA1.probe.test.ts`（13 条）、`src/__tests__/ZZ-reviewA2.probe.test.ts`（19 条）。

```
cd 'D:\accounting app'
npx vitest run src/__tests__/ZZ-reviewA1.probe.test.ts src/__tests__/ZZ-reviewA2.probe.test.ts
```
```
 ✓ src/__tests__/ZZ-reviewA1.probe.test.ts (13 tests) 308ms
 ✓ src/__tests__/ZZ-reviewA2.probe.test.ts (19 tests) 327ms

 Test Files  2 passed (2)
      Tests  32 passed (32)
```
「32 passed」的含义要说清楚：**包括用来记录 bug 的探针**——那几条断言的是「我实测到的事实」，不是「正确的期望」。凡是判定为 bug 的地方，下文都贴了原始输出，可以照着复现。

---

## 1. 新发现的问题（按严重度）

### [P1] 折旧中途修改 `useful_months` 后累计折旧会超额：实测提满 17000，而可折旧基数只有 12000
- 位置: `src/services/depreciation.service.ts:274-280`（`periodAmount` 用 `原值/useful_months` 整段重算）、`:95-102`（`update()` 算出的"剩余月额"只 return，不落库）、`:178-213`（`generatePendingItems` 按序号重新推导每期金额）
- 复现:
  ```ts
  // 原值 12000 / 残值 0 / 12 期，起始 = 10 个月前
  const cfgId = await dep.create({ originalValue: 12000, residualValue: 0, usefulMonths: 12, startDate: monthStartMonthsAgo(10), ... })
  // 按 12 期把 10 期全部执行 → 累计 10000
  const newMonthly = await dep.update(cfgId, { usefulMonths: 24 })
  const items = await dep.generatePendingItems()
  ```
- 实测输出:
  ```
  [A-11] 已提 10 期后累计 = 10000 （原值 12000）
  [A-11] update() 返回新月额 = 142.86 | 改期后重新生成的期次金额 = ["2026-02-28:500","2026-03-31:500","2026-04-30:500","2026-05-31:500","2026-06-30:500","2026-07-31:500","2026-08-31:500","2026-09-30:500","2026-10-31:500","2026-11-30:500"]
  [A-11] 生成器实际每期 = 500 （不是 update() 返回的 142.86 ）
  [A-11] 剩余 14 期 × 500 = 7000 ；已提 10000 ；累计将达 17000 > 可折旧基数 12000 → 超额 5000
  ```
- 判断: 这是 bug，且是 DP-03 没修干净，**从 UI 可直接触发**：`settings/depreciation.vue:186-190` 的「修改折旧参数」就调 `svc.update(id, { usefulMonths })`，改完弹"修改后剩余期间月折旧额将重新计算 / 修改成功"，但生成器并不按那个月额算。同一份配置存在**两套月额算法**：`update()` 用「剩余可折旧额 / 剩余月数」= 142.86（正确，因为它考虑了已提 10000），`generatePendingItems()` 用「(原值−残值)/useful_months」= 500（无视已提部分）。后者会一路提满 24 期 → 累计 17000，净值变负 5000；资产处置（`buildAssetDispose`）时 `depBalance > assetValue` 会直接抛「该资产累计折旧大于原值」。附带症状：历史期次金额被**追溯修改**（1000 → 500），如果那几期当初没执行，就会被按新金额少提。
- 建议修法: 把月额（或已提累计/剩余可折旧额）落库到 `depreciation_configs`；`periodAmount` 改为按「剩余可折旧额 / 剩余月数」推导并在末期倒挤；`generatePendingItems` 用「已提累计」封顶，永不超过 `原值−残值`。

### [P1] 同一天同一投资账户买两笔，编辑其中一笔会删掉**另一笔**的 lot（成本基数被破坏）
- 位置: `src/services/journal-entry-builder.ts:285-298`（`clearSideEffects` 用 `(l3_subject_id, buy_date) + ORDER BY id DESC LIMIT 1` 定位要删的批次）
- 复现:
  ```ts
  // 同日 2026-03-10，同一投资账户：先买 10 股@100（1000），再买 20 股@100（2000）
  await builder.update(firstTxId, { ...同一笔改为 10 股@150（1500） })
  ```
- 实测输出:
  ```
  [A-18b] 两笔买入后 lots = [{"id":1,"remainingCost":1000},{"id":2,"remainingCost":2000}]
  [A-18b] 编辑第一笔后 lots = [{"id":1,"remainingCost":1000,"quantity":10},{"id":3,"remainingCost":1500,"quantity":10}] （期望：第一笔 1500 + 第二笔 2000 = 3500）
  ```
- 判断: 这是 bug。`ORDER BY id DESC LIMIT 1` 命中的是**第二笔**（id=2）新建的 lot，而第一笔自己的旧 lot（id=1）留在库里没动 → 结果持仓变成 1000(旧) + 1500(新) = 2500，真实应为 3500；第二笔买入在持仓里凭空消失。后续任意卖出都会拿错的 `totalCost/totalQty` 算 `sellCost` 与 `gain`，叠加 30300 储备回冲 → 损益错。`JE-07 编辑一次就重复建 lot` 的原始症状确实不复现（我的 A-7/A-16 都验证了），但做法引入了新洞。UI 侧 `add.vue:447-449` 明确允许从**已有账户列表**里选 `l3SubjectId`，所以"同一账户多笔"是正常路径，不是幻想场景。
- 建议修法: `investment_lots` 加 `transaction_id`（迁移回填按 (l3, buy_date, id) 就近匹配），`clearSideEffects` 用 `transaction_id = ?` 精确删；在补列之前至少按 `id ASC LIMIT 1` + `remaining_cost = old.amount` 交叉校验。

### [P2] 同一资产账户重复购置 → `depreciation_configs` 被覆盖，折旧原值只剩最后一笔
- 位置: `src/services/journal-entry-builder.ts:348-391`（`persistAssetPurchaseSideEffects` 按 `account_id` 先 `DELETE` 再 `INSERT`）、`:300-303`（`clearSideEffects` 同样按 `account_id` 删）
- 复现:
  ```ts
  // 同一 13103 电子设备账户：先买 12000（12 期），再买 3000（12 期）
  await builder.process({ txType: 'asset_purchase', amount: 12000, l3SubjectId: assetAccountId, depreciationMonths: 12, ... })
  await builder.process({ txType: 'asset_purchase', amount: 3000,  l3SubjectId: assetAccountId, depreciationMonths: 12, ... })
  await builder.update(第一笔.transactionId, { ...重新提交 12000 })
  ```
- 实测输出:
  ```
  [A-18] 两次购置后 depreciation_configs = [{"originalValue":3000}] （两笔合计应为 15000）
  [A-18] 编辑第一笔后 = [{"originalValue":12000}]
  ```
- 判断: 这是 bug，但可达性受限，所以定 P2。`account_id` 上的 `UNIQUE` 被当成"每账户一条配置"，业务上却是"每笔购置一条"：两笔购置后配置原值只剩 3000，第一笔 12000 从不折旧；编辑第一笔又把配置改成 12000，第二笔彻底消失。**为什么不是 P1**：`add.vue:169-189` 的「购置固定资产」表单只填资产**名称**+分类，没有账户选择器，`l3SubjectId` 恒为 null → 每次购置都会自动新建独立账户，主路径踩不到；只有「编辑已购置资产」（`normalize` 会沿用 `old.l3SubjectId`）、API 直调、或导入复用同一账户时才触发。
- 建议修法: 配置粒度改成 `(account_id, transaction_id)` 唯一，`original_value` 允许按笔累计；编辑时只删自己那条（`transaction_id = ?`）。

### [P2] `assertBalanced()` 是死代码：声明为最高约束，但写库路径从未调用
- 位置: `src/services/journal-entry-builder.ts:108`（定义）；`:174-194`（`process`）、`:201-257`（`update`）只调 `assertUsable`（`:486`，只判空）
- 复现: `grep -rn "assertBalanced" src/`
- 实测输出:
  ```
  src\services\journal-entry-builder.ts:108:export function assertBalanced(entries: BuiltEntry[], context = '分录'): void {
  ```
  （仅定义处 1 处命中，无任何调用点）
- 判断: bug（回归闸门缺失，不是当前数值错）。我逐个模板复核 + A-1/A-6 实测，14 种 txType 的 Σdebit/Σcredit 全部相等（见 §2），所以**没有发现实际不平的样本**；但 BUGS §0.5 把这条列为最高约束，而落库前没有任何运行时校验，将来任一模板改动出错都会静默入库。
- 建议修法: `process()` / `update()` 在 `persistEntries` 之前调 `assertBalanced(entries, '交易')`（一条语句，零风险）。

### [P2] 折旧/摊销把「本月末」的待办提前算出来，执行后产生**未来日期**的凭证
- 位置: `src/services/depreciation.service.ts:194-206`（`monthsBetween(start, now)` 只比自然月，不看日）；`src/services/amortization.service.ts:72-88`（同款）
- 复现: `today = 2026-11-28`，配置起始 = 2 个月前的月初 → `generatePendingItems()` → 执行带未来日期的那条
- 实测输出:
  ```
  [A-15] today = 2026-11-28 | 待办 = 2026-10-31,2026-11-30 | 其中未来日期 = 2026-11-30
  [A-15] 执行该待办后生成的交易日期 = 2026-11-30 （today = 2026-11-28 ）
  [A-15b] today = 2026-11-28 | 摊销待办 = 2026-10-31,2026-11-30 | 未来日期 = 2026-11-30
  ```
- 判断: bug。月中打开 App 点「全部执行」，会立刻记一笔 `tx_date = 2026-11-30` 的折旧/摊销，凭证日期在**未来**；与 60 天归档、月结、报表期间的口径都冲突（而且用户当天就能看到"未来的"支出）。对比 `recurring.service.ts:289` 用的是 `if (due > today) break`（正确），说明这是折旧/摊销单侧漏改。
- 建议修法: 折旧/摊销的待办生成加 `dueDate <= today` 过滤（与 recurring 对齐），或 `monthsElapsed` 改成按日判断是否已过本月结账日。

### [P2] `PendingService.execute()` 不校验状态：已忽略（`is_done = -1`）的待办仍会入账
- 位置: `src/services/pending.service.ts:80-98`
- 复现:
  ```ts
  const item = (await pending.generateAll()).find(i => i.itemType === 'depreciation')!
  await pending.dismiss(item.id)      // 写 is_done = -1
  await pending.execute(item)         // 模拟 UI 拿着旧列表点击"执行"
  ```
- 实测输出:
  ```
  [A-12] dismiss 后 getAll 条数 = 1 | 数据库里该行 is_done = -1
  [A-12] 对已忽略项执行后：transactions 1 → 2 | pending 行 is_done = -1
  ```
- 判断: bug。三态（0 待处理 / 1 已执行 / -1 已忽略）只体现在查询过滤（`getAll` 用 `is_done = 0`）和 `UPDATE ... WHERE is_done = 0` 上，**执行入口没有前置校验**：分录/交易照样生成（transactions 1→2），而 `pending_items` 状态仍是 -1（更新影响 0 行）。后果是"忽略过的东西又扣了一次钱"，且列表上看不出来。我按指令逐个查了 `-1` 的处理：`depreciation.service.ts:283-290` 的 `countHandledPeriods` 用 `is_done <> 0` 把 -1 当"已处理"（诊断口径，可接受）；`pending.service.ts:46-51/73-78/94-97/116-121` 全部正确区分 0 与 `<>0`。**唯一漏的是 `execute()` 本身**。
- 建议修法: `execute()` 先 `SELECT is_done`，`!== 0` 直接抛「该待办已被忽略/已执行」。

### [P2] 事务嵌套保护四端不一致：h5/capacitor 无守卫，capacitor 连 `inTransaction` 都没有；被吞掉后是「静默半提交」
- 位置: `src/database/sqlite-capacitor.ts:186-200`（`BEGIN` 无守卫、**无 `inTransaction` getter**）；`src/database/sqlite-h5.ts:97`（有 getter）、`:162-176`（`transaction()` 同样无守卫）；`src/database/sqlite-app.ts:98-125`（`txDepth` 嵌套并入外层，getter 在 `:56`）；`sqlite-electron.ts` 继承 app 的基类 → 正确
- 复现:
  ```ts
  // TestDatabase 的 transaction() 与 h5/capacitor 同款（无条件 BEGIN）
  await db.transaction(async () => { await db.transaction(async () => 1) })
  await db.transaction(async () => { await builder.process({ ... }) })
  // 以及"内层失败被逐条 try/catch 吞掉"的场景（模拟 executeAll）
  ```
- 实测输出:
  ```
  [A-13] 嵌套 transaction 报错 = "cannot start a transaction within a transaction"
  [A-13] 外层事务内 process() 结果 = "cannot start a transaction within a transaction"
  [A-13b] innerError = "cannot start a transaction within a transaction" | outerError = ""
  [A-13b] 落库的行 = ["A","C"] （B 必然缺失；关键看 A/C 是否被静默提交）
  ```
- 判断: bug（潜在，当前无生产调用路径踩中）。服务层靠 `this.db.inTransaction === true` 规避嵌套 BEGIN（builder `:818`、depreciation `:311`、amortization `:167`、recurring `:434`），但 **capacitor 没有这个 getter**：`undefined === true` 为 false → 在 Android 上任何「外层事务里调 process()」都会硬抛。更危险的是 A-13b 实测：内层 BEGIN 失败后，内层的 `ROLLBACK` 把外层事务也结束掉，异常又被 `executeAll` 式的逐条 catch 吞掉，外层最终**不报错地提交了 A 和 C**，B 静默丢失 —— 正是要问的"静默丢事务"。目前 `import-pipeline.ts:436` 只做裸 INSERT、`executeAll` 不在事务里跑，所以还没暴露；但 `TransactionRepository.permanentDelete`（我 WP-B 写的）本身就开 `db.transaction`，一旦被包进外层事务就会踩。
- 建议修法: 把 `sqlite-app.ts:98-125` 的嵌套实现（`txDepth` 守卫 + `inTransaction` getter）复制到 h5 与 capacitor；事务类错误在 `executeAll` 里应向上抛而不是逐条吞。

### [P2] `setup` 净资产为 0 时 `isSetupComplete()` 永远 false，引导页会反复出现
- 位置: `src/services/setup.service.ts:97-98`（`netEquity === 0` 直接 return，不写权益分录）、`:34-41`（完成判定只看 `30100` 有无分录）
- 复现:
  ```ts
  await setup.execute({ accounts: [{ name:'现金A', balance: 5000, ... }],
                        liabilities: [{ name:'欠款B', balance: 5000, ... }] })
  await setup.isSetupComplete()   // → false
  ```
- 实测输出:
  ```
  [A-17] 资产=负债=5000 → isSetupComplete = false | 交易数 = 2 | 30100 分录数 = 0
  ```
- 判断: bug（边界但可复现：只要用户资产与负债正好相等）。数据其实已经写好（2 笔交易），但完成标志为 false → 每次启动都认为没初始化，向导会再次出现，重复提交还会重复建账户。
- 建议修法: 完成判定改成"存在 note='期初余额' 的交易"或"存在由 setup 创建的账户"，不要依赖 `30100` 分录。

### [P2] 期初余额被现金流量表算成「经营活动现金流入」
- 位置: `src/services/setup.service.ts:68-79`（资产期初写成 `tx_type='income'`、负债期初写成 `'expense'`）+ `src/services/report-generator.ts:78-102`（`classifyCashFlow('income') = 'operating'`）
- 实测输出:
  ```
  [A-14] setup 完成?  true
  [A-14] 上月现金流：operatingInflows = [{"name":"收入","amount":10000}] operatingNet = 10000 netIncrease = 10000 closing = 10000
  [A-14] 本月现金流：opening = 10000 netIncrease = 0 closing = 10000
  ```
- 判断: bug（口径错）。期初建账的 10000 是"存量搬入"，不是经营流入；建账那个月的现金流量表把 `closingCash` 算成 10000 全靠"经营流入 10000"，经营净现金流被凭空放大一个月。利润表不受影响（按科目类型统计，期初打在资产科目上）。
- 建议修法: 期初用独立 `tx_type`（如 `opening`）并让 `classifyCashFlow` 返回 `null`；或在 `generateCashFlow` 里排除 `note = '期初余额' / '期初净资产（自动计算）'` 的交易。

### [P2] 指标服务用累计 `closingBalance`，不是当期发生额（口径未声明）
- 位置: `src/services/indicator.service.ts:69-88`（`calc.calculate(year, month)` 默认 `includeOpening = true`）+ `src/services/balance-calculator.ts:98-117`
- 实测输出:
  ```
  [A-10] 5 月指标 = [..."房租合计=500","总收入=10000","结余率=19.9601"]
  [A-10] 6 月指标 = [..."房租合计=500","总收入=10500","结余率=20.9581"]
  [A-10] 软删除房租后 6 月指标 = [..."房租合计=0","总收入=10500","结余率=10500"]
  ```
- 判断: 半是 bug、半是口径。**软删除处理正确**（删掉房租后 `SUM(501)` 立刻归零 ✓）；但「6 月总收入 = 10500」把 5 月的 10000 算进去了 —— 如果指标页语义是"当月"，所有收入/支出类自定义指标都是累计值（年初至今），数值偏大；而资产负债类指标（`SUM(1xx)`、`NET_ASSET`）本来就该用累计。同一套公式里混了两种口径，且没有任何地方声明。
- 建议修法: `evaluate()` 增加期间口径：`TOTAL_INCOME/TOTAL_EXPENSE` 用 `debitAmount/creditAmount`（期间发生额），存量类继续用 `closingBalance`；或在 UI 上标注"累计/当期"。

### [P2] Excel 导出的利润表「行相加 ≠ 合计」
- 位置: `src/services/excel-export.service.ts:83-88`（把 `stmt.incomes` / `stmt.expenses` 全量导出，再写"收入合计/支出合计"）+ `src/services/report-generator.ts:382-392`（L1 表头行带 rollup 金额）
- 实测（A-9 的行结构）:
  ```
  [A-9] 利润表 totalExpense = 300 | 行 = ["50100@L1=300","50101@L2=300","50102@L2=0",...]
  ```
- 判断: bug（展示/导出，不是总额算错）。`ReportGenerator` 的行结构是"L1 表头（金额=子项合计）+ L2 明细"，网页端各页都做了过滤（`expense-ranking.vue:54` `level===2`、`expense-analysis.vue:125` `level>=2`、`income-statement.vue:123-125` `!isL1`），但 `excel-export.service.ts` 没有过滤 → 导出的表格里 `50100` 与 `50101` 各 300，列相加 600 ≠ "支出合计 300"。
- 建议修法: 导出时过滤 `level === 2`（或把 L1 行 amount 置空只留标题）；更彻底的做法是给行加 `isHeader` 标记，让消费方不必猜。

---

## 2. 原始症状逐条复现：全部确认修复

> 以下 11 项是 Lead 点名要求"真跑、确认不复现"的。每项都是新建内存库、走真实服务、贴原始输出。

### [已确认修复] 卖出投资 + 先估值：`Σdebit === Σcredit`，且该投资 30300 储备余额 = 0
- 位置: `journal-entry-builder.ts:611-652`（`buildInvestmentSell`）
- 复现: 收入 50000 → 买入 100 股@100（10000）→ 估值 12000 → 全部卖出 12000
- 实测输出:
  ```
  [A-1] valuation: Σdebit=2000 Σcredit=2000 entries=[{"direction":"debit","subjectId":8,...,"amount":2000},{"direction":"credit","subjectId":31,...,"amount":2000}]
  [A-1] sell: Σdebit=14000 Σcredit=14000 entries=[{"direction":"debit","subjectId":31,"l3SubjectId":2,"amount":2000},{"direction":"credit","subjectId":37,"l3SubjectId":2,"amount":2000},{"direction":"debit","subjectId":3,"accountId":1,"amount":12000},{"direction":"credit","subjectId":8,"l3SubjectId":2,"amount":12000}]
  [A-1] 30300 该投资储备余额 = 0
  [A-1] 12101 投资资产余额 = 0
  ```
- 判断: JE-01 原始症状（实测 dr14000/cr12000、储备看不见、每次卖重复冲）**不复现**：回冲成对且两条都带 `l3SubjectId`，卖完后储备与投资资产都归零。

### [已确认修复] 资产负债表：固定资产 + 两期折旧 → `isBalanced === true`，净值 = 原值 − 累计折旧（不大于原值）
- 位置: `report-generator.ts:212-236,285-305`
- 复现: 收入 100000 → 买设备 12000（12 期）→ 提 2 期（各 1000）
- 实测输出:
  ```
  [A-2] 折旧待办： 2026-09-30:1000, 2026-10-31:1000, 2026-11-30:1000
  [A-2] 累计折旧 = 2000
  [A-2] 原值合计 = [ 12000 ] 净值行 = 10000 totalAssets = 98000 totalLiab = 0 totalEquity = 98000 isBalanced = true
  ```
- 判断: RG-01 原始症状（净值 12000→14000、`isBalanced` 恒 false）**不复现**：净值 10000 = 12000 − 2000，小于原值，三表勾稽为 true。

### [已确认修复] 利润表期间隔离：5 月 10000、6 月 500 → 6 月收入 = 500（不是 10500）
- 位置: `report-generator.ts:309-335`（改用 `debitAmount/creditAmount`）
- 实测输出: `[A-3] 5月收入 = 10000 6月收入 = 500`
- 判断: RG-02 原始症状（6 月含 1–5 月）**不复现**。

### [已确认修复] 软删除一笔支出后，当月支出立即变小
- 位置: `balance-calculator.ts:56-88`（两处 SQL 都 `JOIN transactions ... is_deleted = 0`）+ `account-repo.getBalance`
- 实测输出: `[A-3] 支出 800 删除前 = 800 删除后 = 0 | 账户余额 -800 → 0`
- 判断: RG-03 原始症状**不复现**；同一条测试里还顺带验证了账户余额同步变化（WP-B 的 RP-04）。

### [已确认修复] 编辑已归档交易：抛错且原分录一条不少
- 位置: `journal-entry-builder.ts:146-149`（`assertEditable`）、`:201-220`（守卫在任何 DELETE 之前）
- 实测输出: `[A-4] 归档编辑后分录条数 = 2 总额 = 200`
- 判断: JE-02 原始症状（归档交易被清空）**不复现**。另有 A-16 覆盖另一半："build 失败时旧分录完好"：
  ```
  [A-16] build 抛错 = "该投资没有可卖出的持仓（investment_lots 为空）" | 分录 2 → 2
  ```

### [已确认修复] 同一市值连续两次估值：资产停在 11000/12000，不翻倍
- 位置: `journal-entry-builder.ts:659-674`（增量 = 目标市值 − 当前账面）
- 实测输出:
  ```
  [A-4] 第一次估值后 = 11000
  [A-4] 第二次同额估值： 估值未发生变化（目标市值 = 当前账面价值），无需调整 | 余额 = 11000
  [A-4] 改成 12000 后 = 12000
  ```
- 判断: JE-04 原始症状（两次同额 → 资产 12000、空分录仍建交易）**不复现**：第二次直接抛错、不建交易，余额停在 11000。

### [已确认修复] 还贷 1050 / 息 50 / 本金留空 → 现金只扣 1050
- 位置: `journal-entry-builder.ts:690-720`
- 实测输出:
  ```
  [A-4] 还款分录 = [{"direction":"debit","subjectId":84,"amount":50},{"direction":"debit","subjectId":23,"amount":1000},{"direction":"credit","subjectId":3,"accountId":1,"amount":1050}] | 现金 70000 → 68950
  ```
- 判断: JE-05 原始症状（本金默认取 amount → 利息记两遍、现金多扣 50）**不复现**：本金 = 1050 − 50 = 1000。

### [已确认修复] 预付摊提 `prepaidAmount > 0`：不再 FK 报错，`amortization_schedules.transaction_id` 是真实 txId
- 位置: `journal-entry-builder.ts:326-346`（用真实 txId；l3 退到付款账户）
- 实测输出:
  ```
  [A-5] 摊销计划 = [{"transactionId":2,"periods":11,"remainingPeriods":11,"startDate":"2026-01-15","l3SubjectId":1}] | 分录 = [{"direction":"debit","subjectId":46,"amount":1000},{"direction":"debit","subjectId":16,"amount":11000},{"direction":"credit","subjectId":3,"accountId":1,"amount":12000}]
  ```
- 判断: JE-06 原始症状（`transaction_id` 硬编码 0 → FK 违规；`prepaid>0 && !l3SubjectId` 时不建计划）**不复现**：真实 txId=2、11 期、`start_date` 10 字符。

### [已确认修复] 折旧：提满 `usefulMonths` 期后不再产生待办；末期倒挤；提前终止借贷相等
- 位置: `depreciation.service.ts:194-195`（上界 `min(monthsElapsed, usefulMonths)`）、`:274-280`（末期倒挤）、`:120-169`（终止）
- 实测输出:
  ```
  [A-5] start=24 个月前、usefulMonths=12 → 待办期数 = 12
  [A-5] 3 期金额 = 33.33+33.33+33.34 = 100
  [A-5] 终止分录 = [{"direction":"debit","amount":10000},{"direction":"debit","amount":2000},{"direction":"credit","amount":12000}] | Σdr = 12000 Σcr = 12000
  ```
- 判断: DP-04（提满后无限计提）、DP-02（终止借贷差残值）原始症状**不复现**：24 个月前起也只出 12 期；100/3 期除不尽时末期倒挤 33.34，合计精确 100；终止分录 借 10000（净值）+ 2000（冲累计折旧）= 贷 12000（原值），且之后 `getAccumulatedDepreciation` 归零。

### [已确认修复] 定期记账：跨 5 个月能补 5+ 期；daily/weekly 规则能入库
- 位置: `recurring.service.ts:259-293`（`dueDates` 补齐全部到期期次）、`:242-249`（`last_generated` 只前进）、`schema` 频率 CHECK 5 值
- 实测输出:
  ```
  [A-5] start = 2026-06-01 today = 2026-11-28 → 期数 = 6 2026-06-01,2026-07-01,2026-08-01,2026-09-01,2026-10-01,2026-11-01
  [A-5] 执行完全部期次后再生成 = 0
  [A-5] 5 值频率入库 = [{"id":2,"frequency":"daily"},{"id":3,"frequency":"weekly"}]
  ```
- 判断: DP-08（隔多月只补最近一期）、DB-02（频率 CHECK 只允许 3 值）原始症状**不复现**：6 期全补齐，执行后 `last_generated` 推进不再重复；daily/weekly 能落库。

### [已确认修复] 所有生成的 `entry_date` 长度都是 10
- 复现: 14 种 txType 各一笔 + 分拆 + 摊销执行 + 折旧执行，共 39 条分录
- 实测输出: `[A-6] 分录总数 = 39 | 非 10 字符 = []`
- 判断: DP-05 / RG-09 原始症状（`YYYY-MM` 落进 `entry_date` → 报表永久归错月）**不复现**。

### [已确认修复] `buildEntries()` 确实是纯函数（不写库）
- 位置: `journal-entry-builder.ts:500-508`
- 复现: 先造好 lot / 折旧配置 / 摊销计划，然后对 14 种 txType 逐个调 `buildEntries`，前后比对 7 张表行数
- 实测输出:
  ```
  [A-7] buildEntries 前 = {"transactions":4,"journal_entries":9,"investment_lots":1,"depreciation_configs":1,"amortization_schedules":1,"split_transactions":0,"edit_history":0}
  [A-7] buildEntries 后 = {"transactions":4,"journal_entries":9,"investment_lots":1,"depreciation_configs":1,"amortization_schedules":1,"split_transactions":0,"edit_history":0}
  ```
- 判断: JE-03/C-E 分界的核心承诺成立：副作用确实全部搬到了 `persistSideEffects`（里面才有 `INSERT/UPDATE`）。

### [已确认修复] `assertBalanced()` 的 0.005 容差不可被绕过（但见 P2：它没被接线）
- 实测输出（探针断言，全部通过）:
  ```
  差 0.004 → 通过；差 0.01 → 抛"借贷不平"
  分拆合计差 0.01（33.33+66.66 vs 100）→ 抛"分拆合计不一致"
  10 笔各多 0.001 → 仍抛"借贷不平"（总额比较，不能靠多笔小数稀释）
  ```
- 判断: 容差本身没问题：金额都过 `round2`（2dp），所以"<0.005"实际等价于"必须完全相等"；分拆与多期场景也绕不过（累计误差会超过半分）。

### [已确认修复] 报表遇到「真实 L3 科目」不重复计
- 复现: 在 50101 下建真实 L3 科目记 300 支出；另在 10201 下建真实 L3 资产科目记 500 资产
- 实测输出:
  ```
  [A-9] 利润表 totalExpense = 300 | 行 = ["50100@L1=300","50101@L2=300","50102@L2=0",...]
  [A-9] 资产负债表 totalAssets = 4700 totalLiab = 0 totalEquity = 4700 isBalanced = true
  [A-9b] totalAssets = 500 totalEquity = 500 isBalanced = true | 流动资产行 = ["现金=0","银行存款=500",...]
  ```
- 判断: `ownBalance`（L2 减掉被折叠的 L3）+ `getRolledUpBalance` 的组合正确，L3 只算一次；`indicator.service.ts:122-136` 的 `ownRows` 同款逻辑也正确（`SUM(501)` = 300）。**唯一残留风险是行结构本身**（L1 表头带 rollup 金额），见 P2「Excel 导出」。

---

## 3. 结论

**能不能上线：修掉 2 条 P1 之后可以上线；现在不能。**

- **P0：没有。** 原始 7 个 P0 症状（JE-01/02/03/04、RG-01/02/03、DP-01/04/05、DB-02 …）我逐条真跑复现，**全部不复现**。会计恒等式在 14 种 txType、分拆、多期折旧、摊销、定期、处置、还贷各场景下都成立（§2 的 32 条探针全过）。
- **上线前必须修（P1，都是"数字错但不报错"，且都能从 UI 直接触发）**：
  1. 折旧中途改 `useful_months` → 累计折旧超额（实测将达 17000，基数 12000）。触发面：`settings/depreciation.vue:187-190` 的「修改折旧参数」弹窗，改完还提示"剩余期间月折旧额将重新计算"，而实际生成器并不按这个算。修法：月额/已提累计落库，`periodAmount` 按剩余额推导并封顶。
  2. 同日同投资账户两笔买入，编辑其一删掉另一笔 lot（实测持仓 3500 → 2500）。触发面：`add.vue:464-479` 的投资品选择器直接列**已有投资账户**，同账户多笔是主路径。修法：`investment_lots` 加 `transaction_id` 精确清理。
  这两条都出在 `journal-entry-builder` 的**副作用定位**与 `depreciation.service` 的**月额推导**上，跟 WP-B/WP-D 无关；修它们不需要动分录模板和报表。
- **强烈建议同期修（P2 里最扎眼的两条）**：折旧/摊销的"未来日期凭证"（月中执行就产生未来交易）、`pending.execute` 对已忽略项仍入账（重复扣钱）。
- **可排后续**：折旧配置按账户覆盖（P2，编辑资产时才踩）、`assertBalanced` 未接线（加一行调用即可，顺便把回归闸门关上）、h5/capacitor 事务嵌套保护与 `inTransaction` 对齐（潜在，当前无路径）、`setup` 净资产 0 完成标志、期初余额被算作经营流入、指标累计/当期口径、Excel 导出行结构与合计不自洽。
- **未覆盖的说明**：本轮只做"跑得出来的数字正确性"，未做性能（RG-04 的 N+1 只看了 SQL 条数）、未做四端真机交互、未审 WP-F 的页面层（只在需要确认渲染口径时读了 3 个报表页的过滤逻辑）。
