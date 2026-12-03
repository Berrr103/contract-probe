# Pi 集成设计

ContractProbe 的产品形态是 Pi Coding Agent 插件。`src/extension.ts` 不创建自己的 Agent，也不替代 Pi 的模型循环；它把测试能力接入宿主提供的 Extension API，让 Pi 继续负责上下文、模型响应、工具调用和下一轮推理。

## 一次 `/api-test` 的生命周期

```text
用户输入 /api-test <目标>
        ↓
registerCommand → pi.sendUserMessage
        ↓
Pi Agent Loop
        ├─ inspect_api_spec       读取并收窄 OpenAPI
        ├─ execute_api_test       校验计划后发送 HTTP
        └─ submit_api_diagnosis   校验结论并终止本轮
        ↓
appendEntry("api-flow-report") → TUI 自定义 renderer
```

## 使用到的 Pi 扩展能力

| Pi 能力 | ContractProbe 用法 | 为什么这样设计 |
|---|---|---|
| `registerCommand` | 注册 `/api-test`，定位规范并启动当前会话流程 | 命令是用户明确开始一次测试的入口 |
| `registerTool` | 注册 inspect、execute、diagnosis 三个阶段 | 把读取、真实副作用和终止边界分开，模型不能跳过校验直接发请求 |
| Agent Loop | `sendUserMessage` 后由 Pi 驱动模型继续调用工具 | 插件不重复实现 Agent，也不绑定某一个模型供应商 |
| `session_start` / `session_tree` | 从当前分支恢复工作流状态 | 重启和分支切换后测试状态仍与会话一致 |
| `appendEntry` | 持久化状态和最终报告 | 不依赖插件进程内存，报告可以随 Session 保存 |
| 自定义 entry renderer | 用 Pi TUI 展示最终诊断和步骤摘要 | 结果留在会话里，而不是只打印到终端 |

## 为什么核心逻辑单独存在

`src/workflow.ts`、解析器、校验器和执行器不导入 Pi 包。这不是把项目从 Pi 变成 CLI，而是把宿主适配层和业务内核分开：

- Pi 扩展仍然是面向用户的主要产品入口；
- 核心可以被完整测试套件、CLI 和 CI 重复验证；
- Pi 的 Session、TUI 和 Agent Loop 仍由 `src/extension.ts` 负责接入；
- CLI 只用于没有 Pi 的 CI、复现和回归测试。

面试时可以这样概括：

> 我做的是一个 Pi 原生插件。插件通过命令、工具、Session entry 和 TUI renderer 接入 Pi 的 Agent Loop；为了避免把宿主依赖带进测试内核，我把 OpenAPI 解析、计划校验、确定性执行和状态机抽成了可独立验证的核心层。

## 关键安全边界

`execute_api_test` 是唯一的真实 HTTP 副作用边界。计划必须先通过结构校验、OpenAPI 交叉校验和修订约束；失败断言不能在下一轮被模型删除或放宽。`submit_api_diagnosis` 只接受与最新运行一致的结论，并以 `terminate: true` 结束本轮 Agent 流程。

写计划（POST、PUT、PATCH、DELETE）通过全部静态校验后，会先显示不含 Header/Body 的计划摘要、目标地址和写请求数量，并调用 Pi 的确认对话框；用户取消时不会发出请求。无 UI 的运行模式默认拒绝写计划。使用 `/api-test --read-only <目标>` 可强制只读，写方法在 HTTP 前直接被拒绝。

规范不在默认位置时使用 `/api-test --spec <path> <目标>`；规范缺少 `servers[0].url`、使用相对地址，或需要指向隔离测试环境时，增加 `--base-url <绝对 http(s) URL>`。覆盖在解析阶段生效，不会先被规范中的相对地址阻断；它不接受凭据、查询参数、fragment 或模板变量，并随当前 Session 分支持久化。路径包含空格时使用引号，例如：

```text
/api-test --spec "docs/public api.json" --base-url https://staging.example.com/api --read-only 检查订单读取
```

每次 `execute_api_test` 都创建隔离的 Cookie jar：响应的 `Set-Cookie` 会按 Domain、Path、Secure 和过期时间规则应用到后续步骤，但不会跨测试轮次保存。报告中的 Cookie header 会脱敏；显式计划 Cookie 中同名键优先于 jar 值。

## 安装方式

Pi 1.6+ 可以把 Git 仓库作为 Pi package 安装。仓库公开后，普通使用者可以直接运行：

```powershell
pi install git:github.com/Berrr103/contract-probe
pi
```

Pi 会从仓库的 `package.json` 中读取 `pi.extensions` 并加载插件。检查安装状态用 `pi list`；升级用 `pi update git:github.com/Berrr103/contract-probe`；卸载用 `pi remove git:github.com/Berrr103/contract-probe`。如果 Pi 提示需要信任项目或 package，请先检查仓库内容，再按 Pi 的提示确认。

如果想先检查源码、跑测试或开发插件，使用本地克隆方式：

```powershell
git clone https://github.com/Berrr103/contract-probe.git
cd contract-probe
npm ci
npm run check
npm test
pi -e ./src/extension.ts
```

本地 `-e` 只对本次 Pi 运行加载扩展，不会把它写入全局设置。

## 本地验证

前置条件：Node.js 22.19 或更新版本、已安装并配置好的 Pi Coding Agent，以及一个项目内的 OpenAPI 文件。

在仓库根目录安装锁文件中固定的依赖并验证插件：

```powershell
npm ci
npm run check
npm test
```

`npm test` 应报告全部测试通过；其中 2 项覆盖 Pi 命令/工具接线和最终诊断后的副作用限制（宿主包缺失时这两项会被标记为 skipped，CI 不应出现 skip）。`npm run check` 会连 Pi 扩展一起做 TypeScript 检查。

需要单次启动时，从仓库根目录执行：

```powershell
pi -e ./src/extension.ts
```

项目会在当前工作目录依次查找 `openapi.json`、`swagger.json`、`docs/openapi.json` 和 `demo/openapi.json`。宿主包由 `npm ci` 按 lockfile 安装；如果它们缺失，`npm run check` 会失败，`npm test` 会把 Pi 接线测试标记为 skipped。
