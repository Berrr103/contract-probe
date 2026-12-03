# ContractProbe CLI

不装任何依赖，用一条命令跑完"读规范 → 生成计划 → 真实发请求 → 判定 → 出报告"。

```bash
node src/cli.ts --help
```

CLI 和 Pi 扩展是同一个内核的两个前端：同样的解析器、同样的校验器、同样的执行器、同样的重试状态机。区别只有一处——**结论从哪来**。扩展里由模型提交诊断，程序只校验该诊断与最新执行是否一致；CLI 里结论直接由确定性执行结果推导，模型只能影响计划本身。这也是为什么 `run` 子命令不需要 API Key 也能跑。

## 四种用法

### 1. 只看规范能被理解成什么

```bash
node src/cli.ts inspect --spec demo/openapi.json
# 规范使用相对 servers.url 时：
node src/cli.ts inspect --spec openapi.json --base-url https://staging.example.com/api
```

输出与模型在 `inspect_api_spec` 里看到的事实完全一致：接口、参数、请求体编码、安全方案，以及一份 `skipped` 清单（无法执行的接口和原因）。`skipped` 不是错误日志，它是这个项目对自己能力边界的声明。

### 2. 预览并静态校验计划（不发请求）

```bash
node src/cli.ts preview \
  --spec demo/openapi.json \
  --plan examples/excessive-refund.json
```

输出每个步骤的读写标记、目标地址和静态校验结果，不展示 Header 或 Body 中的凭据。这个命令只读取本地文件，不发送 HTTP 请求。

### 3. 跑一份手写或录好的计划（零配置、零依赖）

```bash
node src/cli.ts run \
  --spec demo/openapi.json \
  --plan examples/excessive-refund.json \
  --html report.html
```

这条路径不调用模型。计划先按 OpenAPI 交叉校验（路径、方法、认证、必填项、请求体、状态码、断言路径与类型、变量来源），校验失败就**不会发出任何请求**，所以写错计划不会在被测服务上留下数据。

如果只允许 GET，在命令末尾加 `--read-only`。计划只要包含 POST、PUT、PATCH 或 DELETE，就会在第一条请求发出之前失败：

```bash
node src/cli.ts run --spec demo/openapi.json --plan examples/excessive-refund.json --read-only
```

适合两种场景：把模型生成的计划固化成回归用例；在 CI 里验证一个已知缺陷是否被修复。

### 4. 让模型写计划，程序下结论

```bash
export CONTRACT_PROBE_API_KEY=sk-...   # PowerShell: $env:CONTRACT_PROBE_API_KEY = "sk-..."
node src/cli.ts test \
  --spec demo/openapi.json \
  --goal "未登录用户不能读取他人订单" \
  --model deepseek-chat \
  --html report.html
```

支持任何 OpenAI 兼容的 `/chat/completions` 接口：

| 变量 / 选项 | 默认值 | 说明 |
|---|---|---|
| `--api-key` / `CONTRACT_PROBE_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | 无 | 按顺序回退 |
| `--model` / `CONTRACT_PROBE_MODEL` | `deepseek-chat` | 模型名 |
| `--model-base-url` / `CONTRACT_PROBE_MODEL_BASE_URL` | `https://api.deepseek.com` | 换成 `https://api.openai.com/v1`、本地 vLLM 等 |
| `--max-attempts` | `3` | 最多生成几次计划（含被静态拒绝的） |
| `--base-url` | 规范的 `servers[0].url` | 指向被测环境，例如预发地址 |
| `--read-only` | 关闭 | 拒绝所有写方法，且保证在 HTTP 前完成检查 |

模型看不到缺陷名，也看不到任何 ground truth，只拿到规范事实和上一次的执行结果。

`--base-url` 在规范解析阶段生效，所以规范没有 `servers` 或使用 `/api/v1` 这类相对地址时也能执行；覆盖值必须是无凭据、无查询参数、无 fragment、无模板变量的绝对 http(s) URL。

## 退出码

| 码 | 含义 | 典型原因 |
|---|---|---|
| 0 | 通过 | 所有步骤的断言都满足 |
| 1 | 确认接口缺陷 | 至少一条确定性断言失败 |
| 2 | 证据不足 | 计划没有形成可判定结果：被静态拒绝，或执行期报错 |
| 3 | 参数错误 | 缺 `--spec`、未知选项、没有模型密钥 |
| 4 | 运行环境错误 | 规范读不了、被测服务连不上、报告写不进去 |

**2 不是成功。** 它表示"这次没有拿到能支撑结论的证据"，CI 里应当和 1 一样让流水线失败。

## 在 CI 里当门禁

```yaml
- uses: Berrr103/contract-probe@v0.2.0
  with:
    spec: openapi.json
    goal: 检测超额退款
    base-url: ${{ env.STAGING_URL }}
    plan: examples/excessive-refund.json   # 或不写 plan、改用 model + api-key
    api-key: ${{ secrets.MODEL_API_KEY }}
```

Action 会写出 `contract-probe-report/report.html` 和 `result.json` 并作为构建产物上传，同时把 `outcome`、`exit-code` 暴露成输出。`fail-on: never` 可以只记录不拦流水线。

Docker 方式不需要 Node：

```bash
docker compose up --build
docker compose cp probe:/reports/report.html ./report.html
```

镜像里没有 `npm ci`：CLI 的运行时依赖是零，Node 自己剥掉类型就能跑。

## 报告

`--html` 生成一个自包含的单文件报告：目标、结论、每次执行的每个步骤、每条断言的原因、请求与响应（已脱敏、响应体截断到 4000 字符）、以及规范里被跳过的接口。没有外部字体、脚本或图片，可以直接贴进工单或邮件。

`--json` 生成同样内容的机器可读版本，字段与 HTML 一致。

## 边界

**结论的归因规则是确定的，也是有限的。** CLI 把"确定性断言失败"直接记为接口缺陷。如果计划本身写错了（比如规范说要返回 409，计划断言成 200），这就会是一次误报。这个风险不是 CLI 引入的，而是任何"人写测试"的固有风险；区别在于扩展把这段判断交给了模型，并禁止第二条计划放宽已失败的断言，而 CLI 选择不猜。

其余边界与扩展完全一致，见 [README.md](./README.md) 的支持范围：OpenAPI 3.x JSON 子集、本地 `$ref`、不允许远程 `$ref`、二进制响应只能断言状态码、一次工作流最多两次执行。

Pi 主入口对写计划采取交互式确认：执行前显示目标地址、步骤和写请求数量；用户取消时不发送请求。没有交互 UI 的 Pi 模式默认拒绝写计划。CLI 面向脚本和 CI，不弹交互框；请先用 `preview` 审核计划，或用 `--read-only` 建立强制只读边界。
