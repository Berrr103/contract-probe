# 第三方 OpenAPI Holdout

这个数据集专门回答“解析与计划校验是否只适用于仓库自己的 Demo”。样本来自不同 vendor，固定为仓库内快照，不参与特性夹具、提示词或规则开发。

```bash
npm run eval:holdout
```

CI 离线核对每份快照的 SHA-256、`info.version`、操作数、解析结果和计划可表达数，并重建根目录的 `HOLDOUT-EVALUATION.md`。任何快照或能力变化都必须经过可见的代码评审。

维护者明确决定升级数据集时才运行：

```bash
npm run eval:holdout:refresh
```

该命令访问 manifest 中的公开来源、重写快照与 SHA-256，但不会自动接受新的测量基线。刷新后必须检查上游版本、许可和差异，再人工更新 `expected`。

这里不向第三方 API 发请求，也不声称发现第三方服务缺陷。线上只读执行验证仍由 `eval/external/` 单独负责。
