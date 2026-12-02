# ContractProbe Extension

ContractProbe 是一个 Pi Coding Agent 扩展。用户在 Pi 会话中输入测试目标，当前模型读取 OpenAPI、生成测试计划、调用确定性执行器，并把接口缺陷或计划错误记录在当前 Session。

它不是“检查接口能不能访问”的脚本。它解决的是有状态业务流程验证，例如：登录取得 Token、创建订单、保存订单 ID、发起超额退款，并检查实现是否违反 OpenAPI 约定。

## 为什么做成 Extension

旧实现自己创建 `Agent`、配置 DeepSeek、管理 Planner 和 Reviewer。这样能运行，但 Pi 只是一个库，项目没有使用 Coding Agent 的会话、TUI 和扩展生命周期。

现在的关系是：

```text
Pi Coding Agent
  └─ ContractProbe Extension
       ├─ /api-test
       ├─ inspect_api_spec
       ├─ execute_api_test
       └─ submit_api_diagnosis
```

Pi 负责当前模型、Provider、Agent Loop、工具结果回传、Session 持久化和 TUI。ContractProbe 只负责 OpenAPI 约束、HTTP 执行、变量传递、断言和诊断规则。

## 快速演示

终端一，启动带“允许超额退款”缺陷的 Demo API：

```powershell
cd D:\coding\agent-Learning\repos\02-pi\pi-learning\api-flow
npm run demo -- --defect allow-excessive-refund
```

终端二，从同一目录加载扩展并启动 Pi：

```powershell
pi -e ./src/extension.ts
```

在 Pi 中输入：

```text
/api-test 检测超额退款
```

扩展会查找 `openapi.json`、`swagger.json`、`docs/openapi.json` 或 `demo/openapi.json`。MVP 使用 OpenAPI 的 `servers[0].url` 作为测试地址。

## 一次运行发生什么

1. `/api-test` 建立本次工作流状态并要求当前 Pi Agent 开始测试。
2. 模型调用 `inspect_api_spec`，获得允许使用的路径、方法、Schema 和响应约定。
3. 模型调用 `execute_api_test` 提交结构化计划。
4. 程序校验计划，再真实发送 HTTP 请求、保存变量并执行断言。
5. 如果计划写错，模型最多修订并再执行一次；如果接口违反规范，模型直接确认缺陷。
6. 模型调用 `submit_api_diagnosis`，扩展把最终报告写入当前 Pi Session。

模型不直接决定状态码和金额比较是否通过。例如 `100.01 > 100` 由 TypeScript 断言引擎判断；模型只负责设计流程和解释失败原因。

## 支持范围

- OpenAPI 3.x JSON 子集，解析本地 `$ref`（`#/components/...`）；
- `servers[0].url` 必须是绝对 http(s) URL，不能包含用户信息、模板变量、查询参数或 fragment；
- 读不懂的接口只跳过自己，跳过原因随 `inspect_api_spec` 一起返回；
- JSON、`application/x-www-form-urlencoded`、`multipart/form-data` 请求体；
- 合成文件零件 `{ "bytes": 1024, "filename": "a.png", "contentType": "image/png" }`，内容由执行器生成；
- JSON 响应与二进制响应（二进制只记录字节数和类型，只能断言状态码）；
- GET、POST、PUT、PATCH、DELETE；
- `{{token}}`、`{{orderId}}` 等跨步骤变量，必须由前序步骤的 `save` 定义；
- `{{$timestamp}}` 运行时唯一值；
- 状态码、字段存在（非 null）、字段相等、数字上限断言，字段断言会对照 response schema 的路径和类型；
- 最多一次计划修订，且修订不得丢弃或放宽已失败的断言，第二次计划必须与第一次不同；
- 密码、Token、Authorization、Cookie 脱敏。

不包含安全扫描、压力测试、自动修复、多 Agent 协作或“自动发现所有业务缺陷”。远程 `$ref`、`HEAD`/`OPTIONS`/`TRACE` 接口和其它媒体类型（如 XML）会进入跳过清单。

## 开发验证

```powershell
npm run verify
npm run benchmark
```

`npm run benchmark` 对 eval/defects.json 中的 12 个预埋缺陷（其中 5 个需要跨步骤才能判定）分别运行正常服务和缺陷服务，输出检出表并写入 [BENCHMARK.md](./BENCHMARK.md)。它只验证执行器与断言引擎（计划是手写示例），不代表模型生成计划的成功率。模型评测见 `npm run eval:model`（需要 DEEPSEEK_API_KEY）。

## 诊断规则

提交 `passed` 时，返回 JSON 的成功步骤必须至少有一条字段断言（`field_exists`、`field_equals` 或 `number_lte`）。只校验状态码的测试会通过任何响应体，不能证明接口正确，因此会被拒绝。二进制响应只能断言状态码，不受此限制。

代码入口是 [src/extension.ts](./src/extension.ts)，设计边界见 [ARCHITECTURE.md](./ARCHITECTURE.md)，产品范围见 [PRD.md](./PRD.md)。
