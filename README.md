# ContractProbe

[![CI](https://github.com/Berrr103/contract-probe/actions/workflows/ci.yml/badge.svg)](https://github.com/Berrr103/contract-probe/actions/workflows/ci.yml)

一个基于 Pi Coding Agent 的 OpenAPI 有状态契约测试插件。模型只写计划，判定由确定性内核完成。

它的第一入口是 Pi：用户在会话中输入 `/api-test <目标>`，Pi 的 Agent Loop 负责驱动模型和工具，ContractProbe 负责把每次副作用限制在经过校验的结构化计划内。CLI、Docker 和 GitHub Action 是同一内核的自动化入口，用来做 CI、复现和离线验证，不是产品的主要交互界面。

它要解决的不是"接口能不能访问"，而是有状态业务流程的契约验证——登录取 Token、创建订单、保存订单 ID、发起累计退款，再判断实现有没有违反 OpenAPI 约定。`100.01 > 100` 这类判断不经过模型，结果可复现、失败可归因。

同一个内核有两个前端，Pi 扩展是产品前端，CLI 是自动化前端：

| 前端 | 依赖 | 结论从哪来 | 适合 |
|---|---|---|---|
| **Pi 扩展** | Pi Coding Agent | 模型提交诊断，程序校验一致性 | 在会话里边聊边测（主要入口） |
| CLI | 零运行时依赖 | 确定性执行结果直接推导 | 本地验证、CI 门禁、容器 |

## 在 Pi 里使用

有两种使用方式：如果只想安装使用，在 Pi 里运行：

```powershell
pi install git:github.com/Berrr103/contract-probe
```

之后启动 `pi`，在项目目录中使用 `/api-test <目标>`。规范不在默认位置或需要指向测试环境时，可显式指定：

```text
/api-test --spec docs/openapi.json --base-url https://staging.example.com/api 检查超额退款
```

路径包含空格时使用引号；`--read-only` 可与上述选项组合。显式 `--base-url` 在解析阶段生效，因此可以接管缺失、相对或不可用的 `servers[0].url`。更新和卸载方式见 [PI-INTEGRATION.md](./PI-INTEGRATION.md)。

如果想从源码验证或开发，在仓库根目录克隆后安装依赖并验证：

```powershell
git clone https://github.com/Berrr103/contract-probe.git
cd contract-probe
npm ci
npm run check
npm test
```

然后加载扩展：

```powershell
pi -e ./src/extension.ts
```

在 Pi 会话中输入：

```text
/api-test 检查是否存在超额退款
```

扩展会让 Pi 的 Agent Loop 依次调用三个工具：

```text
inspect_api_spec → execute_api_test → submit_api_diagnosis
```

其中 `inspect_api_spec` 把 OpenAPI 收窄成模型可用的接口事实，`execute_api_test` 是唯一的真实 HTTP 副作用边界，`submit_api_diagnosis` 会把最终报告写回当前 Session，并由 TUI renderer 展示。状态通过 `appendEntry` 持久化，切换会话分支时只恢复当前分支的状态。完整的 Pi 接入说明见 [PI-INTEGRATION.md](./PI-INTEGRATION.md)。

## 30 秒验证内核

终端一，启动带缺陷的 Demo 服务：

```bash
node src/demo-api-cli.ts --defect allow-excessive-refund
```

终端二，跑一份计划并在缺陷服务上验证：

```bash
node src/cli.ts run --spec demo/openapi.json --plan examples/excessive-refund.json --html report.html
```

预期：三步执行到"超额退款"，服务返回 200 而规范要求 400，报告判定"确认接口缺陷"，退出码 1。

不需要 `npm install`，不需要 API Key。CLI 只依赖 Node 22.19+ 自带的类型擦除。

不在 Pi 中时，也可以用 CLI 或 Docker 做自动化验证：

```bash
docker compose up --build
docker compose cp probe:/reports/report.html ./report.html
```

命令行参数、退出码、模型配置和 CI 用法见 [CLI.md](./CLI.md)。

## 实测结果

确定性内核（手写计划，`npm run benchmark`，见 [BENCHMARK.md](./BENCHMARK.md)）：12 个可独立开关的预埋缺陷全部检出，正常服务零误报。其中 5 个必须跨步骤才能判定：累计退款、幂等重放、限量超卖、已取消订单发货、单次超额退款。

模型能力（`npm run eval:model`，12 个缺陷 × 2 个模型 × 3 次 = 72 次真实调用，模型只看规范和接口名，不看缺陷名）：

| 模型 | 计划一次通过率 | 检出率 | 误报率 | 中位输出 token | P50 延迟 |
|---|---|---|---|---|---|
| deepseek-flash | 94%（34/36） | 92%（33/36） | 3%（1/34） | 1994 | 11.4s |
| deepseek-v4-pro | 100%（36/36） | 97%（35/36） | 3%（1/36） | 3336 | 45.8s |

两点必须说明。第一，这个分数衡量的是"把规范描述翻译成可执行断言"的能力：Demo 规范把正确行为写得很明确（例如"已取消的订单不能发货，必须返回 409"），所以它不是"发现规范里没写的隐藏缺陷"。第二，每格只有 3 次，temperature 设为 0 也不保证可复现——补跑同一缺陷 6 次，两次误报都没有重现。详细口径见 [EVALUATION.md](./EVALUATION.md)。

规范兼容性（`npm run compat`，见 [COMPATIBILITY.md](./COMPATIBILITY.md)）：仓库自带的 Demo 与一份 FastAPI 0.136.3 真实生成的规范，11/11 与 8/8 个操作全部可执行，并且都能合成出通过校验的最小计划；9 个 OpenAPI 特性夹具（远程 `$ref`、3.1 联合类型、自引用 schema、mutualTLS、webhooks 等）全部符合各自声明的期望。`compat/specs/` 还收录了 Petstore 真实规范，并记录了其相对 `servers.url` 与当前严格 URL 策略的兼容性边界。

第三方服务 smoke test（`npm run eval:external`，见 [EXTERNAL-EVALUATION.md](./EXTERNAL-EVALUATION.md)）：对 Swagger 官方开源 Petstore 的公开运行实例发送只读 GET 请求；运行器核对固定规范快照与线上操作集合，再执行文档示例用户的登录/退出。上游来源、规范版本、快照哈希和本次运行结果写入独立报告。它验证真实第三方服务上的规范兼容与请求执行，不与自建 Demo 的缺陷检出率混算；运行说明见 [eval/external/README.md](./eval/external/README.md)。

独立规范 holdout（`npm run eval:holdout`，见 [HOLDOUT-EVALUATION.md](./HOLDOUT-EVALUATION.md)）：三份来自不同 vendor、未参与规则开发的固定规范，共声明 52 个操作；当前整份规范可解析 2/3，可解析样本的最小计划可表达 4/4。Adobe AEM 因相对 `servers.url` 按预期拒绝，作为公开能力边界保留在分母中。CI 离线核对快照 SHA-256、版本和测量基线。

## 一次运行发生什么

```text
              ┌──────────────────┐
用户          │ CLI              │   Pi 会话
              │ run / test       │   /api-test
              └────────┬─────────┘
                       │
              ┌────────▼─────────┐
              │ workflow.ts      │   两个前端共用的编排层
              └────────┬─────────┘
        ┌──────────────┼──────────────┐
        │              │              │
   OpenAPI 事实    计划校验        重试状态机
   openapi-parser  plan-validator  workflow-state
        │              │              │
        └──────────────▼──────────────┘
                 ┌───────────┐
                 │ executor  │  真实发请求、传变量、跑断言
                 └─────┬─────┘
                       │
              ┌────────▼─────────┐
              │ 报告             │  文本 / JSON / 单文件 HTML
              └──────────────────┘
```

在 Pi 里，模型仍是三步：`inspect_api_spec` 拿事实、`execute_api_test` 提交结构化计划、`submit_api_diagnosis` 提交结论。程序在第二步前把计划与 OpenAPI 交叉校验，在第三步校验结论与最新执行是否一致。

CLI 把这三步压成一个进程内的循环：读规范 → 让 planner 出计划 → 校验 → 执行 → 必要时带着上一次的真实结果再生成一次 → 从执行结果推导结论。**被静态拒绝的计划不算一次执行**，因为它没有发出任何请求。

## 支持范围

- OpenAPI 3.x JSON 子集，解析本地 `$ref`（`#/components/...`）；
- 默认使用的 `servers[0].url` 必须是绝对 http(s) URL；显式 `--base-url` 可接管缺失或相对地址。两种来源都不能含用户信息、模板变量、查询参数或 fragment；
- 读不懂的接口只跳过自己，跳过原因随 `inspect_api_spec` 返回；
- JSON、`application/x-www-form-urlencoded`、`multipart/form-data` 请求体；
- 合成文件零件 `{ "bytes": 1024, "filename": "a.png", "contentType": "image/png" }`，内容由执行器生成；
- JSON 与二进制响应（二进制只记录字节数和类型，只能断言状态码）；
- GET、POST、PUT、PATCH、DELETE；
- `{{token}}`、`{{orderId}}` 等跨步骤变量，必须由前序步骤的 `save` 定义；`{{$timestamp}}` 为运行时唯一值；
- 同一次执行内自动接收并回传 `Set-Cookie`，按 Domain、Path、Secure 和过期时间匹配；显式 Cookie 可覆盖同名值，Cookie 不跨测试轮次持久化；
- 状态码、字段存在、字段相等、数字上限四种断言，字段断言会对照 response schema 的路径和类型；
- 最多一次计划修订，且不得丢弃或放宽已失败的断言，第二次计划必须与第一次不同；
- 密码、Token、Authorization、Cookie 脱敏。

## 执行安全

- Pi 中的写计划会在执行前展示目标地址、步骤和写请求数量，必须由用户确认；取消后不会发送请求；
- Pi 支持 `/api-test --spec <path> --base-url <url> <目标>`；覆盖地址可接管缺失或相对的 `servers[0].url`，并随当前 Session 分支持久化；
- `/api-test --read-only <目标>` 强制只读，POST、PUT、PATCH、DELETE 会在 HTTP 前被拒绝；
- CLI 可用 `preview` 做纯静态预览，用 `--read-only` 建立同样的只读边界；
- 非交互 Pi 模式无法取得确认，因此默认拒绝写请求；
- 写操作不会自动回滚，应该只指向隔离测试环境。

```powershell
node src/cli.ts preview --spec demo/openapi.json --plan examples/excessive-refund.json
node src/cli.ts run --spec demo/openapi.json --plan examples/excessive-refund.json --read-only
```

不包含安全扫描、压力测试、自动修复、多 Agent 协作或"自动发现所有业务缺陷"。远程 `$ref`、`HEAD`/`OPTIONS`/`TRACE` 和其它媒体类型（如 XML）会进入跳过清单。

## 诊断规则

扩展里，提交 `passed` 要求返回 JSON 的成功步骤至少有一条字段断言：只校验状态码的测试能通过任何响应体，证明不了接口正确。二进制响应不受此限制。

CLI 里，结论由执行结果直接推导：全部断言通过即 `passed`，确定性断言失败即 `confirmed_api_defect`，两次都没能形成可判定结果则报告证据不足而不是通过。代价是计划本身写错时会被记为误报，这个取舍写在 [CLI.md](./CLI.md) 的边界一节。

## 开发验证

```powershell
npm run verify       # 核心类型检查 + lint + 全部测试（Pi 宿主包由 npm ci 安装）
npm run check        # 含扩展的完整类型检查，需要 Pi 宿主包
npm run lint         # Biome lint
npm run test:coverage # 测试覆盖率（Node 内置 coverage）
npm run benchmark    # 12 个预埋缺陷的确定性内核基准
npm run compat       # 解析器/校验器对一组规范的覆盖率与跳过原因
npm run eval:external # 对 Swagger 官方 Petstore 公开服务运行只读 smoke test（需联网）
npm run eval:holdout # 对冻结的第三方规范做离线泛化评测
npm run eval:model   # 模型评测，需要 DEEPSEEK_API_KEY
npm run eval:mock    # 用示例计划检查评测流程，不调用模型
```

CI 跑 `check:core`、完整类型检查、lint、测试与覆盖率、基准、兼容性剖面、评测管线和 CLI 端到端（真实进程、真实退出码），另有 Windows job、Docker 镜像构建和 composite Action smoke test；并在提交进去的报告文件被改写时失败，防止仓库里的数字过期。`check:core` 不需要 Pi 宿主包，所以核心永远是可验证的；`check` 是尽力而为，因为宿主包不随项目发布。

覆盖率不是只展示数字：CI 要求整体行覆盖率至少 85%、分支覆盖率至少 75%、函数覆盖率至少 85%。

## 与常见工具的区别

| 工具 | 主要输入 | 有状态业务流程 | LLM 参与 | 判定方式 | ContractProbe 的差异 |
|---|---|---|---|---|---|
| Postman / Newman | 人工维护 Collection | 支持，但流程主要由人编写 | 否 | 脚本断言 | ContractProbe 从目标和 OpenAPI 生成受约束计划，并保留确定性判定 |
| Schemathesis | OpenAPI + 属性生成 | 以单接口/状态机生成测试为主 | 否 | 属性与 schema | ContractProbe 聚焦规范明确描述的跨步骤业务约束和会话内诊断 |
| Dredd | API 描述文档 | 以文档示例和单次事务为主 | 否 | 实现与描述比对 | ContractProbe 支持变量、Cookie 和多步骤副作用链路 |
| ContractProbe | 自然语言目标 + OpenAPI | 原生支持 | 只负责规划 | 程序化断言内核 | 不替代上述平台；用于快速形成可审计的有状态契约测试 |

演示视频可按 [DEMO.md](./DEMO.md) 的 90 秒脚本录制，脚本同时也是发布前的人工验收流程。

## 文档

代码入口是 [src/extension.ts](./src/extension.ts)（Pi 产品入口）和 [src/cli.ts](./src/cli.ts)（自动化入口），共用内核在 [src/workflow.ts](./src/workflow.ts)。设计边界见 [ARCHITECTURE.md](./ARCHITECTURE.md)，Pi 接入细节见 [PI-INTEGRATION.md](./PI-INTEGRATION.md)，产品范围见 [PRD.md](./PRD.md)，演示脚本见 [DEMO.md](./DEMO.md)，评测口径见 [EVALUATION.md](./EVALUATION.md) 和 [HOLDOUT-EVALUATION.md](./HOLDOUT-EVALUATION.md)，规范兼容性见 [COMPATIBILITY.md](./COMPATIBILITY.md)，逐段读代码见 [READING-GUIDE.md](./READING-GUIDE.md)，变更记录见 [CHANGELOG.md](./CHANGELOG.md)。
