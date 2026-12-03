# Swagger 官方 Petstore 线上评测

此评测使用 Swagger 官方开源项目 [`swagger-api/swagger-petstore`](https://github.com/swagger-api/swagger-petstore) 的公开运行实例 `https://petstore3.swagger.io/api/v3`，不是本仓库实现的替身服务。`compat/specs/petstore3.json` 是线上 `/openapi.json` 的固定快照（`info.version` 1.0.27）；清单记录线上来源、快照版本、SHA-256 和评测目标。

只运行 GET 请求：使用文档示例账号登录并退出，不创建、更新或删除公共服务数据。运行需要网络：

```bash
npm run eval:external
```

评测器解析仓库内固定规范，读取线上 `/openapi.json` 并核对双方操作集合，然后按固定计划对线上服务发请求。它会重写仓库根目录的 `EXTERNAL-EVALUATION.md`，报告记录实际运行时间和每个场景结果。线上服务可能维护、变更或限流，因此此评测不作为 CI 门禁；结果只代表记录的那一次运行。

Petstore 快照本身使用相对的 `servers.url`，所以 `npm run compat` 按“文档原样解析”的严格口径将它列为拒绝；线上评测则从清单显式提供受信任的绝对目标地址，等价于自动化入口中的 base URL 覆盖。两项结果衡量的边界不同，并不冲突。

## 指标边界

Petstore 的部分接口在规范中声明了隐式 OAuth；由于当前验证器不会接受无法表达的认证方案，那些接口会被严格拒绝，所以 smoke test 只选不需要该认证的用户登录/退出 GET 操作。这些是对第三方公开服务的只读兼容性/执行 smoke test，不是缺陷注入，不足以估算普遍误报率，也不应描述成“发现上游缺陷”。仓库自建 Demo 的 12 类预埋缺陷检出率仍单独见 `BENCHMARK.md`。
