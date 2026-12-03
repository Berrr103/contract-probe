# ContractProbe 90 秒演示脚本

这份脚本用于录制 README 演示视频，也可以作为发布前人工验收。录制时使用两个并排终端，画面只保留仓库和生成的报告，不展示 API Key。

## 0–15 秒：说明问题

展示 `examples/excessive-refund.json` 的三个步骤：登录、创建订单、尝试超额退款。说明普通单接口检查无法覆盖这个跨步骤约束。

## 15–30 秒：安全预览

```powershell
node src/cli.ts preview --spec demo/openapi.json --plan examples/excessive-refund.json
```

画面应显示三步计划、读写标记和“未发送请求”。随后展示只读保护：

```powershell
node src/cli.ts run --spec demo/openapi.json --plan examples/excessive-refund.json --read-only
```

预期在第一条 HTTP 请求前拒绝 POST，服务端不会产生数据。

## 30–65 秒：检出真实缺陷

终端一：

```powershell
node src/demo-api-cli.ts --defect allow-excessive-refund
```

终端二：

```powershell
node src/cli.ts run --spec demo/openapi.json --plan examples/excessive-refund.json --html report.html
```

预期结论为“确认接口缺陷”，失败发生在超额退款步骤，进程退出码为 1。

## 65–90 秒：展示证据与工程质量

打开 `report.html`，展示请求步骤、实际状态码、失败断言和脱敏内容。最后运行：

```powershell
npm run verify
npm run test:coverage
npm run benchmark
```

验收标准：类型检查、lint 和测试通过；覆盖率门禁通过；12 个预埋缺陷全部检出且正常服务零误报。

## Pi 主入口补充镜头

在 Pi 中运行写请求流程时，使用：

```text
/api-test 检查是否存在超额退款
```

在确认框中展示计划摘要、目标地址和写请求数量，再由用户决定是否执行。只读检查使用：

```text
/api-test --read-only 检查未登录用户能否读取订单
```
