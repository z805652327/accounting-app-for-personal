# FinBook 全量修复交付报告

日期：2026-11-28 · 执行：Lead + 8 个并行工作包 + 2 个独立审查员

---

## 一、结论

**原始台账 71 条（18 P0 / 43 P1 / 10 P2）全部关闭，独立审查追加的 7 条阻塞级问题也全部关闭。**

| 验收项 | 结果 |
|---|---|
| `npx vitest run` | **43 个测试文件 / 670 条断言全绿，0 skip** |
| `npx tsc --noEmit` | **0 error**（修复前：项目里根本没装 typescript，从未做过类型检查） |
| `npx vite build` | 通过（7.1s），`dist/index.html` 全部 `./assets/` 相对路径 |
| 测试数量 | 248 → **670**（新增 29 个文件 + 3 个端到端验收套件） |
| 代码变更 | 66 个受版本控制的文件 **+5158 / −1787**，另新增 26 个测试文件、3 个组件/store、2 个页面纯逻辑模块 |
| 数据 | 未做任何破坏性迁移；v1 / v2 老库都能升到 v3，孤儿行归档不丢 |

---

## 二、七个工作包

| 包 | 范围 | 修掉的条目 |
|---|---|---|
| **WP-A** | 持久化与 Schema | DB-01~08：v1→v2→v3 迁移链、`deleted_at`、`frequency` 放开 5 值、`investment_lots.transaction_id`、6 个索引、factory 并发、seed 不覆盖用户数据 |
| **WP-B** | 仓储层 | RP-01~08：软删除写 `deleted_at`、`permanentDelete` 守卫 + 6 表级联、`LIMIT -1`、余额排除软删除、列白名单、编码冲突重试、2 个历史红测试 |
| **WP-C** | 分录构建 | JE-01~12：`buildEntries` 改纯函数 + `persistSideEffects`、卖出储备成对回冲、编辑先 build 后删、估值改增量、还贷本金、`assertBalanced` 接线、lot 三档归属 |
| **WP-D** | 报表与期间 | RG-01~09：资产负债表固定资产段重写、利润表改期间发生额、三表排除软删除、N+1 消灭、现金流按科目分类、`formatMoney` 保留负号、本地日期工具 |
| **WP-E** | 折旧/摊销/定期/待办 | DP-01~11：累计折旧按资产归集、终止折旧分录平、期次上界 + 末期倒挤、日期 10 字符、摊销科目、定期待办补齐、`is_done` 三态 |
| **WP-F1/F2/F3** | 页面与外壳 | UI-01~14：应用锁改 `PinDialog` + 加盐哈希、`showModal` 支持输入、7 处不可见删除按钮、记账校验、导入多重集去重 + 跨设备映射、恢复出厂设置、首页/账户/报表参数 |
| **WP-G** | 构建与平台 | BF-01~09：`base:'./'`、Electron 入口 + `main`、Capacitor `https` 与权限清理、字体异步、CI android-36、typecheck 门禁、主进程 PRAGMA 重设 |

---

## 三、独立审查发现并修掉的额外问题

两个审查员被要求"假定都是错的"，实际各挖出一批原台账没有的问题：

| 来源 | 问题 | 严重度 |
|---|---|---|
| 审查 B | H5 端的迁移方案经不起 `export()` 重开连接 → **带脏行的 v1 老库永远升不上去** | P0，改成"外键开着也正确"（孤儿行归档 + 悬空外键归一） |
| 审查 B | **「恢复出厂设置」在任何有分录的库上 100% 失败**（DELETE 顺序违反外键） | P1，子表优先 + 包事务 + 补清归档表 + 重新 seed |
| 审查 B | **备份无法跨设备恢复**（备份带 accounts 段但导入不写，却用它做外键校验） | P1，加科目/账户 id 重映射，换机场景端到端测试锁死 |
| 审查 B | Electron 主进程每次落盘后 `foreign_keys` 归零且从不重设 → **桌面端外键只在事务窗口生效** | P0，`applyPragmas()` 与 h5 同源 |
| 审查 B | Capacitor 损坏文件被静默当空库 → 会覆盖可抢救的账本 | P1，与 h5 对齐为"检测到损坏就拒绝启动" |
| 审查 B | 导入按内容指纹做集合去重 → **同一天两笔一样的交易被吞一笔** | P1，改多重集「补写 = 备份次数 − 库内次数」 |
| 审查 A | 折旧中途改 `useful_months` 有两套月额算法 → **累计折旧超额 5000** | P1，以剩余可折旧额为硬上界 |
| 审查 A | 同日同账户两笔买入，编辑其一**删掉另一笔的 lot**（3500 → 2500） | P1，加 `transaction_id` 精确归属 + 三档兜底 |
| 审查 A | `assertBalanced()` 是从未被调用的死代码 | 已接线，借贷不平立刻抛错 |
| 审查 A | 折旧/摊销会生成**未来日期**凭证；`pending.execute` 对已忽略项仍入账 | P2，已修 |
| 审查 A | 指标用累计余额、Excel 导出行相加 ≠ 合计 | P2，已修 |
| WP-A 自查 | 迁移期间 `foreign_keys=OFF` 在 H5 上撑不过一个 `await` | P0，见上 |
| WP-C 自查 | 接入 `transaction_id` 后 NULL 兜底会**多删**另一笔老交易的同日批次 | P1，加 `COUNT(*)` 前置判断 |

---

## 四、可复现的验收证据

**Lead 的端到端验收套件**：`src/__tests__/acceptance-original-p0.test.ts`（10 组，永久保留）

```
P0-1 资产负债表   {"totalAssets":49000,"totalEquity":49000,"isBalanced":true,"净值":11000}
P0-2 利润表隔离   {"may":10000,"jun":500}                    ← 修复前 6 月是 10500
P0-3 卖出投资     {"dr":14000,"cr":14000,"reserve":0}        ← 修复前 dr14000/cr12000、储备 2000
P0-4 软删除       {"before":2000,"after":0}                  ← 修复前删了也不变
P0-5 日期         {"count":4,"lens":[10]}                    ← 修复前是 7 字符 "2026-02"
P0-6 估值幂等     {"threw":true,"bal":11000}                 ← 修复前重复入账翻倍
P0-7 归档编辑     {"left":2,"amount":100}                    ← 修复前分录被清空
P0-12 定期频率    {"created":5}                              ← 修复前 daily/weekly CHECK 拒绝
P0-18 导入管线    9 个导出函数就位
CODE 全部代码级症状已消失（prompt/document.body.innerHTML/name="close"/dist/build/h5…）
```

**两个审查报告**（含逐条原始输出、复现命令、文件 mtime）：
- `docs/REVIEW-A.md`（29 KB，会计正确性）
- `docs/REVIEW-B.md`（24 KB，运行时与平台）

---

## 四之二、桌面端真机级冒烟（2026-11-28 补做）

用 Chromium 加载 `dist/` 产物，把关键路径真实点了一遍（不是读代码）：

| 验证项 | 结果 |
|---|---|
| 空表单记支出 | 被拦下，提示「请填写金额（另有 2 项）」，库内 0 条 |
| 期初余额 | 净资产 ¥5000、**收入 ¥0**（期初未被算成收入） |
| 记 200 支出 | 净资产 4800、支出 200、明细金额 ¥200（不再是 0） |
| 资产负债表 | 资产 4800 = 负债 0 + 净资产 4800，**✓ 平衡**，期初 5000 / 本期结余 −200 |
| 软删除 | 删除后支出立刻 200 → 0，净资产回 5000 |
| **应用锁** | 重载后弹「🔒 应用已锁定」+ 输入框 + 忘记密码逃生口；错误密码提示「请重试」不锁死；正确密码解锁 |
| 定期记账 | 成功保存「频率: 每周」规则（旧版 CHECK 直接报错） |
| 删除按钮 | 定期规则卡片的 ✕ 可见可点，删除成功回到空列表 |

过程中发现并修掉 **2 个所有审计都没抓到的问题**：

1. **P0：删除交易会先物理删掉分录，再软删主表**（`pages/transactions/detail.vue`）。后果是回收站"恢复"回来的是一条没有分录的空壳——列表能看到、报表永远不认。修法：只做软删除，分录交给 `is_deleted` 过滤；物理删除只走 `permanentDelete`。新增全仓守卫测试：**任何页面都不许出现 `DELETE FROM journal_entries`**。
2. **P1：交易详情的会计分录显示成「科目#50 / 科目#3」**而不是科目名。修法：加载科目表做 id→「编码 名称」映射。
3. **P1：安全设置页的「保存路径」仍是 `/Download/FinBook`**，且该页的"导出数据库备份"用的是旧格式（无 `format`/`version`，导入页会整批拒绝）且仍写 `Directory.ExternalStorage`（Android 11+ 必失败）。修法：删掉这条重复且说谎的导出路径，改为跳转「导出数据 / 导入数据」页（那里是 v2 格式 + 安全落盘 + 系统分享）。

## 五、明确未做（需要你拍板）

1. **`@capacitor/share` 没有安装** —— 导出已改走私有目录并做了动态 import + 优雅降级，但"另存到下载目录"需要这个官方插件。装它要动依赖，我没擅自装。
2. **跨设备导入只恢复账目，不恢复预算/标签/分拆/折旧配置** —— 备份格式已升到 v2 并强制校验，但这些段落仍未写入，属新功能。分拆交易恢复后只剩合计分录。
3. **Electron 没有任何打包配置**（无 `files`、无 builder、CI 只出 APK）—— 所以"打包后 `dist/index.html` 是否存在"无法验证，桌面端只保证源码态能跑。
4. **`electron/` 下 15 个 `test-*.mjs/cjs` 调试探针、`launcher.cjs` 恒定 `--remote-debugging-port=9224`** —— 未清理，发布版应改走 `electron .`。
5. **主 chunk 1.13 MB / gzip 370 KB**（Element Plus 全量引入）—— 已知性能问题，未做按需引入。
6. **没有真机验证** —— 本机无 JDK / Android SDK，APK 只验证到 CI 配置与 `vite build` 产物层面。
7. ~~**`update()` 的 `warnings` 没有 UI 出口**~~ —— **已闭环**：`stores/transactions.ts` 接住并返回 `warnings`，`add.vue` 在有告警时改弹"已保存，但 N 处投资批次需人工核对（见编辑历史）"，完整内容进 `console.warn` 与 `edit_history`。告警是结构化对象 `{ code, message }`（`SCHEMA_V3_PENDING` / `LOT_AMBIGUOUS`），以 `code` 为稳定契约、不按中文文案匹配。回归锁：`src/__tests__/acceptance-update-warnings.test.ts`。

---

## 六、下一步：发版

```powershell
cd "D:\accounting app"
npx vitest run          # 670 passed
npx tsc --noEmit        # 0 error
npx vite build          # dist/ 就绪

git add -A
git commit -m "fix: 全量修复 71 条 bug + 独立审查追加 13 条"
git push origin master
# 版本号改 package.json 后：
git tag v1.2.0 && git push origin v1.2.0
```

CI 会装 android-36 + build-tools 36.0.0，跑 typecheck 门禁，把 `FinBook-1.2.0.apk` 挂到 GitHub Release，直链形如：

```
https://github.com/z805652327/accounting-app-for-personal/releases/latest/download/FinBook-1.2.0.apk
```

> 发版前请务必先配好 4 个 keystore Secret（见 `docs/RELEASE.md` §2）。现在发出去的 debug 签名包，换成正式签名后所有已安装用户必须卸载重装、账本全丢。
