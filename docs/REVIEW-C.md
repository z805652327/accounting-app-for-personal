# 审查报告 C —— 会计与数据正确性（第三人对抗式复核，第 3 轮）

> 审查员：C（未参与 WP-A~G 中任何会计相关实现）
> 立场：**假定这套代码是错的，用可执行证据去证伪**。只信自己跑出来的输出，不信注释/文档/提交信息。
> 快照：`D:\accounting app`，HEAD `a0fc7d1`，工作树干净（`git status --porcelain` 空），
> `schema.ts` / `journal-entry-builder.ts` / `depreciation.service.ts` 等 mtime 全部为 2026-11-28 00:18–00:48，审查期间无人改动。
> 环境：Windows / Node 24.15.0 / vitest 3.2.4 / `TestDatabase`（sql.js 内存库 + 真实 seed）。
> 本轮**只读产品代码**，`src/` 下除 `ZZ3-acc-*.test.ts` 探针外未改任何文件；探针已全部删除。

## 0. 方法与去重

- 探针 8 个文件、52 条用例，全部用 `TestDatabase` 真跑：`ZZ3-acc-1-types`（14 种类型，8 条）、`ZZ3-acc-2-state`（删除状态机，10 条）、`ZZ3-acc-3-dep`（折旧/摊销/浮点，9 条）、`ZZ3-acc-4-period`（期间/现金流/初始化/投资，10 条）、`ZZ3-acc-5-proof`（取证，5 条）、`ZZ3-acc-6-sideeffects`（副作用 vs 软删除，5 条）、`ZZ3-acc-7-rows`（行级取证，2 条）、`ZZ3-acc-8-verify`（补证，3 条）。
- 复现方式统一是 `npx vitest run src/__tests__/ZZ3-acc-<n>-*.test.ts`，每条用例内部的输入都写在下文「复现」里（探针已删，照抄即可重建）。
- **去重**：已通读 `docs/BUGS.md`（71 条）、`docs/REVIEW-A.md`、`docs/REVIEW-B.md`、`docs/FIX-SUMMARY.md` §5「明确未做」。下文 16 条（2×P0 / 8×P1 / 6×P2）**均不在**这些台账/报告里；凡与旧条目同族但不同触发序列的，我在「判断」里显式标了「这不是 XX 的重复，区别是……」。
- 被点名要求「不许重复报」的 `FIX-SUMMARY.md` §5 七项（`@capacitor/share`、跨设备只恢复账目、Electron 无打包配置、`electron/` 调试探针、主 chunk 1.13 MB、无真机验证、`update()` warnings 出口）**均未涉及**。

---

# 一、必须修（P0）

### [P0] 删除一笔「投资买入」后，持仓批次还在 → 仍能卖出不存在的持仓，现金凭空 +12000、投资资产变 -10000、虚增收益 2000，而资产负债表照样报「✓ 平衡」

- 位置:
  - `src/services/journal-entry-builder.ts:1062-1069`（`getLotSummary` 直接读 `investment_lots`，不看交易是否已删）
  - `src/services/journal-entry-builder.ts:1071-1089`（`reduceLots` 同理）
  - `src/repositories/transaction-repo.ts:123-132`（`softDelete` 只改主表）、`:152-173`（`permanentDelete` 级联 6 张表，**没有** `investment_lots` / `depreciation_configs`）
  - 表结构层：`src/database/schema.ts:178-191`（`investment_lots.transaction_id` **刻意不加外键**，删交易时无人清理）
- 复现（`ZZ3-acc-1`/`ZZ3-acc-5`/`ZZ3-acc-7`；等价 UI 路径：交易详情页「删除」→ 再记一笔「投资卖出」）:
  ```ts
  const buy = await b.process({ txType:'investment_buy', txDate:'2026-03-01', amount:10000,
    subjectId: id('12101'), l3SubjectId: inv, accountId: cash, quantity:100, unitPrice:100 })
  await new TransactionRepository(db).softDelete(buy.transactionId)   // 详情页「删除」
  await b.process({ txType:'investment_sell', txDate:'2026-03-05', amount:12000,
    subjectId: id('12101'), l3SubjectId: inv, accountId: cash, quantity:100 })   // 正常卖出表单
  ```
- 实测输出:
  ```
  [E1-a 买入后] ASSET ROWS = ["银行存款:90000","投资资产:10000"]
  [E1-a] TOTAL A/L/E = 100000 0 100000 isBalanced= true
  [E1-b 软删买入后] ASSET ROWS = ["银行存款:100000"]
  [E1-b] TOTAL A/L/E = 100000 0 100000 isBalanced= true
  [E1-c 卖掉已删除的持仓后] ASSET ROWS = ["银行存款:112000","投资资产:-10000"]
  [E1-c] TOTAL A/L/E = 102000 0 102000 isBalanced= true
  [E1-c] 账户余额(getBalance) = 112000 | 利润表收入 = 2000
  ```
  ```
  [S2] 永久删除后 transactions = 1 | journal_entries = 2 | investment_lots = [{"id":1,"transactionId":2,"remainingQty":100,"remainingCost":10000}]
  [S2] 交易已彻底不存在后再卖出 = 卖出成功 txId=3 | 12101 = -9900 | 现金 = 109900
  ```
- 判断: 这是 bug，而且是本报告里最贵的一条。`investment_lots` 是卖出成本与损益的唯一依据，但它**完全脱离交易生命周期**：
  1. 软删除只翻 `transactions.is_deleted`，批次原封不动（S2：`transaction_id=2` 已经指向一条**物理不存在**的交易，仍是 `remaining_qty=100`）；
  2. 卖出只校验「批次里有持仓」，于是 100 股被"卖掉"了一次根本没入账的买入 → 贷 12101 10000（账上已无此资产）→ **投资资产 -10000**；借现金 12000 → **现金比真实多 12000**；差额记 40201 收益 2000 → **利润表凭空多 2000 收入**；
  3. `isBalanced` 仍为 `true`（因为卖出的两腿自相平衡），`balance-sheet.vue:45-46` 照常显示 ✓ —— **用户看不到任何异常**，正是「静默错账」。
  4. 同一缺陷在「永久删除」路径上更彻底：`permanentDelete` 删了 6 张子表却独独漏掉 `investment_lots` / `depreciation_configs`（`transaction-repo.ts:160-171`），批次永久成孤儿。
- 建议修法: 软删除时同步失效该交易产生的副作用行（`investment_lots` 按 `transaction_id` 打墓碑或删行 + 把已卖数量回补），`softDelete/restore/permanentDelete` 三处都要处理；`getLotSummary/reduceLots` 至少 JOIN `transactions` 过滤 `is_deleted=0` 与 `archived`。

### [P0] 删除一期折旧凭证后再处置该资产 → 资产负债表**不平**（实测差额 -2000、页面显示 ✗），累计折旧符号翻正、固定资产净值 -1000

- 位置:
  - `src/services/depreciation.service.ts:273-281`（`getAccumulatedDepreciation` 只扫 `journal_entries`，**不 JOIN transactions 过滤 is_deleted**）
  - `src/services/journal-entry-builder.ts:1044-1060`（builder 侧同一查询，同样不过滤）
  - `src/services/journal-entry-builder.ts:902-933`（`buildAssetDispose` 用上面这个数当 `depBalance` 去借 151xx）
  - `src/services/depreciation.service.ts:342-366`（`handledPeriods` 也把已删凭证算成"已处理"）
- 复现（`ZZ3-acc-7` E2；UI 路径：购置 12000/12 期 → 执行 2 期待办 → 在详情页删掉其中 1 期折旧 → 对该资产记「资产处置」）:
  ```ts
  await b.process({ txType:'asset_purchase', txDate:'2026-01-01', amount:12000, subjectId:id('13103'),
    l3SubjectId: asset, accountId: cash, depreciationMonths:12, residualValue:0, note:'笔记本' })
  for (const i of await dep.generatePendingItems('2026-03-31')) await dep.executePending(i)  // 2 期
  await new TransactionRepository(db).softDelete(depTx[0].id)                              // 删 1 期
  await b.process({ txType:'asset_dispose', txDate:'2026-04-01', amount:12000,
    subjectId:id('13103'), l3SubjectId: asset, accountId: cash, disposalProceeds: 0 })
  ```
- 实测输出:
  ```
  [E2-a 软删一期后] ASSET = ["银行存款:88000","电子设备:12000","设备累计折旧:-1000","固定资产（净值）:11000"] | A/L/E= 99000 0 99000 isBalanced= true
  [E2] 服务累计折旧 = 2000
  [E2] 处置分录 = ["debit:2000","credit:12000","debit:10000"]
  [E2-b 处置后] ASSET = ["银行存款:88000","设备累计折旧:1000","固定资产（净值）:-1000"] | A/L/E= 87000 0 89000 差额= -2000 isBalanced= false
  [E2] 4 月利润表 支出合计 = 10000 | 507 行 = ["50700=10000(header)","50701=0","50702=0","50703=10000"]
  ```
- 判断: 这是 bug，且是**会计恒等式直接破掉**的那一类（`isBalanced=false`，`balance-sheet.vue:45-46` 会显示 ✗）。根因是两套累计折旧口径：
  - 报表口径（`BalanceCalculator`，`balance-calculator.ts:56-66`）**排除软删除** → 15103 只剩 -1000；
  - 服务口径（`getAccumulatedDepreciation`）**包含软删除** → 认为已提 2000。
  于是处置按 2000 去借累计折旧，比账上多借 1000 → 15103 变成**借方 1000**（报表里「设备累计折旧」显示 **+1000**，方向反了）→ 固定资产净值 = 0 − 1000 = **-1000**（负固定资产）；同时处置损失按 10000 记（50703），利润表 50701 只有 0（那期被删了）→ 资产 87000 对不上 权益 89000，**差 2000**。
  附带：`handledPeriods` 把已删凭证当"已处理"，因此**被删的那一期永远不会被重新生成**（实测重新生成待办从 2026-04 开始，2026-02 永久缺失）→ 即使不处置，该资产也会永久少提 1000。这条与 REVIEW-A 的 A-11/A-15/DP-04 都不同族：那几条是"月额算法/未来日期"，这条是"软删除没有传导到累计折旧口径"。
- 建议修法: `getAccumulatedDepreciation`（两处）与 `handledPeriods` 统一 `JOIN transactions t ON t.id = je.transaction_id AND t.is_deleted = 0`；`buildAssetDispose` 再加一道 `depBalance ≤ 报表口径 151xx` 的交叉校验，超出就抛错而不是硬记。

---

# 二、必须修（P1，都是"数字错但不报错"或"正常操作被挡住"）

### [P1] 软删「购置固定资产」/「预付摊提」后，折旧与摊销照旧跑 → 给已经不存在的资产继续计提，固定资产净值 -2000 / 待摊费用 -2000，报表仍显示平衡

- 位置: `src/repositories/transaction-repo.ts:123-132`（软删不动副作用表）；`src/database/schema.ts:126-140`（`depreciation_configs` 只挂 `accounts`，不挂交易）；`src/services/depreciation.service.ts:48-52` + `src/services/amortization.service.ts:30-34`（`findAll` 只看 `is_active = 1`）；`src/services/journal-entry-builder.ts:319-356`（`clearSideEffects` 只在 `update()` 里被调用，`softDelete` 从不调用）
- 复现（`ZZ3-acc-2` S4/S5）:
  ```ts
  const p = await b.process({ txType:'asset_purchase', ... amount:12000, depreciationMonths:12 })  // 或 prepaid_amortize
  await new TransactionRepository(db).softDelete(p.transactionId)     // 详情页删除
  const pend = await dep.generatePendingItems('2026-03-31')           // 刷新待办
  for (const i of pend) await dep.executePending(i)                   // 点「全部执行」
  ```
- 实测输出:
  ```
  [S4] 软删购置后 13103 报表余额 = 12000 | configs = [{"id":1,"accountId":3,"originalValue":12000,"isActive":1}]
  [S4] 软删购置后仍生成的待办 = ["2026-02-28:1000","2026-03-31:1000"]
  [S4b 软删购置并提 2 期折旧后] ASSET = ["银行存款:100000","设备累计折旧:-2000","固定资产（净值）:-2000"]
  [S4b] A/L/E = 98000 0 98000 差额= 0 isBalanced= true
  [S4b] 利润表支出 = 1000 | 50701 行 = [1000]
  ```
  ```
  [S5] 软删后 14100 报表余额 = 12000 | 计划 is_active = 1
  [S5] 软删后仍生成摊销待办 = ["2026-02-28:1000","2026-03-31:1000"]
  [S5b 软删预付并摊 2 期后] ASSET = ["银行存款:100000","待摊费用:-2000"]
  [S5b] A/L/E = 98000 0 98000 差额= 0 isBalanced= true
  [S5b] 利润表支出 = 1000 | 50702 行 = [1000]
  ```
- 判断: bug。购置/预付款交易被删后，`depreciation_configs` 与 `amortization_schedules` 仍 `is_active=1`，下次「待办」生成照旧出期次、照旧入账：借 50701 费用 / 贷 15103 累计折旧 —— 但 13103 的原值已经从账上消失，于是报表里原值行（电子设备）**整行不见**，只剩「设备累计折旧 -2000 / 固定资产（净值）-2000」；摊销则把 14100 打成 **-2000**（负数资产，见 S5b 的 `待摊费用:-2000`）。因为每笔折旧/摊销自身借贷平衡，`isBalanced` 依旧 true，用户只能靠肉眼看负数行发现。永久删除同理（`permanentDelete` 也不清 `depreciation_configs`，见 P0-1 位置）。
- 建议修法: 软删/永久删 `asset_purchase`、`prepaid_amortize`、`asset_dispose` 时联动 `depreciation_configs.is_active=0` / `amortization_schedules.is_active=0`（恢复时反向恢复）；或在两个 `findAll()` 里 `JOIN transactions` 过滤。

### [P1] 编辑一笔已摊销过的「预付摊提」→ 旧计划被删、新计划 `remaining_periods` 重置为全部期数 → 同一笔预付被摊两遍，待摊费用转负

- 位置: `src/services/journal-entry-builder.ts:322`（`clearSideEffects` 直接 `DELETE FROM amortization_schedules WHERE transaction_id = ?`）+ `:473-493`（`persistAmortizationSchedule` 无条件按 `months` 全量重建，不减去已摊期数）
- 复现（`ZZ3-acc-6` V4；UI 路径：记 13000 预付（待摊 12000/12 期）→ 执行 2 期 → 回详情页把备注改一下再保存）:
  ```ts
  const p = await b.process({ txType:'prepaid_amortize', txDate:'2026-01-01', amount:13000,
    prepaidAmount:12000, subjectId:id('50601'), accountId:cash, note:'课程' })
  for (const i of await am.generatePendingItems('2026-03-31')) await am.executePending(i)  // 摊 2 期
  await b.update(p.transactionId, { ...同一笔, note:'课程（改）' })
  ```
- 实测输出:
  ```
  [V4] 建计划 = [{"id":1,"periods":12,"p":1000,"r":12}]
  [V4] 摊 2 期后 14100 = 10000 | 计划 = [{"id":1,"periods":12,"remainingPeriods":10,"isActive":1}]
  [V4] 编辑后 14100 = 10000 | 计划 = [{"id":2,"periods":12,"remainingPeriods":12,"isActive":1}]
  [V4] 编辑后重新生成待办期数 = 12 → 再摊 12000 | 14100 将变成 22000
  ```
  （"22000" 是我把方向写反的口径；摊销是贷 14100，正确算式是 `10000 − 12000 = −2000`，即**待摊费用最终 -2000、累计摊销 14000 而预付只有 12000**。）
- 判断: bug。编辑任何字段（哪怕只改备注）都会把摊销计划整体重建并把 `remaining_periods` 复位成 12，用户下次「全部执行」就会把已经摊掉的 2 期再摊一遍 → 多摊 2000、14100 变负。静默，不报错。
- 建议修法: 重建计划时按「已摊期数 = periods − 旧 remaining_periods（或已落账的摊销分录数）」回填 `remaining_periods`，或只更新金额字段而不删行。

### [P1] 摊销除不尽没有末期倒挤：100/3 剩 0.01、100/6 变 -0.02、100/7 变 -0.03，待摊费用永久不归零

- 位置: `src/services/journal-entry-builder.ts:473-493`（`amount_per_period = round2(prepaid / months)`，余数丢弃）+ `:1092-1099`（`estimatePrepaidMonths` 用 `round(prepaid/curExp)` 反推期数，天然容易除不尽）+ `src/services/amortization.service.ts:103-152`（每期恒定 `amountPerPeriod`，**从不做末期倒挤**）
- 复现（`ZZ3-acc-3` A1；输入 = 预付 100 + 当期费用 16.67 一期，或 100 + 33.33）:
  ```ts
  await b.process({ txType:'prepaid_amortize', txDate:'2026-01-01', amount: 100+16.67, prepaidAmount: 100, ... })
  for (const i of await am.generatePendingItems('2028-12-31')) await am.executePending(i)
  ```
- 实测输出:
  ```
  [A1 100/3] 计划 periods=3 每期=33.33 名义合计=99.99 / 待摊=100 | 执行 3 期后本笔 14100 残差 = 0.01（应为 0）
  [A1 100/6] 计划 periods=6 每期=16.67 名义合计=100.02 / 待摊=100 | 执行 6 期后本笔 14100 残差 = -0.02（应为 0）
  [A1 1000/3] 计划 periods=3 每期=333.33 名义合计=999.99 / 待摊=1000 | 执行 3 期后本笔 14100 残差 = 0.01（应为 0）
  [A1 100/7] 计划 periods=7 每期=14.29 名义合计=100.03 / 待摊=100 | 执行 7 期后本笔 14100 残差 = -0.03（应为 0）
  ```
- 判断: bug。折旧侧已经做了「理论月额 → 末期倒挤 → 夹剩余可折旧额」（`depreciation.service.ts:296-334`，我复核有效，见 §四），摊销侧没有对应处理：期数除不尽时，多摊的 0.02/0.03 会把 14100 打成**负数资产**，少摊的 0.01 会永久挂在账上。金额小，但它是"永远收不掉的尾差"，且 14100 为负数时资产负债表会出现负资产行。
- 建议修法: 摊销改成与折旧同一套 `buildSchedule()`：末期 = `totalAmount − 已摊累计`；`executePending` 落账前再夹一次「不超过 14100 该归集账户的余额」。

### [P1] 编辑一笔「已部分卖出」的买入 → 批次被整条重建，卖掉的 40 股"复活"，最后 800 元永久挂在投资资产上

- 位置: `src/services/journal-entry-builder.ts:327-348`（有 `transaction_id` 时整条删批次）+ `:440-465`（`persistInvestmentLot` 按本次 `amount/quantity` 新建，**不按已卖比例折减**）
- 复现（`ZZ3-acc-2` S7；UI 路径：买 100 股@100 → 卖掉 40 股 → 回详情页把买入金额从 10000 改成 12000 保存 → 再把剩下的 60 股卖掉）:
  ```ts
  const buy = await b.process({ txType:'investment_buy', amount:10000, quantity:100, unitPrice:100, ... })
  await b.process({ txType:'investment_sell', amount:4000, quantity:40, ... })
  await b.update(buy.transactionId, { ...amount:12000, unitPrice:120, ... })
  await b.process({ txType:'investment_sell', amount:6000, quantity:60, ... })
  ```
- 实测输出:
  ```
  [S7] 卖出 40 后 lots = [{"id":1,"quantity":100,"remainingQty":60,"remainingCost":6000}]
  [S7] 编辑买入 10000→12000 后 lots = [{"id":2,"transactionId":2,"quantity":100,"remainingQty":100,"remainingCost":12000}] | warnings = []
  [S7] 12101 = 8000 | 现金 = 92000 （持仓 60 股真实成本应为 7200）
  [S7] 再卖 60 股 = ["debit6000","credit7200","debit1200"] | 之后 12101 = 800
  ```
- 判断: bug。REVIEW-A 的 A-18b（同日两笔买入编辑其一删错批次）**确实已修**（我用 I2 复测：`1000 + 2500 = 3500` ✓，见 §四），但那次修复只解决了"删哪一条"，没解决"重建时该按多少数量建"：编辑后 `remaining_qty` 从 60 复位成 100，把已经卖掉的 40 股当成还在手上。于是再卖 60 股时按 100 股的成本比例结转 7200，账面却只有 8000 → 卖完仍剩 **800** 元资产（无对应持仓），且损益少记 800。`warnings` 是空的，用户完全不知情。
- 建议修法: 编辑买入时按 `已卖数量 = quantity − 旧 remaining_qty` 折减新批次（`remaining_qty = 新数量 − 已卖`，`remaining_cost = 新金额 × remaining_qty / 新数量`）；若新数量小于已卖数量则抛错。

### [P1] 现金流量表「期末现金」= 期初 + 已分类净额，任何未进入分类的现金流动都会让它失真：用「转账」还信用卡（UI 可直接选）实测差 400，且下月期初与本月期末自相矛盾

- 位置: `src/services/report-generator.ts:535-537`（`closingCash = openingCash + netIncrease`，不是真实余额）+ `:83-110`（`classifyCashFlow('transfer')` 返回 `null` → 整笔跳过）+ `src/pages/transactions/add.vue:556-560`（`pickToAccount()` 只排除转出账户，信用卡/借款等**负债账户全部可选**）
- 复现（`ZZ3-acc-5` E5；UI 路径：把「转账」转出选现金账户、转入选信用卡账户，金额 400）:
  ```ts
  await b.process({ txType:'transfer', txDate:'2026-03-10', amount:400, accountId: cash, toAccountId: card, ... })
  const cf = await new ReportGenerator(db).generateCashFlow(2026, 3)
  ```
- 实测输出:
  ```
  [E5] 3 月现金流：opening= 100000 operating= 0 investing= 0 financing= 0 netIncrease= 0 closing= 100000
  [E5] 实际现金余额 = 99600 | 报表期末 − 实际 = 400
  [E5] 4 月现金流 opening（用真实余额）= 99600 ← 与 3 月 closing 100000 不一致
  ```
- 判断: bug（口径错）。`transfer` 被整体归为"非现金流"，这在"现金→现金"之间是成立的（净额 0），但界面允许转入**负债账户**（`add.vue:556` 的 `pickToAccount` 不过滤 `accountType`），这时现金实实在在少了 400，报表却完全没记。更糟的是 `openingCash` 走的是真实余额（`getCashBalance`），`closingCash` 走的是推算值 —— 同一张报表的相邻月份对不上账（3 月期末 100000 / 4 月期初 99600），用户无法用它对账。与 REVIEW-A 的 A-14（期初余额被当成经营流入，已修）不同：那条是 `tx_type` 归类错，这条是**整笔被跳过**导致期末现金与真实余额脱钩。
- 建议修法: `closingCash` 直接用 `getCashBalance(cashAccountIds, periodEnd)` 算真实余额；或把 `transfer` 按两端账户拆分：一端是现金、另一端不是现金时，按负债/资产账户的 `cash_flow_category` 计入融资/投资。

### [P1] 软删「估值调整」后再卖：储备查询看不见软删除 → 储备被重复回冲，投资资产 -2000、收益虚增 2000

- 位置: `src/services/journal-entry-builder.ts:1024-1032`（`getValuationReserve` 只 `WHERE subject_id = 30300 AND l3_subject_id = ?`，**不 JOIN transactions**）
- 复现（`ZZ3-acc-6` V1）:
  ```ts
  await b.process({ txType:'investment_buy', amount:10000, quantity:100, ... })
  const val = await b.process({ txType:'valuation_adjust', marketValue:12000, ... })
  await new TransactionRepository(db).softDelete(val.transactionId)      // 删除估值
  await b.process({ txType:'investment_sell', amount:12000, quantity:100, ... })
  ```
- 实测输出:
  ```
  [V1] 估值后 12101(含删除) = 12000 | 30300 = 2000
  [V1] 软删估值后 BS 资产 = 100000 差额= 0
  [V1] 卖光分录 = ["debit:2000","credit:2000","debit:12000","credit:12000"]
  [V1] 投资相关行 = ["投资资产=0","投资资产=-2000"] | A= 100000 E= 100000 isBalanced= true
  ```
- 判断: bug。估值凭证被删后，账面投资资产回到 10000（成本），但 `getValuationReserve` 仍读到 2000 → 卖出时按 `sellCost + reserveShare = 10000 + 2000 = 12000` 结转，并把 2000 从 30300 冲回 40201 → 投资资产 **-2000**、凭空多 2000 收益，报表依旧显示平衡。与 P0-2 同一个根因（聚合查询不过滤软删除），但落在投资侧，单独列出便于回归。
- 建议修法: 与该 bug 一起，把所有 `journal_entries` 聚合查询统一加上 `JOIN transactions t ON t.id = transaction_id AND t.is_deleted = 0`（`getValuationReserve`、两处 `getAccumulatedDepreciation`、`handledPeriods`），抽成公共 helper 防止再漂移。

### [P1] 软删一笔「投资卖出」后批次不回补 → 账面 100 股、批次只剩 60 股，用户再卖全部会被拦「卖出数量 100 超过持仓 60」

- 位置: `src/repositories/transaction-repo.ts:123-142`（软删/恢复不动批次）；`src/services/journal-entry-builder.ts:467-471` + `:1071-1089`（`reduceLots` 只单向扣减）
- 复现（`ZZ3-acc-6` V2）:
  ```ts
  await b.process({ txType:'investment_buy', amount:10000, quantity:100, ... })
  const sell = await b.process({ txType:'investment_sell', amount:4000, quantity:40, ... })
  await new TransactionRepository(db).softDelete(sell.transactionId)
  await b.process({ txType:'investment_sell', amount:12000, quantity:100, ... })   // 卖真实持仓
  ```
- 实测输出:
  ```
  [V2] 卖出后 lots = [{"remainingQty":60,"remainingCost":6000}]
  [V2] 软删卖出后 lots = [{"remainingQty":60,"remainingCost":6000}] | 账面 12101 = 6000
  Error: 卖出数量 100 超过持仓 60
  ```
- 判断: bug（状态机不自洽）。删除卖出只回滚了分录（12101 从 6000 回到 10000），批次却是单向的、永不回补 → 账上有 100 股、批次只有 60 股。后果：用户**卖不掉自己的持仓**（被"超过持仓"挡住），且任何后续卖出/估值/编辑都基于错误的 `totalCost/totalQty`。REVIEW-A 未涉及"删除卖出"这条序列。
- 建议修法: 软删/恢复 `investment_sell` 时按 `quantity` 反向回补批次（按比例加回 `remaining_qty/remaining_cost`），或干脆在卖出时不改动批次、改为按"已确认卖出总量"推算剩余（批次保持不可变账本）。

### [P1] 软删「资产处置」后资产复活，但折旧配置仍为 `is_active=0` → 该资产永久不再计提

- 位置: `src/services/journal-entry-builder.ts:540-546`（`persistAssetDisposeSideEffects` 把配置置 0）+ `src/repositories/transaction-repo.ts:135-142`（`restore()` 只翻交易标志）
- 复现（`ZZ3-acc-3` D4）:
  ```ts
  await b.process({ txType:'asset_purchase', amount:12000, depreciationMonths:12, ... })
  const disp = await b.process({ txType:'asset_dispose', amount:12000, disposalProceeds:12000, ... })
  await new TransactionRepository(db).softDelete(disp.transactionId)   // 详情页删除处置
  ```
- 实测输出:
  ```
  [D4] 处置后 configs = [{"id":1,"isActive":0}]
  [D4] 软删处置后 13103 = 0 | configs = [{"id":1,"isActive":0}] | 待办 = []
  [D4] BS 固定资产净值 = 12000 | isBalanced = true
  ```
- 判断: bug。删掉处置交易后资产回到账上（净值 12000，报表正确），但折旧配置停在 0，`findAll()` 只列 `is_active=1`，**这个配置在「折旧管理」页彻底消失**，用户既看不到也无法恢复 → 这台资产从此永不折旧，净值永远偏高。静默。
- 建议修法: `restore()` / `softDelete()` 对 `asset_dispose` 做对称处理（删处置 → 配置复 1；恢复处置 → 配置复 0）。

---

# 三、建议修（P2）

### [P2] 编辑一笔「分拆支出」去掉分拆 → `split_transactions` 残留，详情页的分拆明细与分录/主表对不上

- 位置: `src/services/journal-entry-builder.ts:262-267`（只有 `normalized.splits` 是**空数组**时才 `deleteByTransaction`；UI 改成非分拆时传的是 `undefined`，两个分支都不走）
- 复现（`ZZ3-acc-2` S8/S9）:
  ```ts
  const e = await b.process({ txType:'expense', amount:300, splits:[{50201,200},{50301,100}], ... })
  await b.update(e.transactionId, { txType:'expense', amount:300, subjectId:id('50201'), ... })  // 不带 splits
  ```
- 实测输出:
  ```
  [S8] 建后 splits = [{"subjectId":50,"amount":200},{"subjectId":57,"amount":100}]
  [S8] 改成不分拆后 entries = [{"subjectId":50,"direction":"debit","amount":300},{"subjectId":3,"direction":"credit","amount":300}]
  [S8] 改成不分拆后 splits（残留？） = [{"subjectId":50,"amount":200},{"subjectId":57,"amount":100}] | 主表 amount = 300
  [S9] 无分录的交易 = [] | 无交易的分录 = [] | 与分录对不上的分拆 = [{"id":2}]
  ```
- 判断: bug（数据不自洽，不污染报表）。分录已变成单科目 300，但分拆表还留着 200+100，`splitTotal === amount` 侥幸相等所以没炸；详情页会按旧分拆渲染，用户以为钱是按 200/100 分的。全仓孤儿扫描（S9）里这是唯一一处"子表与分录对不上"。
- 建议修法: `update()` 里 `normalized.splits` 为 `undefined` 且旧交易有分拆时也要清空（把 `undefined` 与 `[]` 视同）。

### [P2] `terminate()` 没有 `is_active` 守卫：对同一配置终止两次会二次冲销（13103 → -12000、50703 → 22000）

- 位置: `src/services/depreciation.service.ts:135-184`（无 `if (!config.isActive) throw`）
- 复现（`ZZ3-acc-3` D3）:
  ```ts
  await dep.terminate(id); await dep.terminate(id)   // 第二次
  ```
- 实测输出:
  ```
  [D3] 终止后 13103 = 0 | 15103 = 0 | 50703 = 10000
  [D3] 对同一配置再终止一次 = 第二次终止也成功了 | 13103 = -12000 | 50703 = 22000
  ```
- 判断: bug（可达性受限：`findAll()` 只列 `is_active=1`，页面上按钮会消失，所以目前只能经 API/并发点击触发）。但 `pending.execute()` 对同类问题已有守卫（REVIEW-A A-P2-2），`terminate()` 漏了 —— 第二次终止把固定资产贷穿成 -12000、处置损失翻倍。
- 建议修法: 入口加 `if (!config.isActive) throw new Error('该折旧配置已终止')`，并校验 `13103` 该账户余额 ≥ 0。

### [P2] `depreciation.create()` 允许 `usefulMonths = 0` → 退化成 1 期、一次性提完全部原值

- 位置: `src/services/depreciation.service.ts:60-78`（无 `usefulMonths > 0` 校验）+ `:303`（`const months = Math.max(1, cfg.usefulMonths)`）
- 复现（`ZZ3-acc-3` D1）:
  ```ts
  await dep.create({ accountId: asset, originalValue: 12000, residualValue: 0, usefulMonths: 0, ... })
  await dep.generatePendingItems('2026-12-31')
  ```
- 实测输出:
  ```
  [D1a 原值0/残值0/12期] configId=1 待办=0 金额=[]
  [D1b 原值-1000/残值0/12期] configId=2 待办=0 金额=[]
  [D1c 原值12000/残值12000/12期] configId=3 待办=0 金额=[]
  [D1d 原值12000/残值20000/12期] configId=4 待办=0 金额=[]
  [D1e 原值12000/残值0/0期] configId=5 待办=1 金额=[12000]
  ```
- 判断: bug（**当前 UI 踩不到**：`depreciation.vue:168` 是 `Number(form.usefulMonths) || 36`，填 0 会变 36；`update()` 也有校验。所以只记 P2，用于堵 API/导入路径）。另外 `原值 0 / 负数 / 残值 ≥ 原值` 都静默返回 0 期待办而不报错，用户以为配置成功。
- 建议修法: `create()` 与 `update()` 对齐校验（`usefulMonths > 0`、`originalValue ≥ 0`、`residualValue < originalValue`）。

### [P2] 设置页「新增摊销计划」永远建不出来（不填关联交易 → 抛 `undefined`），且把**科目 id** 当**账户 id** 写入 `l3_subject_id`

- 位置: `src/pages/settings/amortization.vue:87-106`（`transactionId` 选填、`l3SubjectId: form.value.l3SubjectId || 0`、`amountPerPeriod` 自由填写不校验）、`:66-80`（`pickSubject()` 选的是 `s.level === 2` 的**科目**）、`src/services/amortization.service.ts:36-52`（`transaction_id NOT NULL + FK`、`l3_subject_id FK → accounts(id)`）
- 复现（`ZZ3-acc-3` A3/A2，等价于页面 `doAdd()`）:
  ```ts
  await am.create({ transactionId: undefined, l3SubjectId: subjectId('50101'), totalAmount: 100, periods: 3, amountPerPeriod: 50, startDate: '2026-01-01' })
  ```
- 实测输出:
  ```
  [A3a 不填关联交易 + l3 传科目 id(50101)] 抛错：undefined
  [A3b 不填关联交易 + l3 传合法账户 id] 抛错：undefined
  [A3] 当前 schedules = []
  [A2 手工计划 total=100 每期=50 共3期] ["2026-02-28:50","2026-03-31:50","2026-04-30:50"] | 计划 id = 1
  [A2] 执行后 14100 = -150 （计划累计应摊 100，实际摊了 150 ）
  ```
- 判断: bug。① 页面上「关联交易」标注"选填"，但 `transaction_id` 是 `NOT NULL`，留空必然失败，异常消息还是空的 `undefined`，`doAdd()` 没有 try/catch → 弹窗不关、无提示，用户只会觉得"点了没反应"。② 科目选择器给的是 `accounting_subjects` 的二级科目 id，而 v2 之后 `l3_subject_id` 的外键指向 `accounts(id)`（DP-06 的语义变更）→ id 恰好撞上某个账户时**静默挂到错误账户**，撞不上就 FK 报错。③ `amountPerPeriod` 不与 `totalAmount/periods` 校验，实测 total=100、每期=50、3 期 → 摊 150，把 14100 打成 -150。
- 建议修法: 页面改成"选择交易"下拉（或干脆去掉手工计划入口，只由预付摊提自动生成）+ 账户选择器（不是科目）+ `amountPerPeriod` 自动等于 `round2(total/periods)` 且禁止手改。

### [P2] 初始化向导把负数余额写成**负金额分录**，把 0 余额写成 0 元凭证；且 `execute()` 可重复执行把期初记两遍

- 位置: `src/services/setup.service.ts:84-133`（`direction` + `amount: acc.balance` 直写，未做符号归一）、`:66`（无 `isSetupComplete` 前置守卫）、`:147-169`（`validate` 明确允许负数：只校验 `Number.isFinite`）
- 复现（`ZZ3-acc-5` E4 / `ZZ3-acc-4` S1b、S2）:
  ```ts
  await setup.execute({ accounts:[{ name:'透支卡', accountType:'cash', subjectId:id('10100'), balance:-1000 }], liabilities:[] })
  await setup.execute({ accounts:[{ name:'空账户', accountType:'cash', subjectId:id('10100'), balance:0 }], liabilities:[] })
  await setup.execute(input); await setup.execute(input)   // 连点两次「完成」
  ```
- 实测输出:
  ```
  [E4b] 分录 = ["debit 10100=-1000","debit 30100=1000"]
  [E4b] 交易 = [{"id":1,"txType":"transfer","txDate":"2026-10-31","amount":-1000,"note":"期初余额"},{"id":2,"txType":"transfer","txDate":"2026-10-31","amount":1000,"note":"期初净资产（自动计算）"}]
  [E4b] BS A/L/E = -1000 0 -1000 isBalanced= true
  [E4b] ASSET ROWS = ["现金:-1000"]
  [S1b 资产0（有名字）] 完成=true A=0 L=0 E=0 差额=0 isBalanced= true | 分录=["debit:0"]
  [S2] 执行两次后 账户数 = 6 | 期初交易数 = 2
  ```
- 判断: bug（数据质量，不直接算错报表）。① 负余额被写成 `direction='debit', amount=-1000`，于是 `journal_entries` 里出现**负金额**（`debit 10100=-1000`），连 `transactions.amount = -1000`；`assertBalanced()` 自己的不变量是"金额必须 > 0"（`journal-entry-builder.ts:125`），这条路径绕过了它，任何"按方向汇总毛额"的外部工具（导出/对账/其他记账软件）都会算反。正确做法是负数走反向分录（贷 10100 1000）。② 0 余额仍生成 0 元凭证（`debit:0`）。③ 每个账户一条单边交易，`Σdebit − Σcredit` 恒不等于 0，只靠 `30100` 那条对冲才在报表层面平；`execute()` 没有完成守卫，重复调用就把期初记两遍（实测期初交易 2 条）。
- 建议修法: setup 里对 `balance < 0` 用反向 `direction` + `Math.abs`；`balance === 0` 直接跳过建交易（只建账户）；`execute()` 开头 `if (await this.isSetupComplete()) throw`；把每个账户的期初与 `30100` 合并成**一条**平衡交易。

### [P2] 导入备份里的 `entry_date ≠ tx_date` 会被原样落库 → 报表按 `entry_date` 归月、交易列表按 `tx_date` 显示，同一笔出现在两个月份

- 位置: `src/pages/settings/import-pipeline.ts:539`（`const entryDate = pick(je,'entryDate','entry_date') || txDate`，允许两者不同）+ `src/services/balance-calculator.ts:56-83`（报表只用 `je.entry_date`）+ `src/repositories/transaction-repo.ts:62-63`（列表只用 `t.tx_date`）
- 复现（`ZZ3-acc-6` V3；等价于导入一份分录日期与交易日期不同的备份）:
  ```ts
  // tx_date = 2026-03-31，entry_date = 2026-04-01
  ```
- 实测输出:
  ```
  [V3] 3 月支出 = 0 | 4 月支出 = 500 （交易日期 3-31 / 分录日期 4-01）
  [V3] 3 月交易列表命中 = 1 | 该笔在列表里显示日期 = 2026-03-31
  ```
- 判断: 口径 bug（只在导入路径出现，自建数据不会：全仓扫描 `entry_date ≠ tx_date` 的分录为空，见 §四）。用户会看到"3 月列表里有这笔 500，但 3 月利润表支出是 0"。
- 建议修法: 导入时强制 `entryDate = txDate`（或反过来以 entry_date 覆盖 tx_date），两侧必须同源。

---

# 四、通过项（附实测输出，非"已验证"三个字）

| 检查项 | 实测输出（原始） |
|---|---|
| 14 种 txType 逐笔借贷平衡 | `[T10 income] Σdr=100 Σcr=100`、`expense 100/100`、`transfer 100/100`、`salary 1000/1000`、`investment_buy 1000/1000`、`investment_sell 600/600`、`valuation_adjust 200/200`、`loan_receive 1000/1000`、`loan_repay 200/200`、`prepaid_amortize 1200/1200`、`asset_purchase 1200/1200`、`asset_dispose 1200/1200`、`credit_card_spend 100/100`、`credit_card_repay 50/50`；每一笔之后 `BS 差额=0 isBalanced=true` |
| 会计方向逐条核对 | `[T01] Dr 10201=5000(acc1) / Cr 40103=5000`；`[T02] Dr 50101=300 / Cr 10201=300`；`[T03] Dr 10100=1000(acc2) / Cr 10201=1000`；`[T04 salary] Dr 10201=16500 + Dr 50803=1500 + Dr 50804=2000 / Cr 40101=20000`；`[T06 loan_receive] Dr 10201=50000 / Cr 22101=50000`；`[T06b] Dr 50801=50 + Dr 22101=1000 / Cr 10201=1050`；`[T07] Dr 50601=1000 + Dr 14100=12000 / Cr 10201=13000`；`[T08b] Dr 10201=9000 + Dr 15103=2000 + Dr 50703=1000 / Cr 13103=12000`；`[T09] Dr 50301=800 / Cr 20100=800(acc5)`；`[T09b] Dr 20100=500(acc5) / Cr 10201=500` |
| 分拆支出 | `[T02b] Dr 50201=200 / Dr 50301=100 / Cr 10201=300(acc1) ⇒ Σdr=300 Σcr=300，主表 amount = 300` |
| 部分卖出（含估值后再卖） | `[T05 sell 40/100@4800] Dr 30300=800(l3) / Cr 40201=800(l3) / Dr 10201=4800 / Cr 12101=4800 ⇒ Σ=5600`；`投资资产余额 = 7200 | 估值储备 = 1200`（与 60 股成本 6000+储备 1200 一致）；`[I3] 卖光后 12101 = 0 | 30300 = 0` |
| 同日同账户两笔买入 + 跨月卖出 | `[I1] 两笔买入后 lots = [{"qty":10,"cost":1000},{"qty":10,"cost":2000}]`；`4 月卖 6 股 = ["debit:1800","credit:900","credit:900"]`；`卖后 lots = [7/700, 7/1400]`；`12101 = 2100`（剩 14 股成本 2100 ✓） |
| A-18b 修复是否有效（编辑同日两笔之一） | `[I2] 编辑第二笔后 lots = [{"transactionId":1,"remainingCost":1000},{"transactionId":2,"remainingCost":2500}] | warnings = []`（期望 3500 ✓，**原 P1 确实已修**） |
| 跨年 12 月→1 月 | `[P1] 2026-12 收入 = 1000 | 2027-01 收入 = 2000`；`2026-12 BS 资产 = 1000 | 2027-01 = 3000`，差额 0/0；现金流 `opening 0→closing 1000`、`opening 1000→closing 3000` |
| 闰年 / 月末 / addMonths | `addMonths("2024-01",1) = 2024-02-29`、`("2024-01-31",1) = 2024-02-29`、`("2024-02",1) = 2024-03-31`、`("2026-01",-1) = 2025-12-31`；`2024-02-29` 的收入归 2 月（`2024-02 收入 = 100 / 2024-03 = 0`）；折旧 `2024-01-30` 起租 → 待办 `2024-02-29/03-31/04-30/05-31` |
| 月初/月末边界 + entry_date 一致性 | `[P3] 3 月支出 = 30 | 4 月支出 = 30`（3-01 与 3-31 各 10/20，4-01 的 30 只进 4 月）；`entry_date ≠ tx_date 的分录 = []` |
| 浮点与收口 | 100 笔 0.01 + 3 笔 33.33：`利润表 totalExpense = 100.99`、`非表头明细相加 = 100.99`、`SQL 原始 SUM(debit) = 100.99`、`现金余额 = 999899.01`、`BS 差额 = 0` |
| 折旧末期倒挤 / 提满即停 / 改年限封顶（复核 A-11、DP-04） | 12 期每期 1000；`[D2] 提满后 15103 = -12000 | 50701 = 12000 | 待办 = 0`；改 24 期后 `返回新月额=0`、待办 `[]`；`[D5] 已提 4000，改 24 期后 16 期 × 500 = 8000 → 累计 12000 = 可折旧基数`（**A-11 的 P1 确实已修**）；提满后改残值 `抛错：残值 ¥2000 不能高于剩余可折旧额 ¥0` |
| 初始化：净资产 0 不再卡住（复核 A-17） | `[E3a 资产5000=负债5000] 完成= true A= 105000 L= 5000 E= 100000 差额= 0 isBalanced= true`、`30100 分录数 = 0`（**A-17 确实已修**） |
| 归档交易守卫 | `[S10] 归档后利润表 3 月支出 = 500`（归档仍入账，正确）；`删除归档交易 = 已归档的交易无法删除 | 修改归档交易 = 已归档的交易无法修改` |
| 软删除立即影响报表与账户余额 | `[E1-b] 软删买入后 ASSET ROWS = ["银行存款:100000"]`、`A/L/E = 100000 0 100000`（删除后现金与投资同时回滚，口径正确） |
| 孤儿扫描（无分录交易 / 无交易分录） | `[S9] 无分录的交易 = [] | 无交易的分录 = [] | 与分录对不上的分拆 = [{"id":2}]`（分拆问题见 P2-1） |
| 摊销计划执行完即终止 / 重复执行被挡 | `[A2] 计划剩余 = [{"periods":3,"remaining_periods":0,"is_active":0}]`；`对同一条待办再执行一次 = 摊销计划已终止` |

---

# 五、结论

**现在不能上线。** 14 种交易类型的"从零记一笔"路径是干净的（方向、科目、金额口径、借贷平衡、期间归属、浮点收口全部实测通过），问题**全部集中在"已有分录之后"的生命周期操作**上：删除、恢复、编辑、重复执行。

### 上线前必须修（3 条）

1. **P0-1 副作用表不跟删除走**（`investment_lots` / `depreciation_configs` / `amortization_schedules`）。删一笔买入 → 仍能卖出 100 股 → 现金 112000、投资 -10000、虚增收益 2000，报表显示 ✓。这是唯一能**凭空造钱且完全无提示**的路径。
2. **P0-2 累计折旧/估值储备的聚合查询不过滤软删除**。删一期折旧 → 处置 → 资产负债表 `差 -2000`、`isBalanced=false`（页面 ✗）、累计折旧显示 +1000、固定资产净值 -1000。会计恒等式直接破。
3. **P1 系列里的"继续计提/继续摊销"**（S4/S5/V4）：删掉资产/预付后仍每月入账，固定资产净值 -2000、待摊费用 -2000、编辑一次再摊一遍（多摊 2000）。都属于"用户看不见的负资产"。

### 强烈建议同期修（不等下个版本）

- P1 摊消除不尽（`14100` 尾差 0.01 / -0.02 / -0.03）—— 一行"末期倒挤"即可，与折旧侧对齐。
- P1 现金流量表 `closingCash` 用推算值而不是真实余额 —— 转账到负债账户实测差 400，相邻月份自相矛盾。
- P1 编辑已部分卖出的买入 → 批次复活（残留 800）。
- P1 软删卖出 → 持仓不回补（用户卖不掉真实持仓）。

### 可排后续

P2 × 6：分拆残留、`terminate` 无守卫、0 期折旧、设置页手工摊销计划（三处错：`transactionId` 必填却标"选填"、科目当账户、每期金额无校验）、setup 负/零/重复执行、导入日期口径分裂。

### 与既有台账的关系（供 Lead 判重）

- **不重复**：本报告 16 条均未出现在 `BUGS.md` / `REVIEW-A` / `REVIEW-B` / `FIX-SUMMARY` §5 中；与旧条目最接近的是「软删除后报表排除」族（RG-03 / RP-04），但那两条修的是**报表与账户余额**，我报的是**分录之外的副作用表与两处聚合查询**，是同一逻辑在另一条链上的遗漏。
- **复核为有效（未回退）**：A-18b 同日两笔批次归属（I2 = 3500）、A-11 改年限超额（D5 累计 12000）、A-15 未来日期凭证（待办只到 today）、A-17 净资产 0（E3a 完成 true）、DP-04 提满即停（D2 待办 0）、末期倒挤（D3/D2 合计精确）。
- **证据留档**：全部探针文件（`src/__tests__/ZZ3-acc-{1..8}-*.test.ts`，52 条用例）已按要求删除；每条的输入序列与原始输出都已完整贴在上文，可照抄重建。
- **基线未被污染**：删除探针后 `npx vitest run` = `Test Files 43 passed (43) / Tests 670 passed (670)`；`git status --porcelain` 只剩本报告（`?? docs/REVIEW-C.md`），`src/` 零改动。
