# ContractProbe Extension 架构

## 问题

LLM 能根据接口文档设计业务流程，但自由文本计划不能安全地直接驱动 HTTP；普通测试程序能稳定判断结果，却要求开发者提前写死每个流程。

例如“检测超额退款”需要模型理解应该先登录、创建订单、保存订单 ID，再发起大于订单金额的退款。但返回状态是否为 400、金额是否超限，必须由程序确定性判断。

## 方案

```text
用户 /api-test <goal>
        ↓
Pi 当前 Session 和当前模型
        ↓
inspect_api_spec
        ↓ OpenAPI facts
模型生成结构化 TestPlan
        ↓
execute_api_test
        ├─ Plan Parser
        ├─ OpenAPI Validator
        ├─ HTTP Executor
        ├─ Variable Store
        └─ Assertion Engine
        ↓ PlanRun
模型复核失败，必要时最多修订一次
        ↓
submit_api_diagnosis
        ↓
Session 自定义状态 + TUI 报告
```

## 两个前端，一个内核

```text
CLI（src/cli.ts）                        Pi 扩展（src/extension.ts）
  inspect / preview 只读检查                  /api-test <目标>
  run   手写/录好的计划                     /api-test <目标>
  test  模型出计划，程序定结论               模型调三个工具
        └──────────────┬──────────────┘
                       ↓
              src/workflow.ts
        读规范 → 计划 → 校验 → 执行 → 修订一次
                       ↓
   openapi-parser / plan-validator / executor / workflow-state
```

`workflow.ts` 不导入任何宿主包，只用 Node 标准库。它有两个入口：

- `executeSinglePlan`：一份计划、一次执行、没有修订预算。CLI 的 `run` 用它，把痛苦留给人写的那份计划。
- `runWorkflow`：完整循环，复用 `workflow-state.ts` 的全部规则（最多两次执行、修订不得放宽断言、诊断必须与最新运行一致）。

结论的产生方式是两个前端唯一的实质差异。扩展里由模型提交诊断、程序校验一致性；CLI 里由 `deriveDiagnosis` 从执行结果直接推导，模型只能影响计划。这是有意为之：把"计划是错的"和"接口是错的"分开需要判断，扩展允许模型做这个判断并用状态机兜底，CLI 选择不做这个判断并如实报告证据不足。

`src/planner/` 是一个可替换的规划器：`chat.ts` 是零依赖的 OpenAI 兼容客户端，`prompt.ts` 是提示词和 JSON 提取。它只依赖 `fetch`，所以任何兼容端点都能用。

`src/session-entry.ts` 定义了内核唯一需要的会话形状（`type` / `customType` / `data`）。在这之前，`workflow-state.ts` 直接导入 Pi 的 `SessionEntry` 类型，导致核心在没有宿主包时无法通过类型检查——也就是说，最核心的代码恰恰是无法验证的那部分。改成结构化类型后，`tsconfig.core.json` 可以无条件地在 CI 里跑。

## Pi 提供什么

- `ExtensionAPI`：注册命令、工具、事件和自定义渲染器；
- 当前 Session：模型、Provider、上下文和分支；
- Agent Loop：模型响应、工具执行、ToolResult 回传和后续 Turn；
- Session JSONL：`appendEntry` 保存 ContractProbe 状态和最终报告；
- TUI：展示工具调用和持久报告。

ContractProbe 不再创建 `new Agent()`，不再固定 DeepSeek，也不再实现自己的外层 Agent 循环。

## ContractProbe 提供什么

| 模块 | 职责 |
|---|---|
| `src/workflow.ts` | 宿主无关的编排：单计划执行、完整循环、确定性诊断 |
| `src/cli.ts` | `inspect` / `preview` / `run` / `test` 四个子命令、退出码、报告写出 |
| `src/cli/args.ts` | 参数解析，按子命令限定可用选项，纯函数 |
| `src/planner/chat.ts` | 零依赖的 OpenAI 兼容客户端与 JSON 提取 |
| `src/planner/prompt.ts` | 规划提示词，把上一次的真实结果喂回下一轮 |
| `src/report-html.ts` | 自包含 HTML 报告，所有外部内容转义 |
| `src/report-text.ts` | 终端报告，无颜色转义 |
| `src/extension.ts` | 注册 `/api-test`、三个工具、Session 生命周期和报告渲染 |
| `src/workflow-state.ts` | 工作流状态机、两次执行上限、诊断一致性和分支恢复 |
| `src/extension-schemas.ts` | 模型工具参数的 TypeBox Schema |
| `src/openapi-parser.ts` | 把不可信 OpenAPI JSON 收窄为接口事实：解本地 `$ref`、按接口容错、记录跳过清单与请求体编码 |
| `src/plan-loader.ts` | 校验模型提交的 `TestPlan` |
| `src/plan-validator.ts` | 检查路径、方法、认证、请求体、状态码、JSON Path、变量来源，以及字段断言与 response schema 的路径和类型 |
| `src/executor.ts` | 顺序执行有状态 HTTP 流程，按接口声明的媒体类型编码 JSON/表单/multipart/原始字节，二进制响应只记元信息 |
| `src/binary-part.ts` | 解析计划里的合成文件零件 `{bytes, filename, contentType}` 并生成确定性内容 |
| `src/variable-store.ts` | 保存并解析跨步骤变量 |
| `src/assertion-engine.ts` | 执行确定性断言 |
| `src/redaction.ts` | 对请求和响应中的敏感字段脱敏 |

## 为什么是三个工具

`inspect_api_spec` 把规范读取变成明确阶段，防止模型在没有接口事实时编造路径。

`execute_api_test` 是受约束的副作用边界。模型只能提交结构化计划，程序校验通过后才发送请求。

`submit_api_diagnosis` 是终止边界。它校验结论与最新运行是否一致，例如失败运行不能提交 `passed`，并把结果写入 Session。

## 状态与分支

每次状态变化通过 `pi.appendEntry("api-flow-state", state)` 保存。状态里包含每次提交的计划（`PlanRun.plan`，请求头、body 和 path query 已脱敏，敏感断言期望值以哈希保存，变量保持未替换）、未脱敏计划的哈希（`PlanRun.planFingerprint`）和它的执行结果，所以修订判定可以比较两次的断言，并确认第二次计划确实发生了变化。状态格式版本为 5；用户显式指定的 Base URL 随分支持久化，旧版本或不满足要求的条目在恢复时被丢弃。

扩展在 `session_start` 和 `session_tree` 时只扫描当前活动分支的 `getBranch()`，恢复最后一条有效状态。因此从旧消息分叉后，ContractProbe 会恢复该分支当时的测试状态，而不是读取已放弃分支的结果。

最终报告使用 `api-flow-report` 自定义条目。它不进入模型上下文，但会持久化并由 TUI Renderer 展示。

## 约束

1. 没有 `/api-test` 状态时，三个工具拒绝运行。
2. 没有检查 OpenAPI 时，执行工具拒绝运行。
3. 模型计划必须同时通过结构校验和 OpenAPI 交叉校验（路径/方法、认证、必需参数、请求体编码与 schema 子集、状态码、字段断言与 response schema、JSON Path、变量来源）；引用了跳过清单里的接口时，错误信息直接给出跳过原因。
4. 一次工作流最多真实执行两次，防止无限重试和接口副作用累积。
5. `passed` 只能对应通过的最新运行；缺陷结论只能对应失败运行。
6. 第二次计划不得丢弃或放宽第一次已失败的断言：按步骤 id 与断言目标（kind + JSON Path）匹配，`status`/`field_equals` 期望值必须相同，`number_lte` 只能更小。校验在执行前（`validateRevision`），`recordRun` 再次执行同一检查；提交 `plan_failed_after_revision` 时第二次计划还必须与第一次不同。
7. 默认使用的 `servers[0].url` 必须是绝对 http(s) URL；显式 `--base-url` 可接管缺失或相对的规范地址。两种来源都不能包含用户信息、模板变量、查询参数或 fragment；查询参数应放进测试计划的请求路径。
8. 计划执行会调用真实接口，可能产生数据；工具声明为开放世界且可能有副作用。
