# 第三方 OpenAPI Holdout 评测

数据集：`contract-probe-openapi-holdout-v1`；冻结日期：2026-12-03。

这些规范来自互不相同的第三方 vendor，不参与特性夹具、提示词或解析规则开发。CI 只读取固定快照，不访问网络；SHA-256、版本和测量基线任一漂移都会失败。

整份规范可解析 2/3；共声明 52 个操作，当前读出 4 个可执行端点；最小计划可表达 4/4。

| 规范 | 版本 | SHA-256 | 操作 | 可执行 | 跳过 | 计划可表达 | 结论 |
|---|---|---|---:|---:|---:|---:|---|
| [1Password Events API](https://api.apis.guru/v2/specs/1password.com/events/1.0.0/openapi.json) | 1.0.0 | `fc37e5454d85…` | 3 | 3 | 0 | 3/3 | 通过基线 |
| [DVLA Vehicle Enquiry API](https://api.apis.guru/v2/specs/api.gov.uk/vehicle-enquiry/1.1.0/openapi.json) | 1.1.0 | `191ebb8631da…` | 1 | 1 | 0 | 1/1 | 通过基线 |
| [Adobe Experience Manager API](https://api.apis.guru/v2/specs/adobe.com/aem/3.7.1-pre.0/openapi.json) | 3.7.1-pre.0 | `1317b181599b…` | 48 | — | — | — | 按预期拒绝：servers[0].url 必须是绝对 URL |

## 口径与限制

- 这里只做离线解析、静态计划合成和校验，不向第三方 API 发送请求。
- 按预期拒绝的规范仍保留在数据集中，用来公开当前产品边界，而不是从分母中删除。
- 该结果衡量规范泛化能力，不衡量模型生成计划的质量，也不代表第三方服务的缺陷检出率。
- 缺陷检出率需要带可信 ground truth 的独立实现或缺陷注入；公开服务 smoke test 不能替代它。

