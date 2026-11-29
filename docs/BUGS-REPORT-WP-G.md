# WP-G 构建与平台 —— 修复报告

日期：2026-11-28 · 负责 agent：`wp-g-platform` · 任务：`task-6`（BF-01 ~ BF-08）

写作用域内的文件改动清单：

| 文件 | 改动 | 对应 |
|---|---|---|
| `vite.config.ts` | 新增 `base: './'` + 说明注释 | BF-02 |
| `build/electron-main.cjs` | 新增 `INDEX_HTML` 常量指向 `../dist/index.html`；两处 `loadFile` 改用它；入口缺失时打印明确日志 | BF-01 |
| `package.json` | 补 `"main": "build/electron-main.cjs"`；新增 `"typecheck": "tsc --noEmit"`；`devDependencies` 加 `typescript@5.9.3`、`@dcloudio/types@3.4.32`；4 个 `@capacitor/*` 从 `^x.y.z` 改为精确版本 | BF-01 / BF-06 / BF-07 |
| `capacitor.config.json` | 删掉 `android.permissions`（非法键）与 `android.allowMixedContent`；`server.androidScheme` 改回 `https` | BF-03 / BF-04 |
| `index.html` | Google Fonts 改异步加载（`media="print" onload="this.media='all'"` + `<noscript>`）；`#splash` 字体栈本地化 | BF-05 |
| `.github/workflows/build-apk.yml` | SDK 装 `platforms;android-36 build-tools;36.0.0`；新增「Verify relative asset paths (BF-02)」守门步骤；`cap add` 前打印解析到的 Capacitor 版本（tag Release + keystore 签名逻辑原样保留） | BF-06 / BF-02 |
| `build/electron-main.cjs.map` | 删除（121KB，含 sql.js 全量源码） | BF-08 |
| `build/.gitignore` | 新建，忽略 `*.map` | BF-08 |
| `src/__tests__/WG-build-config.test.ts` | 新建，36 条断言锁死上述配置 | 全部 |

**第二轮追加（审查 A + 两条遗留，2026-11-28，详见 §6）**

| 文件 | 改动 | 对应 |
|---|---|---|
| `build/electron-main.cjs` | 抽 `REQUIRED_PRAGMAS` + `applyPragmas(db)`；`initDatabase()` 与 `saveDatabase()`（`export()` 之后）两处都调 | BF-09（审查 A，P0） |
| `electron/main.mjs` | 文件头加 DEAD CODE 横幅 + grep 证据 + 已知缺陷清单（未删除） | §6.2 |
| `index.html` | 新增**仅 dev 生效**的 8s splash 兜底（`http+loopback` 或 `?splash-debug`），生产行为不变 | §6.4 |
| `build-app.cjs` → `build-app.legacy.cjs` | 改名 + 头部「已废弃/勿执行」警告，不再可能被误跑覆盖 `dist/index.html` | §6.3 |
| `src/__tests__/WG-build-config.test.ts` | 36 → **50** 条断言（新增 PRAGMA 调用顺序+行为验证、dev-only 兜底、legacy 脚本、CI typecheck 门禁） | 全部 |
| `.github/workflows/build-apk.yml` | 新增「Type check (BF-07)」步骤（`tsc` 收敛到 0 error 后升级为门禁） | BF-07 |
| `docs/BUGS.md` | 新增 BF-09 行（P0），与 DB-06 交叉引用 | BF-09 |

---

## 1. BF-06 的版本证据（不是拍脑袋写 36）

来源：`node_modules/@capacitor/cli/assets/android-template.tar.gz`（@capacitor/cli 8.3.4 自带模板）

```text
# variables.gradle
minSdkVersion = 24
compileSdkVersion = 36
targetSdkVersion = 36
androidxWebkitVersion = '1.14.0'
...

# build.gradle（顶层）
classpath 'com.android.tools.build:gradle:8.13.0'

# gradle/wrapper/gradle-wrapper.properties
distributionUrl=https\://services.gradle.org/distributions/gradle-8.14.3-all.zip
```

对照原 workflow 只装 `platforms;android-34 build-tools;34.0.0` → `:capacitor-android` 编译期找不到 `android.jar`（API 36）。
workflow 里 Java 21 + AGP 8.13 + Gradle 8.14.3 的组合是兼容的，因此只改 SDK 包版本，不动 JDK。

同一份模板里的 `app/src/main/AndroidManifest.xml` **只有 `android.permission.INTERNET`** —— 这也是 BF-03 的实证：`capacitor.config.json` 里的 `android.permissions` / `MANAGE_EXTERNAL_STORAGE` 从未进入 manifest，无论在配置里写什么都不会被应用。

---

## 2. BF-03 之后导出怎么走（导出路径策略）

结论：**不再申请任何外部存储权限，导出写到 App 私有目录，再用系统分享把它送出去。**

现状（`src/pages/settings/export.vue:99-118`、`src/pages/settings/security.vue:94-129`，属 WP-F 作用域，本包只记录不改）：

1. 先 `Filesystem.requestPermissions()`，再尝试 `Directory.ExternalStorage`；
2. 失败才降级到 `Directory.Data`。

这套「先要权限」的写法在 Capacitor 8 + Android 11+ 上是死路：

- `Directory.ExternalStorage` 需要 `MANAGE_EXTERNAL_STORAGE`（全盘访问）或至少 `WRITE_EXTERNAL_STORAGE`，而 manifest 里两者都没有 → 必然失败；
- 而 `MANAGE_EXTERNAL_STORAGE` 需要 Google Play 的敏感权限申报，个人分发也要求用户手动去「所有文件访问」页面授权，体验极差；
- 更关键的是：**ledger 数据本来就在 `Directory.Data`**（`src/database/sqlite-capacitor.ts:39,120`），导出到 `Download/` 只是「把它递到用户手里」这一步的便利。

推荐实现（WP-F / 后续单独立项，需要加依赖 `@capacitor/share`）：

```ts
// 1) 写到私有目录，不需要任何权限
const info = await Filesystem.writeFile({
  path: `export/${filename}`,
  data: bytesOrString,
  directory: Directory.Data,
  recursive: true,
})
// 2) 通过系统分享面板交给用户（微信 / 邮件 / 存到文件）
const uri = await Filesystem.getUri({ path: `export/${filename}`, directory: Directory.Data })
await Share.share({ title: filename, url: uri.uri, dialogTitle: '导出账本' })
```

降级顺序建议：`Share.share()` → 失败则 `showModal` 里显示私有目录绝对路径（用户可用文件管理器 / `adb pull` 取），**不再尝试写外部存储**。

Web / Electron 端行为不变（浏览器下载 / `dialog.showSaveDialog`）。

> `docs/RELEASE.md` §6 与 §0 里「导出写到 `Download/FinBook/`」的说法已同步改成私有目录 + 分享。

---

## 3. BF-07：`tsc --noEmit` 首次全量结果

命令：`npx tsc --noEmit`（typescript 5.9.3，`tsconfig.json` 未改动）

> **第二轮复测（2026-11-28 00:38）**：`npx tsc --noEmit` → **0 error，exit 0**。下面 19 条已被各自 owner 收敛，
> 因此 `typecheck` 已从「只加脚本」升级为 CI 门禁（`.github/workflows/build-apk.yml` 的「Type check (BF-07)」步骤）。
> 下表保留首次结果作为历史记录。

- 结果：**19 个 error，退出码 2**。远没到「几百个」的量级，说明代码整体类型尚可，问题集中在测试文件里对 `unknown` 的断言。
- 本包新增的 `src/__tests__/WG-build-config.test.ts`：**0 error**。
- 这 19 个都不在 WP-G 写作用域内，按纪律**未修改**（含 `src/database/sqlite-h5.ts` 与别人正在并行改的测试文件）。修完后再把 `typecheck` 接进 CI 门禁。

清单（`文件(行,列)`）：

| # | 位置 | 错误 | 归属 |
|---|---|---|---|
| 1-4 | `src/__tests__/coverage-gaps.test.ts:78,80,178,204` | TS2571 / TS2339 `unknown` / `{}` | WP 测试作者 |
| 5-11 | `src/__tests__/platform-db.test.ts:94,127,199,207,211,232,241` | 假 DB 的 mock 签名与真实方法不一致 | WP-A |
| 12 | `src/__tests__/recurring-service.test.ts:188` | TS2571 `unknown` | WP-E |
| 13-15 | `src/__tests__/services.test.ts:109,341,364` | TS2571 / TS18046 `unknown` | WP-C |
| 16-18 | `src/__tests__/WF1-pin-security.test.ts:195,199,249` | TS2339 `PinState.legacy` 不存在 | WP-F1 |
| 19 | `src/database/sqlite-h5.ts:47` | TS2552 `Cannot find name 'IDatabase'` | WP-A（Lead 已修的持久化文件） |

（第 18 条在我开工的基线里只有 195/199 两处，249 是并行 agent 刚加的行，随其提交收敛。）

`tsconfig.json` 里 `types: ["@dcloudio/types", "vite/client"]` 引用的 `@dcloudio/types` 此前**并没有安装**，这次一并补进 devDependencies —— 否则 `tsc` 第一条就会报 TS2688。

---

## 4. 验证输出（真实控制台）

```text
$ npx vite build
...
dist/assets/index-CRVyInan.js                 1,142.23 kB │ gzip: 374.95 kB
(!) Some chunks are larger than 500 kB after minification. ...
✓ built in 9.48s
```

`dist/index.html`（构建产物，节选）：

```html
<script type="module" crossorigin src="./assets/index-CRVyInan.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-D220sqLN.css">
```

BF-02 验收点：`./assets/...`，不再是 `/assets/...`。
`dist/` 下另有 `sql-wasm.wasm`（来自 `public/`），`sql.js` 的 `locateFile: f => f` 用相对 `document.baseURI` 解析，`file://.../dist/index.html` → `file://.../dist/sql-wasm.wasm`，仍然命中。

```text
$ npx vitest run src/__tests__/WG-build-config.test.ts
✓ src/__tests__/WG-build-config.test.ts (36 tests) 11ms
Test Files  1 passed (1)
     Tests  36 passed (36)
```

CI 里同一验收点由 `.github/workflows/build-apk.yml` 的「Verify relative asset paths (BF-02)」步骤强制检查（出现 `/assets/` 直接 `::error::` + exit 1；找不到 `./assets/` 也失败）。

---

## 5. 作用域外发现（未改，留档）

1. ~~`build-app.cjs` 会覆盖 `dist/index.html`~~ → 已处理，见 §6.3（改名 `build-app.legacy.cjs` + 文件头废弃警告 + 测试锁死）。
2. **`electron/main.mjs` 与 `build/electron-main.cjs` 是两份重复的主进程** → 已在 §6.2 用 grep 证据确认是死代码，文件头加了 DEAD CODE 标记（未删除）。
3. **`electron/` 下 15 个 `test-*.mjs/cjs` 探针文件**（`test-bind.mjs`、`test-exports.cjs` …）是调试期残留，跟发布物无关，建议清出仓库。
4. **`electron/launcher.cjs` 的逻辑和 `main` 字段重复**：它 `spawn(electron.exe, ['--remote-debugging-port=9224', build/electron-main.cjs])`，也就是永远带着调试端口。将来做发布版时应改走 `electron .`（走 `package.json.main`），把调试端口留在 dev 脚本里。
5. **`@capacitor/share` 尚未安装**：BF-03 的导出改造（§2）需要它。当前没有网络依赖问题，`npm i @capacitor/share@8.x` 与其它 Capacitor 包版本对齐即可。
6. **`capacitor.config.json` 的 `plugins.SplashScreen.launchShowDuration: 0` 需要 `@capacitor/splash-screen` 才生效**，该包未安装 —— 目前首屏其实是 `index.html` 里手写的 `#splash`。不冲突（手写 splash 在 Vue 挂载后由 `window.__hideSplash()` 移除），但配置项本身是装饰性的，后续装包或删配置二选一。
7. ~~`#splash` 没有超时兜底~~ → 已加**仅 dev 生效**的兜底，见 §6.4（生产行为不变）。

---

## 6. 审查 A（数据层）追加修复 —— 2026-11-28 第二轮

### 6.1 BF-09（P0）Electron 主进程落盘后 PRAGMA 归零

WP-A 的实测链路成立，已在 `build/electron-main.cjs` 修复：

```js
const REQUIRED_PRAGMAS = ['PRAGMA foreign_keys=ON']   // 与 sqlite-h5.ts 同一份清单

function applyPragmas(target) {
  for (const pragma of REQUIRED_PRAGMAS) target.run(pragma)
}

async function initDatabase() {  // ... db.run('PRAGMA journal_mode=WAL'); applyPragmas(db) }
function saveDatabase() {
  const data = db.export()
  applyPragmas(db)               // ← 新增：export() 换连接，PRAGMA 已归零，必须紧跟重设
  /* ...写文件 */
}
```

用真实 `sql.js`（`node_modules/sql.js`，非 mock）跑出的前后对照：

```text
[修复前] init 后 foreign_keys = 1
[修复前] export() 后 foreign_keys = 0
[修复前] 第二次落盘后 foreign_keys = 0
[修复前] FK OFF 状态下插入孤儿行 → true          ← 外键完全失效
[修复后] init 后 foreign_keys = 1
[修复后] export() + applyPragmas 后 foreign_keys = 1
[修复后] FK ON 状态下插入孤儿行 → blocked: FOREIGN KEY constraint failed
[修复后] 连续 3 次 export+applyPragmas 后 foreign_keys 始终为 1 → true
```

影响面复述（因为它是 P0）：`db-execute` / `db-insert` 每条非事务语句之后都会调 `saveDatabase()`，所以**进程启动后的第一条写操作就把 `foreign_keys` 关掉了**，此后 Electron 端所有事务外的写入都不受外键保护 —— 而 h5 / capacitor / app 三端 `applyPragmas()` 都在 flush 之后重设，属于平台不一致。

测试锁：`src/__tests__/WG-build-config.test.ts` 的「审查 A（数据层）」4 条断言 —— `REQUIRED_PRAGMAS` 含 `foreign_keys=ON`、`applyPragmas` 遍历清单、**`saveDatabase()` 里 `applyPragmas` 的下标必须大于 `db.export()`**、`initDatabase()` 也走 `applyPragmas`、且全文不得出现裸 `db.run('PRAGMA foreign_keys=ON')`。谁都别想再把它挪到 export 之前或退回 init 里设一次。

### 6.2 `electron/main.mjs` 死代码确认（未删，已标注）

引用检查（全仓库 grep，排除 `node_modules/ dist/ release/ .git/`）：

```text
$ grep -rn "main\.mjs"
  docs/BUGS-REPORT-WP-G.md        （我自己的报告）
  src/__tests__/WG-build-config.test.ts（我自己的测试，读文件做断言）

$ grep -rn "electron/main"
  electron/test-sub.mjs:3:  'electron/main',   ← 这是 await import('electron/main')，
                                                  探测 electron npm 包的子路径，不是本文件

$ grep -rn "launcher\.cjs|electron-main"
  electron/dev.sh:29:  VITE_DEV_PORT=$PORT node "$(dirname "$0")/launcher.cjs"
  electron/launcher.cjs:6: const mainEntry = path.join(__dirname, '..', 'build', 'electron-main.cjs')
  package.json:5: "main": "build/electron-main.cjs"
```

结论：**没有任何入口加载 `electron/main.mjs`**。处理方式：不删（避免在审查 diff 里制造大段删除），在文件头加 DEAD CODE 横幅 + 已知缺陷清单 + 指向 `build/electron-main.cjs`，并写明上面这份 grep 证据。要清掉的话一条 `git rm electron/main.mjs` 即可，不阻塞任何人。

### 6.3 `build-app.cjs` → `build-app.legacy.cjs`

选的是「改名 + 文件头废弃警告」（Lead 给的第一个选项）。改名前确认无执行引用：

```text
$ grep -rn "build-app"（排除 node_modules/dist/release/.git）
  .claude/settings.json:276: "Bash(\"D:/nodejs/node.exe\" \"d:/accounting app/build-app.cjs\")"   ← Bash 权限白名单条目，不执行
  docs/BUGS-REPORT-WP-F2.md:99,101                                                                ← WP-F2 的报告正文
  docs/BUGS-REPORT-WP-G.md:143                                                                    ← 本报告正文

$ node -e "...JSON.parse(package.json).scripts"  → { test, test:watch, typecheck }  ← 无 build-app
```

处理：

- 文件改名为 `build-app.legacy.cjs`，头部 6 行注释写明「已废弃 / 勿执行 / 会覆盖 `dist/index.html` / 包内无 scripts 引用」；
- 唯一残留引用是 `.claude/settings.json` 的 Bash 白名单（属 `.claude/`，不在 WP-G 写作用域，未改；它只是"允许自动执行"的白名单，不会自己跑，且旧文件名已不存在 → 该条目自然失效）；
- 测试锁：`build-app.cjs` 不存在、`build-app.legacy.cjs` 存在且头部含「已废弃/勿执行/dist/index.html」、`package.json.scripts` 无一条匹配 `build-app`。

### 6.4 `#splash` 的 dev-only 超时兜底

生产行为**完全不变**（Lead 要求：不掩盖真实错误）。`index.html` 里新增一段 classic inline script：

```js
var isHttp = location.protocol === 'http:';
var isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
var isDevLike = (isHttp && isLoopback) || location.search.indexOf('splash-debug') !== -1;
if (!isDevLike) return;
setTimeout(function() {
  if (!document.getElementById('splash')) return;
  console.error('[FinBook][dev] 8s 内 Vue 未挂载，强制移除 splash。……#app 子节点数 = N');
  window.__hideSplash();
}, 8000);
```

为什么不用 `import.meta.env.DEV`：这段是 classic inline script，vite 不会替换 `import.meta.env`；改成 `<script type="module">` 则会被 vite 抽成一个额外 chunk（为一个调试兜底多一次请求不值得）。所以用运行时可判定的等价条件：

| 运行形态 | protocol / hostname | 命中？ |
|---|---|---|
| vite dev（5173） | `http:` / `localhost` | ✅ 兜底生效 |
| Electron dev（`VITE_DEV_PORT`） | `http:` / `localhost` | ✅ 兜底生效 |
| 生产 Electron | `file:` / `''` | ❌ 不命中 |
| 生产 Capacitor | `https:` / `localhost` | ❌ 不命中（protocol 不是 `http:`） |
| 手动 `?splash-debug` | 任意 | ✅ 显式开启 |

测试锁：兜底存在且带 `console.error`、被 `isDevLike` 包住、`if (!isDevLike) return;` 在 `setTimeout` 之前、判定条件必须是 `isHttp && isLoopback`（file:// 与 https://localhost 都不满足）。

### 6.5 第二轮验证输出

```text
$ npx vitest run src/__tests__/WG-build-config.test.ts
 ✓ src/__tests__/WG-build-config.test.ts (50 tests) 86ms      ← 36 → 50（新增 14 条审查 A / 遗留项断言）

$ npx vite build
✓ built in 6.16s    (exit 0)
dist/index.html:
  <script type="module" crossorigin src="./assets/index-BIgONt5j.js"></script>
  <link rel="stylesheet" crossorigin href="./assets/index-D220sqLN.css">
（dev 兜底脚本原样保留在 dist，且仍是 isDevLike 包住的形式）

$ npx tsc --noEmit   → exit 0（0 error，第二轮已收敛，已挂 CI 门禁）

$ npx vitest run          （全量，2026-11-28 00:40 快照）
 Test Files  1 failed | 38 passed (39)
      Tests  1 failed | 640 passed (641)
 FAIL  src/__tests__/WE-depreciation.test.ts > DP-03 ...
```

全量里那 1 条红是 **WP-E 的 `depreciation.service.ts` 正在并行编辑**（该文件 mtime 00:39:31，就在我这轮全量跑动的同一秒；
同一时刻 `import-pipeline.ts` 也在写，导致我 00:39:30 那次快照出现 15 条红，几分钟后收敛到 1 条）。
本轮开工前的干净快照是 `Test Files 38 passed (38) / Tests 624 passed (624)`。
WP-G 触碰的文件（`vite.config.ts` / `build/` / `electron/` / `index.html` / `package.json` / workflow / `build-app.legacy.cjs` /
本测试文件）与折旧、导入管线无任何交集，`WG-build-config.test.ts` 在全量里 50/50 绿。

---

## 7. 第三轮：REVIEW-E 的 P1 —— Electron 能力收窄（task-11 / BF-10）

### 7.1 做了什么（组合拳，四项全上）

| 层 | 位置 | 内容 |
|---|---|---|
| 语句分类 | `build/sql-guard.cjs`（新，530 行，纯函数/纯状态机，不 require electron） | 只允许**单条**语句；分号后还有语句 → `[MULTI_STATEMENT]` |
| DDL | 同上 | 「形状 + 表名」白名单：`CREATE TABLE` 仅已知表/`_orphans`/`__v2_new`；`CREATE [UNIQUE] INDEX ON <已知表>`；`ALTER TABLE <已知表> ADD COLUMN`；`ALTER TABLE <x>__v2_new RENAME TO <已知表>`；`DROP TABLE` **仅** `recurring_rules` / `amortization_schedules` 及其派生表。另加 60s 初始化窗口，窗口关闭后 DDL 全拒 |
| PRAGMA | 同上 | 仅 `PRAGMA foreign_keys=ON` / `PRAGMA foreign_keys` / `PRAGMA table_info(<已知表>)` / `PRAGMA user_version[=<整数>]`。`foreign_keys=OFF`、`writable_schema`、`journal_mode` 全拒 |
| PIN 键 | 同上 | 写 `app_settings` 且键命中 `/^app_pin/i` 时：锁定期 → `[PIN_LOCKED]`；写明文 `app_pin` → `[PIN_PLAINTEXT_FORBIDDEN]`（REVIEW-E 3c 后门）；`UPDATE/DELETE app_settings` 缺 WHERE → `[UNSCOPED_APP_SETTINGS]` |
| 只读模式 | 同上 + `db-lock-state` IPC | `locked=true` 时：所有写 → `[LOCKED_WRITE]`，DDL → `[DDL_FORBIDDEN]`，SELECT 只允许 `app_settings`（锁屏校验需要），业务表 → `[LOCKED_READ]`。默认 `false`（不改变现有行为） |
| DevTools | `build/electron-main.cjs` | `webPreferences.devTools: isDev`（打包后 false）+ 菜单里 `toggleDevTools` 按 `isDev` 条件注入 |
| CSP | `build/electron-main.cjs` | 生产改用自定义标准协议 `finbook://app/` 提供 `dist/`，响应头下发 CSP + `nosniff`；`file://` 回落保留（BF-01 路径不变）。CSP 必须含 `'wasm-unsafe-eval'`（sql.js），`style-src/script-src` 含 `'unsafe-inline'`（index.html 内联 splash 脚本、Element Plus 行内样式） |
| 渲染端拆包 | `src/database/sqlite-electron.ts` | `splitStatements()` 把 `SCHEMA_SQL`（多语句）拆成单条逐条发送 —— 否则「禁止多语句」会把 schema 初始化打死。与守卫同一套切分规则（测试断言两边结果一致） |

**为什么用「DDL 形状白名单 + 时间窗」而不是「只允许 bootstrap 期 DDL」**：migrations 在**已有用户数据**的库上也要跑（v1→v2 重建 `recurring_rules`/`amortization_schedules`），纯时间判定会把合法迁移打掉；纯形状判定又拦不住 `DROP TABLE recurring_rules`。两层叠加后：攻击者拿不到任意 DDL，迁移仍然一条不落通过（`SCHEMA_SQL` 50 条 + 19 条迁移真实语句在测试里逐条通过）。

**为什么锁状态默认 unlocked**：`App.vue` / `stores/security.ts` 是别人作用域（并行在改），我不动。所以只读模式做成**能力 + IPC + 测试**，接线是两行：
```ts
// App.vue：闸门显示前
await db.setLockState?.(true)
// submitPinAttempt 返回 true 之后
await db.setLockState?.(false)
```
（`ElectronDatabase` 已提供 `setLockState()` / `markBootstrapComplete()` 透传，其余三端是 no-op。没接线时行为与收窄前一致，不会锁死。）

### 7.2 真机复现（不是 mock）—— 真 `electron.exe` + `dist/` 生产产物 + CDP

夹具：`build/electron-main.cjs` + `finbook://` 产物 + 临时 `user-data-dir`/`dbPath`（不碰用户真实账本），渲染进程里直接调 `window.electronDB.*`（与 REVIEW-E 的方法一致）。

```text
TARGET URL = finbook://app/index.html
requireType = "undefined"      processType = "undefined"     ← 仍是 sandbox，无 RCE
表数量 = 20

准备（正常 DML，应放行）：
✅ 放行  准备_建账户              ✅ 放行  准备_插入交易1  1
✅ 放行  准备_插入交易2  2         ✅ 放行  准备_写入PIN / 写入PIN盐
✅ 放行  准备_交易条数           [{"n":2}]

攻击（收窄后）：
⛔ 拦截  攻击_删tags表              [DDL_FORBIDDEN] DROP TABLE 只允许重建白名单（recurring_rules / amortization_schedules）…
⛔ 拦截  攻击_删transactions表      [DDL_FORBIDDEN] …transactions 不在白名单里
⛔ 拦截  攻击_建evil表              [DDL_FORBIDDEN] CREATE TABLE 只允许建已知表或其 _orphans/__v2_new 派生表：evil
⛔ 拦截  攻击_多语句清空            [MULTI_STATEMENT] 一次只允许一条语句（收到 4 条）
⛔ 拦截  攻击_pragma关闭外键        [PRAGMA_FORBIDDEN] …
⛔ 拦截  攻击_writable_schema       [PRAGMA_FORBIDDEN] …
⛔ 拦截  攻击_整表清空settings      [UNSCOPED_APP_SETTINGS] DELETE app_settings 必须带 WHERE
⛔ 拦截  攻击_明文PIN后门           [PIN_PLAINTEXT_FORBIDDEN] 禁止写明文 app_pin
✅ 放行  攻击后_tags还在 [{"n":1}]   ✅ 放行  攻击后_交易条数 [{"n":2}]   ✅ 放行  攻击后_PIN行数 [{"n":2}]

锁定态（db.setLockState(true)）：
⛔ 拦截  锁定_读交易备注   [LOCKED_READ] …禁止读取业务表 transactions（锁定期间只允许读 app_settings）
⛔ 拦截  锁定_写交易       [LOCKED_WRITE] 应用锁处于锁定状态，禁止任何写操作
⛔ 拦截  锁定_删PIN        [LOCKED_WRITE] …
✅ 放行  锁定_读app_settings  [{"key":"app_pin_hash","value":"deadbeef"},{"key":"app_pin_salt","value":"cafe"}]

解锁后：
✅ 放行  解锁后_读交易备注  [{"note":"私房钱支出：旧同事借款"},{"note":"工资"}]
✅ 放行  解锁后_删PIN正路(clearPin)   ✅ 放行  解锁后_PIN行数 [{"n":0}]

CSP / origin：
origin = "finbook://app"
cspHeader = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline';
             img-src 'self' data:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https://fonts.googleapis.com …"
nosniff = "nosniff"
```

落盘检查（攻击 + 锁/解锁 churn 之后读磁盘库）：`tables(20)`、`indexes(13)`、`accounting_subjects=95`、`user_version=3` —— **用户数据零变化**。

### 7.3 顺带发现的 P0（BF-11）：重新 init 与落盘竞争会把空库写回

CDP 压测里出现过一次磁盘上 0 表的库。根因链：`app.on('activate')` → 再跑一次 `createWindow()` → `initDatabase()`；若此时 `saveDatabase()` 正在写文件，init 可能读到截断/零长文件（SQLite 不报错，当空库打开），随后这个空库被 export 写回 → **账本被清空**。

修法（都在 `build/electron-main.cjs`）：
```js
let dbQueue = Promise.resolve()
function withDbLock(fn) { const run = dbQueue.then(fn, fn); dbQueue = run.then(() => undefined, () => undefined); return run }
// 三个 db 通道 + initDatabase 全部走 withDbLock；落盘改「写 .tmp → fs.renameSync」原子替换
```
修复后同一压测（12 条攻击 + 锁/解锁 + 写入 + 两次 init）磁盘库始终 20 表、数据完好。

### 7.4 残余风险（明确记录，未在本次处理）

1. **锁状态需要 App.vue 两行接线**（§7.1 末）——在我作用域外，未接线时只读模式不生效（其余四条一直生效）。
2. **解锁后的合法会话仍能删 PIN / 改数据**：主进程无法在「合法 clearPin」与「被劫持的渲染进程」之间区分（`stores/security.ts` 的 SQL 形近）。彻底解决要把 PIN 写入改成带「PIN 证明」的专用 IPC，需要动 `stores/security.ts`（别人作用域）。
3. **60s DDL 初始化窗口**：窗口内仍允许「白名单形状」的 DDL（`DROP TABLE recurring_rules` 会成功）。可进一步用渲染端 `markBootstrapComplete()` 提前关窗（IPC 已就绪，调用点待接）。
4. **`no such table: app_settings` 首次启动日志**：`migrations.detectVersion` 在全新库上先探 `app_settings`、被 try/catch 兜住（预存在行为，非本次引入）；Electron 会把 handler 异常打一行日志，属噪音。
5. 账本本身仍是**明文** SQLite（REVIEW-E 已判定接受），本次收窄的是「谁能通过渲染进程发 SQL」，不是静态取证边界。

### 7.5 第三轮验证输出

```text
$ npx vitest run src/__tests__/WG-electron-guard.test.ts
 ✓ (21 tests)      ← 12 条攻击/合法路径 + 端到端 schema→seed→记账→更新→软删除（>100 条 SQL 全过守卫）

$ npx vitest run        （全量）
 Test Files  49 passed (49)
      Tests  753 passed (753)

$ npx tsc --noEmit      → exit 0（0 error）
$ npx vite build        → ✓ built in 6.00s
```

---

## 8. 第三轮：REVIEW-D Top-2 —— Element Plus 按需引入（task-15）

### 8.1 改动

| 文件 | 改动 |
|---|---|
| `package.json` / `package-lock.json` | 新增 `unplugin-vue-components@32.1.0`（精确版本，`npm i -D --legacy-peer-deps -E`） |
| `vite.config.ts` | `Components({ dirs: [], dts: false, resolvers: [ElementPlusResolver({ importStyle: 'css' })] })`；`dirs: []` 只做 resolver、不自动注册本地组件；`dts: false` 不落 `components.d.ts` |
| `src/main.ts` | 删掉 `import ElementPlus from 'element-plus'` / `import 'element-plus/dist/index.css'` / `app.use(ElementPlus)`；改为 `import 'element-plus/theme-chalk/base.css'`（CSS 变量默认值 + 基础重置）+ 原有的 `app-theme.css`（项目主题色覆盖） |
| `src/__tests__/WG-elementplus-ondemand.test.ts`（新，13 条） | 配置层 / 解析层 / 产物层三层回归锁 |

**编程式调用核对**：`grep '\bEl[A-Z][A-Za-z]+\b'` 全仓只有误报（`elapsed` / `Electron` / `element` …），**没有** `ElMessage` / `ElNotification` / `ElMessageBox` / `ElLoading`，所以不需要额外 import 这些组件的样式。全仓对 `element-plus` 的 import 只有 `src/main.ts` 一处（已改）。

### 8.2 实测字节数（同一台机器、同一次 `npx vite build`，取 `dist/index.html` 引用的入口 chunk）

| | 改前 | 改后 | 变化 |
|---|---|---|---|
| 入口 JS | `index-Ds1n29Yi.js` **1,151,770 B**（vite 报 1,151.77 kB，gzip 377.83 kB） | `index-B5YWh-mH.js` **229,392 B**（vite 报 227.51 kB，gzip 80.20 kB） | **−80.1%**（gzip −78.8%） |
| 入口 CSS | `index-Dp74oyTJ.css` **370,640 B**（370.64 kB，gzip 50.83 kB） | `index-BldicGJu.css` **21,309 B**（21.30 kB，gzip 5.13 kB） | **−94.3%**（gzip −89.9%） |

对照 REVIEW-D 的目标值（214,993 B / 13,271 B）：JS 229,392 B 比目标多 ~14 KB，CSS 21,309 B 比目标多 ~8 KB，原因是本轮之后实际用到的组件多了一个（`el-divider` 等）且入口额外引入 `base.css`（7.9 KB，提供 CSS 变量默认值）。**收益与审查结论一致（−80% / −94%）**，远高于「<50% 就回退」的红线。

### 8.3 「34 个页面一个都不用改」的核对方式

1. `grep -o '<el-[a-z0-9-]*'` 遍历 `src/**/*.vue` → 得到 **12 个**唯一组件：`el-button el-dialog el-divider el-form el-form-item el-input el-input-number el-option el-radio el-radio-group el-select el-switch`。
2. 测试里对每个 tag 调 `ElementPlusResolver().resolve('ElXxx')`，断言返回 `from: 'element-plus/es'` 且 `sideEffects` 含 `element-plus/es/components/<name>/style/css` —— 12/12 全部解析成功（漏一个就会在运行期渲染成未知标签）。
3. 产物层再验一遍：12 个组件的选择器在 41 个 CSS chunk 里全部命中（`el-option` 自身几乎无样式，视觉落在 `.el-select-dropdown__item`，已显式覆盖）；产物 JS 里**没有** `_resolveComponent("el-` 痕迹。

### 8.4 主题 / CSS 变量核对（真浏览器，`vite preview` + Chromium）

`npx vite preview --port 4173` 后用浏览器逐页看（截图留档在本次会话）：

- 首页：净资产深色卡片、收入/支出配色、红/青圆钮全部正常；
- 支出记账页：`el-form` / `el-input` / `el-switch` 渲染为真组件（a11y 角色为 `textbox` / `switch` / `spinbutton`）；**「保存」按钮呈深色 `#1C1915`** —— 证明 `--el-color-primary` 覆盖生效，主题没丢；
- 设置页、指标管理页正常；打开「添加自定义指标」`el-dialog`：`el-radio-group`、`el-input-number`（− 2 +）、遮罩、页脚按钮布局全部正确；
- 控制台**零** `Failed to resolve component` 警告（只有既有的 `favicon.ico 404`）。

产物 CSS 里同时查到 `--el-border-radius-base` / `--el-font-size-base`（base.css 默认值）与项目覆盖的 `--el-color-primary: #1C1915`。

### 8.5 验证输出

```text
$ npx vite build     → exit 0（✓ built in 5.69s）
$ npx tsc --noEmit   → exit 0（0 error）
$ npx vitest run     → Test Files 52 passed (52) / Tests 786 passed (786)
$ npx vitest run src/__tests__/WG-elementplus-ondemand.test.ts → 13 passed
```

---

## 9. 第五轮：DDL 宽限窗取值 + BF-11 可靠性测试的可测化

### 9.1 DDL 宽限窗 60s → 180s（实测取值，主进程常量，无 IPC 面）

本机实测（真 sql.js + 真文件落盘，取 5 次均值）：

| 库规模 | 单次 `export()` | 单次写文件 + rename | 单次落盘合计 | bootstrap 约 250 次落盘 | 重开库 |
|---|---|---|---|---|---|
| 20 万笔 / 13.5 MB | 3.8 ms | 10.1 ms | **13.9 ms** | **≈ 3.5 s** | 10.4 ms |
| 50 万笔 / 34 MB | 7.4 ms | 31.8 ms | **39.2 ms** | **≈ 9.8 s** | 27.6 ms |

结论与取值依据：
- 正常首屏 1~4 s 就会收到 `db-bootstrap-complete`，窗口**立刻关闭**——180 s 这条只是「渲染端一直不发信号」时的兜底，不是正常路径的等待时间；
- 取 180 s 是为了扛 Windows 上的 10x 抖动：账本默认在 `Documents\个人账本\`，OneDrive 同步 + 杀软对每次 rename 扫描 + 冷盘，都可能把 3.5 s 放大到 35 s 量级；180 s 在「50 万笔 + 最坏抖动」下仍有约 2x 余量；
- **安全代价接近零**：窗口内也只放行「形状 + 表名」白名单里的 DDL（`DROP TABLE tags` / `DROP TABLE transactions` 依然被拒），而且窗口没有任何 IPC 面可以改。
- 落地：`build/electron-main.cjs` 里 `const DDL_WINDOW_MS = 180_000` → `createGuard({ enforce: true, ddlWindowMs: DDL_WINDOW_MS })`；`src/__tests__/WG2-csp-capacitor.test.ts` 断言该常量 ≥120 s、真的传给守卫、且 preload 里没有任何 `ddlWindow/reopen` 字样（IPC 通道白名单也逐条钉死）。

### 9.2 BF-11 落地抽成 `build/db-io.cjs`，让测试不依赖 electron

原来的 BF-11 测试直接 `require('build/electron-main.cjs')`（用 stub 顶掉 electron），全量并行跑时会慢到超时，且不适合放进默认套件（CI 无显示环境）。现在：

- 新增 `build/db-io.cjs`（**纯文件/纯函数**，不 require electron）：
  - `createLock()`——promise 串行队列（原先内联在主进程里的 `withDbLock`）；
  - `createDbIo({ dbPath }).writeAtomic(bytes)`——写 `.tmp` → `renameSync` 原子替换；
  - `createDbIo({ dbPath }).loadBytes()`——文件不存在或 0 字节都返回 `null`（当全新库，绝不用空库覆盖老库）。
- `build/electron-main.cjs` 改为 require 它：`withDbLock = createLock()`、`dbIo().loadBytes()` / `dbIo().writeAtomic(data)`；**PRAGMA 重设顺序不变**（仍是 `db.export()` → `applyPragmas(db)` → 落盘），既有断言全部保留。
- 测试拆成两层（`src/__tests__/WG2-db-concurrency.test.ts`）：
  - **默认套件（6 条，~0.7 s，无 electron、无显示环境）**：① 非原子写会让读者拿到 0 表空库（改前能坏）；② `writeAtomic` 写 `.tmp` 期间读者只看到完整旧库、rename 后是完整新库、无 `.tmp` 残留；③ `createLock` 下 30 次并发 read-modify-write 一行不丢；③b 并发「重读文件（= activate 重走 init）+ 落盘」之后 40 行一条不少；④ 0 字节文件判定。
  - **端到端（默认 skip，`FINBOOK_ELECTRON_E2E=1` 才跑）**：真加载 `build/electron-main.cjs`（electron 用 stub 顶掉，**不起真进程、不需要显示**），3 次 `createWindow` + 200 次并发写入后校验文件行数与 `.tmp` 残留；显式 30 s 超时。这样它不会与 Lead 的 CDP 桌面端验收互相干扰，也不会在 CI 上因无显示环境挂掉。

### 9.3 稳定性证据（干净环境全量）

```text
run #1  npx vitest run  → Test Files 72 passed (72) / Tests 1025 passed | 1 skipped  exit 0
run #2  npx vitest run  → 2 failed（仅 src/__tests__/WI-import-relations.test.ts）
        ← 该文件 mtime 03:34:48、src/pages/settings/import-pipeline.ts mtime 03:35:03，
          正落在我这一轮运行的窗口内（并行 agent 正在写），不是稳定失败
run #3  npx vitest run  → Test Files 72 passed (72) / Tests 1031 passed | 1 skipped  exit 0
npx tsc --noEmit        → exit 0（0 error）
```

---

## 10. 第六轮（最终构建）：sql.js 钉到默认构建 —— **并纠正我上一轮的 45 KB 误判**

### 10.1 改了什么

`vite.config.ts` 的 `resolve.alias` 由对象改成数组（正则 find 只能这么写），加一条钉死项：

```ts
alias: [
  { find: /^sql\.js$/, replacement: resolve(__dirname, 'node_modules/sql.js/dist/sql-wasm.js') },
  { find: '@dcloudio/uni-app', replacement: resolve(__dirname, 'src/uni-shim.ts') },
  { find: '@', replacement: resolve(__dirname, 'src') },
],
```

`package.json` 未改；`build/electron-main.cjs` 的 `locateFile` **不需要改**（主进程 `require('sql.js')` 走 Node 的 `default` 条件，本来就 resolve 到 `dist/sql-wasm.js`、请求 `sql-wasm.wasm`）。

### 10.2 纠正：不存在「45 KB 重复运行时」，也不省体积

上一轮我报「产物里 sql.js 被打包了两份、约 45 KB 重复」，依据是产物里 `sqlite3_open` 出现 2 次。**这个推断是错的**：单个 sql.js 构建内部 `sqlite3_open` 本来就会出现 **2 次**（实测 `sql-wasm.js` = 2、`sql-wasm-browser.js` = 2）。旧包一直是**一份**运行时。

| | 旧（browser 构建） | 新（default 构建） | 变化 |
|---|---|---|---|
| 入口 JS | 233,888 B（gzip 81,478） | **235,882 B（gzip 82,058）** | **+1,994 B** |
| 入口 CSS | 21,309 B（gzip 5,100） | 21,309 B（gzip 5,100） | 0（同名同哈希） |
| 构建体积 | `sql-wasm-browser.js` 45,001 B | `sql-wasm.js` 46,406 B | +1,405 B |

也就是说：这次改动**不省字节，反而 +约 2 KB**。它换来的只有一件事——包里那份运行时与主进程 Node 侧一致，且不再存在「会去请求 `sql-wasm-browser.wasm`」的死分支（那个文件在 dist 里不存在，静态服务器会回 index.html 造成 200+text/html 的假成功）。既然收益是"消掉一条脆弱分支"而不是"省 45 KB"，要不要保留应以这个为准（Lead 已确认保留）。

### 10.3 为什么旧版其实没炸

`src/database/sqlite-h5.ts` 的 `locateFile` 已经把任何 `*.wasm` 归一成常量 `'sql-wasm.wasm'`（最终产物里能看到 `const tE="sql-wasm.wasm"; function vu(e){return /\.wasm$/i.test(e)?tE:e}`），所以运行时请求的一直是真实存在的文件。本别名让这件事不再依赖那个归一化器。

### 10.4 最终构建实证（`dist` 已冻结在 2026-11-28 03:41:41）

```text
npx vite build                  → exit 0，墙钟 7.53s
入口 JS  index-B5QtZJZA.js      235,882 B  raw ｜ 82,058 B gzip
入口 CSS index-BldicGJu.css      21,309 B  raw ｜  5,100 B gzip
dist/assets/*.js：sql-wasm-browser.wasm = 0 次 ｜ sqlite3_open = 2 次（= 单个构建的指纹）
                     sql-wasm.wasm = 3 次（2 次来自 sql.js + 1 次来自我们自己的归一化常量）
dist 内 .wasm：只有 sql-wasm.wasm，659,730 B
真浏览器（vite preview + Chromium，未起 electron）：
  performance.getEntriesByType('resource') 里 wasm 只有 1 条 → sql-wasm.wasm（transfer 660,030 B）
  没有任何请求 sql-wasm-browser.wasm；fetch('sql-wasm.wasm') → 200 application/wasm 659,730 B
  localStorage 出现 accounting_db_accounting_app；#splash 已移除；首页正常渲染；控制台除 favicon 404 无错误
npx cap sync android            → exit 0；android assets/index.html 与 dist/index.html 同哈希
                                  （73623E0EE0BE775AF28071E0EE564E5CAD0963106E7E2BA6B032810D2C3D0FFA）
npx tsc --noEmit                → exit 0
npx vitest run                  → Test Files 73 passed (73) / Tests 1042 passed | 1 skipped  exit 0
                                  （唯一 skip = WG2 的真主进程 e2e 门；WG3 产物层 5 条此时真跑且全绿）
```

APK 不可用（本机缺 JDK 21 + Android SDK `platforms;android-36`/`build-tools;36.0.0`），只能由 CI 产出。

---

## 11. 第七轮：R5 审查的 CTE 绕过 + PIN 键混淆（BF-14）

### 11.1 漏洞（R5 实测走通）

`mainVerb()` 原来只取语句的第一个词，而 `WITH` 被放在 `READ_VERBS` 里 —— 于是任何 CTE 前缀都被当成「读」，直接放行到 `db.run()`：

```sql
-- 锁定态下、未经任何 PIN 校验：
WITH x AS (SELECT 1) UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'
-- → app_pin_hash 真的被改成 ATTACKER_HASH（PIN 被换成攻击者的）

WITH x AS (SELECT 1) DELETE FROM app_settings WHERE key IN ('app_pin_hash','app_pin_salt')
-- → PIN 两行被删 → 下次启动 readPinState 返回 enabled:false → 应用锁凭空消失
```

同族第二处空子：PIN 键探测只认字面量 `app_pin…`，所以 `char(97,112,…)`、`'app_' || 'pin_hash'`、
`key LIKE 'app_pin%'`、`substr(key,1,7)`、`x'6170705f…'` 都能绕过。

### 11.2 修法

**① 按真实主语句分类（`build/sql-guard.cjs`）**

- 新增 `scanWords()`：词法扫描出每个标识符词元 **+ 所在括号深度**；字符串/引号标识符/注释里的词一律不计
  （避免 `WHERE note = 'delete'` 被误判成写）。
- `mainVerb()`：取 **depth 0** 的第一个 DML/SELECT 动词。CTE 体都在括号里（depth ≥ 1），
  所以 `WITH … UPDATE/DELETE/INSERT` 的主语句动词能准确拿到；`WITH RECURSIVE`、多层 CTE 同样成立。
- `hasNestedWrite()`：括号内出现 `INSERT/UPDATE/DELETE/REPLACE`（data-modifying CTE / 子查询里的 DML）
  → 整条**升级为写**（保守）。
- 解析不出主语句的 `WITH` → 抛 `CTE_UNRESOLVED`，不再放行。
- `targetTable()` 改成不锚定语句开头，CTE 前缀的 DML 也能解析出目标表（否则 app_settings 专项检查会被绕开）。

**② app_settings 写语句：白名单 + 禁动态拼键**

- 键白名单：`db_version` / `setup_completed` / `app_pin` / `app_pin_hash` / `app_pin_salt`（覆盖账本全部真实写点）。
- 出现动态构造键名的语法（`char(`、`||`、`substr(`、`substring(`、`replace(`、`printf(`、`format(`、
  `upper(`、`lower(`、`hex(`、`quote(`、`cast(`、`LIKE`、`GLOB`）→ `PIN_KEY_OBFUSCATED`。
- `INSERT … SELECT`（拿别的表/表达式喂 key）→ `APP_SETTINGS_EXPR`。
- **键位置**必须是字面量或 `?`：`appSettingsKeyOperands()` 只解析 `key = …` / `key <> …` / `key IN (…)` /
  `(key, value) VALUES (…)`，其它一律 `dynamic` → `PIN_KEY_OBFUSCATED`；十六进制 `x'…'` 因此也无效。
- 保留原有两条：缺 WHERE 的 `UPDATE/DELETE app_settings` → `UNSCOPED_APP_SETTINGS`；写明文 `app_pin` → `PIN_PLAINTEXT_FORBIDDEN`。
- `key <> 'db_version'`（恢复出厂设置保留版本号）仍放行 —— 负向删除、键仍是已知键；锁定态由 `LOCKED_WRITE` 挡住。

**③ 键白名单只作用于「键位置」，不误伤值**：一开始把所有字面量都当键，`setPin` 的哈希值、
`setup_completed` 的 `'1'` 都会变成"未知键"（功能被打死）。改成按位置解析后 7 种真实写语句全部放行。

**④ 锁状态单向性**：guard API 只有 `check / setLocked / isLocked / closeDdlWindow / isDdlWindowOpen / snapshot`，
没有 `unlock`/`reopen`/自愈入口；`check()` 无论放行还是拒绝都不改 `locked`；`snapshot()` 是拷贝。
（渲染端能调 `setLocked(false)` 是主进程设计上的 `db-lock-state` IPC 面，不是 guard 内部旁路。）

### 11.3 复现 → 拦截（真 sql.js，非 mock）

```text
改前（createGuard({ enforce:false }) + 真 sql.js 执行）：
  WITH … UPDATE app_settings SET value='ATTACKER_HASH' WHERE key='app_pin_hash'
    → [{app_pin_hash, ATTACKER_HASH}, {app_pin_salt, REAL_SALT}]      ← PIN 被换掉
  WITH … DELETE FROM app_settings WHERE key IN ('app_pin_hash','app_pin_salt')
    → PIN 行为空 = 应用锁消失

改后（createGuard()，锁定态）：
  [LOCKED_WRITE] 应用锁处于锁定状态，禁止任何写操作   → 库一字未动

PIN 键混淆（非锁态下也拦）：
  char(97,112,…)                    → [PIN_KEY_OBFUSCATED]
  'app_' || 'pin_hash'              → [PIN_KEY_OBFUSCATED]
  key LIKE 'app_pin%'               → [PIN_KEY_OBFUSCATED]
  substr(key,1,7)                   → [PIN_KEY_OBFUSCATED]
  key = x'6170705f…'                → [PIN_KEY_OBFUSCATED]
  upper(key) = 'APP_PIN_HASH'       → [PIN_KEY_OBFUSCATED]
  INSERT … SELECT 'app_pin_hash'    → [APP_SETTINGS_EXPR]
  VALUES ('app_pin','111111')       → [PIN_PLAINTEXT_FORBIDDEN]
  WHERE key = 'attacker_key'        → [APP_SETTINGS_KEY]
  DELETE FROM app_settings（无 WHERE）→ [UNSCOPED_APP_SETTINGS]
```

### 11.4 合法语句不能被误杀（7 种，全部放行）

```
INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)      params: db_version     （migrations）
INSERT INTO app_settings (key, value) VALUES ('setup_completed','1')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value                                   （setup.service）
INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)      params: app_pin_hash   （setPin）
INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)      params: app_pin_salt   （setPin）
DELETE FROM app_settings WHERE key = ?                              params: app_pin        （setPin 清明文行）
DELETE FROM app_settings WHERE key IN (?, ?, ?)                     params: 三个 PIN 键     （clearPin）
DELETE FROM app_settings WHERE key <> 'db_version'                                         （恢复出厂设置）
```

`SELECT … FROM app_settings WHERE key IN (?,?,?)` 在**锁定态**仍放行（锁屏要读 PIN 状态），
`SELECT … FROM transactions` 在锁定态仍被 `LOCKED_READ` 拒（回归未变）。

### 11.5 顺带修掉的两条旧断言（都是别人改了契约）

- `WG2-csp-capacitor.test.ts`：原来用假键 `'k'` 断言 app_settings 可写 —— 键白名单上线后改用真实键 `db_version`。
- `WG2-db-concurrency.test.ts` ④：`build/db-io.cjs` 被 wp-b 改成 **fail-closed**（0 字节/读不清 → 抛 `ELEDGEREMPTY`，
  不再当全新库）。测试随之改为断言「0 字节必须抛错、目录不能当文件」（补 `ENOTFILE`），语义比原来更严。

### 11.6 验证

```text
npx tsc --noEmit                                → exit 0（0 error）
npx vitest run WG4/WG-electron-guard/WG2*/WG3*  → 5 files / 103 passed | 1 skipped
  WG4-cte-pin-bypass.test.ts                    39 passed（11 组 CTE 变体 + 11 组 PIN 混淆 +
                                                锁单向性 4 条 + 合法 7 种 + 改前/改后对照）
  WG-electron-guard.test.ts                     21 passed（原有断言全部保持）
npx vitest run（全量）                           → 82 files / 1189 passed | 1 skipped；
  红的 3 个文件（WA-migration 9 / WA2-migration-v4 1 / WE-depreciation 1）来自并行 agent 正在改的
  src/database/migrations.ts（mtime 00:29:13）、schema.ts（00:28:08）、src/services/depreciation.service.ts（00:30:03）；
  失败信息全是数值/结构断言，无任何 GuardError —— 与本轮无关。
```

未跑 `vite build`（按要求），未 commit / push。
