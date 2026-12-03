# 第三方服务执行评测

服务：[Swagger 官方 Petstore](https://petstore3.swagger.io/api/v3)；上游：[https://github.com/swagger-api/swagger-petstore](https://github.com/swagger-api/swagger-petstore)。
规范来源：[线上 OpenAPI](https://petstore3.swagger.io/api/v3/openapi.json)；快照版本：`1.0.27`；SHA-256：`00441c05add60f28da55eb4563d3fb6bbda364ba8eb7b381e2e2c98613005c82`。
运行时间：2026-12-03T01:11:32.873Z。

固定规范与线上服务操作集合一致（19 个操作）；只读场景通过 2/2，失败 0/2。

| 场景 | 请求步骤 | 结果 | 失败位置 |
|---|---:|---|---|
| 使用 Petstore 文档示例账号登录 | 1 | 通过 | - |
| 退出 Petstore 示例用户会话 | 1 | 通过 | - |

## 口径与限制

- 场景只发送 GET 请求，不创建、更新或删除上游数据；登录参数来自 Petstore 规范中的文档示例。
- 评测验证规范兼容与真实线上请求的 smoke test，不注入缺陷，也不能据此估算普遍误报率或声称发现上游 Bug。
- 固定规范使用相对 servers.url；评测清单显式提供受信任的绝对目标地址，因此不放宽解析器的默认 URL 安全策略。
- 目标是上游公开演示服务，可能维护、限流或改变数据；结果只代表上面记录的运行时间。
