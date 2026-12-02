# OpenAPI 兼容性

这份表由 `npm run compat` 生成，CI 在本文件被改写时失败，所以表中的数字必须是跑出来的，不能手改。

两个指标回答不同的问题：**覆盖率**是解析器读懂了规范里的多少操作（读不懂的进入跳过清单并给出原因）；**计划可表达**是对于读懂的接口，能不能合成一份能通过 `validatePlanAgainstOpenApi` 的最小计划。后者不发任何请求，因此可以对任何规范反复跑。

它不衡量接口对不对，只衡量这个工具能对规范说多少话。

## 一、真实规范

| 规范 | 版本 | 路径 | 操作 | 可执行 | 跳过 | 覆盖率 | 计划可表达 | 大小 |
|---|---|---|---|---|---|---|---|---|
| `compat/specs/petstore3.json` | — | — | — | — | — | **解析失败** | — | 17 KB |
| `demo/openapi.json`（本仓库 Demo） | 3.0.3 | 9 | 11 | 11 | 0 | 100.0% | 11/11 | 14 KB |
| `test/fixtures/fastapi-openapi.json`（FastAPI 0.136.3 生成，非本仓库手写） | 3.1.0 | 7 | 8 | 8 | 0 | 100.0% | 8/8 | 18 KB |

### 无法解析的文档

- `compat/specs/petstore3.json`：servers[0].url 必须是绝对 URL

### 跳过的原因

本次运行的规范里没有被跳过的操作。

### 计划无法表达的接口

所有可执行接口都能合成出通过校验的最小计划。

### 其他事实

| 规范 | servers[0].url | 安全方案（支持/总数） | 请求体编码 |
|---|---|---|---|
| `demo/openapi.json`（本仓库 Demo） | 有 | 1/1 | json:5 |
| `test/fixtures/fastapi-openapi.json`（FastAPI 0.136.3 生成，非本仓库手写） | 无 | 1/1 | form:1、json:3、multipart:1 |

## 二、特性夹具

这一节不是第三方规范，是 `compat/features/` 下每个文件针对一个 OpenAPI 特性写的夹具。每个夹具用 `x-contract-probe` 声明期望的可执行接口数、跳过分类和计划可表达性；**实测与声明不符时 `npm run compat` 以非零退出**，所以这张表是断言，不是描述。

| 夹具 | 覆盖的特性 | 可执行 | 跳过 | 跳过原因 | 计划可表达 | 结论 |
|---|---|---|---|---|---|---|
| `multi-media-body.json` | 同一请求体声明 JSON 与 multipart 两种媒体类型 | 1 | 0 | — | 1/1 | 符合声明 |
| `mutual-tls.json` | mutualTLS 安全方案 | 1 | 1 | security:1 | 1/1 | 符合声明 |
| `openapi-31-unions.json` | 3.1 的联合类型与 oneOf 请求体 | 1 | 0 | — | 1/1 | 符合声明 |
| `path-level-parameters.json` | 路径级共享参数：path、header、cookie、query 四种位置 | 1 | 0 | — | 1/1 | 符合声明 |
| `recursive-schema.json` | $ref 自引用 schema（树形结构） | 1 | 0 | — | 1/1 | 符合声明 |
| `remote-ref.json` | 路径级 $ref 指向远程文档 | 1 | 1 | remote_ref:1 | 1/1 | 符合声明 |
| `swagger-2.json` | Swagger 2.0 文档（不受支持） | 0 | — | — | — | 拒绝（符合声明） |
| `unsupported-methods.json` | HEAD / OPTIONS / TRACE 操作 | 1 | 3 | http_method:3 | 1/1 | 符合声明 |
| `webhooks.json` | 3.1 顶层 webhooks（当前不执行，也不报错） | 1 | 0 | — | 1/1 | 符合声明 |

## 三、接入第三方规范

把规范的 JSON 放进 `compat/specs/`，再跑一次 `npm run compat`，第一节就会多出一行。建议的来源和已知坑见 [compat/specs/README.md](./compat/specs/README.md)。YAML 暂不支持，需要先转成 JSON。

