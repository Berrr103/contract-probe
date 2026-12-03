# Changelog

本文件记录 ContractProbe 面向使用者的变更；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.1.0] - 2026-12-03

### Added

- Pi Coding Agent 扩展：`/api-test` 命令，以及 `inspect_api_spec`、`execute_api_test`、`submit_api_diagnosis` 三个工具。
- 确定性 OpenAPI 执行内核：路径/方法/认证/请求体/状态码/字段断言交叉校验，跨步骤变量、Cookie jar、重定向关闭、响应体上限和脱敏。
- 工作流状态机：最多两次执行、修订不得丢弃或放宽已失败断言、诊断必须与最新运行一致、Session 分支恢复。
- CLI：`inspect`、`preview`、`run`、`test` 四个子命令，稳定退出码，文本/JSON/单文件 HTML 报告。
- 执行安全：Pi 写计划执行前展示摘要并要求确认；Pi/CLI 均支持强制只读模式；无交互 UI 时拒绝写计划。
- 自动化入口：Docker Compose Demo、GitHub Action、CI 中的真实进程端到端测试。
- CI：lint、带阈值的测试覆盖率门禁、Windows job、Docker 构建和 composite Action smoke test。
- 评测资产：12 个可独立开关的 Demo 缺陷、确定性内核基准、模型评测脚本、FastAPI/Petstore 兼容性样例。

### Fixed

- `splitSetCookie` 在没有 `Headers.getSetCookie` 的环境里无法按逗号拆分多个 `Set-Cookie`；现在由单测覆盖，并且不会拆开 `Expires` 中的日期逗号。
- 文档中的缺陷数量、文件行数、Petstore 兼容性边界和测试 skip 行为与当前实现对齐。

### Known limitations

- 只支持 OpenAPI 3.x JSON 子集：本地 `$ref`、绝对 `servers[0].url`、JSON/表单/multipart/raw 请求体；YAML、远程 `$ref`、Swagger 2.0 和部分复杂认证不在当前范围。
- 一次工作流最多执行两次计划；不自动回滚真实副作用。
- 模型评测只覆盖 Demo 规范上的单轮规划；样本量小，不代表真实第三方 API 的普遍效果。
- 完整 Pi Agent Loop / TUI 的人工可用性测试尚未自动化。
