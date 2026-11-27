# WP-D 观察报告（跨包发现，未修改他人文件）

> 记录人：WP-D（报表与期间）。按 `docs/BUGS.md` §0.2，作用域外的问题只记录、不动手。

## D-01 · `amortization_schedules` FK 与现有测试不匹配（P0 阻塞，属 WP-A / WP-E 交界）

- 现象：`src/__tests__/services.test.ts`（5 条）与 `src/__tests__/coverage-gaps.test.ts`（1 条 `AmortizationService — fallback edge case`）全部报
  `Error: FOREIGN KEY constraint failed`，栈顶为 `AmortizationService.create` → `INSERT INTO amortization_schedules`。
- 根因：WP-A 已按 §1 把 `amortization_schedules.l3_subject_id` 的 FK 改成 `accounts(id)`（`src/database/schema.ts` 的 `amortizationSchedulesDdl`），但上述测试仍传**科目 id**（`resolve.id('50101')`），因此 FK 直接拒写。
- 归属：schema 是 WP-A、服务是 WP-E、测试文件不在任何人的写作用域里。
- 建议：由 WP-E 在 `AmortizationService.create` 里明确“`l3SubjectId` 是账户 id”（并在取不到账户时写 NULL，JE-06），同时把这些测试的参数换成真实 `accounts.id`；或在验收清单里把这 6 条标为待修。
- WP-D 侧已确认：这 6 条与报表/期间口径无关，WP-D 的 4 个测试文件全绿。

## D-02 · 新增测试文件自身语法错误（属 WP-F / WP-? 的临时调试文件）

- `src/__tests__/WF1-scratch.test.ts` → `Failed to parse source ... Install @vitejs/plugin-vue`（在 vitest 里直接 import `.vue`）。
- `src/__tests__/WF3-ui10-ui11-periods.test.ts` → `SyntaxError: missing ) after argument list`（用 `new Function` 拼 `await`/模板串）。
- `src/__tests__/WF3-ui13-accounts.test.ts` → `SyntaxError: Unexpected identifier 'as'`（把 TS `as` 断言留在 `new Function` 的 body 里）。
- 这三个是临时验证脚本性质的测试，会让 `npx vitest run` 整体变红，验收标准 §3.1 要求全绿，建议提交前删掉或改成不依赖 `new Function` 的断言。

## D-03 · `WB-soft-delete.test.ts` 的级联删除用例

- `WB — RP-02 permanentDelete 守卫 / 事务 / 级联 > 永久删除会级联清掉 6 张从属表` 报 `FOREIGN KEY constraint failed`（`WB-soft-delete.test.ts:139`）。
- 看起来是该测试造数据时引用了不存在的父行，属 WP-B 自己的用例，与 WP-D 无关。
