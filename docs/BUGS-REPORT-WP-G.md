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
