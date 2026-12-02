# ContractProbe

[![CI](https://github.com/Berrr103/contract-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Berrr103/contract-probe/actions/workflows/ci.yml)

一个 Pi Coding Agent 扩展：在 Pi 会话里输入测试目标，模型读取 OpenAPI 生成测试计划，由确定性的 TypeScript 执行器真实发请求、传变量、判定断言，最后把接口缺陷或计划错误写进当前 Session。

它要解决的不是"接口能不能访问"，而是有状态业务流程的契约验证——登录取 Token、创建订单、保存订单 ID、发起累计退款，再判断实现有没有违反 OpenAPI 约定。`100.01 > 100` 这类判断不经过模型，结果可复现、失败可归因。

## 实测结果

确定性内核（手写计划，`npm run benchmark`，见 [BENCHMARK.md](./BENCHMARK.md)）：12 个可独立开关的预埋缺陷全部检出，正常服务零误报。其中 5 个必须跨步骤才能判定：累计退款、幂等重放、限量超卖、已取消订单发货、单次超额退款。

模型能力（`npm run eval:model`，12 个缺陷 × 2 个模型 × 3 次 = 72 次真实调用，模型只看规范和接口名，不看缺陷名）：

| 模型 | 计划一次通过率 | 检出率 | 误报率 | 中位输出 token | P50 延迟 |
|---|---|---|---|---|---|
| deepseek-flash | 94%（34/36） | 92%（33/36） | 3%（1/34） | 1994 | 11.4s |
| deepseek-v4-pro | 100%（36/36） | 97%（35/36） | 3%（1/36） | 3336 | 45.8s |

两点必须说明。第一，这个分数衡量的是"把规范描述翻译成可执行断言"的能力：Demo 规范把正确行为写得很明确（例如"已取消的订单不能发货，必须返回 409"），所以它不是"发现规范里没写的隐藏缺陷"。第二，每格只有 3 次，temperature 设为 0 也不保证可复现——补跑同一缺陷 6 次，两次误报都没有重现。详细口径见 [EVALUATION.md](./EVALUATION.md)。

## 快速演示

终端一，启动带"允许超额退款"缺陷的 Demo API：

```powershell
npm run demo -- --defect allow-excessive-refund
```

终端二，加载扩展启动 Pi：

```powershell
pi -e ./src/extension.ts
```

在 Pi 中输入：

```text
/api-test 检测超额退款
```

扩展会依次查找 `openapi.json`、`swagger.json`、`docs/openapi.json`、`demo/openapi.json`，并用 OpenAPI 的 `servers[0].url` 作为测试地址。

## 一次运行发生什么

1. `/api-test` 建立本次工作流状态并要求当前 Agent 开始测试。
2. 模型调用 `inspect_api_spec`，获得允许使用的路径、方法、Schema 和响应约定。
3. 模型调用 `execute_api_test` 提交结构化计划。
4. 程序先按 OpenAPI 校验计划，再真实发送 HTTP 请求、保存变量、执行断言。
5. 计划写错时模型最多修订并再执行一次；接口违反规范时直接确认缺陷。
6. 模型调用 `submit_api_diagnosis`，扩展把最终报告写入当前 Session。

```text
Pi Coding Agent
  └─ ContractProbe Extension
       ├─ /api-test
       ├─ inspect_api_spec
       ├─ execute_api_test
       └─ submit_api_diagnosis
```

Pi 负责模型、Provider、Agent Loop、工具结果回传、Session 持久化和 TUI；这个扩展只负责 OpenAPI 约束、HTTP 执行、变量传递、断言和诊断规则。旧实现自己创建 `Agent` 并管理 Planner/Reviewer，能跑，但没用到 Coding Agent 的会话与扩展生命周期。

## 支持范围

- OpenAPI 3.x JSON 子集，解析本地 `$ref`（`#/components/...`）；
- `servers[0].url` 必须是绝对 http(s) URL，不能含用户信息、模板变量、查询参数或 fragment；
- 读不懂的接口只跳过自己，跳过原因随 `inspect_api_spec` 返回；
- JSON、`application/x-www-form-urlencoded`、`multipart/form-data` 请求体；
- 合成文件零件 `{ "bytes": 1024, "filename": "a.png", "contentType": "image/png" }`，内容由执行器生成；
- JSON 与二进制响应（二进制只记录字节数和类型，只能断言状态码）；
- GET、POST、PUT、PATCH、DELETE；
- `{{token}}`、`{{orderId}}` 等跨步骤变量，必须由前序步骤的 `save` 定义；`{{$timestamp}}` 为运行时唯一值；
- 状态码、字段存在、字段相等、数字上限四种断言，字段断言会对照 response schema 的路径和类型；
- 最多一次计划修订，且不得丢弃或放宽已失败的断言，第二次计划必须与第一次不同；
- 密码、Token、Authorization、Cookie 脱敏。

不包含安全扫描、压力测试、自动修复、多 Agent 协作或"自动发现所有业务缺陷"。远程 `$ref`、`HEAD`/`OPTIONS`/`TRACE` 和其它媒体类型（如 XML）会进入跳过清单。

## 诊断规则

提交 `passed` 时，返回 JSON 的成功步骤必须至少有一条字段断言。只校验状态码的测试能通过任何响应体，证明不了接口正确，因此会被拒绝；二进制响应不受此限制。

## 开发验证

```powershell
npm run verify       # 类型检查 + 132 个测试
npm run benchmark    # 12 个预埋缺陷的确定性内核基准
npm run eval:model   # 模型评测，需要 DEEPSEEK_API_KEY
npm run eval:mock    # 用示例计划检查评测流程，不调用模型
```

CI 跑 `verify`、`benchmark`、`eval:mock`，并在报告文件被改写时失败，防止仓库里的数字过期。

代码入口是 [src/extension.ts](./src/extension.ts)，设计边界见 [ARCHITECTURE.md](./ARCHITECTURE.md)，产品范围见 [PRD.md](./PRD.md)，评测口径见 [EVALUATION.md](./EVALUATION.md)。
