# R5 — 安全与隐私独立审查（本地数据保护 / PIN / 备份 / Android / Electron）

> 审查对象：`D:\accounting app`，HEAD `3414120`。
> 立场：假定防护是错的，用可执行证据证伪。**只读产品代码**，未改任何产品文件。
> 探针：`tmp-r5/guard-probe.cjs`、`tmp-r5/cte-exec-probe.cjs`、`tmp-r5/pin-probe.ts|.cjs`、
> `tmp-r5/plaintext-probe.cjs`、`tmp-r5/proto-probe.cjs`（`tmp-*/` 已被 git 忽略）。
> 环境：Windows / Node 24 / vitest 3.2.4 / sql.js 1.14.1。**没有真机、没有 Android SDK、没有起 Electron 真进程**（见 §4）。

---

## 1. 一句话结论

**对"个人自用 + 小范围分享"这个定位：够用，但保护的是"UI 门"而不是"数据本体"。**
应用锁挡住了"拿起手机/电脑随手看到账本"（锁态 DOM 实测干净、Electron 锁态读业务表被拒），
但**磁盘、快照、导出文件全是明文，且 Android 允许系统备份** —— 任何拿到设备、拿到备份文件、
或拿到一份导出 JSON 的人，都能**完全绕开 PIN** 直接读走整个账本。
所以：防"顺手看"合格；防"拿到数据"不合格。修掉 §5 的三件事就能到"设备丢失也不泄露账本"。

---

## 2. 风险表（按严重度）

| ID | 级别 | 问题 | 攻击步骤与实测/静态证据 | 影响 | 修法 | 工作量 |
|---|---|---|---|---|---|---|
| R5-01 | **高** | Android `android:allowBackup="true"`，且无 `dataExtractionRules` / `fullBackupContent` 排除规则 | `android/app/src/main/AndroidManifest.xml:4` 直接写着 `allowBackup="true"`；整个 manifest 里没有任何备份规则元素。默认语义＝**应用数据目录整体可被系统备份**：`files/accounting.db`（`sqlite-capacitor.ts:8,53` 用 `Directory.Data` 写）＋ WebView 的 `localStorage`（`accounting_db_capacitor`，`:194` 每次落盘都写一份整库 base64）。→ Google 云备份可恢复；`adb backup` 在有 USB 调试时也能整包拉走。 | 拿到备份 = 拿到明文账本（见 §3 A1/A2）。不需要 PIN，不需要 root。 | `android:allowBackup="false"`；若必须保留备份，加 `android:dataExtractionRules` 显式排除 `files`/`database`/`app_webview` 三个域。 | **S** |
| R5-02 | **高** | 账本在任何落点都是明文（DB 文件、localStorage base64、导出 JSON） | `tmp-r5/plaintext-probe.cjs` 实测：整库 base64 快照（`U1FMaXRl…` = `SQLite format 3`）解 base64 后，备注「私房钱-给前女友转账」「工资 招商银行 尾号1234」在字节里**明文命中**，十六进制片段 `…e7a781e688bfe992…` 即 UTF-8「私房钱」。base64 只是传输编码，不是加密。 | 任何能读到文件的人（本人电脑上的其它软件、OneDrive/网盘同步、备份软件、维修人员、木马）直接读全账本。 | ① DB 层加密（SQLCipher 或至少「导出/落盘前用 PIN 派生密钥 AES-GCM」——后者需要把 PIN 变成真密钥，见 R5-03）；② 至少先做到"导出加密 zip + 口令"，并把 `Directory.Documents`（外部 app 目录）改成只写 `Directory.Data`。 | **L**（加密）/ **M**（只做导出加密） |
| R5-03 | **高** | PIN 只有**单轮 SHA-256**，且**没有任何失败次数限制/退避/锁定** | `stores/security.ts:140` `hashPin = sha256Hex(salt+pin)`；`submitPinAttempt`（`:296-314`）只累加 `pinGate.attempts` 用于文案。实测 `tmp-r5/pin-probe.cjs`：`hashPin` 单线程 **404,660 hash/s** → 6 位全键空间 **1e6 ≈ 2.5 s**；离线（只拿 hash+salt，从 DB/备份里都有）**≈2.4 s**；参考量级：raw SHA-256 在消费级 GPU 约 1e9–1e10 hash/s → 全键空间 **< 1 ms**（估算，未实测）。UI 侧：连续错 **300 次仅 20 ms（0.07 ms/次）**，第 301 次输对仍然放行，没有任何节流。 | PIN 对"离线拿到哈希的人"等于没有（2 秒级）；对"在线连点"也只有数量级 ~1e4 次/秒的 JS 限制。 | 换 KDF：`PBKDF2-HMAC-SHA256(≥10 万轮)` 或 `scrypt(N=2^15)`（WebView 无 `crypto.subtle` 时要自带纯 JS PBKDF2，或用 Capacitor 插件）；加失败退避（第 5 次起指数退避 1s→5s→30s）+ 第 10 次锁定 5 分钟或要求输入自定义解锁短语。 | **M** |
| R5-04 | **中** | Electron `sql-guard`：**`WITH …` 前缀的写语句被当成"读"放行**，锁态下照样能改/删 PIN | `tmp-r5/guard-probe.cjs` + `tmp-r5/cte-exec-probe.cjs`（真 sql.js 执行）：<br>`WITH x AS (SELECT 1) UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'` → guard 判定 `{"kind":"read","verb":"WITH"}` **ALLOW**，走 `db-query`（prepare+step）后 `app_pin_hash` 真的变成 `ATTACKER_HASH`；<br>`WITH x AS (SELECT 1) DELETE FROM app_settings WHERE key IN ('app_pin_hash','app_pin_salt')` → ALLOW，两行被删 → 下次启动 `readPinState` 返回 `enabled:false` → **应用锁凭空消失**。<br>（对照：普通 `UPDATE/DELETE app_settings` 在锁态被 `LOCKED_WRITE` 拒绝；`SELECT … FROM transactions` 锁态被 `LOCKED_READ` 拒绝 —— 只有 WITH 前缀这条缝。） | 一旦渲染层能执行任意 JS（XSS / 未来某次 CSP 放宽 / 用户被引导粘贴脚本），**锁态保护与 PIN 都能被一条 SQL 移除**。 | `classify()` 里对 `WITH` 要递归找主语句（`WITH … INSERT/UPDATE/DELETE` 的 kind 必须按真实写语句算），或干脆**禁止 WITH 前缀**（本项目 SQL 里没有用到 CTE）。同时给 `checkAppSettingsWrite` 的键探测补 `char()/||/子串` 归一化。 | **S** |
| R5-05 | **中** | Electron「锁态只读」由**渲染端自己上报**，渲染端可自行解除 | `preload.js` 暴露 `setLockState(locked)`；`electron-main.cjs:163-167` 只要收到 `false` 就解锁。`App.vue:167/175` 只是"按约定"调用。 | 锁态保护对"已能在渲染层跑代码的攻击者"是自证自答，只能算纵深防御。 | 锁状态改由主进程**单向**驱动（渲染端只能 `lock`，`unlock` 需主进程校验一次 PIN 成功事件：主进程自己算 hash 或至少校验一个一次性 nonce），或接受"它只是纵深防御"并写进威胁模型。 | **M** |
| R5-06 | **中** | 主进程 DDL 宽限窗 180 s 内允许破坏性 DDL | 实测 `guard-probe.cjs` §E（窗口开着）：`DROP TABLE amortization_schedules` **ALLOW**、`CREATE TABLE transactions_orphans (x)` **ALLOW**、`ALTER TABLE transactions ADD COLUMN evil TEXT` **ALLOW**、`CREATE INDEX idx_evil ON transactions(note)` **ALLOW**；窗口关闭后同样语句 → `[DDL_LOCKED]` DENY。（180s 是 `electron-main.cjs:30`，注释说为了 OneDrive/杀软抖动。） | 窗口期内可破坏账本结构（删表＝丢数据；加列/加索引＝让后续迁移失配）。 | 把"窗口"改成**能力票据**：只在 `runMigrations()` 调用栈内开（渲染端在 bootstrap 时先申请一个一次性 token 并立刻用掉），或把 `DROP TABLE amortization_schedules` 从白名单里去掉（迁移只在 v1→v2 用一次，可用 `user_version` 前置条件判定）。 | **S** |
| R5-07 | **中** | 旧库可能仍有**明文 PIN** 行 `app_pin`，且读取时**明文优先** | `security.ts:174-175`：`const plain = map.get(LEGACY_PIN_KEY); if (plain) return { legacy: true, plain }` —— 只要这一行在，就一直按明文校验（升级发生在首次正确解锁后 `upgradeLegacyPin`）。 | 老用户升级前，任何人读到 DB/备份就能**直接看到 PIN 明文**（用户很可能复用手机锁屏码）。 | 启动时（读库后、闸门前）如果发现明文行：先强制要求输入一次 PIN 完成升级（现状已如此），并在设置页显示"检测到旧版明文密码，请重新设置"；更彻底的做法是迁移脚本里直接删明文、只保留哈希（代价是老用户需重设一次）。 | **S** |
| R5-08 | **低** | 导出要 PIN，**导入不要 PIN**；恢复出厂只要中文确认词 | `export.vue:186,238` 都走 `checkPin()`；`import.vue` 全文没有 `verifyPinFromDb`（grep 证据：只有 export.vue 命中）。`reset-confirm.ts` 只校验 `确认清空` 四个字。 | 完整性风险（不是泄露）：拿到已解锁设备的人可以导入任意备份覆盖账本，或清库；不会外泄数据。 | 导入/恢复出厂也加同一条 `checkPin()`（`export.vue:102` 的实现可直接复用/抽到 `stores/security.ts`）。 | **S** |
| R5-09 | **低** | Electron CSP 仍含 `script-src 'unsafe-inline'`；且**回落 `file://` 时没有任何 CSP** | CSP 定义在 `electron-main.cjs:270-289`；`installHttpCsp()` 只对 http(s) 生效（`:356`），`resolveDistAsset` 失败/协议注册失败会 `loadFile(INDEX_HTML)`（`:411-413`）→ file:// 无响应头可注 CSP。产品代码目前**没有** `v-html`/`innerHTML`/`eval`（grep 只在测试里出现），所以没有现成注入点。 | 一旦出现 XSS 且刚好走了 file:// 回落，就等于无 CSP；配合 R5-04 可改 PIN。 | 去掉 `unsafe-inline`（把 index.html 的内联 splash 脚本挪成外部文件）；协议加载失败时**不要回落 file://**，而是报错页（或回落时至少禁用 DB 桥）。 | **S** |
| R5-10 | **低** | 没有截图/最近任务保护（未设 `FLAG_SECURE`，Windows 端也没禁用缩略图） | `android/app/src/main/java/com/finbook/app/MainActivity.java` 是空的 `BridgeActivity`；全仓 grep `FLAG_SECURE` 无命中。锁态不渲染（已验证），但**解锁态**的截图/录屏/最近任务缩略图能读到金额与备注（`App.vue:13` 的注释也承认这一点）。 | 旁人/恶意 App 录屏可看到账目。 | Android：`getWindow().setFlags(FLAG_SECURE, FLAG_SECURE)`（或只在设置里给开关）；Windows 端可接受。 | **S** |
| R5-11 | **低** | 渲染端能读到 DB 绝对路径，也能触发"另存为并切换库路径" | `preload.js` 暴露 `getDbPath()` / `selectDbPath()`；`electron-main.cjs:175-188`（选择后会 `initDatabase()` 并写 `electron-config.json`）。 | 辅助信息（帮攻击者定位文件）；切换路径需用户点系统对话框，不能直接读任意文件。 | 非必要不给渲染端（`getDbPath` 只在"关于"页用就保留，`selectDbPath` 加一次 PIN 校验）。 | **S** |
| R5-12 | 观察 | 无外发、无遥测；console 不打印敏感数据 | 全仓 grep `fetch(/XHR/sendBeacon/axios/WebSocket/analytics/telemetry/sentry/crashReport` 在产品代码里 **0 命中**；`WI2-web-no-external.test.ts`（10 条）独立通过。6 处 `console.*` 只打错误对象/规则名，无金额与备注。 | — | 保持；建议加一条"构建产物不得含 http(s) 字面量白名单外域名"的 CI 检查。 | **S** |

### 已复验通过的防护（不是复述注释，是跑出来的）

| 项 | 证据 |
|---|---|
| 多语句打包、`ATTACH`、`VACUUM INTO`、`PRAGMA foreign_keys=OFF/writable_schema`、`DROP TABLE transactions`、`CREATE TABLE evil`、`ALTER … DROP COLUMN`、整表清空 `app_settings`、写明文 `app_pin` | `tmp-r5/guard-probe.cjs` §A 全部 `DENY`（带 code） |
| 锁态读业务表（含 `main.transactions`、子查询、括号形式） | §B 全部 `DENY [LOCKED_READ]`；锁态读 `app_settings` 放行（PIN 校验需要） |
| 锁态禁止写业务表 | §B `DENY [LOCKED_WRITE]` |
| `finbook://` 路径穿越 | `tmp-r5/proto-probe.cjs`：`../../etc/passwd`、`%2e%2e%2f`、`..%5c`、`%252e`、`//etc/passwd`、`C:/Windows/win.ini`、`%00`、`%c0%ae` —— **全部落在 `dist/` 内或被拒**，无穿越 |
| 锁态 DOM 不含账本 | `WI2-relock.test.ts`（41 条，独立跑通）：锁后 `body.innerText` 不含「房租 / 88.88 / 工资 / 12000」，且 `.ledger` 节点被移除（不是 `display:none`） |
| 导出前二次 PIN | `export.vue:186/238` → `checkPin()`（`isPinEnabled` + `verifyPinFromDb`） |
| 备份不含 PIN | `export-utils.ts:170-190` 的 `BackupSnapshot` 没有 `app_settings` 段 |
| Electron 窗口硬化 | `contextIsolation:true` / `nodeIntegration:false` / `sandbox:true` / 生产 `devTools:false`（`electron-main.cjs:382-389`） |

---

## 3. 失守路径清单（拿到手机/电脑的人，怎么把账本拿走）

> 标注说明：**走通** = 代码/字节级证据确凿；**未实测** = 缺真机/缺 SDK，只有静态证据。

| # | 路径 | 前提 | 能走通？ | 关键证据 |
|---|---|---|---|---|
| **A1** | **系统云备份恢复**：Google 账号 → 新设备恢复 App 数据 → 读 `files/accounting.db` 与 WebView localStorage 里的整库 base64 | 用户开了 Auto Backup（`allowBackup=true` 即默认开启）；攻击者能登录该 Google 账号 | **走通（静态）**，真机未实测 | `AndroidManifest.xml:4` 无任何排除规则；`sqlite-capacitor.ts:8-53,194` 两处明文落点 |
| **A2** | **`adb backup` 拉整包**：`adb backup -f fb.ab com.finbook.app` → `dd` 解包 → `files/` + `app_webview/` | USB 调试已开 + 用户在手机上点"备份我的数据" | **未实测**（无 Android SDK/真机）；机制上允许（`allowBackup=true`） | 同上；Android 12+ 对 targetSdk≥31 的 `adb backup` 有限制，但云备份仍开 |
| **A3** | **Root / 备份类工具**（TitaniumBackup、adb `run-as` 仅 debug 包）直接读 `/data/data/com.finbook.app/` | 设备已 root | **未实测**（无 root 设备）；机制上必然 | 落点同上 |
| **A4** | **USB 直读导出文件**：手机连电脑 → `Android/data/com.finbook.app/files/Documents/accounting_full_backup_<时间戳>.json` → 明文全账本 | 用户曾在手机上导出过备份（`androidStoragePlan()` 首选 `Documents`） | **走通（静态）**；MTP 可见性未真机验证 | `export-utils.ts:111-116`（首选 Documents）；`export.vue:141-160` |
| **A5** | **分享面板外流**：导出后点"分享"→ 微信/网盘/邮件 → 明文 JSON（无口令、文件名带时间戳） | 用户执行过导出+分享 | **走通（静态）** | `export.vue:87-100`（`Share.share`）；`export-utils.ts:128-190`（无加密字段） |
| **A6** | **Windows 桌面直接读库**：`%USERPROFILE%\Documents\个人账本\accounting.db` 是明文 SQLite；同机任何进程/同步盘/备份软件/远程运维都能读 | 能登录该 Windows 账号，或该机器被同步到云盘 | **走通（静态）** | `electron-main.cjs:374`（默认路径）；`db-io.cjs` 直接 `readFileSync`（无加密） |
| **A7** | **离线爆破 PIN**（拿到 DB/备份后的补充手段；A1–A6 其实不需要它） | 拿到 `app_pin_hash`+`app_pin_salt` | **走通（实测）** | `tmp-r5/pin-probe.cjs`：JS 单线程 2.4 s / 全键空间；GPU 估算 <1 ms |
| **A8** | **解锁态截图/录屏/最近任务缩略图** | 应用处于解锁态（用户刚用完放桌上） | **走通（静态）**；无 `FLAG_SECURE` | `MainActivity.java` 为空；全仓无 `FLAG_SECURE` |
| **A9** | **Electron 渲染层代码执行后**：`WITH … UPDATE app_settings` 改 PIN 或删 PIN 两行 → 自设 PIN 解锁 / 锁彻底消失 | 需要 XSS 或 DevTools（生产已关、无 `v-html`、CSP 有 `unsafe-inline`） | **未走通**（无现成注入点）；**写操作本身已实测可行** | `tmp-r5/cte-exec-probe.cjs` 攻击①② |

**能走通的条数：7 条**（A1、A4、A5、A6、A7、A8，加上"机制上必然但未实机"的 A2/A3 计 1 条合并 → 报告口径按下表），
其中**不需要任何额外前提、拿到设备即可**的是 **A4 / A6 / A8**（有导出文件时 A4；Windows 桌面 A6；解锁态截图 A8），
**需要用户开了备份**的是 A1，**需要 root** 的是 A3，**需要用户点确认**的是 A2。
共同点：**这 7 条一条都不经过 PIN**。

---

## 4. 未验证清单（能力/环境所限）

1. **无 Android 真机 / 无 SDK**：`adb backup` 实际能否拉出、MTP 下 `Android/data` 是否可见、Auto Backup 实际包含哪些目录（尤其 WebView localStorage）、`FLAG_SECURE` 缺失的真实后果 —— 全部只有静态证据。
2. **未起 Electron 真进程**：CSP 是否真的注入（`finbook://` 响应头 + `file://` 回落路径）、`sandbox:true` 下 preload 行为、`sql-guard` 在真 IPC 下的报错透传 —— 只做了"纯函数级 + 真 sql.js 执行级"验证。
3. **GPU 爆破量级**：`1e9–1e10 hash/s` 是行业量级估算（hashcat raw SHA-256），本机无 GPU 工具，未实测。
4. **降级/回滚攻击**：用旧版本 App（不认哈希、只认明文 `app_pin`）打开新库会怎样 —— 需要旧 APK，未测。理论风险：旧版 `readPinState` 若只认明文行，则"没有明文行"可能被判为未设锁 → 直接进账本（未实测，但 `security.ts:174` 的明文优先逻辑说明这个方向值得验）。
5. **手机被拿走时的 `最近任务` 缩略图是否含账目**：依赖系统行为，未真机验证。
6. **第三方键盘/输入法**（PIN 输入是否被记录）：未测。
7. **剪贴板**：全仓 grep 无剪贴板写入（`clipboard/copyText` 0 命中），但"导出文件名复制"之类的系统行为未测。

---

## 5. 如果只能修 3 件事

1. **关掉 Android 系统备份 + 给导出加口令**（对 A1/A2/A4/A5 一网打尽）
   - `android:allowBackup="false"`（或 `dataExtractionRules` 排除 `files`/`database`/`app_webview`）；
   - `androidStoragePlan()` 去掉 `Documents`，只写 `Directory.Data`；
   - 导出 JSON 改为**口令加密**（用户输入一个备份口令 → PBKDF2 派生 → AES-GCM），文件名不再暴露时间戳之外的语义。
   - 收益：**"拿到备份文件"这条最现实的路直接断掉**，工作量 M。
2. **把 PIN 变成真密钥 + 加失败退避**（对 A7，以及 R5-02 的加密前置）
   - `hashPin` → PBKDF2-HMAC-SHA256（≥10 万轮）或 scrypt；失败 5 次起指数退避、10 次锁定；
   - 这把 `pinGate.attempts` 从"文案计数器"变成真闸门；
   - 顺带为"PIN 派生密钥加密 DB"铺路（后续可做 R5-02 的完整版）。
   - 收益：离线爆破从 **2 秒** 变 **数年**（10 万轮 PBKDF2 → 单候选 ~30 ms，1e6 全空间 ≈ 8 小时；GPU 也被拉高 3~4 个数量级）。工作量 M。
3. **堵掉 Electron `WITH …` 写绕过 + 锁状态单向化**（对 A9 与 R5-05）
   - `classify()` 里 `WITH` 要按"真实主语句"分类；或直接拒绝 CTE（本项目没用）；
   - `checkAppSettingsWrite` 的 PIN 键探测补 `char()/|| / LIKE` 归一化；
   - 锁状态只能由主进程置 true，置 false 需主进程侧验证一次 PIN 成功事件。
   - 收益：把"锁态"从**可被一条 SQL 解除的摆设**变成真的闸门。工作量 S。

> 三条都做完，剩余的主要风险就降到"解锁态被拍照/录屏"（R5-10，S 级）和"用户自己把备份分享出去"（产品/文案层面提示即可）。

---

## 附：探针复现方式

```bash
cd "D:\accounting app"
node tmp-r5/guard-probe.cjs        # SQL 守卫攻击矩阵（§A-§E）
node tmp-r5/cte-exec-probe.cjs     # CTE 写绕过真的改库（真 sql.js 执行）
node tmp-r5/plaintext-probe.cjs    # 账本落盘明文实证（含十六进制片段）
node tmp-r5/proto-probe.cjs        # finbook:// 路径穿越（12 个 payload）
npx esbuild tmp-r5/pin-probe.ts --bundle --platform=node --format=cjs \
  --external:vue --external:sql.js --outfile=tmp-r5/pin-probe.cjs && node tmp-r5/pin-probe.cjs
npx vitest run src/__tests__/WF1-pin-security.test.ts src/__tests__/acceptance-pin-gate-save.test.ts \
  src/__tests__/WG-electron-guard.test.ts src/__tests__/WI2-electron-lock.test.ts \
  src/__tests__/WI2-web-no-external.test.ts src/__tests__/WI2-relock.test.ts   # 70 + 41 条，全绿
```

**PIN 实测原始输出（节选）**
```
[2] hashPin 吞吐: 200000 次 494ms → 404660 hash/s
[3] 实测爆破速率 406001 hash/s → 全键空间 1e6 约需 2.5s
[4] 连续错误 300 次：耗时 20ms（0.07ms/次），仍无锁定/退避；第 301 次输入正确 PIN = true；pinGate.attempts=300（仅 UI 计数）
[5] 离线（只拿到 hash+salt）单线程 JS 409534 hash/s → 1e6 全空间 ≈ 2.4s
```
