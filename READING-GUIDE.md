# ContractProbe 源码阅读指南

给"想读懂这份 AI 生成的代码"的人用。顺序按依赖方向排，不按目录字母排：先看数据长什么样，再看无依赖的确定性内核，再看向上组装的执行器，然后看把不可信输入收窄的校验器，最后看 Pi 接线。

规模：`src/` 25 个文件约 5000 行，`test/` 21 个文件约 3300 行。核心一天可读完，`eval/` 和 `demo/` 按需再看。

## 阅读原则

- 每段只读一两个文件，遇到不认识的函数先跳过，读完下一段再回头。
- 每段末尾有一个自测问题。答不上就重读该段，不要往后翻。
- 每段的"动手"都是可选的，但做了记得更牢。
- 不要从 `extension.ts` 开始。它是胶水层，没有信息量，会让你一直跳转。

## 先纠正一份过期文档

`pi-learning/apiflow-学习路线.md` 的阶段 B–G 描述的是旧 SDK 版本，提到的 `src/planner.ts`、`src/failure-reviewer.ts`、`src/agent-workflow.ts`、`src/report.ts`、`src/workflow-report.ts`、`runs/`、`npm run plan`、`npm run agent-run` 在当前代码里都不存在。它的"已知局限"和"简历写法"两节仍有参考价值，文件清单部分请忽略。

## 第 0 段：先建立形状，不看代码

| 文件 | 只看什么 |
|---|---|
| `README.md` | 一次 `/api-test` 的六步流程、"支持范围"清单 |
| `ARCHITECTURE.md` | 中间那张 ASCII 调用链图 + "ContractProbe 提供什么"职责表，这就是后面读代码的地图 |
| `package.json` | 只有一行重要：`"pi": { "extensions": ["./src/extension.ts"] }` |
| `demo/openapi.json` | 5 个接口、1 个安全方案、`servers[0].url` |
| `examples/excessive-refund.json` | 一份完整计划：3 步、`save` 变量、`{{token}}` 插值 |

先手读这两个 JSON，比读代码更有效。TypeScript 类型只是这两个 JSON 的形状描述。

读这两个 JSON 时先记住一个时间顺序，它决定后面所有校验规则的样子：**计划先被静态校验，再被真实执行。** 校验的时候还没有发出任何请求（`src/extension.ts` 的 `execute_api_test` 先调 `validatePlanAgainstOpenApi` 与 `validateRevision`），所以计划里写的是 `{{orderId}}` 这种未替换的变量，而不是真实 ID。

自测：`excessive-refund.json` 第三步的路径是 `/orders/{{orderId}}/refund`，而 OpenAPI 里写的是 `/orders/{orderId}/refund`。校验器要判断这两者是"同一个接口"，但此时 `orderId` 还没有值。它凭什么能判定？

## 第 1 段：数据协议

**`src/types.ts`**（91 行）— 全部内容都是类型，没有逻辑。

要记住的词汇：`TestPlan` / `TestStep` / `TestAssertion`（四种 kind）/ `StepResult` / `PlanRun`。

注意 `StepResult` 是判别联合，`outcome` 有四个取值：`passed`、`assertion_failure`、`plan_error`、`transport_error`，后两个额外带 `errorMessage`。项目里所有失败都落进这四个值。

自测：`PlanRun.passed` 是怎么算出来的？为什么不是"最后一个 step 通过"？

## 第 2 段：无依赖的纯函数层

顺序有意义，`executor.ts` 会依次调用它们。

| 文件 | 行数 | 读的重点 |
|---|---|---|
| `src/json-path.ts` | 38 | `$` 和 `$.a.b` 的正则守门；遍历时对非对象返回 `undefined` |
| `src/variable-store.ts` | 89 | 整串占位符保留原始类型（`{{amount}}` 可以是数字）；嵌在字符串里才 `String()`；对象不能嵌进字符串 |
| `src/assertion-engine.ts` | 71 | 四种断言的 `switch`；`jsonValuesEqual` 是手写深比较 |
| `src/redaction.ts` | 195 | 五组脱敏函数；`isSensitiveKey` 先去掉 `-`/`_` 再匹配；`redactedValueMatches` 用于比较哈希过的断言期望值 |
| `src/binary-part.ts` | 51 | 计划里的合成文件零件 `{bytes, filename, contentType}`；上限与确定性内容 |

自测：如果先 `variables.set` 再跑断言（顺序反过来），哪里会坏？（提示：失败步骤会污染后续步骤的变量）

## 第 3 段：执行内核

**`src/executor.ts`**（352 行）— 全项目最值得精读的文件，分两次读。

第一次读 `executePlan`：外层循环、首个失败即停、`passed` 的计算。

第二次逐行读 `executeStep`，它按固定顺序做九件事：

1. 解析路径和 Header 里的变量
2. 拼接 base URL 和请求路径
3. 无 `content-type` 且有 body 时补 `application/json`
4. **脱敏后**记录 request
5. `fetch`，带超时和 `redirect: "manual"`
6. 读响应体，带 `maxResponseBytes` 上限
7. 记录 response
8. 逐条断言，不短路（全部跑完才知道哪几条失败）
9. 全部通过后才执行 `save`

然后看 `readResponseBody` 的双重字节数检查，和 `resolveRequestUrl` 里 base path 的拼接规则。

动手：复制 `examples/excessive-refund.json`，把第三步期望从 400 改成 200，对正常服务跑一遍，先预测结果再验证。

自测：`transport_error` 和 `plan_error` 分别在哪一行产生？为什么 `fetch` 的失败要单独一层 `try`？

## 第 4 段：三个把不可信输入收窄的校验器

这三个文件都是"外部输入 → 内部类型"的转换器。读的时候注意每个文件里 `requireObject` 上方那句注释，它说明了这里的运行时检查服务于哪条信任边界。

| 文件 | 行数 | 读的重点 |
|---|---|---|
| `src/openapi-parser.ts` | 493 | 文件边界。解本地 `$ref`（带循环截断）、按接口容错并记录跳过原因、选定请求体编码（JSON/表单）；`getSensitiveRequestNames` 为什么在这个文件（脱敏需要的名字来自规范） |
| `src/plan-loader.ts` | 168 | 计划边界。`parseTestPlan(value: unknown)` 逐层 `requireX`，这是 TypeBox 之外的第二道校验 |
| `src/plan-validator.ts` | 536 | 交叉校验。`matchesPath` 的 `{param}` 通配、认证要求、必填 body/header/query/cookie、请求体 schema 的 `required`/类型/数值下限、状态码断言必须在规范声明过的响应里、字段断言路径和期望类型对照 response schema、`{{变量}}` 必须先由前序 `save` 定义 |

动手：在计划里写一个不存在的路径，分别走 `parseTestPlan` 和 `validatePlanAgainstOpenApi`，看是哪一层先抛。

自测：`extension-schemas.ts` 的 TypeBox 和 `plan-loader.ts` 看起来重复，为什么两次都要？（一次在工具层挡住模型，一次在纯函数层保证任何调用方都安全 —— 包括测试和现在的 CLI：`src/planner/prompt.ts` 返回的 JSON 同样要过 `parseTestPlan`）

## 第 5 段：Pi 接线

放在最后读，因为这一层只做组装和分发。

1. **`src/extension-schemas.ts`**（62 行）— 模型的工具参数 schema。对照 `types.ts` 看差异：这里 `expected: Type.Unknown()`，因为任意 JSON 值无法在 TypeBox 里完整表达。
2. **`src/workflow-state.ts`**（512 行）— 真正的业务规则全在 `recordRun` / `recordDiagnosis` 的 `throw` 里：最多执行两次、`passed` 只能对应通过的运行、`confirmed_api_defect` 只能对应 `assertion_failure`、`plan_failed_after_revision` 必须发生在第二次之后且第二次计划与第一次不同、修订不得丢弃或放宽已失败的断言（`validateRevision`）。`parseStoredState` 是第三条信任边界（Session JSONL，状态版本 4，包含脱敏后的计划和深度校验的 OpenAPI 摘要）。CLI 也复用这个文件，所以它只依赖 `session-entry.ts` 里的结构化类型，不依赖 Pi。
3. **`src/extension.ts`**（236 行）— 胶水层。按 `registerCommand` → 三个 `registerTool` → `registerEntryRenderer` 的顺序读。重点看 `buildWorkflowPrompt` 那几行：提示词只是引导，真正的强制在 `workflow-state.ts` 和 `plan-validator.ts`。

自测：把 `MAX_EXECUTIONS` 从 2 改成 1，哪些测试会挂？哪些规则靠提示词、哪些靠代码？

补充：`PlanRun` 现在携带提交的计划（`run.plan`）、未脱敏计划的哈希（`run.planFingerprint`）和执行结果；修订判定比较两次的断言，`plan_failed_after_revision` 还要求两次计划的哈希不同。`StepResult` 只记录执行到的步骤，所以判定用 `plan.steps[i]` 与 `steps[i]` 按索引对应。

## 第 6 段：另一个前端

如果只想跑起来，读这一段就够了。

1. **`src/workflow.ts`**（约 300 行）— `executeSinglePlan` 与 `runWorkflow`。看清"计划被静态拒绝"和"执行后失败"是两条不同的路径：前者不消耗执行次数、不产生副作用。
2. **`src/cli.ts`**（约 300 行）+ **`src/cli/args.ts`** — 参数、退出码、报告写出。退出码是接口的一部分，2 不等于成功。
3. **`src/planner/`** — `chat.ts` 只做 HTTP 和 JSON 提取；`prompt.ts` 决定把上一次的什么信息喂回去。
4. **`src/report-html.ts`** — 所有外部字符串都过 `escapeHtml`；报告不加载任何外部资源。

自测：`runWorkflow` 里为什么先 `preparePlan` 再 `executePrepared`，而不是合并成一个函数？（提示：`validateRevision` 必须在第一个请求之前跑完）

## 第 7 段：验证与评测

1. `src/demo-api.ts`（约 430 行）+ `src/demo-api-cli.ts`（约 30 行）— 12 个可独立开关的预埋缺陷；先读其中4个基础场景，再结合 `eval/defects.json` 看完整 ground truth
2. 测试按此顺序读：
   - `test/executor.test.ts` — 一次有状态执行
   - `test/defect-scenarios.test.ts` — 12个缺陷场景的参数化测试（正常实现与对应缺陷实现各跑一次）
   - `test/workflow-state.test.ts` — 状态机规则
   - `test/workflow.test.ts` — 完整循环：通过、缺陷、计划被拒绝、修订后仍失败
   - `test/plan-validator.test.ts` — 交叉校验
   - `test/compat.test.ts` — 跳过原因分类、最小计划合成、特性夹具的声明与实测是否一致
   - `test/extension.test.ts` — 用假 `ExtensionAPI` 驱动真实扩展
3. `EVALUATION.md` — 区分确定性内核、模型评测、框架规范与第三方 smoke test，并重点看“尚未测量”

## 附：一次 `/api-test` 的调用链

```
/api-test 检测超额退款
  └─ extension.ts registerCommand handler
       ├─ findOpenApi(cwd)                    四个候选路径
       ├─ persist(createApiFlowState(...))    appendEntry("api-flow-state")
       └─ pi.sendUserMessage(buildWorkflowPrompt(...))

模型 → inspect_api_spec
  ├─ loadOpenApi(specPath)                    openapi-parser.ts
  ├─ persist(recordInspection(state, api))
  └─ 返回 JSON 文本给模型

模型 → execute_api_test
  ├─ parseTestPlan(params)                    plan-loader.ts
  ├─ validatePlanAgainstOpenApi(plan, api)    plan-validator.ts
  ├─ executePlan(plan, {baseUrl, ...})        executor.ts
  │    └─ VariableStore / evaluateAssertion / redaction
  └─ persist(recordRun(active, run))

模型 → submit_api_diagnosis
  ├─ recordDiagnosis(state, diagnosis)        规则校验
  ├─ appendEntry("api-flow-report", report)
  └─ terminate: true + 注册的 renderer 渲染
```

会话恢复：`session_start` / `session_tree` → `restoreApiFlowState(getBranch())`，只扫当前活动分支。

## 进度

- [ ] 第 0 段：形状
- [ ] 第 1 段：`types.ts`
- [ ] 第 2 段：纯函数层
- [ ] 第 3 段：`executor.ts`
- [ ] 第 4 段：三个校验器
- [ ] 第 5 段：Pi 接线
- [ ] 第 6 段：Demo + 测试 + 评测
