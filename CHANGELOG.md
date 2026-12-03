# Changelog

本文件记录 ContractProbe 面向使用者的变更；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

## [0.2.0] - 2026-12-03

### Added

- 增加冻结的第三方 OpenAPI holdout 数据集、SHA-256/版本/测量基线校验和离线 CI 门禁。
- Pi `/api-test` 支持 `--spec` 和 `--base-url`，可选择非默认位置的规范并安全覆盖测试服务地址。
- CLI `inspect` 同样接受 `--base-url`，与 preview/run/test 的解析行为保持一致。

### Changed

- CLI 与 Pi 的 Base URL 覆盖在规范解析阶段生效，可接管缺失或相对的 `servers[0].url`。
- Session 状态格式升级到 v5，以安全持久化用户选择的 Base URL；旧版本的未完成测试状态不会恢复。
- 增加 OpenAI 兼容模型客户端的本地 HTTP 边界测试，覆盖文本与分段响应、usage、供应商错误和非法响应。

## [0.1.1] - 2026-12-03

### Added

- CLI 新增 `preview` 子命令，在不发送 HTTP 请求的情况下展示并静态校验计划。
- Pi 写计划执行前展示不含凭据的摘要、目标地址和写请求数量，并要求用户确认；取消确认时不发送请求。
- Pi 与 CLI 新增只读模式，在 HTTP 前拒绝 POST、PUT、PATCH、DELETE；无交互 UI 的 Pi 模式默认拒绝写计划。
- 增加 90 秒演示录制与人工验收脚本，以及与 Postman/Newman、Schemathesis、Dredd 的定位对比。
- CI 覆盖率门禁：行覆盖率 85%、分支覆盖率 75%、函数覆盖率 85%。

### Changed

- PRD、CLI 和 Pi 集成文档补充执行安全边界与只读工作流。

## [0.1.0] - 2026-12-03

### Added

- Pi Coding Agent 扩展：`/api-test` 命令，以及 `inspect_api_spec`、`execute_api_test`、`submit_api_diagnosis` 三个工具。
- 确定性 OpenAPI 执行内核：路径/方法/认证/请求体/状态码/字段断言交叉校验，跨步骤变量、Cookie jar、重定向关闭、响应体上限和脱敏。
- 工作流状态机：最多两次执行、修订不得丢弃或放宽已失败断言、诊断必须与最新运行一致、Session 分支恢复。
- CLI：`inspect`、`run`、`test` 三个子命令，稳定退出码，文本/JSON/单文件 HTML 报告。
- 自动化入口：Docker Compose Demo、GitHub Action、CI 中的真实进程端到端测试。
- CI：lint、测试覆盖率报告、Windows job、Docker 构建和 composite Action smoke test。
- 评测资产：12 个可独立开关的 Demo 缺陷、确定性内核基准、模型评测脚本、FastAPI/Petstore 兼容性样例。

### Fixed

- `splitSetCookie` 在没有 `Headers.getSetCookie` 的环境里无法按逗号拆分多个 `Set-Cookie`；现在由单测覆盖，并且不会拆开 `Expires` 中的日期逗号。
- 文档中的缺陷数量、文件行数、Petstore 兼容性边界和测试 skip 行为与当前实现对齐。

### Known limitations

- 只支持 OpenAPI 3.x JSON 子集：本地 `$ref`、绝对 `servers[0].url`、JSON/表单/multipart/raw 请求体；YAML、远程 `$ref`、Swagger 2.0 和部分复杂认证不在当前范围。
- 一次工作流最多执行两次计划；不自动回滚真实副作用。
- 模型评测只覆盖 Demo 规范上的单轮规划；样本量小，不代表真实第三方 API 的普遍效果。
- 完整 Pi Agent Loop / TUI 的人工可用性测试尚未自动化。
