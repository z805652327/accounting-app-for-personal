# PATCH-SUGGEST（WA2）—— 系统凭证 / 账本不平提示的页面侧接线

> 背景：R3 审查 F1/F2 的修复（schema v4 + setup 平衡凭证 + 折旧末期倒补）。
> 服务层与仓储层已由 WA2 落地；下面这些文件**不在 WA2 的写域**，只给补丁建议，请对应 owner 落地。
> 已就绪的底层能力：
> - `TransactionRepository.getLedgerBalance(): { debit, credit, balance, balanced }`
> - `TransactionRepository.findUnbalanced(): Array<{ id, txDate, txType, note, source, debit, credit, diff }>`
> - `transactions.source`（`manual` / `opening` / `year_end_close` / `depreciation` / `amortization` / `recurring` / `transfer_between_accounts`）
> - 仓储层守卫：`softDelete / permanentDelete / update` 对 `source <> 'manual'` 抛
>   `期初建账凭证不能直接删除，请使用对应功能（…）`

---

## 1. `src/pages/transactions/detail.vue` —— 系统凭证的编辑/删除入口

现在：任何交易都显示「编辑 / 删除」，点了会得到仓储层抛出的中文错误（体验像 bug）。
建议：进页面时把 `source` 读出来，非 `manual` 时禁用两个按钮并给出说明。

```ts
// <script setup> 里，load() 之后
import type { IDatabase } from '@/database'
const isSystemVoucher = ref(false)
const systemLabel = ref('')

const SOURCE_LABELS: Record<string, string> = {
  opening: '期初建账', year_end_close: '年末结账', depreciation: '折旧计提',
  amortization: '摊销', recurring: '定期记账', transfer_between_accounts: '账户划转',
}

// load() 内部（已有 db 变量）
const srcRow = await db.queryOne<{ source: string }>(
  'SELECT source FROM transactions WHERE id = ?', [id]
)
const src = srcRow?.source ?? 'manual'
isSystemVoucher.value = src !== 'manual'
systemLabel.value = SOURCE_LABELS[src] ?? '系统'
```

```html
<button v-if="!isSystemVoucher" @click="goEdit">编辑</button>
<button v-if="!isSystemVoucher" @click="remove">删除</button>
<text v-else class="system-hint">
  这是{{ systemLabel }}凭证（由系统生成）。如需调整，请到对应功能里操作：
  期初建账 → 重置后重新初始化；结账 → 年末结账页；折旧/摊销 → 对应页面。
</text>
```

## 2. `src/App.vue`（或 `src/pages/index/index.vue`）—— 账本不平的**主动**提示

现在：只有「设置 → 数据对账」手动点「开始检查」才看得到借贷差；资产负债表只是安静地显示"不平"。
建议：启动后（以及每次从记账页返回首页时）跑一次 `getLedgerBalance()`，不平就在顶部显示一条横幅，并给出入口。

```ts
// App.vue 的 onMounted / ready 之后就绪时
import { TransactionRepository } from '@/repositories/transaction-repo'
import { getDatabase } from '@/database/factory'

const ledgerUnbalanced = ref<{ balance: number } | null>(null)
async function checkLedger() {
  try {
    const db = await getDatabase()
    const r = await new TransactionRepository(db).getLedgerBalance()
    ledgerUnbalanced.value = r.balanced ? null : { balance: r.balance }
  } catch { ledgerUnbalanced.value = null }
}
```

```html
<!-- 与现有 save-banner 同款样式，点击跳「数据对账」 -->
<view v-if="ledgerUnbalanced" class="danger-banner" @click="gotoReconciliation">
  ⚠ 账本借贷不平：差额 ¥{{ Math.abs(ledgerUnbalanced.balance).toFixed(2) }}，报表不可信 —— 点此查看
</view>
```

## 3. `src/pages/settings/reconciliation.vue` —— 自动检查 + 指出是哪一张

现在：`runCheck()` 只在点按钮时执行，且只给全库差额，不说是哪张凭证。
建议：`onShow` 时自动跑一次；不平则列出 `findUnbalanced()` 的前 20 条（含 id / 日期 / 摘要 / 差额），并可跳转到该笔交易。

```ts
import { onShow } from '@/uni-shim'
import { TransactionRepository } from '@/repositories/transaction-repo'

const unbalanced = ref<Array<{ id: number; txDate: string; note: string | null; diff: number }>>([])

async function runCheck() {
  // …现有实现保留…
  const db = await getDatabase()
  unbalanced.value = await new TransactionRepository(db).findUnbalanced()
}

onShow(() => { runCheck() })   // 主动检查，不再依赖用户点按钮
```

```html
<div v-if="unbalanced.length" class="error-detail">
  <text v-for="u in unbalanced.slice(0, 20)" :key="u.id">
    #{{ u.id }} {{ u.txDate }} {{ u.note || '(无摘要)' }} 差额 {{ u.diff.toFixed(2) }}
  </text>
  <text v-if="unbalanced.length > 20">…共 {{ unbalanced.length }} 张</text>
</div>
```

## 4. `src/stores/accounts.ts:51-85` —— 账户页的"初始余额"应与 setup 同口径

现象：这条路径写的是**平衡**的双分录（`Dr 账户 / Cr 301`），这点是对的，不要改坏；
但 `tx_type` 用的是 `'transfer'`，于是 `ReportGenerator.classifyTransferLegs` 会把对方腿（301 权益）
判成 **financing**，期初现金被算成"筹资流入"（与 setup 路径行为不一致；R3 实测 CF 分类差异即来自这里）。
建议：与 setup 保持一致 —— `tx_type='opening'`、`source='opening'`。

```diff
       const txId = await db.insert(
-        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id)
-         VALUES ('transfer', ?, ?, ?, ?)`,
+        `INSERT INTO transactions (tx_type, tx_date, amount, subject_id, account_id, source)
+         VALUES ('opening', ?, ?, ?, ?, 'opening')`,
         ['transfer', openingDate, absAmount, data.subjectId, id]
       )
```
（`classifyCashFlow('opening')` 返回 null → 只进 `openingCash`，不进任何分类。）

## 5. 其余系统凭证产线：补 `source`

| 位置 | 现在的写法 | 建议 |
|---|---|---|
| `src/pages/settings/year-end-close.vue:157-175` | `INSERT INTO transactions (…) VALUES ('transfer', …)` | 加 `source='year_end_close'`（v4 迁移已给历史数据打过标；新结账凭证需要这一行） |
| `src/services/amortization.service.ts:213-230` | 摊销凭证 | 加 `source='amortization'` |
| `src/services/recurring.service.ts` | 定期记账生成的凭证 | 加 `source='recurring'` |
| `src/services/depreciation.service.ts` | 折旧计提凭证（WA2 写域内，但**故意未打标**） | 见下方说明 |
| `src/services/pending.service.ts` | 待办执行 → 调上面两个 service | 由上面两处覆盖 |

> **折旧/摊销为什么故意保持 `manual`**：打标后 `softDelete/update` 会直接拒绝，
> 而当前 UI 没有「冲销某期折旧」的替代入口 —— 直接拦会让用户**无法修正**错提的折旧，
> 属于功能回退。建议顺序：先在折旧/摊销页加"作废本期（写反向凭证）"，
> 再把这两类凭证切到 `source='depreciation'/'amortization'`。
> 在此之前，它们的 `note`（`折旧：xxx` / `摊销：xxx`）足以让用户辨认。

---

## 附：迁移对老数据的处理（已实现，供页面侧知情）

`runMigrations` v3→v4 会做三件事：
1. `ALTER TABLE transactions ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'`；
2. 把**同一天**的 `note LIKE '%期初%'` 且逐笔借贷不等的凭证**合并成一张平衡凭证**
   （腿的科目/账户/方向/金额原样保留，残差补 30100），并在 `edit_history` 记
   `opening_balance_repaired`；已经平衡的凭证不动；
3. 给 `note LIKE '%期初%'` 的历史凭证打 `source='opening'`、`note='年末结账'` 的打 `source='year_end_close'`。
   于是老库里的期初/结账凭证**立刻**受仓储层保护。
