# R2 数据完整性 / 灾难恢复 —— 独立审查报告

> 审查对象（**只读**，一行未改）：`src/database/*`、`sqlite-h5 / capacitor / app / electron`、`build/db-io.cjs`、`build/sql-guard.cjs` + 相关落盘入口
> 基线：`3414120`；`npx vitest run` = 73 文件/1042 通过/1 跳过；`tsc` 0 error
> 探针：`tmp-r2/*.test.ts`（8 个文件，37 条断言，全绿）+ `tmp-r2/vitest.config.ts`；全部可复跑：
> ```
> cd 'D:\accounting app'
> npx vitest run --config tmp-r2/vitest.config.ts
> ```
> ```
>  Test Files  8 passed (8)
>       Tests  37 passed (37)
> ```
> 未跑 `vite build` / electron / git commit；产品代码零改动（`git status --short` 只有 `?? docs/RELEASE-REVIEW/`，`tmp-r2/` 被 `tmp-*/` 规则忽略）。

---

## 1. 一句话结论

**这套持久化在"正常退出"下是可信的（事务边界 = 落盘边界，实测成立），但它在**"读不清就当空库"和"两个副本/两个写者谁赢"**这两类路径上会静默丢账本 —— 发布前必须修掉 2 个 P0（Capacitor 副本优先级、Electron 读失败吞错），否则一次磁盘满/一次文件被占用就能把整本账退回若干天前甚至清空，且用户看不到任何异常。**

---

## 2. 数据丢失 / 损坏风险表

| # | 严重度 | 场景 | 复现（命令 / 输入） | 实测输出 | 后果（丢多少 / 能不能救） | 建议修法 | 工作量 |
|---|---|---|---|---|---|---|---|
| R2-01 | **P0** | **Capacitor：文件写失败（磁盘满/权限）→ 重启时无条件信任旧文件** | `tmp-r2/r2-b-quota.test.ts` → `B1 磁盘满` | `[B1] 磁盘满后：saveFailed = true \| localStorage 长度 = 16388 \| 文件长度 = 16388`<br>`[B1] 重启后 rows = ["旧1","旧2"]`<br>`[B1] 新3 是否丢失 = true （localStorage 里其实有它）` | 磁盘满期间记的账**全丢**，且 localStorage 里就有完整备份却永远不被读。自救要靠用户自己去翻 localStorage（不可能）。 | `init()` 不能只看"文件非空就用文件"，要比较两副本的**新旧**（见 §5-②）。或者：文件写失败时把 localStorage 标记成 `dirty:true`，下次启动优先读 localStorage 并尝试回写文件。 | S |
| R2-02 | **P0** | **Electron：读文件出错被当成"全新库"→ 首次落盘覆盖真账本** | `tmp-r2/r2-c-electron-io.test.ts` → `C1 读失败` | `[C1] 读失败时 loadBytes() = null （调用方会当成全新库）`<br>`[C1] 覆盖后文件长度 = 96 \| 头 16 字节 = "SQLite format 3\u0000"` | 16,384 字节的真实账本被替换成 96 字节空库 —— **全丢**，且无报错（用户只看到账本空了）。Windows 上文件被其他进程占用（`EBUSY`）、杀软扫描、OneDrive 同步锁都能触发。 | `loadBytes()` 必须区分三种情形：不存在 → null；**0 字节 → null（可接受）**；**读失败 → 抛错并拒绝启动**（fail-closed）。`catch {}` 里至少 `if (e.code !== 'ENOENT') throw`。 | S |
| R2-03 | P1 | **Capacitor：卸载兜底 `flushSync()` 只写 localStorage，而 init 优先文件 → 兜底等于无效** | 同上 → `B2 pagehide 同步兜底` | `[B2] pagehide 后 localStorage 有 = 16388 \| 文件仍 = 16388`<br>`[B2] 重启后 rows = ["旧1"]`<br>`[B2] 新2 是否丢失 = true` | 切后台/被杀前那笔账**丢**。与 R2-01 同一个根因（副本优先级），修一次覆盖两条。 | 同 R2-01。 | S |
| R2-04 | P1 | **两个写者（两个标签页 / 两个 WebView）同写一份存储 → 后落盘者用整库快照覆盖前者** | `tmp-r2/r2-e-kill-concurrency.test.ts` → `E4` | `[E4] 三方视角：A 写了 A的钱，B 写了 B的钱，最终存储里 = ["B的钱"]` | A 已提交并落盘的那笔**凭空消失**。无锁、无版本比对、无提示。PWA 双开标签页就能触发。 | 快照加"版本信封"（`{rev, savedAt, writerId, b64}`）：落盘前读一次当前 `rev`，与本次起库时的 `rev` 不一致 → 重新 init + 重放本次改动（或直接拒绝并提示"另一个窗口正在写"）。 | M |
| R2-05 | P1 | **H5：5MB 配额墙** | `tmp-r2/r2-b-quota.test.ts` → `B3` | `[B3] 撞墙前成功写入 = 19100 笔 \| 配额 5MB \| 最后成功快照 = 4.99MB（base64）`<br>`[B3] saveFailed = true \| 派发事件 = ["finbook:save-failed"]`<br>`[B3] 撞墙后内存里的笔数 = 19120 \| 存储里仍是 = 19100`<br>`[B3] 刷新后笔数 = 19050 \| 丢失 = 70 笔` | 约 **1.9 万笔（备注 ~180 字节）撞墙**；之后只弹一次可关闭横幅，记账照常成功，刷新丢 50–70 笔；若一直不释放空间，**从撞墙到关 App 之间的所有账全丢**。 | ① 到 80% 就开始提示；② 撞墙后进入**只读降级**（拒绝继续写、强制"导出备份"）；③ 长期方案：快照改存 IndexedDB（无 5MB 墙）。 | M |
| R2-06 | P1 | **250ms 合批窗口内被强杀 → 丢窗口内全部写；普通 `execute()` 的 `await` 并不代表已落盘** | `tmp-r2/r2-e-kill-concurrency.test.ts` → `E3` | `[E3] 存储快照长度 = 16388 \| 重启后 = ["第一次"]`（第二次写入丢失） | 丢最近 ≤250ms 的写。影响所有**不包事务**的单条写：`AccountRepository.update`、`PendingService.dismiss`、`IndicatorService.update`、各 `toggleActive`… 这些 `await` 都给了调用方"已保存"的错觉。 | 要么把"await ⇒ 已落盘"降级成文档契约（并让 UI 显示"最近 250ms 可能未保存"），要么对这类单条写也走同步 `flushNow()`（代价：每次写整库序列化，~40ms/次 @5000 笔）。 | S/M |
| R2-07 | P2 | **0 字节载荷 / legacy `[]` 被当成合法空库 → 静默空库后被覆盖** | `tmp-r2/r2-a-snapshot.test.ts` → ⑤⑥ | `[A5] b64: 空载荷 → {"queryThrew":"no such table: t"}`（init **没抛错**）<br>`[A5] 覆盖后 rows = [] \| 原数据还在吗 = false` | 若存储里出现 `b64:`（空）或 `[]`，启动后是一个空账本，下一次写就覆盖掉真数据。**其余 5 种损坏形态都正确抛错**（截断 base64 / 非法字符 / 缺前缀 / 非 SQLite 字节 / 截断 SQLite）。 | `decodeSnapshot()` 结果长度为 0 时抛错："快照为空，拒绝以空库启动"。 | S |
| R2-08 | P2 | **Capacitor 插件缺失 → 只写 localStorage，`saveFailed` 仍为 false、无事件** | `tmp-r2/r2-f-silent.test.ts` → `F1` | `[F1] saveFailed = false \| 事件 = [] \| localStorage 有快照 = true` | 用户以为"文件里存着"，实际只有 WebView localStorage（可能被系统回收）。零提示。 | `getFilesystem()` 返回 null 时置 `lastSaveFailed = true` + 派发事件（"当前为降级存储"）。 | S |
| R2-09 | P2 | **库版本比程序新（v99）静默放行，没有"库过新"保护** | `tmp-r2/r2-d1-migration-real.test.ts` → 第 4 条 | `[D1'] db_version=99 → 抛出 = "(静默放行)"` | 当前 v3 只加可空列，旧 APK 打开新库**暂时**无害；但 v4 若有破坏性变更，旧版会按旧代码写库。 | `detectVersion() > DB_VERSION` 时抛"账本由更新版本创建，请升级 App"，并建议只读打开。 | S |
| R2-10 | P3 | Electron `.tmp` 残留既不清理也不用于恢复 | `tmp-r2/r2-c-electron-io.test.ts` → `C2` | `[C2] rename 失败 → "EPERM..." \| 目标文件完好 = true \| .tmp 残留字节 = 800`<br>`[C2] 重启后 loadBytes = OLD-DATA（NEW-DATA 不可恢复）` | 目标文件完好（原子写生效 ✅），这次 flush 静默丢失；`.tmp` 永久占空间。 | 启动时若发现 `.tmp` 且比目标新/更大，提示"检测到未完成的保存，是否恢复"。 | S |
| R2-11 | P3 | `App.vue` 归档 cutoff 用 UTC | `src/App.vue:133` `const cutoffStr = cutoff.toISOString().slice(0, 10)` | 代码事实（`Asia/Shanghai` 本地 00:00–07:59 时 UTC 日期是前一天） | 归档边界多算一天（把 59 天前的交易当 60 天归档）。不丢数据，只影响"可编辑窗口"。 | 改用 `todayStr()` / `localDateString()`。 | S |
| R2-12 | P3 | 精度：大额分位、Infinity 入库 | `tmp-r2/r2-d-migrations-dates.test.ts` → D3 | `100000000000000 + 0.01 → round2=100000000000000.02`（1e14 分位已错）<br>`1000000000000000 + 0.01 → 1e15`（丢失）<br>`NaN → 拒绝：NOT NULL constraint failed`；`Infinity → 入库 Infinity (isFinite=false)` | 单笔 ≥1e14（10 万亿）才出问题，现实账本遇不到；但 `Infinity` 能进库 → `SUM()` 变 `Infinity` → 报表/余额全 `Infinity`。 | 入口统一 `Number.isFinite()` 校验（导入 + 仓储层），`round2` 之外再加一道"金额上限"（如 1e12）。 | S |

---

## 3. 静默失败清单（用户无感知）

| # | 路径 | 表现 | 证据 |
|---|---|---|---|
| S-1 | **H5/Capacitor 写失败后** | `execute()/insert()/transaction()` 的 `await` **照常 resolve**（flush 是延迟/异步的），错误只以 `finbook:save-failed` 事件出现在 App.vue 顶部横幅，横幅**可关闭**，关掉后再无提示，写操作继续成功 | B3：`saveFailed = true` 但 `execute` 全部成功；横幅由 `App.vue:5-8` 渲染，`@click="saveFailed = false"` 可永久关掉 |
| S-2 | **Electron `loadBytes()` 读失败** | 直接当"全新库"，没有任何日志/事件，用户看到空账本 | C1 |
| S-3 | **Capacitor 文件写失败后重启** | 静默回退到旧文件（本地备份被忽略），启动过程零报错 | B1 |
| S-4 | **Capacitor 插件缺失** | `saveFailed` 保持 `false`，无事件；"已保存"提示（`lastPersistedAt`）照常更新 | F1：`lastPersistedAt = 1795969348921`，但文件从未写过 |
| S-5 | **`b64:` 空载荷 / legacy `[]`** | 启动成空账本，无异常；下一次写覆盖原数据 | A5 |
| S-6 | **`.tmp` 残留** | 无提示、无清理；那次 flush 的数据无声消失 | C2 |
| S-7 | **库版本过新** | 直接放行，无警告 | D1' |
| S-8 | **合批窗口内被强杀** | 无提示（来不及提示），但 `await` 已返回 | E3 |
| S-9 | **`PRAGMA foreign_keys` 归零窗口** | `export()` 之后、`applyPragmas()` 之前，连接的外键是 OFF；这期间的写不会被 FK 拦（实测 `[G1] 裸 export() 之后 foreign_keys = 0`）。代码里 `flush()` 是同步紧邻重设，窗口极短，但**任何直接在 `db.export()` 之后做写操作的代码**（例如未来新增的导出/压缩路径）会踩到 | G1 |

---

## 4. 未验证清单

| 项 | 为什么没验证 | 建议 |
|---|---|---|
| 真机 Android 强杀（LMK / 用户上划）时的 `pagehide` 是否真的触发 | 需要真机 + Capacitor runtime；本机只能模拟事件分发 | 真机 adb 拉活杀进程复测 R2-01/03 |
| Electron 真进程（`activate` 二次 init、`will-quit` 落盘、IPC 写失败的错误传播） | 规则禁止起 electron | 桌面端手工复测：磁盘满时写一笔，看渲染端是否报错、退出后再开是否还在 |
| 旧版 APK 打开 v3 库的真实行为 | 需要旧版 binary | 用 `db_version=99` 的等价证据（R2-09）+ 代码分析：v3 仅新增可空列，旧 `SELECT *` 兼容 |
| `sql-guard.cjs` 的注入面 | 本轮聚焦落盘/恢复；guard 有独立测试（WG-electron-guard） | 若需要，单独开一轮针对 guard 的 fuzz |
| 5MB 墙在真实浏览器的阈值 | 用 UTC-16 字符数建模（Chrome 口径）；Safari/Firefox 限额不同 | 真机取三种浏览器各测一次 |
| 夏令时（境外用户） | 本机 TZ 固定 `Asia/Shanghai`；改 `process.env.TZ` 在 Windows 上不可靠 | 在 Linux CI 上 `TZ=America/New_York npm test` 跑日期用例（现有 `utils/format` 用例已覆盖本地日期口径，未见 UTC 漂移） |

---

## 5. 如果只能修 3 件事

1. **读不清就 fail-closed（R2-02 + R2-07）** — `build/db-io.cjs:45-53` 的 `catch {}` 改成"只有 ENOENT 才返回 null，其他一律抛"；`decodeSnapshot()` 空载荷抛错。**这是唯一能把"整本账被清空"变成"应用拒绝启动并提示"的改动，工作量 S，收益最大。**
2. **给快照加版本信封，一次性解决"副本优先级"和"多写者覆盖"（R2-01 + R2-03 + R2-04）** — 快照从 `b64:xxx` 变成 `b64:{seq, savedAt, writer, payload}`（或旁挂一个 `accounting_db_meta` 键）。然后：`init()` 比 `seq` 取较新者；`flush()` 前比对 `seq`，不一致就重新加载 + 冲突提示。**这三条 P0/P1 同一个根因，一个信封全覆盖，工作量 M。**
3. **写失败要"停"而不是"提醒"（R2-05 + S-1）** — 配额/写盘失败后进入只读降级：横幅不可关、禁用记账入口、一键导出备份到文件。现在"记了但没存"是**最坏**的形态：用户以为一切正常，直到刷新。

**其余建议排期**：R2-06（把"await 即落盘"的契约写清楚，或对单条写同步 flush）、R2-08（降级存储要报出来）、R2-09（库版本过新要拒绝）、R2-10（`.tmp` 恢复候选）、R2-11（UTC cutoff）。

---

## 6. 复验"已修项"——有没有翻案

| 声称已修 | 我的复验 | 结论 |
|---|---|---|
| 落盘合批 250ms 窗口，但事务退出同步 flush，「await 返回 ⇒ 已落盘」 | `r2-g` G2 + `r2-e` E1：事务挂住时推进 1s **不 export**（`存储是否变化 = false`），事务结束才落盘；事务内两行在重启后可读回 | ✅ 成立（仅限 `transaction()`；单条写不成立，见 R2-06） |
| `applyPragmas()` 每次 export 后重设 | G1：`init 后 foreign_keys = 1` → `裸 export() 之后 = 0` → `flushNow() 之后 = 1` | ✅ 成立 |
| 0 字节文件当空库、不覆盖已有数据（Electron） | C1 第三例：0 字节 → `null`；`writeAtomic` 只在真正写入时发生 | ✅ 成立（但**读失败**同样返回 `null` → 翻案点，R2-02） |
| `activate` 重走 init 的竞态（`withDbLock` 串行队列） | C3：10 个并发任务严格串行（`start0,end0,start1,end1,...`），中间一个抛错不阻断后续 | ✅ 成立 |
| 迁移幂等 + 半途崩溃可回滚 | `r2-d1`：真 v1 库（未先跑 v3 schema）→ 崩溃后快照逐字段不变（`version=1`、无归档表、`deleted_at` 未加）、重跑成功（孤儿各归档 1 条、正常数据保留）；跑 1 次与跑 3 次结果相同 | ✅ 成立 |
| 损坏快照拒绝启动 | A1–A3、A7、A8 都抛"账本数据损坏/已停止启动" | ✅ 成立，**但** 空载荷（A5）与 legacy `[]` 例外 → R2-07 |

**没有发现"注释骗人"的已修项**；唯一翻案是"0 字节当空库"这条的**边界外延**：`loadBytes` 把"读失败"和"0 字节"合并成同一个返回值，前者是灾难。

---

## 7. 附：本次审查期间发现的"基线不绿"（不是持久化 bug，但会挡发布闸门）

审查开始时基线是 `73 文件 / 1042 通过 / 1 跳过`，但我在 **2026-11-30（月末）** 跑全量时出现 **13 条红**，其中 9 条与持久化无关、**全部是日期腐烂**（产品代码零改动，`git status` 干净）：

```
$ npx vitest run
FAIL src/__tests__/WJ-tx-batch.test.ts (7 tests | 7 failed)      ← 我第四轮写的文件
  × 20 条待办 executeBatch 后：落盘 ≤ 2，executed = 20
    → expected 40 to be 20 // Object.is equality
FAIL src/__tests__/WE-review-a.test.ts (11 tests | 2 failed)
  × 12 期已提 10 期后改成 36 期…
    → expected 11 to be 10 // Object.is equality
  × 残值非 0 时同样不会折过 原值 − 残值
    → expected 9900 to be 9000
```

**根因（可用算术复核）**：两个用例的种子都按"N 个月前的月初"推期次，而折旧待办会过滤 `dueDate > today`。
`monthStartMonthsAgo(2)` = `2026-09-01` → 到期日 `09-30 / 10-31 / 11-30`；
**11-28 时 11-30 属未来被过滤 → 每条配置 1 期（20 条待办）；11-30 当天它不再是未来 → 每条 2 期（40 条）**，`20 → 40` 与实测完全一致。`WE-review-a` 的 `10 → 11 期`、`9000 → 9900` 同理。

**结论**：`1042 全绿` 只在"非月末/非到期日"成立。发布前请选一条：
1. 测试不许依赖"今天"——期望值改成**从服务推导**（`generatePendingItems(now)` 传入固定 `now`，或直接用 `referenceId` + 显式 `due_date` 插 20 条 `pending_items`）；
2. CI 固定时钟（`vi.setSystemTime` / `--pool=forks` + fake timers），但这只是把地雷盖住。

> 这两处都不在我的写域（本轮只能写 `docs/` 与 `tmp-r2/`），所以我只报不改。**其中 `WJ-tx-batch.test.ts` 是我第四轮写的，栽在同一个"日期腐烂"上，我应该按第 1 条修掉。**

---

## 8. 关键代码位置（供修复参考）

| 位置 | 问题 |
|---|---|
| `build/db-io.cjs:45-53` | `loadBytes()` 的 `catch { return null }` —— R2-02 |
| `build/electron-main.cjs:84` / `:96` | `loadBytes()` 结果直接决定"空库 or 真库"；`writeAtomic` 失败会 throw 到 IPC（好），但 `saveDatabase` 无重试/无 dirty 标记 —— R2-02/R2-10 |
| `src/database/sqlite-capacitor.ts:64-88` | `init()` 文件优先、备份只在"文件不可用"时才用 —— R2-01/R2-03 |
| `src/database/sqlite-capacitor.ts:189-200` | `flushSync()` 只写 localStorage（文件副本不更新）—— R2-03 |
| `src/database/sqlite-capacitor.ts:212-233` | 文件写失败只置 `lastSaveFailed`，localStorage 继续写成功 → 两副本分叉 —— R2-01 |
| `src/database/sqlite-capacitor.ts:20-25` | `getFilesystem()` 失败返回 null，flush 静默降级为 localStorage-only —— R2-08 |
| `src/database/sqlite-h5.ts:69-74` | `decodeSnapshot()` 不校验空载荷 —— R2-07 |
| `src/database/sqlite-h5.ts:197-208` | `scheduleSave()` 的 250ms 窗口是"await 不等于落盘"的来源 —— R2-06 |
| `src/database/sqlite-h5.ts:210-245` | `execute/insert` 只排队不等待落盘 —— R2-06 |
| `src/database/migrations.ts:75-90, 321-343` | `detectVersion() > DB_VERSION` 无保护 —— R2-09 |

---

## 9. 修复状态（Lead 批复后由本人落地，2026-11-30）

| 编号 | 状态 | 落地位置 | 锁定测试 |
|---|---|---|---|
| R2-02（P0） | ✅ 已修 | `build/db-io.cjs`（`loadBytes` 只对 ENOENT 返回 null；0 字节抛 `ELEDGEREMPTY`；`EBUSY/EACCES/EPERM` 抛带 code 的 `LedgerFileError`）；`build/electron-main.cjs`（`initError` + `assertDbReady()` + `saveDatabase` 在 initError 时直接返回 ⇒ 不清库、不落盘，错误经 IPC 交给渲染端 → `App.vue` 的 `status='error'` + 重试） | `WJ2-ledger-failclosed.test.ts`（8 条：EBUSY/EACCES/EPERM/0 字节/目录/端到端"文件字节未被改写"，哈希比对） |
| R2-01 + R2-03（P0/P1） | ✅ 已修 | `sqlite-h5.ts`（新增 `b64v2:` 版本信封 `{seq,savedAt,writer}` + `decodeSnapshotMeta`/`encodeSnapshotMeta`）、`sqlite-capacitor.ts`（init 两份副本都读，按 `seq` → `savedAt` → 文件 取最大；解析失败的那份降为"不可用"；`flushSync`/`flush` 都写信封并推进 seq） | `WJ2-copy-envelope.test.ts`（10 条：seq=6 的备份胜出、磁盘满后重启不丢、pagehide 兜底生效、两份都坏抛错、单份坏用另一份、legacy `b64:` 兼容） |
| R2-07（P2） | ✅ 已修 | `sqlite-h5.ts:decodeSnapshotMeta`：`''`/`b64:`/`[]`/纯空白 → 抛「账本快照为空」 | `WJ2-copy-envelope.test.ts` 最后一组（3 种空载荷都抛错） |
| P1 只读降级 | ✅ 已修（本报告 §5-③ 的一半） | H5/Capacitor 连续两轮落盘失败（H5 看单副本；Capacitor 看"文件与 localStorage 都失败"）→ `readOnly=true`，`execute/insert/transaction` 抛 `ELEDGERREADONLY`；5s 周期重试 + 任一次成功即自动恢复 | `WJ2-copy-envelope.test.ts`「两份副本都写失败两次 → 只读降级；腾出空间后自动恢复」 |
| 日期腐烂（`WJ-tx-batch`） | ✅ 已修（测试） | 固定时钟 `vi.setSystemTime(2026-11-28)` + 新增 `WJ-3` 把"月末多一期"锁成正确行为（两期 due_date 不同、金额各自守恒） | `WJ-tx-batch.test.ts`（8 条） |

**副作用 / 需他人跟进**：
1. `WG2-db-concurrency.test.ts` 原来断言「0 字节 → null」，与本次 fail-closed 冲突；该文件已被并行更新为「0 字节 → 抛 ELEDGEREMPTY」，当前 7 passed / 1 skipped（已对齐）。
2. 当前全量 1187 passed / 10 failed：`WA-migration` 9 条全是 `expected 4 to be 3`（`DB_VERSION` 已被并行改成 4，测试待更），`WE-depreciation` 1 条是末期倒挤期望 `[333.33,333.33,333.34]`（服务层改动）。**这 10 条都与本次修复无关**。
3. 仍未修（本轮写域之外）：R2-04 多写者整库覆盖、R2-05 5MB 配额墙、R2-06 单条写 `await` 不等于落盘、R2-08 插件缺失静默降级、R2-09 库版本过新、R2-10 `.tmp` 残留、R2-11 UTC cutoff、R2-12 Infinity 入库。
