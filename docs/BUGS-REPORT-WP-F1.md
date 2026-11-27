# WP-F1 修复报告（UI-01 / UI-02 / UI-12 / UI-14）

> 写作用域内已全部落地并自测通过；下面第 5 节列出**需要别的 agent 跟进**的页面文件（不在我的作用域）。

## 1. 改动清单

| 文件 | 动作 | 对应 bug |
|---|---|---|
| `src/stores/security.ts` | **新建**：PIN 哈希/盐/迁移 + 启动闸门状态机 | UI-01 |
| `src/components/PinDialog.vue` | **新建**：6 位数字输入、可重试、错误提示、忘记密码逃生口 | UI-01 |
| `src/App.vue` | 重写启动流程：闸门在首屏渲染之前；`router-view` 只在解锁后挂载；删除 `prompt()` 与 `document.body.innerHTML` | UI-01 |
| `src/stores/dialogs.ts` | `ModalOptions/ModalState` 增加 `editable/placeholderText/defaultValue/inputType/maxlength/value`；`showModal` 返回 `ModalResult{confirm,cancel,content}`；新旧调用串行结算 | UI-02、UI-14 |
| `src/components/ModalDialog.vue` | 支持输入框（`v-if="editable"`、回车确认、自动聚焦），确认/取消走 `confirmModal()/cancelModal()` | UI-02 |
| `src/components/ActionSheet.vue` | 改走 `selectActionSheetItem()/dismissActionSheet()` | UI-14 |
| `src/uni-shim.ts` | `showModal` 透传 `editable/placeholderText/defaultValue/inputType/maxlength`，`success/complete` 回传 `{confirm,cancel,content}`，支持 `fail`；`showActionSheet` 返回 tapIndex（取消/被顶 = -1） | UI-02、UI-14 |
| `src/stores/subjects.ts` | `r.subject_code → r.subjectCode`；并把未导出的 `accounts` 加入 store 返回值 | UI-12 |
| `src/__tests__/WF1-pin-security.test.ts` | 新建，24 条 | ①② |
| `src/__tests__/WF1-dialogs.test.ts` | 新建，13 条（happy-dom） | ②③ |
| `src/__tests__/WF1-subjects-tree.test.ts` | 新建，3 条 | UI-12 |
| `docs/BUGS.md` | UI-01/UI-02/UI-12/UI-14 追加 `✅ 已修 (WP-F1)` | — |

验证：`npx vitest run src/__tests__/WF1-*.test.ts src/__tests__/vue-components.test.ts` → **64/64 绿**；
`npx vite build` 成功；四个 SFC（App/PinDialog/ModalDialog/ActionSheet）`@vue/compiler-sfc` 编译通过。
（全量 `npx vitest run` 当前红的 3 个文件是 `services.test.ts`、`coverage-gaps.test.ts`（AmortizationService FK）与 `WA-migration.test.ts`，均不在本包范围。）

## 2. UI-01：应用锁

### 2.1 根因
- `window.prompt` 在 Capacitor Android WebView 不实现 → 恒 `null` → `pin !== pinRow.value` → `document.body.innerHTML` 覆盖整页 = 永久白屏，重启无用。
- 校验位置在 `store.load()` 之后：即使校验失败，首页数据已经渲染过一帧。
- `app_settings.app_pin` 明文存储。

### 2.2 新存储
- `app_pin_hash` = `sha256(salt + pin)`（小写 hex）
- `app_pin_salt` = 16 字节随机 hex（`crypto.getRandomValues`，无则退 `Math.random`）
- 明文 `app_pin` 行在升级/校验通过后被删除。
- **不用 WebCrypto**：`capacitor.config.json` 是 `androidScheme: "http"` → 非安全上下文 → `crypto.subtle` 为 `undefined`。因此 `src/stores/security.ts` 自带纯 TS 同步 SHA-256（已用 NIST 向量锁定）。

### 2.3 迁移策略（重要）
`readPinState()` **明文优先**：若 `app_pin` 存在，一律按 legacy 处理，校验通过后立即 `setPin()` 升级（新盐 + 删明文）；没有明文才用 `app_pin_hash`/`app_pin_salt`。

理由：在 `security.vue` 改成写哈希之前，只有它会写 `app_pin`。若用户刚在设置页改了密码（新明文 + 旧哈希并存），哈希优先会让**新密码永远打不开**——等于 UI-01 换个位置复发。明文优先时新密码立刻生效，并被收敛成哈希。

### 2.4 闸门（首屏之前）
`App.vue` 在 `setup()` 里同步发起 `bootstrap()`（不是 `onMounted`）：

```
open db → readPinState()
 ├─ enabled  → status='locked' → nextTick → hideSplash → await requestPinUnlock()
 │              ├─ true  → status='ready' → nextTick → hideSplash → initAfterUnlock(db)
 │              └─ false → status='locked-out'（显示"忘记密码"说明 + 重新输入按钮）
 └─ disabled → status='ready' → initAfterUnlock(db)
```

`<router-view />` 只在 `status === 'ready'` 的 `v-else` 分支里，**PIN 未通过时页面根本不挂载**，不存在"数据先渲染出来"的窗口。
`initAfterUnlock()`（归档 60 天、`purgeExpired`、`pending.generateAll`、store 预加载）全部移到解锁之后。

### 2.5 PinDialog
- 6 位数字输入框（`type=password` + `inputmode=numeric` + `maxlength`，**真实渲染、可见可点**，避免隐藏输入框在 WebView 拿不到焦点反而锁死）
- 输满自动提交；错误清空重试，显示「密码错误（已错 N 次）」
- 「忘记密码？」→ `showModal` 展示 `FORGOT_PIN_HELP`（教用户清应用数据/删库 + 提醒备份）→ 确认后 `cancelPinUnlock()`

## 3. UI-02：showModal 的 editable / content

新契约（`src/stores/dialogs.ts` + `src/uni-shim.ts`）：

```ts
uni.showModal({
  title, content,
  editable?: boolean, placeholderText?: string, defaultValue?: string,
  inputType?: string, maxlength?: number,
  confirmText?, cancelText?,
  success?, fail?, complete?,
}): Promise<{ confirm: boolean; cancel: boolean; content: string }>
```

- 确认 → `{confirm:true, cancel:false, content: <输入值>}`；取消/遮罩 → `{confirm:false, cancel:true, content: <当前输入值>}`；不可编辑时 `content` 恒为 `''`。
- `settings/export.vue` 的 `success: res => res.content === row.value` **不用改页面就能工作**（已被 `WF1-dialogs.test.ts` 的 `res.content === row.value` 用例锁死）。
- 旧调用方（`res.confirm` / `res.cancel`）语义不变。

## 4. UI-12 / UI-14
- UI-12：四个数据库实现都把行映射成 camelCase，`r.subject_code` 恒 `undefined` → 科目树里账户节点 `code/name` 为空不显示。改读 `r.subjectCode` / `r.subjectId`，并把 `accounts` 从 store 暴露出来供页面/测试读取。
- UI-14：`showModal`/`showActionSheet` 每次调用先结算上一个（旧调用 resolve 为「取消」，ActionSheet 为 `-1`），再用新状态覆盖 → 连点两次导出不再让第一个 `await` 永久挂起。

## 5. 需要别的 agent 跟进（不在 WP-F1 作用域）

### 5.1 `src/pages/settings/security.vue`（**必须改，否则哈希永远写不进去**）
现状：`onShow` 只查 `app_pin`；`savePin()` 明文 `INSERT OR REPLACE ... VALUES ('app_pin', ?)`；关闭应用锁只 `DELETE ... key='app_pin'`（会残留 `app_pin_hash` → 用户关掉锁之后 App 仍然锁着）。

改成（API 在 `src/stores/security.ts`）：
```ts
import { isPinEnabled, setPin, clearPin } from '@/stores/security'

// onShow
hasPin.value = await isPinEnabled(db); enabled.value = hasPin.value

// toggle(false)
await clearPin(db)                       // 删 app_pin_hash / app_pin_salt / app_pin 三个 key

// savePin()
await setPin(db, pin.value)              // 内部生成随机盐、写 hash+salt、删明文
```

### 5.2 `src/pages/settings/export.vue`
`checkPin()` 现按明文比对 `row.value`。迁移后 `app_pin` 行为空（`!row?.value`）→ **直接放行，导出等于没有密码校验**。
改成：
```ts
import { isPinEnabled, verifyPinFromDb } from '@/stores/security'
if (!await isPinEnabled(db)) return true
// success 回调里
if (res.confirm && await verifyPinFromDb(db, res.content)) resolve(true)
```

### 5.3 `src/pages/settings/index.vue`
第三次确认（"请输入确认清空"）没有传 `editable`，现在仍然点一下就清库。改成：
```ts
const res3 = await uni.showModal({
  title: '最终确认', content: '请输入"确认清空"以执行此操作',
  editable: true, placeholderText: '确认清空',
  confirmText: '确认清空', cancelText: '取消',
})
if (!res3.confirm || res3.content !== '确认清空') return
```

### 5.4 其他 `uni.showModal` 调用方
`accounts/detail.vue`、`transactions/detail.vue`、`settings/{depreciation,recently-deleted,recurring,subjects}.vue` 都只读 `res.confirm`，**无需改动**；但如果它们需要输入类的二次确认，现在可以传 `editable`。

## 6. 测试覆盖（要求项对照）
1. `hashPin`/`verifyPin` 往返、盐不同则哈希不同、明文不落库、NIST 向量 → `WF1-pin-security.test.ts`
2. `showModal({editable:true})` 的 `success` 能拿到输入的 `content`（含 `export.vue` 原样逻辑） → `WF1-dialogs.test.ts`
3. 连续两次 `showModal` 时第一个 promise 不会永远挂起（另有 ActionSheet 版本） → `WF1-dialogs.test.ts`
4. 额外：明文→哈希自动升级、新明文覆盖旧哈希、闸门错误重试/取消/并发、UI-12 科目树账户节点
