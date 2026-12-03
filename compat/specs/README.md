# 第三方规范

把 OpenAPI 3.x 的 **JSON** 文件放进这个目录（可以建子目录），然后跑：

```bash
npm run compat
```

`COMPATIBILITY.md` 的第一节会自动多出对应的行。这个目录在干净的 checkout 里是空的，报告会如实说明"这一节只有仓库自带的规范"。

## 建议的来源

优先选**手写的大规范**和**框架生成的规范**各一份，它们暴露的问题不一样：手写规范常有复杂的 `allOf`/`oneOf`、多层 `$ref`、多个 `security` 组合；框架生成的规范常有自动补的 `422`、cookie 参数、表单请求体。

| 来源 | 形态 | 值得看什么 |
|---|---|---|
| Petstore v3 | 3.0 JSON，最小 | 规范使用相对 `servers.url`，会验证默认 URL 安全策略的拒绝边界；提供受信任的绝对 base URL 后可用于线上 smoke test |
| GitHub REST | 3.0 JSON，约 10 MB，数千个操作 | 大规模下的解析稳定性和跳过原因分布 |
| Stripe | 原始是 YAML，需要先转 JSON | 手写规范的 `$ref` 深度和 `oneOf` 用法 |
| Twilio | 3.0 JSON，体量大，框架风格明显 | `application/x-www-form-urlencoded` 与 `securitySchemes` 的组合 |
| 公司内部或课程项目的 springdoc / NestJS 生成的规范 | JSON | 最接近真实工作的形态 |

转换 YAML 可以用任意在线工具或 `npx js-yaml openapi.yaml > openapi.json`。

## 已知限制

- 只接受 JSON。YAML 会在第一步就失败，这本身是一条有效结论，不是 bug。
- Swagger 2.0 文档会被整体拒绝（`compat/features/swagger-2.json` 记录了这条行为）。
- 远程 `$ref`（`https://...`）会被跳过，因为解析器不发起网络请求。
- 文件会进 git，所以别把几百 MB 的规范提交上来；体量大的建议只保留跑完的记录，不要保留原文件。
