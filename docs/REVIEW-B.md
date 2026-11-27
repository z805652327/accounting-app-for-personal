# 独立审查 B（运行时与平台） — FinBook

审查员：WP-F1 之外的第三方角色（对抗立场：「假定它们都是错的」）
审查快照：**2026-11-28 00:38（工作树实时状态）**
方法：只读源码 + 一次性只读探针（`src/__tests__/ZZ-reviewB-*.test.ts`，审查结束已删除）。
所有「实测输出」都是我真跑出来的原始 stdout，不是推断。

> ⚠️ 审查期间有并行改动：`src/database/migrations.ts` 于 **00:33:12** 被改、`src/pages/settings/import-pipeline.ts` 于 **00:35:40** 被改。
> 凡是「我复现过 → 现在不复现」的条目，我都保留原始复现证据并标注时间，同时给出当前修订的复测结论（见 §3）。结论一律以**当前工作树**为准。

---

## 1. 必须修（P0 / P1）

### [P1] 「恢复出厂设置」在任何有会计分录的库上必然失败，一条数据都清不掉
- 位置: `src/pages/settings/index.vue:129-143`（删除顺序），`runReset()` 列表第一位是 `transactions`
- 复现: 造一个正常账本（账户 + 交易 + 2 条分录 + 1 条摊销计划 + 1 条折旧配置 + 1 条投资批次），按页面里的原列表与顺序逐条 `DELETE FROM`，外键保持 ON（H5/App/Capacitor 都是 ON）
  ```
  npx vitest run src/__tests__/ZZ-reviewB-reset.test.ts
  ```
- 实测输出:
  ```
  [probe] 重置失败 = FOREIGN KEY constraint failed
  [probe] 已执行的表 =
  [probe] 重置后各表行数 = {"transactions":1,"journal_entries":1,"accounts":1,"amortization_schedules":1,"depreciation_configs":1,"investment_lots":1}
  [probe] 简单场景失败 = 无 ；accounts 剩余 = 0
  ```
- 判断: **产品 bug（P1）**。第一条 `DELETE FROM transactions` 就被 `journal_entries.transaction_id` / `amortization_schedules.transaction_id` / `edit_history.transaction_id` / `split_transactions.transaction_id` 的外键拦下（SQLite 默认 RESTRICT），异常被页面 `catch` 成 toast「操作失败: FOREIGN KEY constraint failed」。也就是说：**只要用户记过账（有分录），这个功能 100% 不可用**；只有「有账户但零分录」的库能过（第二组实测）。
  - 好消息：因为第一条就失败，反而没造成半清空的数据破坏。
  - 注意 Electron 端会「假成功」：主进程第一次 `saveDatabase()` 之后外键已失效（见下一条），所以在桌面上它能删，但删的是一堆悬空行。
- 建议修法: 按依赖倒序删除（子表在前）：`journal_entries / edit_history / transaction_tags / split_transactions / pending_items / amortization_schedules / depreciation_configs / investment_lots / investment_valuations` → `transactions` → `accounts` → 其余；整段包进 `db.transaction()`，失败整体回滚并提示。

### [P1] Electron 主进程每次落盘都会把 `PRAGMA foreign_keys` 冲成 OFF，且从不重设 → 桌面端第一次写库之后外键永久失效
- 位置: `build/electron-main.cjs:24-30`（`saveDatabase()`）、`:34-40`（每条非事务语句后调用）、`:20-21`（只在 `initDatabase()` 设一次）
- 复现: 直接用仓库里的 sql.js 复刻 `saveDatabase()` 的行为（`PRAGMA foreign_keys=ON` → 建表 → `db.export()` → 再读 PRAGMA → 试写悬空外键）
  ```
  node tmp-electron-probe.cjs   # 内容：initSqlJs → PRAGMA ON → export() → 读 PRAGMA → INSERT 悬空 FK
  ```
- 实测输出:
  ```
  [probe] init 后 foreign_keys = 1
  [probe] export() 之后 foreign_keys = 0 （文件大小 12288 字节）
  [probe] 悬空外键写入结果 = 成功（外键已失效）
  ```
- 判断: **产品 bug（P1）**。sql.js 的 `export()` 内部是 close+reopen 连接，所有 per-connection PRAGMA 归零；Lead 在 `sqlite-h5.ts` 里为此专门加了 `applyPragmas()`（`REQUIRED_PRAGMAS` + `flush()` 后重设），但 **Electron 主进程没有对应处理**。渲染端 `ElectronDatabase.init()` 只在启动时设一次，之后主进程每存一次盘就把它关掉一次。
  - 直接后果：桌面端可以写入孤儿分录、`permanentDelete` 的级联缺口不会被发现、`amortization_schedules` 的 FK 校验形同虚设；同时「恢复出厂设置」在桌面上会"成功"但留下悬空行。
  - 附带文档失真：`src/database/sqlite-electron.ts:20-21` 的注释写「主进程已 `PRAGMA foreign_keys=ON`、在 BEGIN..COMMIT 之外的每条语句后 saveDatabase」，与实现不符（主进程只在 init 设一次），会误导后续维护者。
- 建议修法: `saveDatabase()` 里 `db.export()` 之后立刻 `db.run('PRAGMA foreign_keys=ON')`（与 `sqlite-h5.ts` 的 `applyPragmas()` 对齐），并同步修正 `sqlite-electron.ts` 的注释。

### [P1] 备份导入无法跨设备恢复：备份里带着 `accounts`，导入端却只写交易，预校验拿目标库现有账户做外键检查 → 新设备整批被拒
- 位置: `src/pages/settings/import-pipeline.ts`（`preflightImport` 的账户外键校验 + `importBackup` 只 INSERT `transactions`/`journal_entries`）、`src/pages/settings/export.vue:195-217`（导出的 `accounts` 从未被导入端消费）
- 复现: 设备 A 建账户+交易 → 用 `export.vue` 的同一组查询造出备份 JSON → 在一台**只有预置科目、没有任何账户**的新库上导入
  ```
  npx vitest run src/__tests__/ZZ-reviewB-repo-import.test.ts   # 用例「跨设备（全新库…）」
  ```
- 实测输出:
  ```
  [probe] 新设备导入 ok = false issues = 3
  [probe] 前 3 条原因 = [
    '第 1 条交易：账户 id=1 在库中不存在',
    '第 1 条交易：第 1 条交易 分录取第 1 行：账户 id=1 在库中不存在',
    '第 1 条交易：第 1 条交易 分录取第 2 行：账户 id=1 在库中不存在'
  ]
  ```
- 判断: **产品 bug（P1）**。文件里明明有 `accounts` 数组（含 id/name/subject_code/account_type/subject_id），导入端完全不读，却要求这些 id 在目标库已存在。换机、重装、清数据后「从备份恢复」这条唯一的价值路径直接死掉，用户只能看到「导入被拒绝」。同库往返和「删了再导回来」是好的（见 §3）。
- 建议修法: 导入时先按 `subject_code`（而不是 id）复原 `accounts`（缺的补、已存在的按 code 匹配拿新 id），或退一步：把 `accountId/l3SubjectId` 映射成「账户行缺失则写 NULL + 记 warning」，并把 `accounts` 一起纳入导入流水线。

### [P1] Capacitor 端：文件副本损坏时静默以空库启动，随后任意写操作会把空库覆盖到损坏文件上（与 H5 的硬失败策略相反）
- 位置: `src/database/sqlite-capacitor.ts:36-47`（`init()` 里 `readFile` + `decodeSnapshot` 被一个 `catch {}` 整体吞掉）
- 复现: mock `@capacitor/filesystem`，让 `readFile` 返回一段非快照文本（模拟写坏/被截断的 `accounting.db`），清掉 localStorage 备副本，再 `new CapacitorDatabase().init()`
  ```
  npx vitest run src/__tests__/ZZ-reviewB-capacitor.test.ts
  ```
- 实测输出:
  ```
  [probe] 损坏文件 → init 结果 = 以空库启动（未报错）
  [probe] 启动后表数量 = 0
  ```
- 判断: **产品 bug（P1）**。H5 端对同一场景是**刻意抛错**的（`sqlite-h5.ts:65-71`：「账本数据损坏，已停止启动以免覆盖原数据」），Capacitor 端却把「文件不存在」和「文件损坏」混为一个 `catch`：用户看到的是「账本空了」，并且只要再记一笔账（或切一次后台触发 `flushSync`/`flush`），`writeFile` 就会用空库覆盖那份**可能还能人工抢救**的损坏文件 → 真正的数据丢失。
- 建议修法: 只对 `ENOENT/不存在` 吞异常；`decodeSnapshot` 失败时先把原文件改名/另存为 `accounting.db.corrupt-<ts>`，再决定是否空库启动，并明确提示用户。

## 2. 建议修（P2）

### [P2] H5 `flush()` 的「事务中直接 return」在 try/finally 之外，会把 `saveScheduled` 永久卡在 true → 整段会话不再自动落盘
- 位置: `src/database/sqlite-h5.ts:102-126`（`flush()` 第 104 行 `if (this.txDepth > 0) return`；复位语句 `this.saveScheduled = false` 在 `finally` 里）
- 复现: 同 tick 内「不 await 的 `execute()`（排一次 flush 微任务）+ 立刻 `transaction()`（同步 BEGIN，txDepth=1）」，随后再写一条并等 30ms，读 localStorage 快照
  ```
  npx vitest run src/__tests__/ZZ-reviewB-db.test.ts   # 用例「fire-and-forget execute 紧跟事务」
  ```
- 实测输出:
  ```
  [probe] 并发后 txDepth = 0 saveScheduled = true
  [probe] 快照里 race 的值 = MISSING （期望 3，若为 2/1/MISSING 说明落盘停摆）
  [probe] close 前 saveScheduled = true
  ```
- 判断: **潜在产品 bug（P2）**。触发条件是「一次未 await 的写入」紧跟同 tick 的事务；正常 `close()`/`beforeunload` 走的是直接 `flush()`，所以数据在正常退出时仍会保存，但在**被强杀/崩溃**时这一段之后的写入全丢，且 `saveFailed` 仍是 `false`（完全无声）。我已 grep 全仓：当前没有找到这种调用形态的调用点，所以按 P2 记，属于「一碰就中」的地雷。
- 建议修法: 把 `if (this.txDepth > 0) return` 挪进 `try`，或在 return 前显式 `this.saveScheduled = false`；事务 `finally` 里已有统一补写，不会丢。

### [P2] 「恢复出厂设置」漏掉迁移新增的 `<table>_orphans` 归档表，与「清空全部数据」不一致
- 位置: `src/pages/settings/index.vue:129-136`（16 张表的硬编码列表）；归档表由 `src/database/migrations.ts:134-153` 的 `archiveOrphans()` 创建
- 复现: 建一张 `amortization_schedules_orphans` 并写 1 行，走 `runReset()` 的同一个列表
- 实测输出:
  ```
  [probe] 重置后 amortization_schedules_orphans 行数 = 1 ；失败 = 无
  ```
- 判断: 产品 bug（P2，跨包交互新引入）。用户点了「恢复出厂设置」，原始账务数据仍以明文留在库里；同时这段 16 条 DELETE 没有包事务（中途失败会半清空）。
- 建议修法: 重置时枚举 `sqlite_master` 里所有业务表（排除 `app_settings`/`sqlite_*`）按依赖倒序删除，而不是维护硬编码清单；整段包 `db.transaction`。

### [P2] 导入去重是「多重集」语义了，但 UI 文案仍承诺「列出供您选择保留或跳过」，没有选择入口
- 位置: `src/pages/settings/import.vue:5-7`（文案）vs `import-pipeline.ts:364-378`（自动按差额跳过）
- 实测输出（当前修订，见 §3 的复测）:
  ```
  [probe] 库里已有 1 条 + 备份 2 条 → 最终 2 条；报告 added = 1 skipped = 1
  ```
- 判断: 文案与实现不符（P2）。跳过是自动的，用户在导入前没有任何机会保留重复交易。
- 建议修法: 文案改成「重复交易将自动跳过（保留库里已有条数）」；或给报告加一个「仍要导入这些重复项」的按钮走 `allowMissingEntries` 式的旁路。

### [P2] `lastPersistAt` 是死代码（只写不读）
- 位置: `src/database/sqlite-capacitor.ts:28`（`private lastPersistAt = 0`）、`:138`（`this.lastPersistAt = Date.now()`）
- 复现: `Select-String -Pattern 'lastPersistAt'` 全仓只有这两处
- 判断: 死代码（P2）。原本大概想用来做「脏页多久没落盘」的告警，现在没有任何读者。
- 建议修法: 要么删掉，要么接进 `saveFailed` 的提示逻辑（例如挂到 `finbook:save-failed` 事件详情里）。

### [P2] Electron 桌面端没有任何打包配置：`files` 字段不存在、没有 electron-builder/packager 依赖、CI 只有 APK
- 位置: `package.json:1-45`（只有 `main: build/electron-main.cjs`，无 `build`/`files`/`devDependencies.electron-builder`）；`node_modules` 里 `electron-builder`/`@electron/packager` 均不存在；`.github/workflows/` 只有 `build-apk.yml`
- 复现:
  ```
  Test-Path 'node_modules\electron-builder','node_modules\@electron\packager'  → False / False
  Get-ChildItem .github\workflows -File                                          → build-apk.yml
  ```
- 判断: 无法验证「打包后 `dist/index.html` 是否存在」（P2，交付流程缺口）。`build/electron-main.cjs:162` 的 `INDEX_HTML = <repo>/dist/index.html` 在仓库根直接 `electron .` 时是对的（我刚跑过 `npx vite build`，`dist/index.html` 3240 字节存在，资源是 `./assets/...`），但一旦有人用某个打包器，`files` 缺省行为决定 `dist/` 是否进包 —— 目前没有任何地方声明这件事。
- 建议修法: 补 electron-builder 配置（`files: ["dist/**", "build/electron-main.cjs", "electron/preload.js", "node_modules/sql.js/dist/**"]` + `asar` 策略），并加一条 desktop 构建 CI；否则在 README 里明确「桌面端只能从源码 `electron .` 运行」。

## 3. 我复现过、但在审查期间被并行改掉的条目（按 Lead 要求保留证据）

### [P1] 备份导入把合法的重复交易吞掉（集合指纹去重）—— **产品 bug，已在 00:35:40 的改动中修好**
- 位置: 旧版 `src/pages/settings/import-pipeline.ts` 的 `existingFingerprints: Set<string>` + `seenInFile: Set<string>`
- 复现（**00:33 的修订**，当时 `fingerprint` 用 `Set` 语义，文件里两笔同额同备注消费）:
  ```
  [probe] 源库 2 笔 → 目标库写入 1 条；报告 added = 1 skipped = 1
  ```
  第二形态（库里已有 1 条 + 备份 2 条）在旧代码里会 `existing.has(fp)` 直接跳过两条。
- 判断: **这是产品 bug，不是探针期望问题**。真实场景（一天买两瓶一样的水、两顿一样的午饭）会被静默吞账：导出再导入少一笔。原实现的「去掉串账问题」是对的，但把**多重集**当**集合**处理了。
- 现状（**00:35:40 之后**，改成 `existingCounts: Map<fp, count>` + `matchedExisting`）实测三种形态全部符合多重集语义:
  ```
  [probe] 同库往返 ok = true added = 0 skipped = 1 issues = 0
  [probe] 源库 2 笔 → 空目标库写入 2 条；报告 added = 2 skipped = 0
  [probe] 库里已有 1 条 + 备份 2 条 → 最终 2 条（多重集语义应为 2）；报告 added = 1 skipped = 1
  ```
  → 判定**已确认修复**，不再列入「必须修」。

### [P0] v1 老库在 H5 端升级直接失败（`FOREIGN KEY constraint failed`）—— 已在 00:33:12 的改动中修好，孤儿行进归档表
- 位置: 旧版 `src/database/migrations.ts` 的 `setForeignKeys(db, false)` + `rebuildTable`
- 复现（**00:32 的修订**，真实 `H5Database` + 真实 v1 快照，含 `amortization_schedules.transaction_id = 0` 与 `l3_subject_id` 指向科目 id）:
  ```
  [probe] v1 迁移结果：版本(前) = 1 错误 = FOREIGN KEY constraint failed
  [probe] 失败后 foreign_keys = 1 版本 = 1
  [probe] 失败后交易数 = 1
  ```
- 根因（这条诊断依旧成立，且是理解当前设计的关键）: `setForeignKeys(false)` 在 H5 上**根本不生效**。实测:
  ```
  [probe] setForeignKeys(false) 之后的返回值 = 1
  [probe] 一个宏任务之后的 foreign_keys = 1
  ```
  原因是 H5 的 `execute()` 会排队一次防抖 flush，而 `flush()` 里 `db.export()`（sql.js close+reopen）会把 PRAGMA 归零，紧接着 `applyPragmas()` 又设回 ON —— 也就是说 OFF 撑不过一个 `await`。迁移于是带着外键去重建表，v1 脏行被拦 → 整个迁移事务回滚 → `factory.openDatabase()` 关库抛错 → **App 打不开**。
- 现状（**00:33:12 之后**）: 改成「不依赖 PRAGMA + 复制阶段做归一化」，实测三种 v1 摊销行形态全部升级成功:
  ```
  [probe] variant tid=0 l3=46 → 版本 1→2；错误=none；摊销行=[]；交易数=1；fk=1
  [probe] variant tid=1 l3=46 → 版本 1→2；错误=none；摊销行=[{"id":1,"transactionId":1,"l3SubjectId":null}]；交易数=1；fk=1
  [probe] variant tid=1 l3=1  → 版本 1→2；错误=none；摊销行=[{"id":1,"transactionId":1,"l3SubjectId":1}]；交易数=1；fk=1
  [FinBook] 迁移：1 条 amortization_schedules 记录的 transaction_id 指向不存在的交易，已归档到 amortization_schedules_orphans（未删除）
  ```
  → **已确认修复**。
- 📌 给 Lead 的说明（你点名要补的那条）: 探针里 `摊销计划行 = []` **是正常的**——`transaction_id = 0` 的孤儿行不再进 `amortization_schedules`，而是被搬到 `amortization_schedules_orphans`（`CREATE TABLE AS SELECT`，无约束），原始数据仍可查。所以「v1 有摊销计划、升级后 UI 里看不到」是设计取舍，不是丢数据；但要注意用户侧观感：预付款摊销计划会"消失"，且残留 `pending_items`（`reference_id` 指向已归档的 schedule id，没有外键）。这一点我在 §2 的「重置漏掉归档表」里连带记了一笔。

## 4. 已确认修复 / 通过的项（逐条对应 Lead 的验证清单）

| 验证项 | 结论 | 实测输出 |
|---|---|---|
| 事务进行中不 flush | ✅ 通过 | `[probe] 事务内快照 = NULL(未落盘)` → `[probe] COMMIT 后快照 = EXISTS` |
| `export()` 之后 `PRAGMA foreign_keys` 仍为 1（H5） | ✅ 通过 | `[probe] flush 之后 foreign_keys = 1` |
| base64 快照往返 + 旧 JSON 数字数组仍可读 | ✅ 通过 | 往返 `[0,1,2,250,255,128]` 完全一致；`[probe] base64 长度比 JSON 数组 = 12 vs 19` |
| localStorage 配额溢出后 `saveScheduled` 复位、能再次落盘 | ✅ 通过 | `[probe] 首次落盘失败 saveFailed = true` → `[probe] 第二次落盘 saveFailed = false 快照存在 = true`（`finbook:save-failed` 事件也发了） |
| v1 老库能升到 v2、数据不丢、重复执行幂等 | ✅ 通过（修复后） | 见 §3；`WA-migration.test.ts` 全绿；我另外用**真实 `H5Database`** 复测过（之前的测试用的是内存替身，覆盖不到 PRAGMA/flush 交互） |
| `getDatabase()` 并发只初始化一次；reject 后不永久失败 | ✅ 通过 | `[probe] 并发 3 次 → init 次数 = 1 ；结果 = [ 'rejected', 'rejected', 'rejected' ]` → `[probe] 失败后重试 → init 次数 = 2 ；拿到实例 = true` |
| 软删除后 `getBalance` 立即排除 | ✅ 通过 | `[probe] 余额 before / 软删后 / getBalance 与 getAllWithBalances / 恢复后 = -88.88 0 0 -88.88`（`getBalance` 与 `getAllWithBalances` 两条口径一致） |
| `permanentDelete` 对活跃交易抛错 | ✅ 通过 | `[probe] 活跃交易 permanentDelete → 活跃交易不能永久删除，请先软删除` |
| 级联到 `split_transactions`/`amortization_schedules`/`pending_items` 等 | ✅ 通过 | `[probe] 级联删除后残留 = {"tx":0,"je":0,"split":0,"eh":0,"sch":0,"pending":0}` |
| `findDetails` 只传 offset 不传 limit 不报 SQL 错 | ✅ 通过 | `[probe] findDetails 总数 = 3 ；offset=1 → ["b","a"]` |
| Capacitor `flush` 与 `flushSync` 互相覆盖 | ✅ 基本无害（观察项） | `[probe] flushSync 之后 localStorage 里 k = T1` → `[probe] 异步 flush 完成之后 localStorage 里 k = T1`；文件副本 3 次写入，最后一次 `k = T1`。链式 flush 会把短暂回写的旧快照再纠正回来；只有在「旧快照写完、纠正写提交」之间进程被杀才会丢几毫秒的写入 |
| `package.json` 相对路径 / `dist/index.html` | ✅ 通过 | `src="./assets/index-ClVoq27V.js"`、`href="./assets/index-D220sqLN.css"`；`base: './'` 在位 |
| `capacitor.config.json` | ✅ 通过 | `server.androidScheme: "https"`；无效的 `android.permissions` 段已删 |
| `.github/workflows/build-apk.yml` YAML 可解析 + tag Release + keystore 注入 | ✅ 通过 | `python -c yaml.safe_load` → `YAML OK, jobs: ['build']`、`steps: 15`、`triggers: ['push','workflow_dispatch']`；`on.push.tags: ['v*']`、`Configure release signing` 段与 `softprops/action-gh-release` 均在 |
| `export.vue` 去掉 ExternalStorage 后 `getUri` 在 web 环境 | ✅ 通过 | `Filesystem.getUri` 被 `try { } catch { }` 包住（`export.vue:149-151`），拿不到 uri 只影响分享入口；`androidStoragePlan()` 只写 `Documents`/`Data`，不再假装写 `/Download` |
| 全量测试 | ✅ 通过 | `npx vitest run`：**655 passed / 1 failed**（那 1 条是我探针自己的 fixture 写错，见 §5-2，已修正后绿） |

## 5. 三件需要额外说明的事

### 5.1 `tsc --noEmit` 的 3 条错误：**测试没窄化，不是类型没导出**
- 位置: `src/__tests__/WF1-pin-security.test.ts:195,199,249`
  ```
  src/__tests__/WF1-pin-security.test.ts(195,19): error TS2339: Property 'legacy' does not exist on type 'PinState'.
  src/__tests__/WF1-pin-security.test.ts(199,37): error TS2339: Property 'legacy' does not exist on type 'PinState'.
  src/__tests__/WF1-pin-security.test.ts(249,37): error TS2339: Property 'legacy' does not exist on type 'PinState'.
  ```
- 根因: `PinState` 是**判别联合** `{enabled:false} | {enabled:true;legacy:false;record} | {enabled:true;legacy:true;plain}`，`{enabled:false}` 这一支根本没有 `legacy` 字段，所以「不窄化就访问 `.legacy`」必然报错。`stores/security.ts` 的类型导出是完整的（`PinState`、三个字段都在），**不需要改产品类型**。
- 修法（一行）: 在断言前收窄，例如
  ```ts
  const before = await readPinState(db)
  expect(before.enabled).toBe(true)
  if (!before.enabled) throw new Error('PIN 应处于启用状态')   // ← 加了这句，后面 before.legacy 就合法
  expect(before.legacy).toBe(true)
  ```
  或改成 `expect(before).toMatchObject({ enabled: true, legacy: true })`。
- 我只诊断，没有改（按 Lead 指派给 WP-F1）。

### 5.2 我这条红是探针自己的 fixture 错（已修正）
`ZZ-reviewB-repo-import.test.ts` 的 `seedTx()` 早期版本把**两条分录都挂了同一个 `account_id`**，导致资产账户 `dr - cr = 88.88 - 88.88 = 0`。真实支出应该是「现金腿 credit 带 `account_id`、费用腿 debit 的 `account_id` 为 NULL」。改成后者后实测:
```
[probe] 余额 before / 软删后 / getBalance 与 getAllWithBalances / 恢复后 = -88.88 0 0 -88.88
```
`-88.88 / 0 / 0 / -88.88` 全部符合预期，探针全绿。**产品代码没问题，是我的期望值为 0 的场景选错了 fixture。**

### 5.3 关于「审查期间被改」的方法学提醒
本次审查里 `migrations.ts`（00:33:12）和 `import-pipeline.ts`（00:35:40）都在我跑探针的过程中被改过，导致同一探针前后两次输出不同（我保留了两次原始输出）。建议后续任何「验收/审查」都先冻结工作树（或记录 `git status` 快照 + 文件 mtime），否则「修了/没修」的结论会互相打架。

## 6. 结论

**当前状态：不建议直接上线，但有 4 条必须修；修完这 4 条即可上线。**

必须修（阻塞上线）:
1. **P1** 「恢复出厂设置」在有分录的库上必定失败（`src/pages/settings/index.vue` 删除顺序 + 无事务）。
2. **P1** Electron 主进程 `saveDatabase()` 后未重设 `PRAGMA foreign_keys` → 桌面端外键永久失效（`build/electron-main.cjs`）。
3. **P1** 备份导入无法跨设备恢复（`import-pipeline.ts` 不导 `accounts`，却用目标库账户做外键校验）。
4. **P1** Capacitor 端损坏文件被静默当空库、随后被覆盖（`sqlite-capacitor.ts`）。

不阻塞上线但建议排期: P2 × 6（H5 `saveScheduled` 卡死地雷、重置漏归档表、导入文案、`lastPersistAt` 死代码、Electron 打包配置缺失、以及归档孤儿行带来的 `pending_items` 残留观感）。

已确认修复、无需再动: v1→v2 迁移（H5 真实路径）、多重集去重、事务中不 flush、PRAGMA 重设、base64 快照兼容、配额溢出复位、factory 并发/重试、软删除余额口径、`permanentDelete` 守卫与级联、`findDetails` offset、`dist` 相对路径、Capacitor `https`、APK CI。
