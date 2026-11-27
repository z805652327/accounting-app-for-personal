# BUGS-REPORT-WP-C

> WP-C（分录构建层）修复过程中的「作用域外」发现。按 `docs/BUGS.md §0.2` 只记录，不改别人的文件。
> 状态时间：2026-11-28。

## 1. 【阻塞他人测试】`amortization_schedules.l3_subject_id` FK 语义切换后，AmortizationService 全线 FK 报错

- 现象：`services.test.ts`（5 条）+ `coverage-gaps.test.ts`（1 条）共 6 条红，全部是
  `Error: FOREIGN KEY constraint failed` 落在 `AmortizationService.create`。
- 根因：WP-A 已把 v2 的 `amortization_schedules.l3_subject_id` FK 指向 **`accounts(id)`**，
  而这些测试仍传 **科目 id**（`resolve.id('50101')` / `resolve.id('40101')`）。科目 id 没有对应
  账户时外键直接拒绝。**不是 WP-C 引入的**（WP-C 只写 `accounts(id)`）。
- 归属：WP-E（`amortization.service.ts` 的 DP-06）+ 那两个测试文件的 owner。
- 建议：`AmortizationService.create/findAll` 按 §1 契约把 `l3_subject_id` 当 **账户 id**；
  `executePending` 里 `SELECT ... FROM accounting_subjects WHERE id = ?` 也要改成按
  `accounts(id)` 取资产/费用科目，否则永远走 50101 兜底。测试侧改成先建 `prepaid` 账户再传账户 id。

## 2. WP-C 已交付的写库语义（供 WP-E 消费，避免二次改动）

- `amortization_schedules`：`transaction_id` = 真实 txId；`l3_subject_id` 优先取
  `input.l3SubjectId`，为空时退到**付款账户 id**（永远是 `accounts(id)`，永不写 0/NULL 以外的东西）；
  `start_date` = `YYYY-MM-DD`（10 字符）。
- `depreciation_configs`：`account_id` 按 UNIQUE 先删后建，`start_date` = `YYYY-MM-DD`。
- `investment_lots`：`buy_date` = `YYYY-MM-DD`。
- 购置固定资产时，WP-C 会把自动创建的资产账户 id **回填到 `transactions.l3_subject_id` 和
  购置分录的 `l3_subject_id`** —— WP-E 的 `getAccumulatedDepreciation` 只要贷方写同一个 `l3`，
  JE-12 的按资产聚合就能对上。

## 3. WP-E 侧仍会挡住 JE-12 生效的两处（提醒，不动手）

- `depreciation.service.ts:168-172`（DP-01）：计提贷方 `l3_subject_id` 写死 NULL →
  WP-C 的 `buildAssetDispose` 按 `(151xx, 资产账户)` 聚合时看不到这些行，处置会把折旧当 0。
  这条必须由 DP-01 补上「贷方写资产账户 id」。
- `depreciation.service.executePending` 生成的分录同样受影响。

## 4. `investment_lots` 缺 `transaction_id` → 已由 WP-A 补上，WP-C 已切精确匹配（原风险已消除）

- 原问题：没有 `transaction_id` 时只能按 `(l3, buy_date) + ORDER BY id DESC LIMIT 1` 猜，
  同日同账户两笔买入会删错 lot（审查 A-18b，静默算错成本）。
- 现状：WP-A 已在 schema 里加上 `investment_lots.transaction_id`（可空、无 FK、`idx_lots_tx`）。
  WP-C 的批次归属现在是**三档，越往后越保守**（`deleteOrphanLot`）：
  1. 本交易有带 txId 的批次 → `DELETE ... WHERE transaction_id = ?`（精确，只删自己的）；
  2. 本交易没有带 txId 的批次（v3 之前入库的老行）→ 签名匹配：`remaining_cost = 旧金额`
     且 `remaining_qty = quantity`（一次都没卖过的那批），删它；
  3. 仓位动过导致签名失配 → 只在 `(l3, buy_date)` 下**唯一**一条未归属批次时才删；
     命中 0 或多条 → **一行都不删**，返回告警并在 `edit_history` 写一条
     `side_effect_unresolved`（`changes.investmentLots.new = manual_check_required`），
     `update()` 的返回值也带 `warnings: string[]` 供 UI 提示。
     绝不再用 `ORDER BY id DESC LIMIT 1` 猜一个 id——猜错就是静默少成本/重复计成本。
- 前置判断很关键：只有当"本交易没有带 txId 的批次"时才启用 NULL 兜底；否则编辑一笔**新**交易
  会把另一笔**老交易**的同日同成本 NULL 批次一起删掉（同样是静默错账）。
- 运行时用 `PRAGMA table_info(investment_lots)` 探测列是否存在并缓存（per-instance）。
  **探测不允许当"静音开关"**：
  - PRAGMA 读不出来 → 直接抛 `请重启应用以触发 schema v3 迁移后再操作投资交易`；
  - 列确实不存在（v2 老库本次编辑时还没迁移）→ 走签名匹配，同时把
    `当前账本的 investment_lots 缺少 transaction_id 列（schema 未升级到 v3）…` 放进 `warnings`
    透出给 UI / `edit_history`，绝不静默降级。
  - 回归测试还覆盖了这条降级路径：「库未升级到 v3（无 transaction_id 列）时不静默降级」。
- 回归测试（`WC-balance-invariant.test.ts`）：
  - `A-18b 同日同账户两笔买入，编辑第一笔只替换自己的 lot，合计成本正确`（3500）
  - `A-18b 迁移前的老 lot（transaction_id IS NULL）也能被精确清掉，不误伤另一笔`
  - `A-18b 精确删除不会顺带吃掉另一笔老交易的同日同成本批次`
  - `A-18b 老批次仓位动过且候选唯一 → 精确删掉那一条，无告警`
  - `A-18b 老批次仓位动过且候选不唯一 → 一行都不删，返回告警并留审计痕迹`

## 4.5 REVIEW-C C-2：投资批次的两个生命周期问题（已修）

### C-2① 编辑「已部分卖出」的买入 → 卖掉的股份复活

- 现象（审查 C 实测 S7）：买 100 → 卖 40（剩 60 股 / 6000）→ 编辑买入 10000→12000 →
  批次被整条重建为 **100 股 / 12000**，已卖掉的 40 股复活；再卖 60 股按 100 股比例结转 7200，
  账面仍剩 **800** 元投资资产。
- 修法：`update()` 在删除旧批次**之前**捕获 carry（`soldQty = quantity − remaining_qty`，
  `soldCost = 旧买入金额 − remaining_cost`），`persistInvestmentLot` 重建时折减：
  `remaining_qty = 新数量 − soldQty`、`remaining_cost = 新金额 − soldCost`。
  - 新数量 < soldQty → 抛错（不允许把已卖出的股份改消失）；
  - 新金额 < soldCost → 抛错（否则对应卖出的损益会失真）。
- **与审查 C 建议式的差异（有意为之）**：审查建议 `remaining_cost = 新金额 × remaining_qty / 新数量`
  （本例 7200）。但那样恰好会留下审查自己抱怨的那 800：剩余 60 股卖完后 12101 仍有 800，
  且整仓累计损益少记 800（应为 实收 10000 − 实付 12000 = −2000）。
  这里改用**成本守恒**：`新金额 − 已结转成本 = 12000 − 4000 = 8000` →
  剩余股份卖完 12101 归零、40201 累计 −2000，账实相符。
  （若要连"过去那笔卖出的成本"一起改，就必须回头重写另一笔交易的已归档分录，超出本包边界。）

### C-2② 软删「投资卖出」→ 批次不回补

- 现象（审查 C 实测 V2）：买 100 → 卖 40 → 软删该卖出 → 账面 100 股，批次只剩 60 股 →
  用户再卖 100 股被拦「卖出数量 100 超过持仓 60」，且任何后续卖出/估值都基于错的成本数量。
- 选择：**软删/恢复都回补（审查的方案 a），但不改仓储层**。做法是让"卖出"本身可追溯：
  - 每次卖出额外写一条**卖出记录行**（同一张 `investment_lots`，`remaining_qty = 0` 所以永不参与持仓汇总；
    `quantity` = 卖出量，`unit_cost` = 结转成本/股，`remaining_cost` 当标志位：`0` = 回补未落地，`-1` = 已落地）；
  - 读侧（`getLotSummary`）**虚拟回补**：卖出被软删且未落地 → `+qty/+cost`；
    卖出被恢复但已落地 → `-qty/-cost`；
  - 写侧（`persistInvestmentSell`）先把上面的调整**落地到批次行**（幂等），再按比例折减，
    最后写入本次卖出的记录行；
  - 为什么不用方案 b（`getLotSummary` 假装软删的卖出没发生）：卖出量/结转成本都没有持久化，
    无法反推，而且"回补"之后若再发生部分卖出，比例折减会继续放大误差。方案 a 的数据一旦落库就自洽。
- 限制（已记录，不影响验收）：
  - 修复**之前**已经入库的卖出没有记录行，它们被软删时无法回补（历史数据无卖出量，不可反推）；
  - `investment_lots` 行是**延迟同步的缓存**，软删卖出后逻辑持仓立刻正确（`getInvestPosition`），
    物理行要等下一次卖出/编辑才落地。


### 5.1 主动抛错（必须 try/catch 展示 message）

- JE-09 / JE-10 / JE-04 现在会抛：`科目不能为空`、`分拆合计 X 与交易金额 Y 不一致`、
  `估值未发生变化（目标市值 = 当前账面价值），无需调整`、`已归档的交易无法修改`。
- `add.vue` 的保存流程要 try/catch 展示 `error.message`，否则用户只看到"保存失败"而无原因。

### 5.2 `update()` 的副作用告警（已完成闭环，契约见下）

- 背景：投资买入的旧批次（v3 迁移前入库、且仓位已被卖出）可能无法自动归属。此时 WP-C
  **不猜**：保留旧行、返回告警、并在 `edit_history` 落
  `change_reason = 'side_effect_unresolved'` / `changes.investmentLots.new = 'manual_check_required'`。
- **契约（结构化，别用中文文案判断）**：
  ```ts
  type SideEffectWarningCode = 'SCHEMA_V3_PENDING' | 'LOT_AMBIGUOUS'
  interface SideEffectWarning { code: SideEffectWarningCode; message: string }
  update(...): Promise<{ warnings: SideEffectWarning[] }>
  ```
  - `SCHEMA_V3_PENDING`：账本 `investment_lots` 还没有 `transaction_id`，本次只能按成本/数量匹配；
  - `LOT_AMBIGUOUS`：同日同账户有多条无 txId 老批次，无法确定归属（已保留全部旧行）。
- 展示链路已由 Lead 的集成补丁接上：`stores/transactions.ts` 的 `updateTx` 返回 `warnings`，
  `add.vue` 命中时弹 `已保存，但 N 处投资批次需人工核对（见编辑历史）`，详情进 `console.warn`。
  回归锁在 `__tests__/acceptance-update-warnings.test.ts`（Lead 维护）。
- 教训记录：拿中文 `message` 当契约会静默失效（`WF2-import-export` 上午那批红就是），
  所以 `code` 才是契约，文案随便改。

## 6. 观察：`recurring.service.ts` 目前没有复用 `JournalEntryBuilder`

- DP-07 的修法建议是“复用 JournalEntryBuilder”。WP-C 的 `process()` 已经做了可嵌套事务保护
  （检测 `db.inTransaction` / 内部 txDepth，已在外层事务内时直接复用不重复 BEGIN），
  WP-E 可以直接在事务里调用 `builder.process()`。
