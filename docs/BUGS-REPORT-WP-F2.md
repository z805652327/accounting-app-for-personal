# WP-F2 交付说明 / 遗留问题（记账表单 + 数据导入导出）

> 范围：`UI-04..UI-09`（docs/BUGS.md §2 WP-F 表）。写作用域内改动，未碰 `src/components/`、`src/stores/`、`src/uni-shim.ts`、`src/App.vue`、`src/services/`、`src/pages/settings/` 下其它 `.vue`。

## 1. 改了哪些文件

| 文件 | 类型 | 说明 |
|---|---|---|
| `src/pages/transactions/add-form.ts` | 新建 | 表单校验 + payload 构造 + 提交守卫的纯逻辑（UI-04/05/06） |
| `src/pages/transactions/add.vue` | 改 | `save()` 改调用 `submitTransactionForm()`；删掉 `parseFloat(...)||0` 与「第一个二级支出科目」回填；`saving` 成功后不复位，导航后才放锁 |
| `src/pages/settings/import-pipeline.ts` | 新建 | 版本校验 + 字段白名单 + 外键预校验 + 分录完整性/借贷平衡 + `db.transaction` 一次性写入 + `chooseFileWithTimeout`（UI-07/08） |
| `src/pages/settings/import.vue` | 改 | 改用 `importBackup()`；逐条原因展示；选文件超时兜底；`loading` 一定复位 |
| `src/pages/settings/export-utils.ts` | 新建 | 带毫秒时间戳的文件名 + `saveExport()`（await 落盘）（UI-09） |
| `src/pages/settings/export.vue` | 改 | 三处导出改 `await saveExport(...)`；JSON 备份加 `format`/`version`；失败有 toast |
| `src/pages/transactions/search-filters.ts` | 新建 | `parseTxTypeParam()` / `buildSearchQuery()`：解析 URL `?type=`（UI-10 中 search.vue 部分） |
| `src/pages/transactions/search.vue` | 改 | `onLoad` 读 `?type=` 作为初始筛选并自动搜索；非法值忽略；顶部类型 chip 可清除 |
| `src/__tests__/WF2-add-form.test.ts` | 新建 | 30 条 |
| `src/__tests__/WF2-import-export.test.ts` | 新建 | 26 条 |
| `src/__tests__/WF2-search.test.ts` | 新建 | 13 条 |
| `docs/BUGS.md` | 改 | UI-04..UI-09 追加 `✅ 已修 (WP-F2)` |

## 2. import 格式约定的变化（**需要写进用户文档**）

1. **版本字段**：新导出的 JSON 带 `format: "finbook-backup"` + `version: 2`。
   - `version` 缺失 → 视为旧备份（v1），允许导入（`version` 返回 `null`）；
   - `version ∈ {1,2}` 接受，其它值整批拒绝；
   - `format` 存在但不是 `finbook-backup` → 拒绝。
2. **分录变成硬要求**：`journalEntries` 必须存在且每条交易都要能匹配到分录，否则**整批拒绝**并逐条说明。
   - 原来「没有 journalEntries 就只写交易」的分支已删除（幽灵账的根因）。
   - `importBackup(db, data, { allowMissingEntries: true })` 仍保留给脚本/迁移用，会写 `warnings`；**UI 不暴露该开关**。
3. **字段白名单**（其余字段一律丢弃，不拼 SQL）：
   - `transactions`：`txType, txDate, amount, subjectId, l3SubjectId, accountId, toAccountId, toSubjectId, note`
   - `journalEntries`：`accountId, subjectId, l3SubjectId, direction, amount, entryDate`
   - 同时接受 camelCase（当前导出）与 snake_case（更早的备份 / 手写文件）。
4. **分录匹配规则改严**：以前是 `je.transactionId === tx.id || je.transactionId === i`
   → 现在**有 `tx.id` 就只按 id 匹配**；只有交易完全没有 `id` 字段时，才退回到「`transactionId` 等于交易在数组里的下标」。
   原因：旧的 `|| i` 兜底会把「第 N 条交易」错绑到「第 i 条分录所属的另一个交易」，等于另一种串账。
   → 副作用：**老备份若交易带 id、分录却按下标编号，现在会被判「缺少分录」拒绝**（不再静默错绑）。这类文件需要先修 `transactionId`。
5. **科目不再允许 `subjectId || 0`**：`subjectId` 缺失或 ≤0 时可用 `subjectCode` 解析；两者都没有、或解析不到 → 拒绝（`subject_id=0` 的孤儿科目彻底堵住）。
6. **外键预校验**：`subjectId/toSubjectId` 必须在 `accounting_subjects` 存在；`accountId/toAccountId/l3SubjectId` 必须在 `accounts` 存在（注意 `l3SubjectId` 的 FK 是 `accounts(id)`，与 §1 一致）。
7. **分录自身校验**：`direction ∈ {debit,credit}`、`amount > 0` 的有限数、`entryDate` 合法（缺省回落到 `txDate`）、且 `|Σdebit − Σcredit| < 0.005`。
8. **原子性**：预校验全过才在 `db.transaction()` 内一次性写入；任一条不过 → 库里 0 条新增（有测试锁死）。写入中途抛错 → 整体回滚。
9. **去重指纹不变，但语义是「多重集」不是「集合」**（审查 B P1 修复）：
   - 指纹仍是 `txDate|amount|note|txType`，但按**条数**比较：`补写条数 = 备份里该指纹条数 − 库内该指纹条数`（负数按 0）。
   - 例：库里 1 条「2026-06-01 / ¥2 / 矿泉水 / expense」+ 备份同样 2 条 → **再补 1 条**（旧实现会把两条都吞掉，静默丢一笔）。
   - 库内条数由一次聚合查询拿到：`SELECT tx_date, amount, note, tx_type, COUNT(*) AS n FROM transactions WHERE is_deleted=0 GROUP BY ...`（无 N+1）。
   - 报告里的 `skipped` 语义是「**库内已存在、按计数抵扣**」，不是「重复数据」；`duplicates` 列出被抵扣的那些行。UI 已加说明：「同一天同金额同备注的多笔交易是合法独立交易，只按『库内已有条数』抵扣」。
10. **不再弹「冲突确认框」**：原来的 `conflicts`（科目编码不存在要跳过 / 账户同名要合并）提示已被阻塞式预校验取代——有问题就整批拒绝，不会「确认后导一半」。
11. **跨设备导入：先补齐依赖实体，再做外键校验**（审查 B P1-B 修复）：
    - 备份自带 `subjects` / `accounts` 段。导入时先按 `code` / `subject_code` 判重补齐：缺的插入、已有的复用；
    - 交易与分录里的 `subjectId` / `accountId` / `toAccountId` / `l3SubjectId` / `toSubjectId` 全部通过
      `备份id → 目标库id` 映射翻译，**不再照抄备份里的 id**；
    - 只有「备份依赖段里没有、目标库也没有」的引用才会拒绝，逐条说明 + 一条文件级提示：
      「目标库缺少这些账户/科目，备份里也没有：账户#3。请先在目标库建好同名账户/科目，或改用同一台设备导出后导入（本次未写入任何数据）」；
    - 全部仍在同一个事务里：依赖实体插入失败也会一起回滚；
    - 报告新增 `createdSubjects` / `createdAccounts`（UI 显示「跨设备补齐依赖：科目 N · 账户 M」）。

## 2.1 审查 B 的第二轮 P1（本轮修复）

### P1-A 「恢复出厂设置」在任何有分录的库上 100% 失败

- 旧实现按「先删 transactions」顺序直删，`journal_entries` / `amortization_schedules` /
  `edit_history` / `split_transactions` / `transaction_tags` 的外键都是真开的 →
  `FOREIGN KEY constraint failed`，一行都没删掉。
- 现在抽成 `src/pages/settings/factory-reset.ts` 的 `resetAllData(db)`：
  1. 删除顺序 `RESET_TABLE_ORDER` 从 `database/schema.ts` 的 FK 推导，**子表在前、父表在后**；
  2. 整段包 `db.transaction`（失败整体回滚，不会留半清空的库）；
  3. 清掉归档表 `<table>_orphans` 与迁移残留 `<table>__v2_new`（审查 B 实测重置后归档表仍留 1 行用户数据）；
  4. 用户自建科目按 level 3→2→1 删（`parent_id` 是自引用 FK）；`app_settings` 只清业务键，保留 `db_version`；
  5. 删完 `ensurePresetSubjects` + `seedIndicators` 重建预置数据（清空后 App 仍可用）；
  6. 失败由页面弹真实原因（不再静默）。
- 测试 `src/__tests__/WF2-factory-reset.test.ts`（5 条）：造一个装满交易/分录/分拆/编辑历史/摊销计划/待办/
  标签关联/折旧/投资/预算/定期规则/自建科目/归档孤儿行的库 → 重置 → 逐表 `COUNT = 0`、
  `amortization_schedules_orphans` 被 DROP、预置科目条数 = `PRESET_SUBJECTS.length`、`db_version` 保留、可重复执行。

### P1-B 备份无法跨设备恢复（唯一恢复路径是死的）

- 见上文 §2 第 11 条：先补齐 `subjects` / `accounts` 再校验外键，所有 id 通过映射翻译。
- 端到端验收（`WF2-import-export.test.ts`）：造源库 A（2 个账户 + 用户自建科目 + 3 笔真实 builder 生成的
  交易与分录）→ 全新库 B（先占掉 id 1）→ 导入 A 的备份 → 断言交易/分录条数与金额与 A 一致、借贷合计平衡、
  交易挂到正确的「支付宝」账户（B 里 id 2 是别的账户，证明不是照抄 id）、用户自建科目被建出来。
- 另一条：目标库已有同 `subject_code` 账户 → 复用（不重复创建、不覆盖目标库名称）。

## 3. 遗留问题（本包未修，按作用域留给对应 WP）

1. ~~**导入仍然忽略 `accounts` / `subjects` 段**~~ **已修（审查 B P1-B）**：现在先补齐依赖实体再校验/写入，跨设备恢复可用；详见 §2 第 11 条与 §2.1。
   仍有一个边界：账户按 `subject_code` 复用、科目按 `code` 复用，因此**同一账户在源库 A 与目标库 B 的 `subject_code` 不同**时会被当成两个账户各自建出来（数据不会串，但会出现两个账户）。多数情况发生在用户手动改过账户科目编码。
2. **`split_transactions` / `transaction_tags` / `amortization_schedules` / `depreciation_configs` 仍未导入**：导出里有这些段，导入不处理。后果是分拆交易恢复后只剩合计分录、无分项明细（`split_transactions` 为空），与 UI-07 同族的「明细与分录不一致」隐患。建议在格式 v3 里补。
3. **`uni-shim.ts` 的 `chooseFile` 取消后残留 `<input type=file>`**：我按要求没改 shim，只在调用侧加了超时/`fail` 兜底。真正修好需要 shim 挂 `on cancel`（`input.addEventListener('cancel')`）或 `window` 焦点回落检测 → 属 WP-F1/WP-G 范围。
4. **`add.vue` 编辑模式回填不全**：`onLoad` 只回填 `txDate/amount/subjectId/l3/accountId/note`，`grossAmount/taxAmount/splits/tagIds` 等类型专属字段没回填，编辑已有工资/分拆交易时这些字段是空的（会被新校验按「未填」处理，金额字段取 `form.amount` 旧值）。原有缺陷，未在本包扩大改动面。
5. **builder 层护栏仍归 WP-C**：`JE-09`（`subjectId<=0` 直接抛错）、`JE-10`（分拆合计校验）应由 `JournalEntryBuilder`/`SplitTransactionService` 兜底；我的校验只是**页面入口**的前置守卫，其它代码路径（recurring/pending/导入）仍需 builder 自己挡。
6. **导入不再有逐笔进度条**：因为改成单事务写入，`progress` 只在开始/结束时更新（视觉变化，非功能缺陷）。

## 4. 追加：UI-10 的 `search.vue` 部分（Lead 追加要求）

- `src/pages/transactions/search.vue` 原来只走 `onShow`，完全忽略路由上的 `?type=income` 之类的参数。
- 现在：`onLoad(async (opt) => ...)` → `parseTxTypeParam(opt?.type)`（白名单 14 个 txType，大小写/空白容错，非法值返回 `null` 直接忽略）→ 存进 `activeTxType` → 首次进入自动按该类型搜索；顶部显示「类型：收入 ✕」可一键清除。
- 查询组装统一走 `buildSearchQuery(filters, activeTxType)`，空值不下发（不会出现 `tx_type = ''`）。
- 测试 `src/__tests__/WF2-search.test.ts`（13 条）：纯函数解析、`buildSearchQuery` 组装、真实内存库验证 `type=income` 只剩收入、以及**直接断言 SFC 源码**里 `onLoad` 解析了 `opt?.type` 且搜索结果用了 `activeTxType`（防止回退）。
- 说明：`balance-sheet.vue` / `subject-balance.vue` 的 `?period=` 属 WP-F3，未碰。

## 5. 追加：PIN 迁移跟进（security.vue / export.vue / settings/index.vue）

WP-F1 把应用锁从明文 `app_pin` 迁到 `app_pin_hash` + `app_pin_salt` 后，三个页面必须同步，
否则「哈希写不进去 / 关不掉锁 / 导出没有密码」。三处已全部改完：

| 文件 | 改动 | 结果 |
|---|---|---|
| `src/pages/settings/security.vue` | `onShow` 用 `isPinEnabled(db)`；`savePin()` 用 `await setPin(db, pin.value)`；`toggle(false)` 用 `await clearPin(db)` | 哈希写进去了；关锁会把 hash+salt+明文三个 key 一起删（旧实现只删明文 → 哈希残留 → **关掉锁后 App 仍锁着**） |
| `src/pages/settings/export.vue` | `checkPin()` 改为 `if (!await isPinEnabled(db)) return true`，校验走 `await verifyPinFromDb(db, res.content)` | 迁移后 `app_pin` 行为空，旧实现 `!row?.value` 恒真 → 导出没有密码校验（安全退化）；现在不会 |
| `src/pages/settings/index.vue` | 第三次确认加 `editable: true` + `placeholderText`，并用 `isResetConfirmed(res3.content)`（新文件 `reset-confirm.ts`）校验输入 | 以前点一下「确认清空」就清库；现在必须输入「确认清空」 |

测试：`src/__tests__/WF2-pin-migration.test.ts`（14 条）— 存储层真实行为（含「只删明文 → 哈希残留」的坑复现）+ 三个 SFC 的源码断言（不得再出现 `'app_pin', ?` / `row.value` / 无 `editable` 的清库确认）。

## 6. 追加：Android 导出落盘（BF-03 src 侧）+ 接住 WP-C 抛错

### 6.1 `export.vue` 不再假装写 `/Download`（BF-03）

- 原实现：`requestPermissions()` → 写 `Directory.ExternalStorage` → 失败降级 `Directory.Data`，成功时 toast「已保存到 /Download/FinBook/xxx.csv」。
- 事实：`@capacitor/filesystem` 在 Android 11+ 无法写 `ExternalStorage`，且 `MANAGE_EXTERNAL_STORAGE` 从未进 `AndroidManifest.xml`（WP-G 实证）→ toast 是**假**的，文件落在私有目录，用户在文件管理器里找不到。
- 现在：删掉 ExternalStorage 分支，按 `androidStoragePlan()` 依次写 `Documents` → `Data`（app 私有目录），成功后 `Filesystem.getUri()` 拿 uri，再用系统分享面板让用户自己另存。
- 分享实现为**动态 import + 优雅降级**（`const pkg = '@capacitor/share'; await import(/* @vite-ignore */ pkg)`）：没装插件时只提示真实保存位置，不报错、不影响打包（`npx vite build` 已实测通过）。

> ⚠️ **需要 Lead 决策**：要让用户真正「另存到下载目录」，需要安装 `@capacitor/share`（`npm i @capacitor/share`，不需要 `cap sync` 之外的原生配置；Android 端无额外权限）。当前**未安装**，代码已降级，不会崩。

### 6.2 `add.vue` 接住 WP-C 的业务抛错

`save()` 的 `error` 分支改为 `String(res.message ?? '').trim()` 原样弹 toast（不再套「保存失败: 」通用文案），覆盖：

- `科目不能为空`
- `分拆合计 X 与交易金额 Y 不一致`
- `估值未发生变化（…），无需调整`
- `已归档的交易无法修改`
- `卖出数量超过持仓`

测试：`WF2-add-form.test.ts` 里逐条断言 `status === 'error'` 且 `message` 与抛出的字符串**完全一致**，另加源码断言（不得再出现 `'保存失败: ' + (res.message`）。

### 6.3 仓库根 `build-app.cjs`（未动，仅记录）

`build-app.cjs` 会 `fs.writeFileSync('d:/accounting app/dist/index.html', ...)` 用设计预览页覆盖真产物，谁后跑谁赢。按要求**没有修改它**；本包最后一次验证动作是 `npx vite build`，所以当前 `dist/` 是真产物。若之后有人跑过 `build-app.cjs`，需重跑 `npx vite build` 恢复。

---

## 7. 追加：REVIEW-E 安全加固（task-10 / E-1）

对应 `docs/REVIEW-E.md` 的 5 项（+2 项连带硬化）。改前状态即 REVIEW-E 的实测输出；改后由
`src/__tests__/WF2-import-security.test.ts`（26 条）锁死。

| # | 问题（REVIEW-E） | 改法 | 改后行为 |
|---|---|---|---|
| 1 | `amount=1e308` / `9e25` 落库成 `Infinity`；`NaN >= 0.005` 恒 false 绕过借贷平衡 | 新增 `checkAmount()`：有限、`>0`、`<= MAX_AMOUNT(1e12)`、`Math.round(n*100)` 必须是安全整数；`round2` 对非有限/溢出返回 `NaN`；平衡检查先判 `Number.isFinite(debit/credit)` 再判差值 | 上述输入整批拒绝、`0` 条写入；`1e12` 可正常导入 |
| 2 | 两条交易共用同一 `id` → 分录按 `transactionId` 归组两次，100 → 700 | 预校验引入 `seenTxIds` / `seenEntryIds`，重复直接报「交易 id=N 重复」 | 整批拒绝，`transactions`/`journal_entries` 均 0 行 |
| 3 | `amount=1` 配 1000 的分录能进库（列表 1 / 报表 1000） | 按类型强校验：`AMOUNT_EQUALS_DEBIT_TYPES`(11 类) 要求 `amount == Σdebit`；`investment_sell`/`asset_dispose` 只要求 `amount <= Σdebit`；`valuation_adjust` 的 amount 是目标市值，不参与 | 不一致整批拒绝；两类语义例外仍能导入自己的备份 |
| 4 | CSV 公式注入（`=cmd|' /C calc'!A0`、`@SUM(1+1)`） | `excel-export.service.ts` 的 `escapeCsv()`：以 `= + - @ \t \r` 开头的文本单元格前置 `'`；金额列保持纯数值；日期列也走同一函数 | 注入单元格变成 `'=cmd|...`；`=1,2` → `"'=1,2"`；中文备注不受影响 |
| 5 | 导出文件名未净化（`../`、引号、换行） | `sanitizeFilenameSegment()` + `sanitizeExtension()`：替换 `\ / : * ? " < > |` 与控制字符、折叠 `..`、去首尾点/空格/下划线、截断 80；`export.vue` 的日期先过 `YYYY-MM-DD` 白名单 | `../../../Users/Public/evil` → `transactions_Users_Public_evil_<timestamp>.csv`，无分隔符/`..`/换行 |
| + | 恶意备份注入 `is_system=1` 科目，穿越「恢复出厂设置」 | `ensureBackupSubjects` 落库时强制 `is_system = 0`（系统科目只由 seed 产生） | 导入的科目 `is_system=0`，重置会清掉 |
| + | 备份可塞 5000 个伪造科目/账户 | `MAX_IMPORT_SUBJECTS = 500`、`MAX_IMPORT_ACCOUNTS = 100`，超限整批拒绝 | 超限报「超过上限 N，拒绝导入」，`0` 条写入 |

### 未纳入本次的 REVIEW-E 条目（不属本任务写作用域）

- P0：应用锁不挡视图（`App.vue`）、落盘失败静默（`database/*`、全局 UI）—— 未改。
- P1：PIN 单轮 SHA-256 可穷举、`readPinState` fail-open（`stores/security.ts`）—— 未改。
- P1：Electron 裸 SQL 桥 / DevTools / CSP（`build/`、`electron/`）—— 属 task-11。
- ~~P2：`xmlEscape` 不清控制字符导致 XLSX 打不开~~ **已修（task-16 / E-3）**：见 §8。

---

## 8. 追加：XLSX 非法控制字符清理（task-16 / E-3）

REVIEW-E P2：备注里含 `\x01\x08` 时，`xmlEscape` 只转 `& < > "`，控制字符原样写进 XML →
`xml.etree` 报 `not well-formed (invalid token)`，整份报表打不开。

**改法**（`src/services/excel-export.service.ts`）：

- 新增并导出 `stripInvalidXmlChars()`：按**码点**遍历（`for...of`），只保留 XML 1.0 合法字符
  （`\t \n \r`、`0x20-0xD7FF`、`0xE000-0xFFFD`、`0x10000-0x10FFFF`）；
  剔除 `0x00-0x08`、`0x0B`、`0x0C`、`0x0E-0x1F`、`0x7F`、`FFFE/FFFF` 与孤立代理项；emoji 代理对原样保留。
- `xmlEscape()` 改为「先清洗 → 再转义」，XLSX 的所有单元格/表名都走它。
- 新增并导出 `stripInvalidCsvChars()`：CSV 侧同样剔除这些码点，但**保留 `\t \n \r`**（由 `escapeCsv` 的加引号逻辑保护），公式中和逻辑不变。

**测试**（`src/__tests__/WF2-export-xml.test.ts`，11 条）：

- 纯函数：控制字符剔除、`\t \n \r` 保留、中文/emoji 保留、孤立代理项丢弃、`FFFE/FFFF` 剔除；
- 端到端 XLSX：先断言**脏字符确实进了库**（`expect(stored.note).toContain('\x01')`），再断言产物里
  无任何 XML 非法码点、无 `0x00-0x08` 原始字节、`& < >` 正确转义、`<Cell>`/`<Row>` 成对、根元素闭合；
- 多行脏备注（5 条不同控制字符）也 well-formed；合法换行/制表/emoji 不被误删；
- CSV：控制字符被剔除后列数仍为 7、行数不变；含 `\n` 的值仍被引号包裹（不拆行）；公式中和前缀 `'` 仍在。

> 说明：`sql.js` 的字符串绑定在 **NUL 处截断**（`0x00` 存不进 DB），所以端到端用例从 `0x01` 起；
> `0x00` 由纯函数用例覆盖。这一点也解释了为什么历史脏数据里几乎见不到 `\x00`。
