# 审查报告 D —— 性能与结构性瓶颈（第三人、对抗立场）

> 审查员：D（独立第三方，未参与任何实现）
> 立场：**假定它在真机上会卡**，用可执行探针去证伪；只写我自己跑出来的数字。
> 环境：2026-11-28，`D:\accounting app`，Node **v24.15.0** / npm 11.12.1，Windows。
> 口径贯穿全文：
> - 所有毫秒数都是本机 **Node 24 + V8** 实测。`sql.js` 是 WASM，跑的是同款引擎，**真机只会更慢**，本文一律把本机数字当作**下限**。
> - `localStorage` 在探针里是内存 Map（`src/__tests__/vitest-setup.ts` 的桩），因此「落盘」耗时**不含真实存储 I/O**——真机上还要多一次磁盘写。
> - DOM 部分是 **happy-dom**（只做节点构造，无样式计算/布局/绘制），同样按**下限**读。
> - 我没有 Android 真机/模拟器，本文**不编造**任何真机倍数。
> 未修改 `src/` 下任何文件；探针全部放在项目根 `tmp-perf/`，审查结束已删除（关键代码见 §附）。
> **行号以 2026-11-28 02:05 的工作树为准**。审查期间有并行改动（`transaction-repo.ts` / `journal-entry-builder.ts` / `amortization.service.ts` / `depreciation.service.ts` 处于 modified 状态，且 `docs/REVIEW-C.md` 同时出现），行号漂移时请按符号名定位。

---

## 0. 一页结论：按「收益 ÷ 改动成本」排序

| # | 级别 | 问题 | 一句话收益 | 改动量 |
|---|---|---|---|---|
| 1 | **P0** | Element Plus 全量引入 | 主 chunk −**81.3%**、主 CSS −**96.4%** | ~1 小时 |
| 2 | **P0** | base64 里的 `Array.from(Uint8Array)` | 编码耗时 ×**3.45**（80.9→20.8ms） | **1 行** |
| 3 | **P0** | 每次写都整库序列化落盘 | 批量写 ×**1596**（142.9s→0.09s） | 中 |
| 4 | **P0** | 搜索页无分页全量渲染 | 1 万笔时 **50011** 个 DOM 节点 → 分页后 ~5001 | 小 |
| 5 | **P1** | 期间聚合 SQL 走"全库驱动"计划 | ×**8.92**（7.64→0.86ms） | **2 条 SQL** |
| 6 | **P1** | 交易详情页为 1 行拉 1000 行 | 返回 1098→~98 行，顺手修一个数据翻页 bug | **删 2 行** |
| 7 | **P1** | 辅助分析页 12 次报表串行 | 43 条 SQL / 99.1ms → 估 ~2 条 / 15ms | 中 |
| 8 | **P1** | 期初余额无法用索引救 | 现状 15.15ms 且随年限线性增长 | 大（汇总表） |
| 9 | **P1** | localStorage 5MB 配额 + Capacitor 双写 | 8 千笔已占 80%，**≈10,100 笔**写满 | 中 |
| 10 | **P2** | camelCase 逐行逐列正则映射 | 行处理时间 −25% | 小 |
| 11 | **P2** | 首页 `onShow` 每次全量重算 | 9 条 SQL / 218 行 / 21.1ms 每返回一次 | 小 |
| 12 | **P2** | 回收站列表无 LIMIT | 30 天窗口内全量渲染 | 极小 |
| 13 | **P2** | `public/` 塞了 4 份 wasm | 产物白带 **2.1MB** | 极小 |

---

## 1. 首屏体积（实测：`npx vite build` + 构建差量归因）

```
npx vite build                                  # 通过，5.94s，产物 dist/
npx vite build --config tmp-perf/vite.noep.config.ts     # element-plus 换成空桩
npx vite build --config tmp-perf/vite.split.config.ts    # manualChunks 拆第三方
node --experimental-vm-modules tmp-perf/bundle-stats.mjs # ESM 解析+编译计时
```

| 指标 | 实测字节 |
|---|---|
| `dist/index.html` | 4,776 |
| 主 chunk `index-BW69r-VH.js` | **1,151,602** |
| 主 CSS `index-D220sqLN.css` | **370,402** |
| 首屏必需 wasm `sql-wasm-browser.wasm` | 659,730 |
| **首屏必需合计** | **2,186,510 B ≈ 2.19 MB** |
| 其中 **element-plus JS** | **936,609（占主 chunk 81.3%）** |
| 其中 **element-plus CSS** | **357,131（占主 CSS 96.4%）** |
| 产品自己的 JS/CSS | 214,993 / 13,271 |
| `dist` 全部 .js / .css | 1,436,825 / 426,963（50 个 js 文件） |
| `dist` 根目录 wasm | 4 份合计 **2,798,380** |

ESM 解析+编译（`vm.SourceTextModule`，只编译不执行，中位 3 次）：

```
含 element-plus   1,151,602 B → 30.2ms
去掉 element-plus   214,993 B →  5.5ms
```

主 CSS 结构：**3416 条规则 / 995 个不同的 `.el-*` 选择器**；去掉 element-plus 后只剩 **142 条规则**。
页面里实际用到的 `el-*` 标签只有 **12 个**：`el-button / el-dialog / el-divider / el-form / el-form-item / el-input / el-input-number / el-option / el-radio / el-radio-group / el-select / el-switch`（`node_modules/element-plus/es/components` 下有 122 个组件目录）。

> 这也是为什么构建日志里那句 `Some chunks are larger than 500 kB` 只有一个 chunk：`v-sqljs` 60,850 / `v-vue` 110,155 / `v-element` **921,175**。

---

## 2. 逐条问题

### [P0] Element Plus 被全量 `app.use()`，937KB JS + 357KB CSS 里有 81%/96% 是没人用的组件
- 位置: `src/main.ts:3`（`import ElementPlus from 'element-plus'`）、`src/main.ts:4`（`import 'element-plus/dist/index.css'`）
- 实测:
  - 同一份源码，只把 element-plus 换成空桩（`tmp-perf/vite.noep.config.ts`）重建：主 chunk **1,151,602 → 214,993 字节**（差 **936,609**）；主 CSS **370,402 → 13,271**（差 **357,131**）。
  - ESM 解析+编译：含 EP **30.2ms**，不含 EP **5.5ms**（每次冷启动必付）。
  - 主 CSS 3416 条规则里 995 个不同的 `.el-*` 选择器，实际只用到 12 个组件。
  - 首屏必需字节 2,186,510 B，其中产品自己的代码只有 228,264 B（JS+CSS）。
- 影响: 冷启动 splash 期间要多下载/解析 937KB JS 并在首帧做 3416 条规则的选择器匹配；Electron 与 Capacitor 安装包同时背着这 1.29MB。安卓低端 WebView 上解析 937KB 的代价只会比本机 30.2ms 更大。
- 方案: 把 `app.use(ElementPlus)` 换成 12 个组件的显式注册 + 只引对应样式（**不新增依赖**，不用 unplugin）：
  ```ts
  // main.ts
  import { ElButton, ElDialog, ElDivider, ElForm, ElFormItem, ElInput,
           ElInputNumber, ElOption, ElRadio, ElRadioGroup, ElSelect, ElSwitch } from 'element-plus'
  import 'element-plus/theme-chalk/base.css'
  import 'element-plus/theme-chalk/el-button.css'   // …12 个组件各自的 css
  for (const c of [ElButton, ElDialog, ElDivider, ElForm, ElFormItem, ElInput,
                   ElInputNumber, ElOption, ElRadio, ElRadioGroup, ElSelect, ElSwitch]) app.component(c.name!, c)
  ```
  预期收益（按上面差量直接推）: 主 chunk **−936,609 B（−81.3%）**，主 CSS **−357,131 B（−96.4%）**，解析 **30.2 → 5.5ms**。风险点是 dialog/select 的 popper 样式需要逐个补引，建议改完跑一遍 `npx vitest run` + 手动过一遍 12 个组件的页面。

### [P0] base64 编码里对每个 32KB 分块做一次 `Array.from`，单次落盘白烧 60ms
- 位置: `src/database/sqlite-h5.ts:17-27`（`toBase64`，`Array.from` 在 `:23`），一处实现被 h5 / capacitor 共用（`sqlite-capacitor.ts:3` 从这里 import）
- 实测（样本 3,690,496 字节 = 10000 笔；`tmp-perf/probe4-base64.test.ts`）:
  ```
  仅 Array.from(subarray) × N 块                    78.0 / 79.8ms
  String.fromCharCode.apply(subarray)（免 Array.from）  18.6 / 19.4ms
  产品实现（Array.from + apply）                      88.9 / 96.9ms
  btoa(binary) 单独                                   3.8 / 5.3ms
  端到端 产品实现（Array.from + btoa）                 80.9ms
  端到端 改一行（apply(subarray) + btoa）              20.8ms   → ×3.45
  输出一致性：字节完全一致，长度 4,920,664 vs 4,920,664
  ```
  落盘曲线里 base64 这一段占单次 flush 的 **99%**（10000 笔：export 0.78ms + base64 77.94ms）。
- 影响: 每次保存账本（每记一笔账、每删一笔、每次切后台的 `flushSync`）都要多烧掉 60ms 级的主线程时间；库越大越久，20000 笔时这一段是 155.65ms。
- 方案: `Function.prototype.apply` 接受 array-like，`Uint8Array` 本身就是，直接去掉 `Array.from`：
  ```ts
  binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[])
  ```
  预期收益: 编码 **×3.45**（实测），落盘总量在 10000 笔时 78.72 → ~21ms。**输出字节完全一致**，无兼容风险。

### [P0] 每次写操作都整库 `export()` + base64 + 落盘，合批窗口只有一个微任务
- 位置: `src/database/sqlite-h5.ts:131-136`（`scheduleSave` 用 `Promise.resolve().then()`）、`:102-128`（`flush`）；`src/database/sqlite-capacitor.ts:179-181`（`chainFlush` 每次写都链一次 flush）、`:137-176`
- 实测（`tmp-perf/probe1-persist.test.ts`，**直接跑产品类 `H5Database`**，cwd 指向含 `sql-wasm.wasm` 的目录）:
  ```
  库规模曲线（每行 = 一次完整落盘 export+encodeSnapshot+setItem）
  tx数    Je数    库字节     export_ms  b64_ms  flush_ms  base64字符数
  100     200     204,800    0.17       4.28    4.46        273,072
  500     1000    364,544    0.22       7.73    7.96        486,064
  1000    2000    540,672    0.27      11.62   11.89        720,900
  2500    5000  1,073,152    0.37      23.03   23.39      1,430,876
  5000   10000  1,937,408    0.47      41.63   42.10      2,583,216
  10000  20000  3,690,496    0.78      77.94   78.72      4,920,668
  20000  40000  7,286,784    1.58     155.65  157.23      9,715,716

  5000 笔库上单条 INSERT 端到端（含一次落盘）：median 42.20ms / min 39.65 / max 46.53
  1000 笔批量导入（3000 次写，不包事务）：142.9s → 143ms/笔
  同样 1000 笔包在 db.transaction() 里：90ms → 0.1ms/笔  → 提速 1596x
  setItem（内存 Map）耗时：0.00~0.01ms  ← 42ms 里不含真实存储 I/O
  ```
- 影响: 用户视角就是"每次保存都顿一下"。5000 笔时单次保存阻塞 **42ms**（真机 + 真实磁盘写只会更长）；20000 笔时 **157ms**。更要命的是**没有外层事务的循环写**：
  - `src/pages/pending/index.vue:79-83` 与 `src/services/pending.service.ts:116-121`（`executeAll`）都是 `for (…) { await svc.execute(item) }`，而每条待办不止一次写（`pending.service.ts:87-114` 里至少 1 次 queryOne + 1 次分录写 + 1 次 UPDATE）。20 条待办 ≈ 60 次落盘 × 42~79ms = **2.5~4.7 秒**。
  - `src/stores/transactions.ts:27-33`（记一笔账后逐个 tag `INSERT`，每个 tag 一次落盘）、`:49-55` 同理。
  - 反过来，`src/pages/settings/import-pipeline.ts:721` 与 `src/services/journal-entry-builder.ts:970` 已经包了事务——所以**同一个 App 里存在 0.1ms/笔 和 143ms/笔 两种写路径**，差距 1596 倍。
- 方案:
  1. 把 `scheduleSave()` 的合并窗口从"一个微任务"改成"一个可配置的时间窗"（如 250~500ms，或 `requestIdleCallback` 兜底），窗口内所有写只落盘一次；`beforeunload` / `visibilitychange` 的同步兜底保持不变（`sqlite-capacitor.ts:80-83` 已有）。
  2. 所有"循环写"入口套 `db.transaction()`：`pending.service.executeAll`、`pending/index.vue` 的批量确认、`stores/transactions.ts` 的 tag 循环、`pending.service.generateAll`（`:57-62` 的 for 里 `insert`）。
  3. 长期：H5 端落 IndexedDB（存 `ArrayBuffer`，不走 base64），Capacitor 端只保留文件副本。
  预期收益: 批量路径按实测 **×1596**（142.9s → 0.09s @1000 笔）；单笔路径从"每次写必 flush"变成"一次交互最多 flush 一次"，30 条待办确认（按每条 3 次写 = 90 次落盘）从 ≈3.8s 量级降到一次 ~42ms。

### [P0] 搜索页把全部命中结果一次性铺成 DOM，1 万笔 = 5 万个节点
- 位置: `src/pages/transactions/search.vue:23`（`v-for="tx in results"`，无分页、无虚拟滚动）、`:99`（`doSearch` → `txStore.search`）、`src/stores/transactions.ts:71`（`repo.findDetails(filters)`，**不传 limit**）、`src/repositories/transaction-repo.ts:42-82`（`findDetails` 不传 limit 就不加 `LIMIT`）
- 实测（`tmp-perf/probe5-render.test.ts`，真挂载 `search.vue` + mock 数据库层 + 点击搜索按钮）:
  ```
  1000 笔库：渲染  1000 行 /  5011 个 DOM 节点 / 文本  21521 字符 —— 29.3ms
  5000 笔库：渲染  5000 行 / 25011 个 DOM 节点 / 文本 112361 字符 —— 108.6ms
  10000 笔库：渲染 10000 行 / 50011 个 DOM 节点 / 文本 225822 字符 —— 244.9ms
  ```
  （happy-dom 只做节点构造；真机还要加 5 万个节点的样式匹配 + 布局 + 绘制。）
  同一条查询的 SQL 侧：`findDetails(10000)` = **101.6ms**，返回 10000 行（`tmp-perf/probe2-queries.test.ts`）。
- 影响: 换机/长期用户搜"2023 年的支出"这种宽条件时，点一次搜索 = **250ms 主线程 + 5 万节点**，随后滚动掉帧、返回上一页时 GC 卡顿。这是 34 个页面里唯一"结果集随数据量无上界"的列表。
- 方案: `findDetails` 默认 `limit` 200，页面加"加载更多"（offset 翻页）；或前端 `results.slice(0, 100)` + 计数提示（页面已经有 `共 N 条结果` 的位置，`:22`）。长期再上虚拟滚动。
  预期收益: 1 万笔场景 50011 → ~5001 DOM 节点（**−90%**），点击到渲染 244.9 → 估 ~30ms（按 1000 行实测 29.3ms 线性外推），SQL 从 101.6ms 降到 ~10ms（200 行）。

### [P1] 报表期间聚合是"全库驱动"，耗时随历史总笔数线性增长，而不是随当期笔数
- 位置: `src/services/balance-calculator.ts:56-66`（本期发生额）、`:75-84`（期初）
- 实测（`tmp-perf/probe3-index.test.ts` 的 `EXPLAIN QUERY PLAN`；`tmp-perf/probe7-sqlrewrite.test.ts` 的计时，库 = 20000 笔 / 40000 条分录）:
  ```
  EXPLAIN 现状：SEARCH t USING COVERING INDEX idx_tx_deleted (is_deleted=?)
                SEARCH je USING INDEX idx_je_transaction (transaction_id=?)
                USE TEMP B-TREE FOR GROUP BY
  EXPLAIN 重写：SEARCH je USING INDEX idx_je_date (entry_date>? AND entry_date<?)
                CORRELATED SCALAR SUBQUERY 1 ...

  现状 SQL 期间聚合          7.64ms
  重写 SQL（期间优先 EXISTS） 0.86ms   → ×8.92
  重写 + 覆盖索引(entry_date,subject_id,direction,amount) 0.81ms → ×9.48

  规模敏感性（同一期间 2025-06）：
    1000 笔  期间内   60 条 → 现状 0.35ms / 重写 0.05ms
   10000 笔  期间内  600 条 → 现状 3.46ms / 重写 0.40ms
   40000 笔  期间内 2400 条 → 现状 15.24ms / 重写 2.89ms
  ```
  `idx_je_date` 其实存在（`schema.ts:373`），但计划器选了 `idx_tx_deleted` 驱动，于是**每期报表都要把全库 `transactions` 扫一遍**（把 `is_deleted=0` 的行全部探一遍 `idx_je_transaction`）。
- 影响: 用户用得越久，资产负债表/利润表/现金流量表越慢——这不是"数据量大"的自然结果，是**计划选反了方向**。攒到 4 万笔的库，同一张月报 15ms 起步，而它本该只看 2400 条。
- 方案: 把 `JOIN transactions t` 改成 `AND EXISTS (SELECT 1 FROM transactions t WHERE t.id = je.transaction_id AND t.is_deleted = 0)`，让 `entry_date` 的范围扫描成为驱动；可选再加覆盖索引 `(entry_date, subject_id, direction, amount)`（实测只多赚 0.05ms，所以**优先只改 SQL**）。
  预期收益: 期间聚合 **×8.92**（20000 笔）/ **×5.3**（40000 笔）；三张报表里除期初那条以外的查询全部受益。

### [P1] 交易详情页为了显示 1 笔交易，把最近 1000 笔连同 3 个 LEFT JOIN 全拉回来
- 位置: `src/pages/transactions/detail.vue:96-97`
- 实测（`tmp-perf/probe2-queries.test.ts`，10000 笔库）:
  ```
  交易详情页 load 全流程：SQL 5 次 / 返回 1098 行 / SQL 16.3ms / 端到端 16.4ms
  其中 findDetails({limit:1000}) 一条就占了 1000 行
  EXPLAIN：SEARCH t USING INDEX idx_tx_deleted → USE TEMP B-TREE FOR ORDER BY（1000 行全排序）
  ```
  `findById(id)`（`:84`）已经把这一笔拿到了；`:96` 又拉 1000 笔再 `.find(d => d.id === id)`。
- 影响: 两件事。① 每次打开详情多花 ~15ms 和 1000×17 个字段的 camelCase 映射；② **正确性**：当库里超过 1000 笔时，老交易的 id 不在"最近 1000 笔"里 → `tx.value = null` → 详情页空白/编辑按钮失效。这也是"越用越慢"的典型路径。
- 方案: 删掉 `:95-97`，直接用 `:84` 的 `t`；科目名已经从 `:91-94` 的全表 map 拿到，账户名补一次 `WHERE id IN (…)` 即可。
  预期收益: 5 → 3 条 SQL，返回 1098 → ~98 行，单次省 **~15ms**；顺带修掉 >1000 笔库的详情页空数据。

### [P1] 辅助分析页在一个 `onLoad` 里串行跑 12 次整表报表
- 位置: `src/pages/reports/auxiliary.vue:71-77`（6 次 `generateBalanceSheet`）、`:87-100`（6 次 `generateIncomeStatement`）
- 实测（`tmp-perf/probe2-queries.test.ts`，10000 笔库；`probe6-blocking`，20000 笔）:
  ```
  辅助分析页（6×BS + 6×利润表 + 账户分布）：SQL 43 次 / 返回 2339 行 / 99.1ms（10000 笔）
  同上串行 12 次报表：189.0ms（20000 笔）
  单次对照：BS 11.6ms / 利润表 5.3ms（10000 笔）—— 12 次串行的账算得通
  ```
- 影响: 打开"辅助分析"页主线程冻结 100~190ms（本机下限），页面上的 6 个月趋势图要等 12 次全表聚合计完才出现。
- 方案: 一次 SQL 取全部月份：`SELECT substr(je.entry_date,1,7) ym, je.subject_id, SUM(…) … GROUP BY ym, subject_id`，前端按 `ym` 切片；报表结构复用现有 `ReportGenerator` 的纯计算部分（把"取数"和"算表"拆开）。
  预期收益: 43 → 2 条 SQL；耗时按实测单次聚合 7.64ms（20000 笔）+ 科目表 0.5ms 估 **15ms 内**（约 −85%）。

### [P1] 期初余额那条查询，加索引也救不了（现状 15.15ms，且随年限线性增长）
- 位置: `src/services/balance-calculator.ts:75-84`
- 实测（20000 笔）:
  ```
  现状（JOIN transactions）：15.15ms  计划：SEARCH t USING COVERING INDEX idx_tx_deleted → 逐笔探 idx_je_transaction
  改 EXISTS 期间优先：        19.42ms  ← 反而更慢
  加 (subject_id, entry_date, direction, amount) 覆盖索引：18.90ms ← 仍然更慢
  （计划退化成 SCAN je USING INDEX idx_je_subject —— entry_date < ? 这种前缀条件选择性太低）
  ```
- 影响: 每张报表都要算一次"期初 = 全部历史累计"，这一项**只会随账本年龄增长**，和"当期"无关。用户第三年打开资产负债表，这条就是最慢的那条。
- 方案: 建月度余额快照表 `monthly_balances(ym, subject_id, opening, dr, cr)`，报表读"最近快照 + 当月增量"；快照在写入时增量维护（或月末结账时算一次）。这不是索引问题，是数据模型问题——**实测已经证明加索引无效**。
  预期收益: 报表最慢的一条从 O(历史行数) 变成 O(1)+O(当月)；代价是一次性回填 + 写入路径多一步。

### [P1] 落盘体积：8000 笔就吃掉 80% 的 localStorage 配额，Capacitor 每次写还写两份
- 位置: `src/database/sqlite-h5.ts:118`（`localStorage.setItem`）、`src/database/sqlite-capacitor.ts:148` 与 `:162`（先 `Filesystem.writeFile` 再 `localStorage.setItem`，同一份 base64 写两次）、`:123-134`（`flushSync` 切后台再整库写一次）
- 实测（`tmp-perf/probe1-persist.test.ts` D 组，按 WebView 常见 5,000,000 字符配额折算）:
  ```
   1000 笔 → 库   540,672B → base64    720,900 字符（14.4%）
   2000 笔 → 库   892,928B → base64  1,190,576 字符（23.8%）
   4000 笔 → 库 1,585,152B → base64  2,113,540 字符（42.3%）
   6000 笔 → 库 2,289,664B → base64  3,052,892 字符（61.1%）
   8000 笔 → 库 2,998,272B → base64  3,997,700 字符（80.0%）
  12000 笔 → 库 4,399,104B → base64  5,865,476 字符（117.3%）
  膨胀比：base64 ×1.33（旧 JSON 数组格式 ×2.67~2.83，已废弃，正确）
  ```
  线性插值：**≈10,100 笔**时 base64 串撞到 5,000,000 字符。
- 影响: ① H5/浏览器端到 1 万笔左右，`setItem` 抛 `QuotaExceededError` → `lastSaveFailed = true` → 之后每次写都失败，用户毫无感知地继续记账，关页面后全部丢失（`flush` 只在控制台 `console.error` + 派发事件）。② Capacitor 端每次写要把 2.6~5.9MB 的 base64 字符串过桥写进 Filesystem **再**写一遍 localStorage，真机上这是量级最夸张的一步。
- 方案: ① Capacitor 端去掉 localStorage 全量副本（改成只存"最近 N 条 + 元信息"或干脆不存，靠文件副本）；② H5 端把快照落 IndexedDB（`Uint8Array`/`ArrayBuffer`，无 5MB 限制、也不必 base64，顺带省 25% 体积和上面 78ms 的 CPU）；③ `saveFailed` 目前只有事件、没有页面订阅，需要接到 UI 上（这条是可用性，不是性能，但同一处代码）。
  预期收益: 配额墙消失；每次落盘少一次全量写（Capacitor 端 I/O 减半）、H5 端省掉 base64 的 33% 体积与全部编码时间。

### [P2] 每行每列跑一次正则做 snake_case → camelCase
- 位置: `src/database/sqlite-h5.ts:143-159`（h5/capacitor 各有一份逐字重复的实现）、`src/database/sqlite-app.ts:19-29`（`camelizeRow`）
- 实测（`tmp-perf/probe2-queries.test.ts`，同一份 1000 行 × 17 列结果集）:
  ```
  裸 step+getAsObject：13.8ms
  camelCase 映射：      4.6ms（占该结果集处理时间的 25%）
  ```
- 影响: 凡是"多行"路径都线性付这个税：交易列表 1000 行 ≈ 4.6ms，Excel 导出 20000 行 ≈ 92ms（按 4.6×20 推），搜索 10000 行 ≈ 46ms。
- 方案: 缓存 `Map<snakeKey, camelKey>`（列名集合是有限的），避免每行重跑 `String.replace(regex)`；或者干脆在 SQL 里 `AS camelCase` 别名、映射层只做空操作。
  预期收益: 行处理 **−25%**（实测），导出 20000 行省 ~90ms。

### [P2] 首页 `onShow` 每次都把 9 条 SQL + 全量余额计算重跑一遍
- 位置: `src/pages/index/index.vue:272-311`（`onShow` → `subjectStore.load()` + `accountStore.load()` + `loadRecent()` + 2 条 tags 查询 + `BalanceCalculator.calculate` + 预算查询）
- 实测（`tmp-perf/probe2-queries.test.ts`，10000 笔，按该文件的调用序列逐字复刻）:
  ```
  首页 onShow（全部 9 步）：SQL 9 次 / 返回 218 行 / SQL 19.9ms / 端到端 21.1ms
  ```
- 影响: `onShow` 在每次从子页面返回首页时触发。用户记完一笔账返回首页 → 再等 ~21ms 的同步 SQL（真机更长），且这 9 条查询里有 6 条和上次完全一样。
- 方案: 给 store 加脏标记（写操作置 dirty），`onShow` 只在 dirty 或跨月时重算；`tags` 两条查询可以直接并进 `findDetails` 的 SQL（`GROUP_CONCAT`）。
  预期收益: 无变更返回时 9 → 0 条；有变更时 9 → 4 条（省 5 条 + 一次全量余额计算）。

### [P2] 回收站列表没有 LIMIT
- 位置: `src/pages/settings/recently-deleted.vue:52`（`repo.findDeleted()`）+ `:14`（`v-for="tx in deletedList"`）、`src/repositories/transaction-repo.ts:193-207`（`findDeleted` 无 `LIMIT`）
- 实测（`tmp-perf/probe8-deleted.test.ts`，10000 笔库 + 1000 行落在 30 天窗口内的软删除）:
  ```
  findDeleted 返回 1000 行，median 10.4ms
  计划：SEARCH t USING INDEX idx_tx_deleted (is_deleted=? AND deleted_at>?)   ← 检索本身是走索引的
  ```
  成本不在 SQL，在渲染：按 `probe5` 实测的 **5.0 个 DOM 节点/行**，1000 行 ≈ **5000 个节点**（搜索页 1000 行 = 29.3ms 同阶）。
- 影响: 30 天窗口内删得多（例如批量导入失败后清理）时，打开回收站会一次铺出上千行，且每行都带 3 个 `LEFT JOIN` 出来的人读名称，节点数和文本量都随删除量无上界。
- 方案: `findDeleted({limit, offset})`，页面默认 50 条 + "加载更多"。
  预期收益: SQL 侧 10.4ms → <1ms（50 行）；DOM 节点 5000 → 250。

### [P2] `public/` 里塞了 4 份 wasm，产物白带 2.1MB，只用 1 份
- 位置: `public/sql-wasm.wasm`（659,730）、`public/sql-wasm-browser.wasm`（659,730）、`public/sql-wasm-debug.wasm`（739,460）、`public/sql-wasm-browser-debug.wasm`（739,460）
- 实测:
  ```
  dist 根目录 4 个 wasm 合计 2,798,380 字节
  构建产物里实际引用的是 sql-wasm-browser.wasm（构建后 chunk 中 locateFile("sql-wasm-browser.wasm")）659,730 字节
  冷启动分项（20000 笔快照，全新 node 进程）：
    initSqlJs（wasm 加载+编译）  5.0 / 5.2ms
    base64 解码 7,147,520B      15.3 / 16.4ms
    new Database(快照) 打开      14.0 / 16.0ms
    合计                         34.2 / 37.6ms
  ```
- 影响: Capacitor/Electron 安装包多背 **2,138,650 字节**（调试版 wasm 本不该进生产包）。冷启动的 34~38ms 是本机下限，真机上 wasm 编译与 7MB base64 解码都更慢。
- 方案: `public/` 只保留实际被引用的那一份；调试版改由开发脚本按需拷贝。冷启动那块配合 §「IndexedDB 落盘」可把 15~16ms 的解码一并消掉。
  预期收益: 产物 −2.1MB；解码 15.3ms → 0（不再 base64）。

---

## 3. 实测确认「没问题」的部分（免得后面有人重复劳动）

| 断言 | 我的实测 |
|---|---|
| 报表没有 N+1 | `BalanceCalculator.calculate` **3 条 SQL**、资产负债表 4、利润表 3、现金流量表 4；都是 `GROUP BY subject_id` 一次取全（10000 笔库） |
| 账户列表没有 N+1 | `getAllWithBalances` **1 条 SQL**（`LEFT JOIN` + `GROUP BY a.id`），计划 `SEARCH je USING INDEX idx_je_account` |
| 6 个 v2/v3 索引真的存在且被用上 | `sqlite_master` 里 13 个索引；`purgeExpired` 走 `COVERING INDEX idx_tx_deleted (is_deleted=? AND deleted_at<?)`；`getAllWithBalances` 走 `idx_je_account` |
| 报表耗时不会"指数爆炸" | 100/1000/10000 笔：资产负债表 1.0 / 1.8 / 22.3ms，利润表 0.8 / 1.3 / 8.2ms，现金流量表 0.3 / 1.4 / 18.2ms —— **线性**，问题在斜率不在形状 |
| `export()` 本身不慢 | 20000 笔时 `export()` 仅 **1.4~1.58ms**，慢的是 base64（155ms） |
| 旧 JSON 数组快照格式已无残留 | base64 ×1.33 vs 旧格式 ×2.67~2.83，`decodeSnapshot` 仍兼容但新写只走 base64 |

---

## 4. 如果只能做三件事

1. **重写落盘路径**（`sqlite-h5.ts` / `sqlite-capacitor.ts`）：去掉 `Array.from`（×3.45，1 行）+ 把合批窗口从微任务改成 250~500ms 时间窗 + 所有循环写套 `db.transaction()`。依据：单次落盘 42.20ms@5000笔、157.23ms@20000笔；有事务与无事务差距 **1596 倍**（142.9s vs 0.09s / 1000 笔）。这一件事同时消掉"每次保存顿一下"和"约 10,100 笔的配额墙"，是用户可感知收益最大的一处。
2. **Element Plus 按需引入**（`main.ts:3-4`）：主 chunk **1,151,602 → 214,993 字节（−81.3%）**、主 CSS **370,402 → 13,271（−96.4%）**、ESM 解析 **30.2 → 5.5ms**。首屏必需字节 2.19MB → 约 0.9MB。12 个组件的显式注册，不新增依赖。
3. **给列表和详情页加边界**（`search.vue:99`、`transactions/detail.vue:96`、`recently-deleted.vue:52`）：搜索页 1 万笔时 **50011 个 DOM 节点 / 244.9ms** + SQL 101.6ms；详情页为 1 行拉 1000 行（1098 行、16.4ms，且 >1000 笔库直接显示空白）。这两处都是"越用越卡"的放大器，改动都在 10 行以内。

紧随其后的第 4 件（几乎免费）：把报表期间聚合改成"期间优先"（`balance-calculator.ts:56`），实测 **×8.92**。

---

## 附：探针与复现

探针目录 `tmp-perf/`（**审查完成后已删除**，可按下表重建）：

| 探针 | 作用 | 关键命令 |
|---|---|---|
| `probe1-persist.test.ts` | 曲线 + 真实 `H5Database` 单写/批量写 | `npx vitest run --config tmp-perf/vitest.perf.config.ts tmp-perf/probe1-persist.test.ts` |
| `probe2-queries.test.ts` | `IDatabase` 计数装饰器 → 各页面 SQL 次数/行数 | 同上 |
| `probe3-index.test.ts` | `EXPLAIN QUERY PLAN` | 同上 |
| `probe4-base64.test.ts` | base64 分项（`Array.from` 对照） | 同上 |
| `probe5-render.test.ts` | 真挂载 `search.vue` 量 DOM 节点与渲染耗时 | `npx vitest run --config tmp-perf/vitest.render.config.ts` |
| `probe6-blocking.test.ts` | 20000 笔下单次同步阻塞 | 同 probe1 |
| `probe8-deleted.test.ts` | 回收站 `findDeleted` 无 LIMIT 的实测 | 同 probe1 |
| `coldstart.mjs` | 全新进程量 wasm/解码/开库 | `node tmp-perf/coldstart.mjs` |
| `bundle-stats.mjs` | 首屏字节归因 + ESM 编译计时 | `node --experimental-vm-modules tmp-perf/bundle-stats.mjs` |
| `vite.noep.config.ts` / `vite.split.config.ts` | 构建差量归因（element-plus / 第三方） | `npx vite build --config tmp-perf/vite.noep.config.ts` |

口径提醒（复现时会遇到）：
- 跑 `H5Database` 的探针需要 `process.chdir()` 到含 `sql-wasm.wasm` 的目录（产品 `init()` 用的是 `locateFile: f => f`）。
- `localStorage` 用 `src/__tests__/vitest-setup.ts` 的内存桩，所以落盘数字**不含**真机磁盘 I/O；这是下限。
- 数据集构造：`transactions` 与 `journal_entries` 按真实表结构批量插入（每笔交易 2 条平衡分录，1000 个日期循环覆盖约 3 年）。

最小复现片段（两个头条数字，30 行内可重建）：

```ts
// 1) 落盘一次的真实代价（跑产品自己的类）
process.chdir('<含 sql-wasm.wasm 的目录>')
const db = new H5Database('probe'); await db.init()
const t = performance.now()
await db.insert(`INSERT INTO journal_entries (transaction_id, account_id, subject_id, direction, amount, entry_date)
                 VALUES (1, NULL, 1, 'debit', 1, '2026-11-28')`)
console.log('单次写 + 一次完整落盘 =', (performance.now() - t).toFixed(2), 'ms')   // 5000 笔库：42.20ms

// 2) base64 里的 Array.from（3.69MB 样本）
const bytes = rawDb.export()          // 10000 笔库
const CHUNK = 0x8000
const slow = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += CHUNK)
  s += String.fromCharCode.apply(null, Array.from(b.subarray(i, i + CHUNK))); return btoa(s) }
const fast = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += CHUNK)
  s += String.fromCharCode.apply(null, b.subarray(i, i + CHUNK) as any); return btoa(s) }
// 80.9ms vs 20.8ms，输出长度 4,920,664 完全一致
```
