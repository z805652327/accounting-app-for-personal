# FinBook 分发指南

给"别人"装 FinBook 的三条路，按推荐度排序。

---

## 0. 当前状态（先看这个）

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/z805652327/accounting-app-for-personal （public） |
| 包名 | `com.finbook.app` |
| 版本 | 1.1.0（package.json / build.gradle 同源） |
| 已有 Release | 无（0 个） |
| Actions 产物 | 13 次构建全部成功，但 **artifact 90 天后自动删除**，2026-05-27 那批已于 2026-08 过期 |
| 本机可用 APK | `release/FinBook-1.1.0-debug.apk`（6.04 MB，debug 签名，来自 CI 第 13 次构建 85d219e） |

结论：**现在没有任何一个链接能给别人下载**。要么把本地这个 APK 发出去，要么先跑一次发布流程（下面第 1 条）。

---

## 1. GitHub Release（推荐，一次配置永久可用）

`.github/workflows/build-apk.yml` 已改成：

- push 到 `master` / `main` → 构建 + 上传 artifact（90 天）
- **push 一个 `v*` tag → 构建 + 自动创建 Release 并把 `FinBook-<version>.apk` 挂上去**
- 版本号从 `package.json` 自动读，自动写进 Gradle 的 `versionCode` / `versionName`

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

有这 4 个 Secret，workflow 自动走 `assembleRelease` + 正式签名；没有就退回 debug 签名并打 warning。**keystore 文件本身不要提交到仓库**，丢了就再也无法给老用户做增量升级。

---

## 3. 国内网络友好的分发（GitHub 慢的话）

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

- 卸载 App = 删账本（`allowBackup=true`，云备份/换机迁移有机会救回来）
- 升级安装（同签名）= 数据保留
- 换签名 = 必须卸载 = 数据没了

导出备份请走 App 内「设置 → 导出」：文件写在 App **私有目录**（`Directory.Data/export/`），再通过**系统分享面板**交给微信 / 邮件 / 文件管理器。

> ⚠️ 不要指望写到 `Download/FinBook/`：Capacitor 8 + Android 11+ 下 `Directory.ExternalStorage` 需要 `MANAGE_EXTERNAL_STORAGE`（全盘访问）或 `WRITE_EXTERNAL_STORAGE`，而 Capacitor 的 android 模板 manifest 只有 `INTERNET`，`capacitor.config.json` 里的 `android.permissions` 是**非法键**、会被整段忽略（已在 WP-G 删除）。详见 `docs/BUGS-REPORT-WP-G.md` §2。
> 私有目录里的文件在卸载 App 时会被一起删除，所以导出后请立刻分享出去。
