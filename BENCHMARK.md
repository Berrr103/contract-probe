# ContractProbe 确定性内核检测基准

检出 12/12，正常服务误报 0/12。

| 场景 | 类别 | 预埋缺陷 | 正常服务 | 缺陷服务 | 失败步骤 |
|---|---|---|---|---|---|
| 非法邮箱注册 | 单步骤 | `accept-invalid-email` | 通过 | 检出 | reject-invalid-email (assertion_failure) |
| 错误密码登录 | 单步骤 | `accept-wrong-password` | 通过 | 检出 | reject-wrong-password (assertion_failure) |
| 越权读取他人订单 | 单步骤 | `allow-cross-user-order-read` | 通过 | 检出 | reject-reading-alice-order (assertion_failure) |
| 单次超额退款 | 跨步骤 | `allow-excessive-refund` | 通过 | 检出 | reject-excessive-refund (assertion_failure) |
| 重复注册覆盖用户 | 单步骤 | `allow-duplicate-email` | 通过 | 检出 | register-existing-email (assertion_failure) |
| 未登录读取订单 | 单步骤 | `allow-anonymous-order-read` | 通过 | 检出 | read-order-without-token (assertion_failure) |
| 分页越界泄露他人订单 | 单步骤 | `allow-page-overflow-leak` | 通过 | 检出 | list-out-of-range-page (assertion_failure) |
| 超过退款窗口仍允许退款 | 单步骤 | `allow-refund-after-window` | 通过 | 检出 | reject-refund-of-old-order (assertion_failure) |
| 累计退款超额 | 跨步骤 | `allow-cumulative-refund-overflow` | 通过 | 检出 | reject-cumulative-overflow (assertion_failure) |
| 幂等重放创建重复订单 | 跨步骤 | `allow-duplicate-order-on-replay` | 通过 | 检出 | replay-same-key (assertion_failure) |
| 限量商品超卖 | 跨步骤 | `allow-oversell` | 通过 | 检出 | reject-sold-out-unit (assertion_failure) |
| 已取消订单仍可发货 | 跨步骤 | `allow-ship-cancelled-order` | 通过 | 检出 | reject-ship-cancelled (assertion_failure) |

本基准只验证执行器与断言引擎，计划由手写示例提供，不代表模型生成计划的成功率。模型评测见 EVALUATION.md。
