# R1 · 发布门槛与发布流程审查

> 审查者：独立审查（未参与 build/CI/Android 实现）
> 对象：`D:\accounting app`，HEAD `3414120`（master）
> 立场：**只信自己跑出来的输出**。只读产品代码，所有探针在 `tmp-r1/`（`tmp-*/` 已被 .gitignore 覆盖）。
> 环境：Windows / Node 24.15 / vitest 3.2.4 / 本地 `android/` 是 `cap add` 的真实产物（gitignored 但存在于工作区）。
> 未执行：`vite build`、electron、`cap sync`、git commit（Lead 正在驱动真 electron 验收）。
> 基线（Lead 给的，11-28 03:41 冻结时）：`npx vitest run` = 73 files / 1042 passed / 1 skipped；`npx tsc --noEmit` = 0 error。
> **我审查期间（11-30 00:2x）的实测**：`tsc` 仍 0 error；`vitest` = 73 files / **1033 passed / 9 failed / 1 skipped（1043）** —— 红的两处都不在产品代码，见 §8。
> `dist` mtime 11-28 03:41（≥ 最新非测试源码 03:35）。

---

## 1. 一句话结论

**有条件可发布。**
应用本身（功能 + 数据层）已经到「能给真人用」的水平：迁移实测可回滚、库结构升级幂等、产物无外链、备份格式带版本号。
但**发布工程还差三件硬事**：正式签名（现在只有 debug 签名，先发出去就永久锁死增量升级）、`versionCode` 单调性（现算法会算出"降级"）、CI 没有测试门禁。
**在这三件补齐前，不要把 `release/FinBook-1.1.0-debug.apk` 发给别人** —— 那不是"先发再说"，而是把首次分发改成一次性：以后换正式签名，所有已装用户必须卸载重装、账本全丢。

---

## 2. 阻塞项（会阻止发布）

| # | 严重度 | 现象 | 复现证据 | 影响 | 建议修法 | 工作量 |
|---|---|---|---|---|---|---|
| **B1** | **P0** | 当前唯一交付物是 **Android Debug 签名**的 APK；仓库 **0 个 Release**，Actions artifact 90 天已过期 | `release/FinBook-1.1.0-debug.apk` 二进制里含字符串 `Android Debug` 与 `APK Sig Block 42`（脚本见 §6-E4）；`docs/RELEASE.md` §0「已有 Release：无」「13 次构建 artifact 已过期」；workflow `:94-98` 在没配 `ANDROID_KEYSTORE_BASE64` 时**只打 warning 就退回 debug 签名**，且 tag 推上去照样发布 | 直接把 debug 版发出去 → 以后切正式 keystore 时签名不一致，**所有已装用户必须卸载重装（数据全丢）**；这条不可逆。另外 debug 证书是公开的，任何人有同包名即可签名冒充 | ① 先 `keytool` 生成固定 keystore（`docs/RELEASE.md` §2 已有命令）；② 配 4 个 Secret；③ **tag 之前**在 CI 里加硬门禁：`KEYSTORE_BASE64` 为空且 `refs/tags/v*` 时 `exit 1`（现在是软 warning）；④ 跑一次 `v1.1.1` 验证 Release 页 + 直链 | **S** |
| **B2** | **P0** | `versionCode` 由版本号数字**拼接**得到，**不单调**：`1.0.10 → 1010`，而 `1.1.0 → 110` | 复刻 workflow `:23` 公式的实测输出：`[R1 A1] versionCode: 1.0.10 → 1010；1.1.0 → 110（倒退 900）` | 一旦出现 `x.y.10` 这类版本号，下一个正常版本会被 Android 判为**降级安装**（`INSTALL_FAILED_VERSION_DOWNGRADE`），用户装不上更新，只能卸载（丢数据）。同时它也是「旧 App 打开新库」的唯一现实入口（见 §3-Q2） | 版本号不再参与运算：加显式 `"androidVersionCode": 1110` 字段，或直接用 `${{ github.run_number }}`（单调、天然递增），`versionName` 仍取 `package.json` | **S** |
| **B3** | **P1** | CI **只跑 `tsc`，不跑测试** | workflow 全文只有 `npm run typecheck`（`:40`）；grep `npm test|vitest run|npm run test` = 无命中；实测打印 `[R1 B4b] CI 跑测试？ false` | 仓库有 **1042 条**测试（含借贷平衡、期间隔离、软删除、迁移幂等这些"错了就是错账"的不变量），但**一条都不是发布门禁**。任何回归都能静默打进 APK | 在 typecheck 后加 `run: npm test`；先按现状跑一遍确认绿（本地 1042 passed / 1 skipped）。若担心耗时，可只跑 `src/__tests__/` 全量（当前 ~20s） | **S** |
| **B4** | **P1** | tag 与 `package.json.version` **没有一致性校验**，Release 的 tag 名与资产名可以不一致 | workflow 里 `tag_name: ${{ github.ref_name }}`（`:160`）而资产名 / Release 标题取 `package.json`（`:140,159`）；全文无任何 tag↔version 比较：`[R1 B4b] tag↔version 一致性校验？ false` | 打 `v1.2.0` 但忘了改 `package.json`（仍 1.1.0）→ 发布页显示 **v1.2.0 标签 + FinBook-1.1.0.apk**；`docs/RELEASE.md` 主推的直链 `releases/latest/download/FinBook-<version>.apk` **404**。而这条直链是"发给别人"的唯一入口 | tag job 里加一步：`[ "v$VERSION" = "$GITHUB_REF_NAME" ] || { echo "::error::tag 与 package.json 版本不一致"; exit 1; }` | **S** |
| **B5** | **P1** | 应用**图标与启动图是 Capacitor 默认素材**（蓝白 logo），且 `splash.png` 实际是 **JPEG 内容套 .png 扩展名** | 本机 `cap add` 产物 `android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png`（192×192，蓝白交叉箭头＝Capacitor logo，见下图）、`drawable-port-xxxhdpi/splash.png` 1280×1920 **JPEG**；`strings.xml` 的 `app_name` 是模板的 `FinBook`（这个恰好对） | 装到手机上，桌面图标是"框架默认图标"、启动第一屏是白底蓝色 Cap 标志，第二屏才是 `index.html` 里的米色「FinBook」。第一印象直接决定"这是不是个正经 App"，也容易和别的 Capacitor App 撞图标 | 出 48~512 的图标 + 启动图（米色 `#F2EFE9` + 「FinBook」），**因为 `android/` 被 gitignore，必须写进 CI**：把素材放 `resources/`，CI 里 `cp` 覆盖 `mipmap-*`/`drawable-*`（或接 `@capacitor/assets`） | **M** |
| **B6** | **P1** | `android:allowBackup="true"`（模板默认，CI 未改） | 本机模板 `android/app/src/main/AndroidManifest.xml` 第 5 行 `android:allowBackup="true"`；CI 只 `sed` 了 versionCode/versionName，没有任何 manifest patch（`build-apk.yml:84-87`） | ① **隐私**：整套账本（`Directory.Data/accounting.db` + localStorage 里的 base64 快照）会进 Google 云备份，用户不知情；② **一致性**：换机恢复会把旧库原样灌进新版本，若期间 schema 变过，就是"旧数据 + 新代码"的越界组合 | CI 里 patch：`android:allowBackup="false"`（并在 RELEASE.md 明说"换机只能靠 App 内导出"）；或用 `fullBackupContent` 白名单只备份必要项 | **S** |
| **B7** | **P1** | **没有任何崩溃/错误落盘**：无 `window.onerror`、无 `unhandledrejection`、无 Vue `errorHandler`；Electron 无 `render-process-gone`/`crashReporter`；App 内导出不含诊断信息 | grep `src/**` + `build/*.cjs`：只有 `vitest-setup.ts` 里有 `unhandledRejection`（测试用）；`crashReporter|render-process-gone|诊断|diagnostic` 命中 0 处业务代码。启动失败只停在 veil 页显示一句 `String(e)`（`App.vue:185-193`） | 用户（或你自己）反馈"数据不对/打不开"时，**没有任何可取证的东西**：没有日志、没有版本号、没有 schema 版本、没有行数。只能让对方重装/猜测。对一个"账本"类 App，这是运维底线问题 | ① 全局 error handler → 追加写 `localStorage['finbook_error_log']`（环形 50 条）；② 设置页加「导出诊断信息」（app 版本 / `schemaStatus()` / 各表行数 / 最近错误）；③ Electron 主进程挂 `render-process-gone` 写文件 | **M** |

> 图标实测（本机 `cap add` 产物，非我生成）：
> `mipmap-xxxhdpi/ic_launcher.png` → 白底蓝色交叉箭头（Capacitor 默认 logo）；`drawable-port-xxxhdpi/splash.png` → 白底同一个蓝 logo，且文件头是 JPEG。

---

## 3. 逐条回答（A1–C9，只写结论 + 证据）

| 问 | 结论 | 证据 |
|---|---|---|
| **A1 版本四处是否一致** | **一处为准（`package.json`），另三处是"派生 + 覆盖"**。`package.json` = `1.1.0` 是唯一真源；`capacitor.config.json` **没有** version 字段；`android/app/build.gradle` 模板默认 `versionCode 1 / versionName "1.0"`，由 CI 两条 `sed` 覆盖成 `110 / "1.1.0"`；CI 的 code 由 `version.split('.').join('')` 推出（**有 B2 的单调性缺陷**）。**本地手动 `cap sync` 出的包是 versionCode 1**，不会被任何人发现 | `package.json:3`；`capacitor.config.json`（全文 203B，无 version）；`android/app/build.gradle` grep 到 `versionCode 1` / `versionName "1.0"`；`build-apk.yml:19-26,83-87` |
| **A2 升级能不能覆盖安装** | **同签名能覆盖安装且数据保留**（Capacitor 的 `Directory.Data` 不随 APK 替换清空）；**debug→release 切换 = 必须卸载重装 = 数据全没**（B1）。`versionCode` 单调性靠 CI 公式（有 B2 缺陷）。**旧版 App 打开新版库**：Android 正常途径装不上降级包；但 H5/Electron 侧可能发生 —— 实测 `runMigrations` 看到 `current >= DB_VERSION` **直接 return**（没有"库比 App 新"的守卫），旧代码继续在 v3 结构上跑；旧口径写 `amortization_schedules.l3_subject_id`（科目 id）会被 FK 挡住 → `[R1 A2] 旧口径写入 → FOREIGN KEY constraint failed`，属**大声失败**，不会静默写坏。版本号不会被旧版降级写回（实测把版本改成 99 再跑迁移，仍是 99） | `tmp-r1/r1-probes.test.ts` A2 三条：①升级到 v3 后重复跑迁移 no-op、`deleted_at` 仍在；②`version=99` 时 `runMigrations` resolves、版本仍 99；③旧口径插入被 FK 拒 |
| **A3 迁移失败兜底** | **有事务、无备份**。注入"重建 recurring_rules 时抛错"实测：整段回滚（版本仍 v1、5 笔数据不变、没有 `_new` 半成品表、`transactions` 没有 `deleted_at`），**再跑一次成功**（幂等 → 用户重启自愈）。但迁移前**不备份旧库**（去注释后扫 `migrations.ts`：无 `backup`/`copyFile`/`snapshot`/`Filesystem` 调用）。所以：崩溃/磁盘满 → 安全（事务）；**迁移逻辑本身有 bug 并 COMMIT → 没有回滚点** | `[R1 A3] 去注释后与「备份」相关的代码行 = 无`；回滚断言全绿；`migrations.ts:327-342` 整段在 `db.transaction` 内、`writeVersion` 在最后 |
| **B4 CI 逐条** | 触发：`push` to `main/master` + `tags v*` + `workflow_dispatch`；门禁：**只有 typecheck**（B3）；签名：secret 为主、缺失退 debug（B1）；失败阻断：APK 找不到 / 相对路径校验失败都 `exit 1` ✓；APK 真能产出：**历史上 13 次成功**（`docs/RELEASE.md`），本机 APK 里确有 `assets/public/index.html` + `sql-wasm.wasm`（534 entries）；artifact 留存：默认 90 天、无 `retention-days`；密钥泄漏：**没有** —— 上传段只有 APK + `.sha256`（实测 `[R1 B4b] upload-artifact 的 path 段 = … path: \| apk, apk.sha256`），keystore 只落在 runner 工作区 | `build-apk.yml` 全文；APK 内容扫描脚本见 §6-E4 |
| **B5 android/ 被 gitignore 的代价** | **所有手工 Android 配置都是"一次性"的**。每次 CI 都 `npx cap add android` + `cap sync` 重新生成，只有两步 `sed`（versionCode/versionName）+ 追加 signing 块会活下来；所以 **allowBackup、图标、启动图、应用名、targetSdk、额外权限、networkSecurityConfig、proguard、FileProvider 白名单** 任何本地修改都进不了 CI。CI 的 sed 只匹配 `versionCode .*` / `versionName .*` 两个简单行——对着模板实测能匹配（`versionCode 1`、`versionName "1.0"`），**可靠但极窄**。现状：`targetSdk 36 / minSdk 24 / compileSdk 36` 就绪 ✓；`FileProvider` 就绪 ✓（`androidx.core.content.FileProvider` + `@xml/file_paths`）；权限只有 `INTERNET` ✓（导出走私有目录 + 分享面板，不需要存储权限）；`allowBackup=true` ✗（B6）；图标/启动图默认 ✗（B5） | 本机模板：`variables.gradle`、`AndroidManifest.xml`、`res/xml/file_paths.xml`、`res/values/strings.xml`；`build-apk.yml:75-87` |
| **B6 首装体验** | **首装没有任何引导跳转**：`bootstrap()` = 开库 → 读 PIN（未设 → 直接 ready）→ 渲染 `/pages/index/index`。首页空状态是「暂无交易记录 / 点击上方按钮开始记下第一笔账」+ 三个大按钮；**首次资产初始化只靠设置页顶部一条 banner**（「检测到尚未完成资产初始化」）。启动画面是"Android 原生白底 Cap 图 → 米色 FinBook `#splash` → App"，两个 splash 视觉不连续（B5）。首帧时间**未验证**（不能起 electron/真机） | `App.vue:154-194`；`src/pages/settings/index.vue` 的 `showSetup` banner；`src/pages/index/index.vue` 空状态 |
| **B7 标识与合规** | 包名 `com.finbook.app`（模板 + `capacitor.config.json` 一致 ✓，但**从未在 Play 注册过**，别人若抢注同名包无法上架）；图标 ✗（B5）；**无 README / 无 LICENSE / 无隐私说明**（`git ls-files` 里只有 `CHANGELOG.md` 和 `docs/*.md`），而仓库是 **public** 且要对外分发 APK；**产物零外链** ✓（`dist/index.html` 只有 `./assets/`，assets 里唯一出现的域名是 `www.w3.org` 命名空间与 Element Plus/Vue/Capacitor 的**文档链接字符串**，无 Google Fonts、无统计、无 Sentry；`fonts.gstatic`/`analytics`/`sentry` 命中 0） | `[R1]` dist 扫描见 §6-E3；`git ls-files` 无 README/LICENSE |
| **C8 可运维性** | **最弱的一环**：无日志、无崩溃记录、无诊断导出（B7）；备份格式**有版本号**（`BACKUP_FORMAT='finbook-backup'`, `BACKUP_VERSION=2`, 导入支持 `[1,2]`）✓，但不含 `edit_history`/`app_settings`（好处：PIN 哈希不随备份外泄；代价：换机后 PIN 不恢复、"已完成初始化"靠"有账户"推断 ✓）。**换机恢复事实上只有一条路**：App 内「设置 → 导出 JSON」→ 分享出去 → 新机导入（Android 云备份那条路是 B6 的意外副作用，不可依赖也说不清） | `src/pages/settings/export-utils.ts:128-191`；`import-pipeline.ts:22-23`；`App.vue:185-193` 只有 veil 报错 |
| **C9 数据落盘位置** | Android：`Directory.Data/accounting.db`（App 私有目录）+ localStorage 快照 → **卸载/清数据即全删**；Electron：`<Documents>/个人账本/accounting.db`（用户可见、会被 OneDrive 同步）——所以卸载/清数据对桌面端不影响，但也意味着"删了 `个人账本` 文件夹 = 删账本"；H5：`localStorage['accounting_db_*']` → 清浏览器数据即丢 | `sqlite-capacitor.ts:8,53`；`build/electron-main.cjs:374`；`sqlite-h5.ts:7,96,179`。卸载行为属平台保证，**未在真机实测** |

---

## 4. 非阻塞项（发布后该补）

| # | 严重度 | 事项 | 证据 | 建议 |
|---|---|---|---|---|
| N1 | P2 | **迁移前无快照**：只有事务保护，没有"升级前先存一份旧库" | `[R1 A3]` 扫描无备份调用 | 版本号前进时，在 `runMigrations` 前把快照另存到 `localStorage['backup_pre_migration_vN']`（Electron 存 `accounting.db.bak`），保留一份，跨版本失败时可人工救 |
| N2 | P2 | **桌面端没有打包链路**：`package.json` 无 `electron-builder`/`forge`、无 `build:electron` 脚本、无 `electron-builder.yml` | `node -e` 读 scripts = `{test, test:watch, typecheck}`；根目录无打包配置 | 若桌面只对你自己，可不做；若要给别人，需 `electron-builder` + 签名/公证（Win 未签名会有 SmartScreen 警告） |
| N3 | P2 | **仓库卫生**：公开仓库里跟踪了 `accounting-app.zip`（882 KB 旧快照，含 `.claude/settings.local.json`）、`tmp-add.vue`（88 KB）、`design-preview.html`、`design-inject.css`、`tmp-*.log/png`；`.claude/settings.local.json` 也被跟踪 | `git ls-files accounting-app.zip design-preview.html tmp-add.vue design-inject.css` 均有输出；`git ls-files .claude` 含 `settings.local.json` | 清出仓库、加 `.gitignore`；`.local.` 这类本地文件不该提交 |
| N4 | P2 | **CI 无 concurrency / 无 cache 失效管理**：每次 push 都构建（13 次历史），并发 tag 可能互相覆盖同 artifact 名 | `build-apk.yml` 无 `concurrency:` | 加 `concurrency: {group: apk-${{ github.ref }}, cancel-in-progress: true}`；artifact 名带上 run number |
| N5 | P2 | **artifact 90 天过期**，且没有"发布后保留策略"：真正对外的是 Release（永久），但历史构建产物会消失 | `docs/RELEASE.md` §0 | 每次发版都走 tag → Release；不要把 artifact 当分发渠道 |
| N6 | P2 | **备份里混入已删交易的分录**：`export-utils.ts` 用 `transactions WHERE is_deleted = 0`，但 `journal_entries` 全量导出 | `export-utils.ts:176-177` | 导出时按同一批交易 id 过滤分录（省体积、少隐私面）。导入侧已经按交易分组、多余的孤儿分录自然被丢弃，**不会坏数据** |
| N7 | P2 | **首次引导偏弱**：初始化入口只在设置页 banner，首页空状态没有"去初始化"的引导 | 见 B6 证据 | 首页空状态加一个「三步开始：设账户 → 记第一笔 → 看报表」卡片，或在未初始化时把 banner 提到首页 |
| N8 | P2 | **`splash.png` 扩展名与内容不符**（JPEG 存成 .png） | 文件头实测 JPEG | 出图时保持真实格式（B5 一起做掉） |
| N9 | P2 | **`capacity.config` 的 `SplashScreen` 段没有对应插件**：配置了 `plugins.SplashScreen` 但 `@capacitor/splash-screen` 不在依赖里 | `package.json` 依赖清单；`capacitor.config.json` | 要么加插件并用它做"启动图 → 首帧"的接管，要么删掉这段死配置（现状靠 `index.html` 的 `#splash` + `__hideSplash()`） |

---

## 5. 未验证清单（只读环境下无法确认，别当结论）

1. **当前这版 workflow 在 GitHub 上能不能跑绿** —— 只读环境不能触发 Actions。证据只到"历史 13 次成功 + 本地 typecheck 0 error + lockfile 一致"。
2. **APK 真机安装 / 覆盖升级 / 降级被拒** 的实际行为 —— 需要真机 + `adb install -r` / `apksigner verify`，本机没有设备。
3. **签名方案**：本机 APK 只确认含 `Android Debug` 字符串与 v2、v3 签名块（`APK Sig Block 42`），**没有 apksigner 证书指纹**，无法给出 SHA-256 摘要核对。B1 的"debug"结论基于字符串 + RELEASE.md 自述 + 文件名三重一致，不是证书级验证。
4. **首帧时间 / 白屏时长**：`#splash` 到 Vue mount 的实测耗时（不能起 electron / 真机）。
5. **Android 卸载或"清除数据"是否真的删掉 `Directory.Data`** —— 平台保证，未实测。
6. **`allowBackup=true` 是否真把库带进 Google 云备份** —— 需要真机 + 登录 Google 账号 + 备份/恢复往返。
7. **targetSdk 36（Android 16）的 edge-to-edge/手势条适配** 在真机上的表现 —— 只有静态配置证据（`variables.gradle`），没有视觉验证。
8. **桌面端生产包**：`dist` 是冻结产物，我没重跑 build；Electron 打包链路不存在（N2），所以"桌面分发包"这一形态未验证。
9. **备份→清库→导入的端到端可操作性**：单元/集成测试覆盖了管线，但"分享面板 → 微信/文件管理器 → 再导回来"的真机路径没跑过。

---

## 6. 证据附录（可复现）

### E1 版本与 CI 数字
```
$ node -e "…复刻 build-apk.yml:23…"        # tmp-r1/r1-probes.test.ts A1
[R1 A1] versionCode: 1.0.10 → 1010；1.1.0 → 110（倒退 900）
$ npx vitest run --config tmp-r1/vitest.config.ts
 ✓ A1 ×3 · A2 ×3 · A3 ×2 · B4 ×3 · B4b ×3   → 14 passed
```

### E2 迁移 / 旧库
```
[R1 A2] PRAGMA foreign_keys = [{"foreignKeys":1}] subjId = 46 accId = 1
[R1 A2] amort DDL = CREATE TABLE "amortization_schedules" ( … FOREIGN KEY (l3_subject_id) REFERENCES accounts(id) )
[R1 A2] 旧口径写入 amortization_schedules → FOREIGN KEY constraint failed
[R1 A3] 去注释后与「备份」相关的代码行 = 无
```

### E3 产物外链 / 相对路径
```
$ grep -nE '(src|href)="/assets/' dist/index.html      → 无命中
$ grep -nE '(src|href)="\./assets/' dist/index.html
<script type="module" crossorigin src="./assets/index-B5QtZJZA.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-BldicGJu.css">
$ Select-String dist/assets/*.js -Pattern 'fonts\.googleapis|gstatic|sentry|google-analytics|umami|posthog|mixpanel|cdn\.jsdelivr|unpkg'  → 0 命中
$ dist 里的外部域名：13× www.w3.org（XML 命名空间）、element-plus.org / capacitorjs.com / vuejs.org（错误提示里的文档链接字符串）
$ dist/**/*.map 数量 → 0
```

### E4 APK 体检（`release/FinBook-1.1.0-debug.apk`）
```
SHA256 = 1192458FF87DFFCF35BBE5750DF5D4640601A08699FF1F2664DF0B2B05006646   （与 docs/RELEASE.md §5 逐字一致）
zip entries = 534
assets/public/index.html ✓   assets/public/sql-wasm.wasm ✓   classes{,2..7}.dex ✓   AndroidManifest.xml ✓
二进制字符串：'Android Debug' = true   'CN=' = true   'APK Sig Block 42' = true   'androiddebugkey' = false
```

### E5 Android 模板（本机 `cap add` 产物，非我生成）
```
variables.gradle:      compileSdk 36 / targetSdk 36 / minSdk 24
app/build.gradle:      applicationId "com.finbook.app" / versionCode 1 / versionName "1.0"
AndroidManifest.xml:   android:allowBackup="true"   <uses-permission INTERNET>   androidx…FileProvider ✓
res/mipmap-*/ic_launcher.png → Capacitor 默认蓝白 logo（192×192 预览已核对）
res/drawable-port-xxxhdpi/splash.png → 1280×1920，文件头 JPEG
```

### E6 CI 关键行
```
build-apk.yml:3-7     触发：push(main/master) + tags v* + workflow_dispatch
build-apk.yml:37-40   唯一门禁：npm run typecheck
build-apk.yml:89-98   无 KEYSTORE_BASE64 → warning + 退回 debug 签名（tag 上也会照发）
build-apk.yml:135-144 产出 FinBook-<version>.apk + .sha256
build-apk.yml:146-153 upload-artifact：只有 apk + sha256（无 keystore、无源码）
build-apk.yml:155-169 tag → action-gh-release（draft:false / prerelease:false）
无 npm test、无 tag↔version 校验、无 concurrency
```

---

## 7. 如果只能修 3 件事

1. **B1 正式签名 + tag 发布跑通**（并把"缺 keystore 时拒绝发布"变成硬失败）。
   这条是**唯一不可逆**的：先发 debug 版 = 永远放弃增量升级。做完它，才有资格谈"发 1.1.1 给别人"。
2. **B2 `versionCode` 单调**（改 run_number 或显式字段）。
   这是**未来某天会突然拦住所有老用户升级**的定时炸弹，且修复成本 3 行。
3. **B3 CI 加 `npm test` 门禁**（顺带 B4 的 tag↔version 校验）。
   应用现在的质量靠 1042 条测试托着；不进 CI 等于没有。这两步加起来 10 行 YAML，却能把"发出去的包跑过测试"变成事实而不是期望。

> 若还有第 4 件：**B7 崩溃/诊断落盘** —— 它是"发布后能不能自救"的唯一依赖，缺了它，前面三件都只是把风险推给下一次事故。

---

## 8. 审查期间观察到的并行红（非产品缺陷，但影响"发布门禁"的可信度）

审查期间（11-30 00:2x）全量跑出 **9 failed / 1033 passed / 1 skipped**，两处都与产品代码无关：

| 文件 | 现象 | 根因（已定位） |
|---|---|---|
| `src/__tests__/WE-review-a.test.ts`（我上一轮写的） | `expected 11 to be 10`、`expected 9900 to be 9000` | **日历腐烂**：用例用 `monthsAgo(11,1)` 造数据，然后断言"已到期 10 期"。11-28 时本月末（11-30）还属未来 → 10 期；**11-30 当天月末到期 → 11 期**。产品代码（`src/services/*`）`git status` 干净，不是回归 |
| `src/__tests__/WJ-tx-batch.test.ts`（另一位 agent 在写） | `executed = 40`（断言 20）、persists 计数不符 | 同一类时间漂移 + 该文件仍在并行改造中（fixture 条数随当月到期期次变化） |

**对发布的含义**：这两处不影响 APK 本身（CI 也不跑测试），但它们说明——**测试对"今天是哪天"敏感**。一旦把 `npm test` 加进门禁（B3），就会出现"月末发布莫名变红"的误报。建议：
1. 受影响的用例显式注入"今天"（`generatePendingItems(now)` 这类入口已经有了），或把断言改成由日期算出来的期望值；
2. CI 里用 `TZ=Asia/Shanghai` 固定时区（现在是 runner 默认 UTC，跨零点跑会和本地差一天）。

我本轮只读，未修这两处测试。

---

*本报告所有探针在 `tmp-r1/`（`r1-probes.test.ts` + `vitest.config.ts`），未修改 `src/**`、`build/**`、`package.json`、`.github/**`、`android/**` 任何文件。*

---

# R1-fix · 可自动化项的修复记录（2026-11-30）

> 范围：B1 的一半（缺 keystore 硬失败）、B2、B3、B4、B6、P2（concurrency / retention / 文档）。
> 不做的：**B1 的正式 keystore 本身**（需要 Lead 生成并配置 Secret）、**B5 图标**（需要设计稿）。

## 改了什么

| 项 | 文件 | 改法 |
|---|---|---|
| **B2** | 新增 `build/version.cjs`；`.github/workflows/build-apk.yml` | `versionCode = major*10000 + minor*100 + patch`，每段必须 ≤ 99、必须三段数字，否则 fail；CI 改为 `node build/version.cjs code "$VERSION"`，删掉 `split('.').join('')` |
| **B1（一半）** | `build-apk.yml`「Configure release signing」 | **tag 构建缺任一 keystore secret → `exit 1`**，错误信息里写明"换签名必须卸载重装、账本会丢"；分支/dispatch 才允许 debug，且产物名/artifact 名带 `-debugkey` 后缀 |
| **B3** | `build-apk.yml`「Test gate」 | typecheck 之后、`vite build` 之前加 `npm test`（`set -o pipefail` → 失败即阻断）；`TZ=Asia/Shanghai`；`skipped > 1` 阻断（基线是 `WG2-db-concurrency` 的 electron e2e）；`timeout-minutes: 15`（job 级 40） |
| **B4** | `build/version.cjs` + `build-apk.yml`「Verify tag == package.json version」 | `check-tag`：tag 必须是 `v<semver>`，且逐字等于 `package.json.version`，否则 fail；非 tag 构建跳过 |
| **B6** | `build-apk.yml`「Harden AndroidManifest」 | `sed` 把 `allowBackup="true"` 改成 `"false"`，再 `grep -q` 断言改成功，否则 `exit 1` |
| **P2** | `build-apk.yml` | 加 `concurrency: {group: apk-${{ github.ref }}, cancel-in-progress: true}`；artifact `retention-days: 30`；Release 步骤加 `fail_on_unmatched_files: true` |
| **P2** | `docs/RELEASE.md` | 新增「发布前 checklist（每次发版逐条打勾）」+ §2.5 versionCode 规则；更正 §0/§1/§2/§6 里关于 90 天 artifact、debug 回退、`allowBackup=true` 的旧描述 |
| 测试 | 新增 `src/__tests__/WG5-version.test.ts`（18 条） | versionCode 精确值/单调性/非法输入/`checkTag`，外加对 workflow 的静态断言（防回退） |

## 验证（本地实跑）

**① CLI**
```
$ node build/version.cjs 1.1.0            → 1.1.0 → versionCode 10100
$ node build/version.cjs code 1.10.0      → 11000
$ node build/version.cjs code 2.0.0       → 20000
$ node build/version.cjs code 10.0.0      → 100000
$ node build/version.cjs code 1.9.0       → 10900
$ node build/version.cjs check-tag v1.1.0 1.1.0   → OK … exit=0
$ node build/version.cjs check-tag v1.2.0 1.1.0   → exit=1（消息含两边版本号）
$ node build/version.cjs code 1.1         → exit=1（格式非法）
$ node build/version.cjs code 1.1.100     → exit=1（patch 段超过上限 99）
```

**② 单测** `npx vitest run src/__tests__/WG5-version.test.ts` → **18 passed**
（含 `1.10.0` vs `2.0.0` 的旧算法反例：`legacy(1.10.0)=1100 > legacy(2.0.0)=200` 断言为真）

**③ workflow 结构 + 每段 shell 语法**
```
$ python tmp-r1/check_workflow.py
YAML OK   steps: 19   concurrency: {group: apk-${{ github.ref }}, cancel-in-progress: True}
job timeout-minutes: 40
bash syntax failures: 0      ← 13 个 run 块逐个 bash -n
```

**④ 步骤逻辑实跑（不是静态断言）** `python tmp-r1/run_step_logic.py` → **cases: 20, failed: 0**
在 `tmp-r1/ws/` 里搭了假工作区（伪 `android/`、`vitest.log`、`npm` stub）把脚本真的跑一遍：
- tag + 缺 secret → `exit 1`，输出含「卸载重装」「账本」；
- 分支 + 缺 secret → `exit 0` + `enabled=false` + `apkSuffix=-debugkey`；
- tag + 四个 secret → `exit 0`、gradle 被追加 signingConfigs、keystore 落地；
- `check-tag` 一致/不一致/非 tag 三条路径；
- `allowBackup` 改成功；模板不含该属性 → `exit 1`；
- 测试门禁：1 skip 通过 / 4 skip 阻断 / 有 failed 阻断；
- APK 命名：release → `FinBook-1.1.0.apk`，debug → `FinBook-1.1.0-debugkey.apk`。

**⑤ 类型检查** `npx tsc --noEmit` → **0 error**

## 只能"静态正确 + 单测覆盖"的部分（**没有跑过真实 CI**）

改的是 workflow，本地无法触发 GitHub Actions。以下**未验证**，别当成已跑通：

1. Actions 上真实的 YAML 语义（`concurrency`、`retention-days`、`fail_on_unmatched_files` 的行为）；
2. `android-actions/setup-android` 装 `platforms;android-36` 在当前 runner 镜像上是否仍可用；
3. `cap add android` 生成的模板里 `allowBackup="true"` 是否仍是这个写法（若模板改了，我加的 `grep` 断言会 `exit 1` —— 这是**有意**的失败而非静默通过）；
4. 测试门禁在 CI 上的真实耗时与 `npm test` 输出格式（我按 vitest 3.x 的 `Tests  … | N skipped (M)` 行解析；格式变了会 `exit 1` 并提示"没解析到汇总行"）；
5. Release 步骤在 tag 上的完整链路（资产名、sha256、说明渲染）。

**另外（重要）**：截至本次提交，仓库全量测试是 **1190 passed / 10 failed / 1 skipped（82 files）**。
失败全部来自并行改造：`WA-migration.test.ts`(9，WP-A 的迁移链) 与 `WE-depreciation.test.ts`(1，DP-04 的"末期倒挤"断言随 `depreciation.service.ts` 的并行修改漂移成 `[333.33,333.33,333.33]`)。
**这正是 B3 门禁想要的效果** —— 在它们变绿之前，tag 发布会失败。合并顺序上请先让测试全绿，再打 tag。
（`npx tsc --noEmit` 在本次提交时是 **0 error**。）

## 仍未做（需要 Lead 决策）
- **B1 的 keystore**：`keytool` 生成 → 4 个 Secret → 之后第一次 `v*` tag 才会产出正式签名包。
- **B5 图标/启动图**：等设计稿；届时把素材放 `resources/` 并在 CI 里 `cp` 覆盖 `mipmap-*` / `drawable-*`（因为 `android/` 被 gitignore）。

