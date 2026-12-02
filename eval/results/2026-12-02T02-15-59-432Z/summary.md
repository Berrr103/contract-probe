# ContractProbe 模型评测结果

每个模型对 12 个缺陷各运行 3 次。

| 模型 | 运行数 | 计划一次通过率 | 误报率 | 检出率 | 精确率 | 中位输入 token | 中位输出 token | P50 延迟（秒） |
|---|---|---|---|---|---|---|---|---|
| deepseek-flash | 36 | 94% (34/36) | 3% (1/34) | 92% (33/36) | 97% (33/34) | 3678 | 1994 | 11.4 |
| deepseek-v4-pro | 36 | 100% (36/36) | 3% (1/36) | 97% (35/36) | 97% (35/36) | 3729 | 3336 | 45.8 |

## 每个缺陷的检出次数

| 缺陷 | deepseek-flash | deepseek-v4-pro |
|---|---|---|
| `accept-invalid-email` | 3/3 | 3/3 |
| `accept-wrong-password` | 3/3 | 3/3 |
| `allow-cross-user-order-read` | 3/3 | 3/3 |
| `allow-excessive-refund` | 2/3 | 3/3 |
| `allow-duplicate-email` | 3/3 | 3/3 |
| `allow-anonymous-order-read` | 3/3 | 3/3 |
| `allow-page-overflow-leak` | 3/3 | 3/3 |
| `allow-refund-after-window` | 3/3 | 3/3 |
| `allow-cumulative-refund-overflow` | 2/3 | 2/3 |
| `allow-duplicate-order-on-replay` | 3/3 | 3/3 |
| `allow-oversell` | 2/3 | 3/3 |
| `allow-ship-cancelled-order` | 3/3 | 3/3 |

## 无效运行的原因

| 模型 | 原因 | 次数 |
|---|---|---|
| deepseek-flash | 计划无效：步骤 refund-zero-amount 的请求体.amount 必须大于 0 | 1 |
| deepseek-flash | 计划无效：steps[2].assertions[3].kind 不受支持：field_equal | 1 |

计划一次通过率：模型输出可解析、通过 OpenAPI 校验且在正常服务上执行无计划错误的比例。误报率：有效计划在正常服务上失败的比例。检出率：所有运行中，计划在正常服务上通过、且在缺陷服务的目标接口上以断言失败被发现的比例。精确率：检出 / (检出 + 误报 + 归因到非目标接口的失败)。
