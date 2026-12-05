# FinBook 分发指南

给"别人"装 FinBook 的三条路，按推荐度排序。

---

## 0. 当前状态（先看这个）

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/z805652327/accounting-app-for-personal （public） |
| 包名 | `com.finbook.app` |
| 版本 | 1.1.0（`package.json` 是唯一真源） |
| versionCode | `major*10000 + minor*100 + patch` → **1.1.0 = 10100**（由 `build/version.cjs` 计算，见 §2.5） |
| 账本 schema | **v6**（`edit_history.before_json/after_json` + 分录级审计；v2 软删 → v3 批次归属 → v4 来源标记 → v5 作废期次） |
| 测试 | `npx vitest run` = **92 files / 1317 passed / 1 skipped**（skip 是 WG2 的 electron e2e，需 `FINBOOK_ELECTRON_E2E=1`） |
| 入口体积 | `npx vite build` 入口 JS **约 253 kB**（gzip 约 88 kB），Element Plus 已按需引入 |
| 已有 Release | **0 个**（从来没发过） |
| 签名密钥 | **已生成**（本机 `D:\临时项目\dsh test\finbook-release\`，仓库外），4 个 GitHub Secret **还没配** |
| Actions 现状 | **已恢复绿色**（`ff39842`，2026-12-05 19:35）：此前 11-30 ~ 12-05 的 4 次构建全挂在「Test gate」，根因是门禁去 grep 带 ANSI 的 vitest 汇总行 + 测试跑在构建之前导致 11 条产物断言被静默 skip，两个都修了。当前分支构建出的包带 `-debugkey` 后缀（正常，缺 Secret） |
| 本机可用 APK | `release/FinBook-1.1.0-debug.apk`（6.04 MB，debug 签名，来自 2026-05 的 CI 构建 85d219e）——**比当前代码旧 7 个月，只能自测，禁止对外分发** |
| 桌面端 | 生产构建（Electron 42 + 真 `finbook://app/` 协议 + 主进程 SQL 守卫）已跑通全流程，见 §0.2 |

结论：**现在没有任何一个链接能给别人下载**。要么把本地那个 APK 发出去（**不行**：它是 debug 签名且已过期，见 §2 的不可逆问题），要么先配 Secret 再打 tag（下面第 1 条）。

### 0.2 桌面端已验证到什么程度（2026-12-05）

用 `--remote-debugging-port` 的原生 CDP 驱动真实 Electron 生产构建（不是浏览器 mock），
从「全新安装」开始按用户路径点完三段，共 148 个检查点全部通过：

- 全新安装 → 建档向导 → 期初一张平衡凭证 → 首页数字与资产负债表对得上
- 14 种交易类型逐条入账，分录模板逐条比对（借贷科目/方向/金额/l3 归集）
- 编辑 / 软删 / 恢复 → 报表实时认账；`edit_history` 留 `create`/`user_edit`/`delete`/`restore`
  且带分录前后摘要（只追加）
- 系统凭证（期初/年结/折旧/摊销/定期/转账/*_void）在详情页只读并给出来源提示
- 购置固定资产 → 待处理事项 → 计提（借 50701 / 贷 15103，金额 = 原值÷期数）→ 年末结账
  （累计损益 + 302 = 0，301 吸收）
- 12 张报表逐个打开，资产负债表恒等式打勾，且「资产合计」与外部 SQL 对得上
- 应用锁：重启直接锁屏、锁定态主进程拒绝读业务表、错 5 次进入 30 秒阶梯、正确密码解锁
- 杀进程重启：数据不丢、无 `.tmp` 残留、外部 `sql.js` 验盘借贷平衡
- 控制台 0 error、外部网络请求 0 条（CSP 只放 `'self'`）

两个「不是 bug 但要知道」的口径：

- **折旧按月计提，到期日落在月末最后一天**（`addMonths` 取目标月末）。月中买入的资产，
  本月不会出现在「待处理事项」里，要到期次到期日（月末）才出现 —— 不是漏算。
- **折旧管理页只列在用的配置**：资产处置后那份配置（`is_active=2`）会从列表里消失。

### 发布前 checklist（每次发版逐条打勾）

发布 = 打一个 `v*` tag。CI 会**硬阻断**下面任何一条不满足的情况：

- [ ] **1. 正式 keystore 的 4 个 Secret 已配置**（`ANDROID_KEYSTORE_BASE64` / `_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`）。
      没配 → tag 构建直接失败（不会退化成 debug 签名，理由见 §2 与 §0.5）。
- [ ] **2. `package.json.version` 已改成这次要发的版本**，且 **tag 与它逐字一致**（`v1.1.0` ↔ `1.1.0`）。
      不一致 → CI 在构建前失败；否则 Release 资产名 `FinBook-<version>.apk` 与 tag 对不上，直链 404。
- [ ] **3. 版本号每段 ≤ 99**（`versionCode` 依赖这一点保证单调）。不改 `versionCode` 公式。
- [ ] **4. 本地 `npx tsc --noEmit` = 0 error、`npm test` 全绿**。
      CI 会在 typecheck 之后、build 之前跑全量测试（`TZ=Asia/Shanghai`），失败即阻断；
      skip 预算 1 条（electron e2e）。判定读的是 **vitest 的 JSON 报告**（`build/check-test-report.mjs`），
      不是人读的汇总行 —— 后者在 CI 里带 ANSI 颜色，正是 2026-11-30~12-05 三连红的原因。
- [ ] **5. 没有把 `android/` 的手工修改当成"已修好"**：`android/` 被 gitignore，CI 每次重新生成，
      只有 CI 里的 `sed`/`patch` 会生效。要改 Android 配置请改 `.github/workflows/build-apk.yml`。
      当前 CI 已强制：`allowBackup="false"`、`versionCode`/`versionName` 注入、release 签名块。
- [ ] **6. 发完之后核对三件事**：Release 页上资产名是 `FinBook-<version>.apk`（**没有** `-debugkey` 后缀）、
      `.sha256` 与文件一致、Release 说明里的 versionCode 正确。

### 0.5 如果我不用 keystore 呢？

先说结论：**不用 keystore，就没有"可以给别人下载的正式 APK"这条路**。签名不是可选项 —— Android 装包必须带签名，只有三种可能：用你的私钥签、用一把公开的测试私钥签、或者让 Google 用它的私钥签。

四条路，按实际后果排：

| 方案 | 能出正式直链吗 | 老用户能覆盖升级吗 | 代价 |
|---|---|---|---|
| **A. 用已经生成好的这把**（推荐） | 能 | 能 | 2 分钟：粘 4 个 Secret |
| **B. 不用 keystore，只出 `-debugkey` 自测包** | **不能**（tag 构建硬失败） | **不能保证** | 每次重装大概率要卸载 → 账本没了 |
| **C. 把一把固定的 debug keystore 提交进仓库** | 能（但要拆掉硬失败门禁） | 能 | 私钥进公开仓库：谁都能签一个你手机认的"更新包" |
| **D. 上 Google Play，用它的应用签名** | 能（走商店） | 能（丢了还能重置上传密钥） | 25 美元 + 审核 + 国内基本分发不了 |

逐条为什么：

**B（最直觉的那种）的实际后果**
`-debugkey` 包是用 Android 测试私钥签的，而 GitHub 的 runner 上这把私钥是 **构建时自动生成的一次性密钥**：
同一个 commit 跑两次，签名大概率都不一样。于是连"自己装自己升级"都做不到 ——
要装新包必须先卸载旧包，而 `accounting.db` 就在应用私有目录，卸载即删（`allowBackup` 也已是 `false`）。
所以 B 只适合"跑一次、看一眼、数据反正不要了"。而且 tag 构建会**硬失败**，你连 Release 链接都拿不到。

**C 是最接近"我就不想管密钥"的可行方案**，但它是拿安全换省事：
把私钥文件提交到一个 public 仓库，等于把"签更新包"的能力公开给所有人。
对一个只有你自己用的记账 App 来说风险不致命（没人有兴趣伪造），但它**并不比 A 更省事** ——
A 只是把文件 base64 之后粘 4 个框，C 要改 workflow、拆掉 `exit 1` 那道门禁、再把二进制提交进仓库。

**D** 是唯一"密钥不归你保管"的正规形态，代价是要上架、要审核、要有开发者账号；而且一旦上架，
以后每次发版都得走商店审核，国内还得有 Google Play 的访问条件。个人账本用不着。

**唯一"完全不用签名的分发方式"是 Web/PWA**（见 §4）：`dist/` 丢到静态托管，手机浏览器打开就能记账。
代价是数据住浏览器存储（清缓存/换浏览器就没了），不适合长期保存账本。

> 签名的不可逆性只在**首次对外分发**那一刻生效。现在一次都没发过，所以现在换不换密钥都还是免费的；
> 而一旦有第二个人装了正式包，这把私钥就锁死了，丢了就永远失去覆盖升级能力。

### 一次性准备：签名密钥交给谁？（最常见的困惑）

**keystore 不需要交给任何人 —— 包括我。** 它是一枚私钥，只应该待在两三个地方：你的本机、一个离线备份、以及 GitHub 的加密 Secret（Secret 是加密存储、写入后连你都读不回来，CI 只在构建时解密）。

交接的正确形状是"**两端**"，不是"把文件给别人"：

```
你的本机                        GitHub（加密 Secrets）
finbook-release.jks      ──►    ANDROID_KEYSTORE_BASE64   = 该文件的 base64
KEYS.txt（口令/别名）    ──►    ANDROID_KEYSTORE_PASSWORD = storepass
                                ANDROID_KEY_ALIAS         = alias
                                ANDROID_KEY_PASSWORD      = keypass
```

两条路，选一条：

**A. 已经在这台机器上生成好了（推荐，本仓库当前状态）**

keystore 与口令在仓库**之外**的目录里（故意不放仓库，避免误提交）：

```
D:\临时项目\dsh test\finbook-release\
  finbook-release.jks        签名私钥（10950 天有效期 ≈ 30 年）
  KEYS.txt                   4 个值（含 base64 全文）
  新建设备签名.ps1            需要重新生成时跑这个（会覆盖旧的，谨慎）
```

你要做的只有一步：把 `KEYS.txt` 里的 4 个值粘到
`Settings → Secrets and variables → Actions → New repository secret`（4 次）。
（`gh` CLI 版本，装好后可一条命令一个：`gh secret set ANDROID_KEY_ALIAS --body finbook` 等。）

**B. 自己想亲手生成**

```powershell
keytool -genkeypair -v -keystore finbook-release.jks -alias finbook `
  -keyalg RSA -keysize 4096 -validity 10950 `
  -storepass "<自己定的15位以上口令>" -keypass "<同上>"
```
然后把 `finbook-release.jks` 做 base64（`[Convert]::ToBase64String([IO.File]::ReadAllBytes("finbook-release.jks"))`）配 4 个 Secret。

**三条硬事实**

1. **丢了口令 = 永久失去升级能力**。已经发出去的包用的是这把私钥，换个新的 Android 会拒绝覆盖安装（`INSTALL_FAILED_UPDATE_INCOMPATIBLE`），用户只能卸载 —— 而账本在应用私有目录，卸载即删。所以：`KEYS.txt` 必须另存一份到密码管理器或 U 盘。
2. **首次发布之前换密钥是免费的**（没有用户装过）；发布之后就锁死了。这也是为什么现在不让你发 debug 包。
3. **不要提交到仓库**。`finbook-release.jks` / `KEYS.txt` 都不在 `.gitignore` 保护范围内的时候不要 `git add -A`；当前它们放在仓库外的目录，天然安全。


---

## 1. GitHub Release（推荐，一次配置永久可用）

`.github/workflows/build-apk.yml` 已改成：

- push 到 `master` / `main` → 构建 + 上传 artifact（**保留 30 天**）。这类包的**产物名带 `-debugkey` 后缀**（例如 `FinBook-1.1.0-debugkey.apk`），含义是"没配正式 keystore、用 debug 私钥签的自测包"，**禁止对外分发**。
- **push 一个 `v*` tag → 构建 + 自动创建 Release 并把 `FinBook-<version>.apk` 挂上去**
- 版本号从 `package.json` 自动读；`versionName` 写进 Gradle，`versionCode` 由 `build/version.cjs` 按 `major*10000+minor*100+patch` 计算（单调递增，见 §2.5）
- **tag 构建必须有正式 keystore**，缺 secret 直接失败（不再退化成 debug）
- 构建前后各有一道门禁：`tsc --noEmit` + **全量 `npm test`**（`TZ=Asia/Shanghai`，失败即阻断）
- 同一 ref 并发构建会互相取消（`concurrency`），不会抢同一个 artifact 名

发一个版本：

```powershell
cd "D:\accounting app"
git add -A
git commit -m "chore: 发布流程改为 tag 自动出 Release"
git push origin master
git tag v1.1.1
git push origin v1.1.1
```

约 3 分钟后得到下载页：

```
https://github.com/z805652327/accounting-app-for-personal/releases/latest
```

单文件直链（手机点开即下，无需登录）：

```
https://github.com/z805652327/accounting-app-for-personal/releases/latest/download/FinBook-1.1.1.apk
```

> 直链里的文件名必须和 workflow 产出的文件名完全一致（`FinBook-<version>.apk`），所以每次发版只改 `package.json` 里的 version 即可。

---

## 2. 想要正式签名的 APK（强烈建议尽早做）

现在的 APK 是 **Android Debug 签名**（`CN=Android Debug`）。能装、能用，但有一个硬坑：

> 一旦以后换成正式 keystore 签名，因为签名不一致，所有已经装了 debug 版的手机**必须卸载重装，本地账本数据全部丢失**。

所以签名策略要在"发给别人"之前定下来。生成一个固定 keystore（需要 JDK，装好 Temurin 21 后）：

```powershell
keytool -genkeypair -v -keystore finbook-release.keystore -alias finbook `
  -keyalg RSA -keysize 2048 -validity 10950 `
  -storepass "YOUR_STORE_PASSWORD" -keypass "YOUR_KEY_PASSWORD" `
  -dname "CN=FinBook, OU=Personal, O=FinBook, L=CN, S=CN, C=CN"
```

转成 base64 后填进仓库的 4 个 Secret（Settings → Secrets and variables → Actions）：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("finbook-release.keystore")) | Set-Clipboard
```

| Secret | 内容 |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | 上面那串 base64 |
| `ANDROID_KEYSTORE_PASSWORD` | storepass |
| `ANDROID_KEY_ALIAS` | `finbook` |
| `ANDROID_KEY_PASSWORD` | keypass |

有这 4 个 Secret，workflow 自动走 `assembleRelease` + 正式签名。

**缺 Secret 时的行为（2026-11-30 起）**：
- **tag 构建（正式发布）**：直接 `exit 1` 失败，错误信息里写明"换签名必须卸载重装、账本会丢"。**不会再退化成 debug 签名**——那等于给不可逆的首次分发开绿灯。
- 分支 push / `workflow_dispatch`（自测）：允许用 debug 签名，但产物名会带 `-debugkey` 后缀（`FinBook-<version>-debugkey.apk`），artifact 名也带后缀，避免被误当正式版发出去。

**keystore 文件本身不要提交到仓库**，丢了就再也无法给老用户做增量升级。

### 2.5 versionCode 规则（别改回"拼数字"）

`build/version.cjs` 把语义版本换算成 Android `versionCode`：

```
versionCode = major * 10000 + minor * 100 + patch
1.0.0 → 10000   1.1.0 → 10100   1.9.0 → 10900
1.10.0 → 11000  2.0.0 → 20000   10.0.0 → 100000
```

旧实现是 `version.split('.').join('')`（拼数字），一旦某段出现两位数就会**倒退**：
`1.10.0 → 1100`、`2.0.0 → 200`，于是 2.0.0 会被 Android 判为降级安装（`INSTALL_FAILED_VERSION_DOWNGRADE`）→ 用户装不上更新，只能卸载（丢数据）。

守卫：三段必须都是数字、每段 **≤ 99**，否则直接失败（不静默算出怪值）。本地可直接验：

```powershell
node build/version.cjs 1.1.0            # 1.1.0 → versionCode 10100
node build/version.cjs code 2.0.0       # 20000
node build/version.cjs check-tag v1.1.0 1.1.0   # tag 与 package.json 一致才 0
```


---

## 3. 国内网络友好的分发（GitHub 慢的话）

> ⚠️ 下面举例用的 `release/FinBook-1.1.0-debug.apk` 是 2026-05-27 的包，**比当前代码旧 6 个月**
> （没有 schema v6、没有本轮修掉的几十个 P0）。只适合验证"分发链路通不通"，不要拿它记真账。
> 要给别人用，先按 §1 打 tag 出正式包。

把 `release/FinBook-1.1.0-debug.apk` 直接上传到任意一处，得到一个链接/二维码：

- **蓝奏云**：6 MB 的包免费、免登录下载，适合发群里
- **夸克 / 阿里云盘**：有分享页和小程序码
- **微信直接发文件**：6 MB 完全发得动，对方点开 → 用其他应用打开 → 安装
- **自建 HTTP**（同一 WiFi 下最快）：

```powershell
cd "D:\accounting app\release"
python -m http.server 8000
# 手机浏览器访问 http://<你的局域网 IP>:8000/FinBook-1.1.0-debug.apk
```

---

## 4. 完全不用装 APK 的路子

这套代码本身就是 Vite + Vue3 的纯静态产物，数据库层已经带 `H5Database`（IndexedDB/localStorage）。所以 `npx vite build` 出来的 `dist/` 可以直接丢到任意静态托管（GitHub Pages / Vercel / Cloudflare Pages / 对象存储），别人用手机浏览器打开就是一个可用的记账 App，还能"添加到主屏幕"变成 PWA。

适合"只想让朋友试试，不想教他装 APK"的场景；不适合要长期离线保存数据的场景（清浏览器缓存会丢）。

---

## 5. 对方安装时可能踩的三个坑

1. **"未安装应用" / "应用未安装"**
   手机里装过同包名 `com.finbook.app` 的旧版且签名不同 → 先卸载再装。
2. **"禁止安装未知来源应用"**
   设置里给浏览器/文件管理器开"安装未知应用"权限；部分国产 ROM（MIUI/ColorOS/HarmonyOS）还会二次弹"安全检测"，选继续安装。
3. **"解析包出现问题"**
   下载被截断（微信/网盘预览有时会下不全），比对 `sha256`：

```powershell
Get-FileHash FinBook-1.1.0-debug.apk -Algorithm SHA256
# 1192458FF87DFFCF35BBE5750DF5D4640601A08699FF1F2664DF0B2B05006646
```

---

## 6. APK 里到底装了什么

Capacitor 壳 + `dist/` 静态资源 + `sql.js`（WASM）。数据库文件落在 App 私有目录 `Directory.Data/accounting.db`，同时把整库 base64/JSON 备份一份到 localStorage。所以：

- 卸载 App = 删账本（CI 已把 `allowBackup` 改成 `false`：Google 云备份 / `adb backup` **不会**再带走账本 —— 换机只能靠 App 内导出，见下条）
- 升级安装（同签名）= 数据保留
- 换签名 = 必须卸载 = 数据没了

导出备份请走 App 内「设置 → 导出」：文件写在 App **私有目录**（`Directory.Data/export/`），再通过**系统分享面板**交给微信 / 邮件 / 文件管理器。

> ⚠️ 不要指望写到 `Download/FinBook/`：Capacitor 8 + Android 11+ 下 `Directory.ExternalStorage` 需要 `MANAGE_EXTERNAL_STORAGE`（全盘访问）或 `WRITE_EXTERNAL_STORAGE`，而 Capacitor 的 android 模板 manifest 只有 `INTERNET`，`capacitor.config.json` 里的 `android.permissions` 是**非法键**、会被整段忽略（已在 WP-G 删除）。详见 `docs/BUGS-REPORT-WP-G.md` §2。
> 私有目录里的文件在卸载 App 时会被一起删除，所以导出后请立刻分享出去。
