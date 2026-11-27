# REVIEW-E — 对抗式安全与健壮性审查（第三方，攻击者视角）

日期：2026-11-28 · 审查对象：`D:\accounting app`（v1.1.0，工作树 `git status` 干净）
方法：**真打**。所有条目都在本机 sandbox 里跑出原始输出；复现脚本与恶意备份样本放在
`%TEMP%\finbook-attack\`（已清理）。产品代码只读，未修改 `src/` 下任何文件。

攻击夹具（不是读代码猜的）：
- `@/database/sqlite-app` 的 `PlatformSqlDatabase` + sql.js 内存库 = `TestDb`，事务/插入/查询语义与 Electron/App 端同一基类；
- H5 落盘用**真实的** `H5Database`（`src/database/sqlite-h5.ts`），只替换 `localStorage` 为带配额的实现；
- Electron 用**真实的** `build/electron-main.cjs` + `dist/` 产物 + 真 `electron.exe`，通过 `--remote-debugging-port` 用 CDP 在渲染进程里发指令（账本文件指向 `%TEMP%`，未碰用户真实账本）。

---

## 一、P0

### [P0] 应用锁只盖了一层不透明遮罩：锁着的时候整个账本已经渲染进 DOM，`innerText` 就能读到金额和备注
- 位置: `src/App.vue:4-29`（分支只排除了 `booting` / `locked-out`，`status==='locked'` 落进 `v-else` 的 `<template v-else>` → `<router-view />` 照常挂载）
- 攻击方式: 给账本设 6 位 PIN → 重启 App（Electron 真机，`dist/` 生产产物）→ **不输入密码**，直接在渲染进程里读 `document.body.innerText`。
- 实测:
  ```
  ===== 2. reload → 应用锁是否真的挡在首屏 =====
  首屏文本: "净资产 Net Worth 2026.11 ¥ 0.00 收入 ¥0.00 支出 ¥0.00 … 最近交易 查看全部 → 收 现金 · 工资 +¥30000.00 支 现金 · 私房钱支出：旧同事借款 −¥8888.88 ◉ 首页 ◎ 账户 ◒ 报表 ⊙ 设置 🔒 应用已锁定 请输入 6 位数字应用"
  是否出现「应用已锁定」: true
  是否出现 PIN 输入框: 1
  是否已经把首页/报表渲染出来: true        ← 锁没通过，账本已经在 DOM 里了
  ```
  同时（锁着、未通过任何校验）：
  ```
  transactions = [{"id":1,"txDate":"2026-11-20","amount":8888.88,"note":"私房钱支出：旧同事借款"},{"id":2,"txDate":"2026-11-21","amount":30000,"note":"工资"}]
  ```
- 影响: 「应用锁」承诺的是"没密码看不到账"，实际只是"没密码点不到"。谁拿到手机（或桌面端开着 App 时的截图、Android 最近任务缩略图、任何读屏/无障碍工具、Electron 的 `开发者工具` 菜单）都能看到首页的**金额与备注**。`App.vue:3` 的注释「PIN 未通过之前不挂载 router-view，账目绝不会先渲染出来」与实现不符。
- 建议修法: 把 `locked` 也放进"不挂载 router-view"的分支（`v-if="status==='booting'||status==='locked'||status==='locked-out'"`），并让各页 `onShow` 在 `status!=='ready'` 时直接 return；`PinDialog` 之外不要再渲染任何业务组件。

### [P0] 落盘失败（配额满/隐私模式/大备注）完全静默：界面照常显示"已保存"，重载后这批账目凭空消失
- 位置: `src/database/sqlite-h5.ts:102-128`（`flush()` 把 `QuotaExceededError` 吞进 `console.error` + `CustomEvent('finbook:save-failed')`）、`sqlite-h5.ts:92-94`（`saveFailed` getter）、`sqlite-capacitor.ts:170-172`；全仓**没有任何代码**监听该事件或读取 `saveFailed`（grep 只命中定义处）
- 攻击方式: 用真实 `H5Database` + 带配额的 `localStorage`（400,000 字符），持续记账，观察第 N 笔开始落盘失败时应用有什么反应。
- 实测:
  ```
  配额=400000 字符
  第 691 笔后 saveFailed=true（事件已派发 1 次），localStorage 里仍是 398684 字符的旧快照
  继续写 —— 落盘失败之后还能不能记账？
    再写 20 笔：成功 20 笔
    saveFailed=true，派发事件 21 次，持久化快照 398684 字符
    内存库总行数=711
  ```
  规模换算（同一行结构）：`rows=8000 → 持久化 1547 KB`、`rows=16000 → 2864 KB`、`rows=32000 → 5509 KB`。
  Chrome 单 origin 的 localStorage ≈ 5,000,000 字符 → **约 2.8 万笔这种粒度的交易就会撑满**；一条 `note` 1MB 的恶意/粘贴数据能让快照 180KB → 1156KB（见 P1）。
  `flush()` 的成本也随库大小线性上涨：`rows=32000` 时每记一笔（整库 export+base64+写 5MB 字符串）约 **28 ms**。
- 影响: 用户看到"已保存"、列表里也有，但 `localStorage` 里还是旧快照：重载/换页/杀进程后这批数据**无声消失**，且没有任何提示。这是本地账本最不可接受的失败模式（比崩溃严重，因为用户不会去重试）。桌面端（Electron/Capacitor）写文件路径失败时同样是 `console.error` 了事。
- 建议修法: `flush()` 失败必须走 UI（全局红色横幅"本地保存失败，请立即导出备份"+ 禁止静默），并在每次成功落盘后校正"已保存 N 笔"；`beforeunload` 前若 `saveFailed` 为真，弹原生确认。导入/记账前先估算快照大小，超阈值就拒绝写入并告知上限。

---

## 二、P1

### [P1] 6 位 PIN + 单次 `sha256(salt+pin)`：本机 CPU 穷举全空间 0.94 秒，从偷到的快照到 PIN 一共 1.16 秒
- 位置: `src/stores/security.ts:140-142`（`hashPin` = `sha256Hex(salt+pin)`，单轮、无迭代、无 KDF）、`security.ts:66-114`（自带纯 TS SHA-256）、盐与哈希一起存在 `app_settings` 里
- 攻击方式: (1) 本机 CPU 吞吐实测；(2) 端到端：把一张"被偷走的" `localStorage` 快照（`b64:` + base64）交给一个完全独立的脚本，反解 sqlite → 读 `app_pin_hash`/`app_pin_salt` → 穷举。
- 实测:
  ```
  [app 纯TS sha256Hex]   50000 次 = 122 ms  → 2.44 µs/次；10^6 估算 = 2.4 s
  [node crypto sha256]   100000 次 = 108 ms → 1.08 µs/次
  [实测全空间 10^6]       936 ms，命中 817263
  快照大小 240 KB，解开 PIN = 817263，总耗时 1162 ms（含 wasm 加载）
  ```
  盐确实是每次 `setPin` 随机 16 字节（`randomSalt()` → `crypto.getRandomValues`），但**盐和哈希存在同一张表里**，对离线爆破等于没有。
  应用内不受限重试也实测过：`连打 2000 次错误 PIN：49 ms（0.02 ms/次），全程无尽锁、无延迟`，`10^6 × 0.02ms ≈ 24 秒`。
- 影响: 对"捡到/偷到设备并能读到存储的人"（root、备份提取、桌面端 `Documents\个人账本\accounting.db`、Electron DevTools、Capacitor 私有目录），应用锁提供的是**约 1 秒**的保护。它挡住的只有"顺手拿起手机点两下"的人。作为"6 位 PIN"这是可以理解的取舍，但不能被当成"有效加密保护"，而且配套文案（"密码只以加盐哈希保存"，`security.ts:236`）会让人高估它。
- 建议修法: 若要真的抗离线爆破，改成 PBKDF2-SHA256 ≥ 20 万轮或 Argon2id（Capacitor/Electron 端都跑得动），或者直接用 PIN 派生密钥做**加密**（sql.js 的字节流 AES-GCM 后落盘）——只存哈希的话，数据本身仍是明文，破不破 PIN 都能读到账本。

### [P1] `readPinState` 是 fail-open：删掉任意一行（或塞一行明文）应用锁就消失，实测删 `app_pin_salt` 后重启直接进账本
- 位置: `src/stores/security.ts:162-182`（`hash && salt` 才 `enabled`，否则 `{enabled:false}`）、`security.ts:174-175`（明文 `app_pin` **优先于**哈希）、`security.ts:223-232`（`if (!state.enabled) return true`）
- 攻击方式: 在真实 Electron App 里通过 preload 桥执行 `DELETE FROM app_settings WHERE key='app_pin_salt'` → `location.reload()`；另在 `TestDb` 上单独验证三种降级。
- 实测:
  ```
  ===== 4. 只删一行 app_pin_salt → reload → 锁是否彻底消失 =====
  删除 salt 行: ok
  还有锁吗: false
  直接进账本了吗: true

  3a 删掉 app_pin_salt 一行 → state={"enabled":false}；App.vue 会直接跳过闸门；verify('123456')=true
  3b 删掉 app_pin_hash 一行 → verify('999999')=true
  3c 写入明文 app_pin=111111 → state.legacy=true；verify('111111')=true
     校验后 app_settings = app_pin_hash,app_pin_salt（哈希被静默覆盖）
  ```
- 影响: 锁的状态机把"配置缺失"当成"用户没设锁"。任何导致 `app_settings` 少一行的路径（人为删改、迁移/恢复出岔子、部分损坏、恶意备份配合其它 bug）都会把锁**永久关掉**，而用户不会收到任何提示。3c 说明"明文行优先"的兼容逻辑是个可用后门：谁能写这一行，谁就能设自己的 PIN，并把真实 PIN 的哈希覆盖掉。
- 建议修法: 引入独立的 `app_pin_enabled` 标记（或 `app_settings` 里存 `pin_state='enabled'`），只要该标记为真而 `hash/salt` 缺失就**拒绝启动**并提示"锁定配置损坏"；明文行只允许在校验成功后迁移，不能优先于哈希。

### [P1] 导入接受 `amount=1e308`（落库后变 `Infinity`，界面显示 `¥0.00`）与 `9e25`：静默写坏账，导出后备份无法再恢复
- 位置: `src/pages/settings/import-pipeline.ts:470-472`（只校验 `isFinite && >0`）、`import-pipeline.ts:92`（`round2` 先 `n*100` 溢出）、`import-pipeline.ts:588-590`（借贷平衡用 `Math.abs(Infinity-Infinity)>=0.005` → `NaN>=0.005` 为 false，检查形同虚设）、`src/utils/format.ts:20-25`
- 攻击方式: 构造 `{"amount": 1e308}` 的备份，走真实 `importBackup`。
- 实测:
  ```
  ----- 1 金额=1e308
    ok=true added=1 skipped=0 failed=0 2ms
    → 实际落库: amount=Infinity typeof=real
  ----- 1 金额=Number.MAX_SAFE_INTEGER*1e10
    ok=true added=1 …
    → 实际落库: amount=9.00719925474099e+25 typeof=real

  formatMoney(Infinity) = "¥0.00"
  formatMoney(1e+308)   = "¥∞"
  JSON.stringify({amount: Infinity}) = {"amount":null}
  ```
- 影响: 一条被"正确接受"的交易，列表里显示 ¥0.00、报表合计变 `Infinity` 再被格式化成 ¥0.00，等于凭空抹掉或炸掉余额；而 `JSON.stringify` 会把 `Infinity` 写成 `null`，于是**用户自己导出再导入时这条被拒**（`amount 必须是大于 0`），备份链在这一行断掉。
- 建议修法: 加会计上界（如 `0 < amount <= 1e12` 且 `Number.isSafeInteger(round2*100)`）并在 preflight 拒绝；`round2` 用 `Number((n).toFixed(2))` 并显式拒绝非有限结果；`formatMoney` 对非有限值显示"数据异常"而不是 ¥0.00。

### [P1] 导入不校验「交易金额 = 分录金额」、也不校验 id 唯一：一份备份能把 100 元记成 700 元
- 位置: `src/pages/settings/import-pipeline.ts:352-372`（分录按 `transactionId` 归组，重复 id 直接累加）、`import-pipeline.ts:574-591`（只校验**单笔**借贷平衡）
- 攻击方式: (a) 两条交易共用同一个 `id`，共用同一对分录；(b) 交易 `amount=1`，分录各 1000。
- 实测:
  ```
  ----- 3 两条交易共用 id → 分录被复制两份
    ok=true added=2 …
    → 借方合计=700（备份原意只有 100）分录行=4
  ----- 8 交易 amount=1，分录各 1000
    ok=true added=1 …
    → 列表显示 1，报表按分录算 1000（两份数据永久不一致）
  ```
  （基线库里原本有 200+300=500 的借方，所以 700 里多出来的正是这 200。）
- 影响: 报表走分录、列表走 `transactions.amount`，两边永久不一致且都"看起来正常"；重复 id 导致同一笔钱被记两遍。这种错账用户很难发现，却会污染资产负债表与利润表。
- 建议修法: preflight 增加 `Set` 检查交易 id 与分录 `(transactionId, direction, amount)` 的重复；强校验 `Σdebit == Σcredit == tx.amount`（容差 0.005），不一致直接拒整批。

### [P1] 恶意备份能把 5000 个伪造科目塞进账本（0 笔交易也照收），其中 `is_system=1` 的还能扛过「恢复出厂设置」
- 位置: `src/pages/settings/import-pipeline.ts:169-223`（`ensureBackupSubjects` 直接按备份里的 `isSystem` 落库，`import-pipeline.ts:210`）、`import-pipeline.ts:746-773`（`planned` 为空也照样补依赖实体）、`src/pages/settings/factory-reset.ts:129-136`（只删 `is_system = 0`）
- 攻击方式: 备份里放 `transactions: []` + 5000 条 `subjects`；再来一条 `isSystem: 1` 的科目，然后调 `resetAllData`。
- 实测:
  ```
  ----- 6 transactions=[] + 5000 个伪造科目
    ok=true added=0 skipped=0 failed=0 createdSubjects=5000 117ms
    → 库里多出 5000 个科目，快照 180 KB → 476 KB

  ----- 3. 恶意备份（is_system=1 / 5000 个伪造科目）→ 重置后的残留
    重置前科目=146 → 重置后科目=146（预置 146）
    残留: [{"code":"EVILX","name":"来自恶意备份的科目","isSystem":1}, …] … 共 51 行
  ```
- 影响: (1) 一次性把科目选择器/科目树塞满垃圾，正常记账被淹没（5000 条只要 117ms，1M 条也就几十秒）；(2) `is_system=1` 的注入行**穿越"清空全部数据"**，用户重置后仍看到攻击者写下的科目名——违反"恢复出厂设置"的承诺。
- 建议修法: 备份导入时强制 `is_system = 0`（系统科目只允许 `seed` 产生），并对 `subjects/accounts` 段设条数上限（如 500/100）；`resetAllData` 改为"全表清空后重新 seed 系统科目"，不再用 `is_system=0` 做条件。

### [P1] 导出的 CSV 有公式注入（`=cmd|' /C calc'!A0` 原样落盘），桌面端打开即触发
- 位置: `src/services/excel-export.service.ts:108-116`（拼行）、`excel-export.service.ts:211-216`（`escapeCsv` 只处理 `,` `"` `\n`）
- 攻击方式: 让科目名/备注带上公式前缀（一条恶意备份或一次复制粘贴即可），导出 CSV，用 Excel/WPS 打开。
- 实测:
  ```
  | ﻿日期,交易方式,二级科目,金额,账户,对方账户,备注
  | 2026-11-01,支出,=cmd|' /C calc'!A0,300.00,现金,,午饭300
  | 2026-11-01,支出,=cmd|' /C calc'!A0,200.00,现金,,@SUM(1+1)
  含公式前缀的单元格数: 2
  escapeCsv 是否做了 ' 前缀中和: 否
  ```
- 影响: 用户导出-打开这条最常用的链路，成了"账本内容 → 办公软件执行"的通道（DDE/外部引用）。攻击者只需要让你导入一份账本或复制一条备注。
- 建议修法: 值以 `= + - @ \t \r` 开头时前置 `'`（或 `\t`），并对 `txDate`/金额列也走同一函数。

### [P1] Electron：preload 把「任意 SQL」直接暴露给渲染进程（无白名单、无参数校验），生产构建还留着 DevTools 菜单、并且没有 CSP
- 位置: `electron/preload.js:3-13`、`build/electron-main.cjs:49-55`（`db-execute` 直接 `db.run(sql, params)`）、`build/electron-main.cjs:57-73`、`build/electron-main.cjs:145-154`（`role: 'toggleDevTools'`）、`build/electron-main.cjs:196-200`（`nodeIntegration:false` / `contextIsolation:true` 这两项是对的）
- 攻击方式: 真 `electron.exe` 加载 `dist/` 产物 + `--remote-debugging-port`，在**锁着的**渲染进程里调 `window.electronDB.*`。
- 实测:
  ```
  typeof require = undefined      typeof process = undefined      typeof electronDB = object
  插入伪造交易 = undefined
  回读         = [{"n":3,"s":1038887.88}]
  删掉 tags 表  = undefined ；sqlite_master 里还有 tags 吗: 0
  删掉 PIN 的两行（锁失效）= undefined ；app_settings 剩余 = [{"key":"db_version"}]
  多语句一次执行 = "ok"   （PRAGMA foreign_keys=OFF; BEGIN; DELETE FROM transactions; COMMIT;）
  交易还剩 = [{"n":0}]
  控制台: warning: Electron Security Warning (Insecure Content-Security-Policy) … no Content Security Policy set
  ```
- 影响: `nodeIntegration:false` 挡住了"直接 RCE"，但没挡住"整库读写删"。渲染进程里任何代码执行点（生产版 DevTools 菜单、被替换的 `dist`、将来任何一处 `v-html`/第三方脚本）都等于账本的 root 权限：可读全部备注、可 `DROP TABLE`、可把 PIN 删掉。目前没找到 XSS sink（全仓无 `v-html`/`innerHTML` 拼用户数据，`uni-shim.ts:89` 只拼固定文案），所以这是"能力过宽"而非"已可利用"。
- 建议修法: 生产构建里删掉 `toggleDevTools`（用 `isDev` 判断）并显式设 CSP（`default-src 'self'; script-src 'self'`）；preload 只暴露仓储级操作（`listTransactions/getTransaction/insertTransaction`…）或"按语句白名单+参数"的接口，不要暴露裸 SQL 与 `PRAGMA`。

---

## 三、P2

### [P2] XLSX 导出遇到控制字符就产出非法 XML，整份报表打不开
- 位置: `src/services/excel-export.service.ts:203-209`（`xmlEscape` 只转 `& < > "`）
- 攻击方式: 备注里放 `\u0001\u0008`，导出 xlsx（实为 XML Spreadsheet 2003），用 Python 的 XML 解析器验。
- 实测:
  ```
  xmlEscape 只处理 & < > " —— 0x01/0x08 原样写进 XML: 是
  XML parse: FAILED -> ParseError not well-formed (invalid token): line 6, column 570
  control byte at 824 context: b'ata></Cell><Cell><Data ss:Type="String">\x01\x08 坏字符</Data><'
  ```
- 影响: 一条脏备注（可来自备份/粘贴）让这次导出白做，且用户只会看到"文件已损坏"。
- 建议修法: `xmlEscape` 里剔除/替换 XML 1.0 非法码位（`\x00-\x08\x0B\x0C\x0E-\x1F`），或改用 `ss:Type="String"` 前先做白名单清洗。

### [P2] 导出文件名不净化：`startDate` 是自由文本输入框，能直接拼出 `../`、引号、换行
- 位置: `src/pages/settings/export.vue:9`（`el-input`，无格式校验）、`export.vue:233/238`、`src/pages/settings/export-utils.ts:22-25`（`buildExportName` 原样拼接）
- 实测:
  ```
  startDate="../../../Users/Public/evil" → transactions_../../../Users/Public/evil_20261128-014853-521.csv
  startDate="a\"b"                       → transactions_a"b_20261128-014853-521.csv
  startDate="x\ny"                       → transactions_x\ny_20261128-014853-521.csv（文件名里带换行）
  ```
- 影响: Web/桌面端 `a.download` 会被浏览器净化；Android 端把该字符串直接交给 `Filesystem.writeFile({ path: filename, directory: Documents })`（`export.vue:151`），插件侧只是拼路径。**是否真能穿越出应用目录未在真机验证**（本机无 Android 设备/模拟器，卡在这里）。即便不穿越，也足以产生畸形文件名导致写入失败或与预期目录不符。
- 建议修法: `startDate` 走日期选择器 + 白名单正则；`buildExportName` 内统一 `replace(/[\\/:*?"<>|\x00-\x1F]/g,'_')` 并限制长度。

### [P2] 「恢复出厂设置」是白名单式清理：将来任何一张未列入清单、且外键指向 `transactions` 的表都会让它 100% 失败
- 位置: `src/pages/settings/factory-reset.ts:30-48`（`RESET_TABLE_ORDER`）、`factory-reset.ts:121-126`
- 攻击方式: 在库里加一张 `coupon_usage(transaction_id REFERENCES transactions(id))` 并放一行，然后调 `resetAllData`。
- 实测:
  ```
  抛错: FOREIGN KEY constraint failed
  重置前 transactions=2 journal_entries=4 accounts=1
  重置后 transactions=2 journal_entries=4 accounts=1 subjects=95
  → 是否半清空: 否（整体回滚，库是完好的）
  ```
  （好消息：事务边界是对的，失败后**没有**半清空的库；`docs/FIX-SUMMARY.md` 里"重置在任何有分录的库上 100% 失败"那类事故不会复现。）
- 影响: 一旦后续版本新增从表而忘记登记，重置功能整块失效，用户只会看到"重置失败: FOREIGN KEY constraint failed"。
- 建议修法: 不要用清单，而是从 `sqlite_master` + `PRAGMA foreign_key_list` 动态求拓扑序删除（或临时 `PRAGMA foreign_keys=OFF` + 清表 + 重建），并对 `is_system=1` 的科目也一并清空后重新 seed（见 P1）。

### [P2] 快照损坏时 `init()` 会抛错（这点是对的），但 App 把它吞掉并照常进入"准备就绪"，用户看到的是一个空账本
- 位置: `src/database/sqlite-h5.ts:63-75`（抛"账本数据损坏，已停止启动以免覆盖原数据"）、`src/App.vue:128-132`（`catch { status.value = 'ready' }`）
- 实测:
  ```
  1 非 base64: init() 抛出 → 「账本数据损坏，已停止启动以免覆盖原数据：Invalid character」
  2 合法 b64 但不是 SQLite 文件: init() 抛出 → 「file is not a database」
  3 旧 JSON 数组格式但字节非法: init() 抛出 → 「file is not a database」
  旧快照仍在 localStorage 里：234844 字符（这一点是对的，没有被覆盖）
  ```
- 影响: 这条精心写的错误信息**永远到不了用户眼前**：`bootstrap` 捕获后渲染正常外壳，首页/报表各页再各自 `getDatabase()` 失败 → 一片 ¥0.00。用户会以为"账本被清空了"，而真正的处置（保留原文件、提示导出/修复）没有发生。（Electron 端更直接：主进程 `initDatabase()` 抛错 → 窗口根本不出现，同样没有任何提示。）
- 建议修法: 给 App 增加 `status='error'` 分支，展示原始错误 + "数据文件被保留，请先导出/联系支持"；Electron 主进程 `initDatabase` 失败时用 `dialog.showErrorBox`。

### [P2] 隐私：每次启动都会静默请求 Google Fonts（无后端、无遥测，但这是一条外发请求）
- 位置: `index.html:12-21`（`preconnect` + `fonts.googleapis.com` 样式表，`media="print"` 只是不阻塞渲染，**照样会下载**）、`dist/index.html:12-21`（产物里同样存在）
- 实测:
  ```
  dist/index.html:12:    <link rel="preconnect" href="https://fonts.googleapis.com">
  dist/index.html:16:    href="https://fonts.googleapis.com/css2?family=DM+Mono…&family=Noto+Serif+SC…
  dist 里其余外部域名：https://capacitorjs.com / https://element-plus.org / https://github.com / https://vuejs.org / http://www.w3.org
  （以上均为库内注释/文档链接，不构成运行时请求）
  ```
  全仓唯一 `fetch` 是 `src/pages/settings/import.vue:88` 的 `fetch(file)`（本地选中的文件），没有 `uni.request`/`XMLHttpRequest`/`sendBeacon`/`WebSocket`。
- 影响: 账本内容不外发（这点没问题），但"纯本地"的 App 每次冷启动都会把 IP、时间、UA、Referer 送给 Google；国内网络下还是个超时源。
- 建议修法: 把字体子集打进 `public/` 并 `@font-face` 本地引用，删掉 3 个 `<link>`。

### [P2] 应用锁只在冷启动生效：后台切回不重锁，错误次数只影响文案
- 位置: `src/App.vue:104-133`（只在 `bootstrap` 里 `requestPinUnlock`）、`src/stores/security.ts:284-302`（`attempts` 只用来拼提示，无延迟/无锁定/无退避）
- 实测: `连打 2000 次错误 PIN：49 ms（0.02 ms/次），全程无尽锁、无延迟`；`grep` 全仓只有 `sqlite-capacitor.ts:81` 注册了 `visibilitychange`（用于落盘），没有任何"回前台重新验证"的逻辑。
- 影响: 锁的实际涵义是"启动锁"。用户把 App 留在后台交给别人，屏幕一亮就是账本；UI 上也没有"错误 N 次后等待"的门槛（对真人手输影响不大，但对"能跑脚本"的场景等于零成本，见 P1）。
- 建议修法: `visibilitychange`→hidden 记时间戳，回前台超过 N 分钟或总是要求重验；`submitPinAttempt` 加 `1s,2s,4s…` 指数退避并把计数持久化到 `app_settings`。

### [P2] 备份的 `version` / `format` 都可省略：任何 JSON 数组都会被当作 v1 备份接受
- 位置: `src/pages/settings/import-pipeline.ts:329-344`（`format` 缺失不报错；`version` 缺失/`null` 视为 v1）、`import-pipeline.ts:346-361`（只要求有 `transactions` 数组）
- 实测:
  ```
  11 version=null   ok=true added=1
  11 format 缺失     ok=true added=1
  11 version="2"    ok=true added=1     ← 字符串也认
  11 version=3      ok=false 「不支持的备份格式版本「3」」
  ```
- 影响: `format/version` 只是提示性字段，起不到"这张文件确实来自本 App"的作用；跨版本兼容是好事，但意味着导入入口对"任意 JSON"开放（配合 P1 的种种缺校验，这是那条链的第一环）。
- 建议修法: 至少要求 `format === 'finbook-backup'`（v1 老备份也补一个 `format` 判定或用 `journalEntries` 结构特征白名单），`version` 只接受数字。

### [P2] preflight 与写入阶段的契约不一致：预校验说"能进"，事务里必然抛"无法映射到目标库科目"
- 位置: `src/pages/settings/import-pipeline.ts:426-436`（校验 `subject_id` 在**目标库**里存在即可）vs `import-pipeline.ts:249-255`（写账户时只认 `subjectMap.idMap` / 备份科目 `code`，查不到就 `throw`）
- 实测:
  ```
  导入账户: ok=false createdAccounts=0 issues=[{"row":-1,"message":"写入失败，已整体回滚：账户 1010101 无法映射到目标库科目（备份 subject_id=1）"}]
  ```
  （同一份数据把 `subjects` 段补上 → `ok=true createdAccounts=2`。）
- 影响: 只要备份带了 `accounts` 但 `subjects` 段没覆盖被引用的 id，就稳定得到"预校验全过 + 写入整体失败"的矛盾体验；本 App 自己导出的备份不受影响（自带 `subjects`），但手工整理/第三方生成的备份会撞上。
- 建议修法: 两处共用同一个解析函数：`resolveSubjectId(backupId | code)`，preflight 用它算出真实目标 id 并写进 `planned`，写入阶段不再二次猜测。

### [P2] 巨量备份会把主线程按秒级冻住（预校验是纯同步），且快照尺寸线性爆炸
- 位置: `src/pages/settings/import-pipeline.ts:320-654`（`preflightImport` 全同步）、`import-pipeline.ts:747-773`（逐条 `await insert`）
- 实测:
  ```
  10 万条 preflight（纯同步）：289ms，issues=0 planned=100000
  10 2 万笔交易 + 4 万条分录：891ms；快照 6.54 MB；按此线性外推 100 万笔 ≈ 45s，快照 ≈ 327 MB
  5 note = 1MB 字符串：ok=true，单条让快照 180 KB → 1156 KB
  ```
- 影响: 100 万条时 `preflight` 约 3 秒白屏（进度条永远停在 0，因为它在这之后才更新），随后 45 秒写入 + 327MB 快照 → 先撞 P0 的配额、再撞内存（`db.export()` + base64 全量复制）。
- 建议修法: 分片 `await`/`setTimeout(0)` 让出主线程；设条数与总字节上限（如 5 万条 / 20MB 快照）并提前拒绝；进度按处理条数真实回报。

### [P2] `account_type` 无白名单校验：`"Cash"`（大小写不同）能导入，余额方向直接反向
- 位置: `src/pages/settings/import-pipeline.ts:265`（`accountType` 原样落库）、`src/repositories/account-repo.ts:13-21`（`ASSET_ACCOUNT_TYPES` 精确匹配，其余一律当负债）
- 实测:
  ```
  正常现金（account_type="cash"，isAsset=true）余额 = 100
  大写C的现金（account_type="Cash"，isAsset=false）余额 = -100
  账户列表页的余额: [{"name":"现金",…,"balance":-500},{"name":"正常现金",…,"balance":100},{"name":"大写C的现金","type":"Cash","balance":-100}]
  ```
- 影响: 同样的"进账 100"，因为一个字母的大小写，资产账户变成负数。这类错账不会报错、不会告警，只会让报表慢慢失真。
- 建议修法: 导入时按 `ACCOUNT_UPDATABLE_COLUMNS` 同款白名单校验 `account_type`（并可 `toLowerCase()` 归一），非法值拒绝整批。

---

## 四、实测为「安全」的部分（负面结果，避免下一位审查员重复劳动）

| 攻击 | 结果 |
|---|---|
| 把外部值拼进 SQL | **未发现**。全仓 `SELECT/INSERT/UPDATE/DELETE` 的动态部分只有表名/列名，且表名来自常量（`migrations.ts:150-183`、`factory-reset.ts:80/124` 来自 `RESET_TABLE_ORDER` 与 `sqlite_master`）；列名走白名单（`account-repo.ts:24-37/98-116`、`transaction-repo.ts:103-116`）。值一律走 `?` 绑定。 |
| 备注里塞 `'); DROP TABLE transactions;--` | 安全落库为普通文本，表结构完好：`transactions 表还在=true; 落库 note="'); DROP TABLE transactions;--"` |
| 原型污染（`__proto__` / `constructor`） | **不可污染**。`JSON.parse` 后 `__proto__` 是自有属性，但 `preflightImport` 只读不写、所有落库字段是显式重建的新对象：`({}).polluted=undefined | Object.prototype.polluted=undefined` |
| 科目树环（`parent_id` 互指） | **造不出来**。`ensureBackupSubjects` 按 level 升序插入、父级只从 `codeMap` 取，环上第二个节点拿到的是 `null`：`[{"code":"C1","parentId":null},{"code":"C2","parentId":96}]` |
| 导入覆盖/清空既有数据 | 不会。全 INSERT + 多重集去重，失败整体回滚：`11 version=3 → ok=false … transactions: 2 → 2` |
| 第三道确认词 | 只认一字不差的 `确认清空`（`trim` 后）：`"确认清空"=true`、`"确认空清"=false`、`null/undefined/123` 全 false |
| `sortField` 注入 | `saved_reports.sort_field` 只被存储/展示，未拼进任何 SQL（`saved-report.service.ts` 全参数化）—— 目前安全，但这是个"以后别拿来拼 ORDER BY"的雷。 |
| 账本外发 | 除 Google Fonts 外无任何运行时外发（全仓无 `uni.request`/`XHR`/`sendBeacon`/`WebSocket`；`fetch` 仅用于读本地选中的备份文件）。 |
| Electron 渲染进程 RCE | 未打通。`typeof require=undefined`、`typeof process=undefined`（`nodeIntegration:false` + `contextIsolation:true` 生效），`electronDB` 只能发 SQL，`sql.js` 无真实文件系统 → 拿不到任意文件/命令执行。 |
| 事务中途 `export()` | 被正确跳过（`txDepth>0` 时 `flush()` 直接返回，COMMIT 后补落盘），实测事务内/后快照字节一致。 |

---

## 五、结论

这个 App 的账务内核（分录、余额、期间、软删除、迁移）在 `REVIEW-A/B` 之后确实硬了不少：我按攻击者思路打的那些经典破坏面（SQL 拼接、原型污染、树环、导入半写入、重置半清空）**一个都没打穿**。真正的问题集中在两处产品承诺上——**"应用锁"** 和 **"数据不会丢"**。

### 必须修（按顺序）

1. **应用锁不挡视图（P0）**：`App.vue` 的 `locked` 分支落进了渲染页面那条路。这条不修，"应用锁"这四个字在设置页里就是误导。改模板 + 各页 `onShow` 守卫，一行改动级别。顺手把 `readPinState` 改成 fail-closed（缺 `hash`/`salt` 就拒绝启动），否则锁永远可以被"少一行数据"关掉。
2. **落盘失败静默（P0）**：`finbook:save-failed` 事件没人听、`saveFailed` 没人读。至少要有一个全局红色状态条 + 阻止继续记账的硬门槛。这条是"用户以为有、其实没有"的备份心理，比任何漏洞都更容易造成真实损失。
3. **导入的数值与一致性校验（P1）**：金额上下界、交易金额 = 分录金额、id 唯一、`is_system` 强制 0、`account_type` 白名单、条数/字节上限。现在这份 preflight 只挡住了"明显畸形"，挡不住"看起来合法但会污染报表"的数据。
4. **CSV 公式注入（P1）**：一行 `escapeCsv` 前缀处理，成本极低；不做的话，"导出→Excel"是唯一一条从账本内容到代码执行的通道。
5. **Electron 能力收窄（P1）**：生产版去掉 DevTools 菜单、加 CSP、preload 别暴露裸 SQL。`contextIsolation` 已经对了，别让它白做。

### 可以接受的风险（及为什么）

- **6 位 PIN + 单轮 SHA-256 能被 1 秒穷举**：接受，但要**改文案**。这是一个纯离线、单用户、无账号的个人记账本；真正的边界是"设备物理安全"。攻击者要爆破，前提是已经能读到 `localStorage`/`accounting.db`——而账本本身是**明文 SQLite**，能读到快照的人根本不需要 PIN。所以在这里上 Argon2 只是给"已经拿到数据的人"多加 1 秒，收益极低。真正值得做的是把数据本身加密（PIN 派生密钥），那是产品定位问题，不是 bug。现状的合理定位：**防偷看，不防取证**。
- **快照是明文 base64**：同上，属于"本地无后端"的固有代价。只要不假装它是加密的，可以接受。
- **`localStorage` 5MB 上限 / 约 2.8 万笔的容量**：接受，但**必须**把 P0 的失败提示补上，并在导入/记账时给出"剩余容量"预警。个人账本一年 3000 笔，够用十年；问题从来不是上限，而是撞上限时不吭声。
- **导入没有二次确认、直接写库**：接受。用户的意图就是"导入"，多重集去重 + 整批回滚已经把"半截导入"挡住了；再加一道确认只会让恢复备份变烦。前提是上面的校验补齐。
- **Google Fonts 外发**：接受（不涉及账本数据），但建议本地化——这是"离线 App"里唯一一处需要联网的路径，收益（一个衬线字体）远小于代价（国内首屏超时 + 隐私姿态不一致）。
- **重置时未列入清单的从表导致失败**：接受现状（整体回滚、库完好、有明确报错），但**下一版加表时**记得同步 `RESET_TABLE_ORDER`，或者干脆改成动态拓扑删除。

### 附：本次未验证/验不到的部分

- **Android 真机行为**（`Filesystem.writeFile` 的 `../` 是否真穿越、Capacitor 端配额与文件落盘失败的真实提示）：本机无 JDK/Android SDK/设备，只到代码与路径字符串层面，已在对应 P2 里标注。
- **GPU 爆破速度**：只测了本机 CPU（0.94s/10^6）。单轮 SHA-256 在 GPU 上会快两个数量级以上，但本机没有可复现条件，不写具体数字。
- **`db.export()` 在超大库（>300MB）上的失败形态**：只在 32k 笔（5.5MB 快照）内实测过正常；一次夹具里出现过 `disk I/O error`，但无法在干净环境复现（怀疑是我同进程多实例造成的内存压力），故未作为产品缺陷上报。
- **浏览器真实配额**：`5,000,000 字符` 是按 Chrome 公开口径在 `localStorage` 桩里建的模型（`setItem` 超限即抛 `QuotaExceededError`，与浏览器行为一致），**没有在真机 Chrome 里跑到真实溢出**。快照字节数、失败后的代码路径（吞异常、无人监听、写入继续）都是实测的；只有"第几笔开始溢出"这个数字依赖该模型。
