import { access } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { ApiTestCommandUsageError, parseApiTestCommandArgs } from "./extension-command.ts";
import { executePlan } from "./executor.ts";
import { DiagnosisSchema, TestPlanSchema } from "./extension-schemas.ts";
import {
	API_FLOW_REPORT_ENTRY,
	API_FLOW_STATE_ENTRY,
	MAX_EXECUTIONS,
	createApiFlowState,
	createReport,
	needsFieldAssertions,
	recordDiagnosis,
	recordInspection,
	recordRun,
	restoreApiFlowState,
	validateRevision,
} from "./workflow-state.ts";
import type { ApiFlowReportData, ApiFlowState } from "./workflow-state.ts";
import { getSensitiveRequestNames, loadOpenApi } from "./openapi-parser.ts";
import { parseTestPlan } from "./plan-loader.ts";
import { assertReadOnlyPlan, planHasWrites, renderPlanPreview } from "./plan-safety.ts";
import { validatePlanAgainstOpenApi } from "./plan-validator.ts";

const OPENAPI_CANDIDATES = [
	"openapi.json",
	"swagger.json",
	path.join("docs", "openapi.json"),
	path.join("demo", "openapi.json"),
] as const;

/** Register ContractProbe as a Pi Coding Agent extension. */
export default function apiFlowExtension(pi: ExtensionAPI): void {
	let state: ApiFlowState | undefined;

	const restore = (ctx: ExtensionContext): void => {
		state = restoreApiFlowState(ctx.sessionManager.getBranch());
	};
	const persist = (nextState: ApiFlowState): void => {
		state = nextState;
		pi.appendEntry(API_FLOW_STATE_ENTRY, nextState);
	};
	const requireState = (): ApiFlowState => {
		if (!state) throw new Error("请先运行 /api-test <测试目标>");
		return state;
	};

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	pi.registerCommand("api-test", {
		description: "根据当前项目的 OpenAPI 执行一次有状态接口测试",
		handler: async (args, ctx) => {
			let parsed: ReturnType<typeof parseApiTestCommandArgs>;
			try {
				parsed = parseApiTestCommandArgs(args);
			} catch (error) {
				const message = error instanceof ApiTestCommandUsageError ? error.message : String(error);
				ctx.ui.notify(`${message}\n用法：/api-test [--read-only] [--spec <path>] [--base-url <url>] <测试目标>`, "warning");
				return;
			}
			const goal = parsed.goal;
			if (!goal) {
				ctx.ui.notify("用法：/api-test [--read-only] [--spec <path>] [--base-url <url>] <测试目标>", "warning");
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Agent 正在运行，请等待当前任务结束", "warning");
				return;
			}

			const specPath = parsed.spec === undefined
				? await findOpenApi(ctx.cwd)
				: await findExplicitOpenApi(ctx.cwd, parsed.spec);
			if (!specPath) {
				const target = parsed.spec ?? OPENAPI_CANDIDATES.join("、");
				ctx.ui.notify(`未找到 OpenAPI：${target}`, "error");
				return;
			}

			persist(createApiFlowState(goal, specPath, parsed.readOnly, parsed.baseUrl));
			pi.sendUserMessage(buildWorkflowPrompt(goal, specPath, parsed.readOnly, parsed.baseUrl));
		},
	});

	pi.registerTool({
		name: "inspect_api_spec",
		label: "Inspect API Spec",
		description: "读取 /api-test 选定的 OpenAPI，并返回允许使用的接口事实；skipped 列出无法执行的接口及原因。必须在执行测试前调用。",
		parameters: Type.Object({}, { additionalProperties: false }),
		executionMode: "sequential",
		annotations: { readOnlyHint: true },
		async execute() {
			const active = requireState();
			const api = await loadOpenApi(active.specPath, { baseUrl: active.baseUrlOverride });
			const inspected = recordInspection(active, api);
			if (!inspected.api?.baseUrl) {
				throw new Error("OpenAPI 必须在 servers[0].url 中提供测试服务地址，或通过 /api-test --base-url 指定");
			}
			persist(inspected);
			return {
				content: [{ type: "text", text: JSON.stringify(inspected.api, null, 2) }],
				details: inspected.api,
			};
		},
	});

	pi.registerTool({
		name: "execute_api_test",
		label: "Execute API Test",
		description: [
			"提交并执行一个多步骤 API 测试计划。",
			"计划会先与 OpenAPI 交叉校验，再由确定性执行器发送 HTTP 请求、传递变量并判断断言。",
			`一次 /api-test 最多执行 ${MAX_EXECUTIONS} 次。`,
		].join(" "),
		parameters: TestPlanSchema,
		executionMode: "sequential",
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const active = requireState();
			if (!active.api) throw new Error("必须先调用 inspect_api_spec");
			if (active.diagnosis) throw new Error("本次 API 测试已经提交最终诊断");
			const latest = active.runs.at(-1);
			if (latest?.passed && !needsFieldAssertions(latest)) throw new Error("最新执行已通过；请提交最终诊断");
			const baseUrl = active.api.baseUrl;
			if (!baseUrl) throw new Error("OpenAPI 必须在 servers[0].url 中提供测试服务地址");
			if (active.runs.length >= MAX_EXECUTIONS) {
				throw new Error(`最多执行 ${MAX_EXECUTIONS} 次；请调用 submit_api_diagnosis`);
			}

			const plan = parseTestPlan(params);
			const bodies = validatePlanAgainstOpenApi(plan, active.api);
			// Checked before sending requests so a plan that would be rejected costs no HTTP side effects.
			validateRevision(active.runs, plan);
			if (active.readOnly) {
				assertReadOnlyPlan(plan);
			} else if (planHasWrites(plan)) {
				if (!ctx.hasUI) {
					throw new Error("计划包含写请求，但当前模式无法确认；请在交互模式运行，或使用 /api-test --read-only");
				}
				const confirmed = await ctx.ui.confirm(
					"ContractProbe 将发送写请求",
					`${renderPlanPreview(plan)}\n\n目标：${baseUrl}\n写操作不会自动回滚，是否继续？`,
				);
				if (!confirmed) throw new Error("用户取消了包含写请求的测试计划；未发送任何请求");
			}
			const sensitiveNames = getSensitiveRequestNames(active.api);
			const run = await executePlan(plan, {
				baseUrl,
				bodies,
				signal,
				sensitiveHeaderNames: sensitiveNames.headerNames,
				sensitiveQueryNames: sensitiveNames.queryNames,
			});
			persist(recordRun(active, run, plan));
			return {
				content: [{ type: "text", text: JSON.stringify(run, null, 2) }],
				details: run,
			};
		},
	});

	pi.registerTool({
		name: "submit_api_diagnosis",
		label: "Submit API Diagnosis",
		description: [
			"提交 ContractProbe 最终诊断并结束本次 Agent 循环。",
			"执行通过时选 passed；明确违反规范时选 confirmed_api_defect；",
			"只有第二次修订执行仍因计划问题失败时才选 plan_failed_after_revision。",
		].join(" "),
		parameters: DiagnosisSchema,
		executionMode: "sequential",
		async execute(_toolCallId, diagnosis) {
			const completed = recordDiagnosis(requireState(), diagnosis);
			persist(completed);
			const report = createReport(completed);
			pi.appendEntry(API_FLOW_REPORT_ENTRY, report);
			return {
				content: [{ type: "text", text: renderReportText(report) }],
				details: report,
				terminate: true,
			};
		},
	});

	pi.registerEntryRenderer<ApiFlowReportData>(API_FLOW_REPORT_ENTRY, (entry, { expanded }, theme) => {
		if (!entry.data) return undefined;
		const report = entry.data;
		const latestRun = report.runs.at(-1);
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(
			`${theme.fg("accent", "[ContractProbe]")} ${report.goal} · ${describeDiagnosis(report.diagnosis.kind)} · ${latestRun?.steps.length ?? 0} steps`,
			0,
			0,
		));
		if (expanded) box.addChild(new Text(renderReportText(report), 0, 0));
		return box;
	});
}

async function findOpenApi(cwd: string): Promise<string | undefined> {
	for (const candidate of OPENAPI_CANDIDATES) {
		const candidatePath = path.resolve(cwd, candidate);
		try {
			await access(candidatePath);
			return candidatePath;
		} catch {
			// Try the next explicit project-local location.
		}
	}
	return undefined;
}

async function findExplicitOpenApi(cwd: string, requested: string): Promise<string | undefined> {
	const candidatePath = path.resolve(cwd, requested);
	try {
		await access(candidatePath);
		return candidatePath;
	} catch {
		return undefined;
	}
}

function buildWorkflowPrompt(goal: string, specPath: string, readOnly: boolean, baseUrl?: string): string {
	return [
		`使用 ContractProbe 测试目标：${goal}`,
		`OpenAPI 文件：${specPath}`,
		...(baseUrl === undefined ? [] : [`用户指定的 Base URL：${baseUrl}`]),
		readOnly
			? "当前为只读模式：计划只能包含 GET；任何写请求都会在发送前被程序拒绝。"
			: "包含 POST、PUT、PATCH 或 DELETE 的计划会在执行前向用户展示摘要并要求确认。",
		"必须按以下顺序完成，不要改用 bash、curl 或普通读取工具绕过流程：",
		"1. 调用 inspect_api_spec 获取接口事实。只能使用 endpoints 里的接口；skipped 里的接口不可执行，不要为它们编造计划。",
		"2. 设计最短的有状态测试计划，调用 execute_api_test。JSON Path 只支持 $、$.field、$.field.nested 和数组下标 $.items[0].id。",
		"变量引用只能写成 {{name}}，例如 \"Authorization\": \"Bearer {{token}}\"、路径 /orders/{{orderId}}、断言 expected 用 \"{{userId}}\"。不要使用 ${name}，它不会被替换，会原样发给服务端。变量必须由前序步骤的 save 定义。",
		"需要上传文件或发送原始字节时，body 字段写成 { \"bytes\": 字节数, \"filename\": \"a.png\", \"contentType\": \"image/png\" }，由执行器生成内容；不要读取真实文件。",
		"3. 若执行通过，调用 submit_api_diagnosis(kind=passed)。返回 JSON 的步骤必须有字段断言（field_exists / field_equals / number_lte），只校验状态码不能证明接口正确，提交会被拒绝。若提交被这条规则拒绝，可以修改计划补上字段断言（例如对错误响应的 $.error 做 field_equals），再执行一次。",
		"4. 若执行失败，判断是接口违反 OpenAPI/目标，还是计划、变量、认证或数据错误。",
		"5. 接口缺陷直接提交 confirmed_api_defect；计划错误可修订并再执行一次，第二次后必须提交最终诊断。",
		"不得通过放宽断言来掩盖接口错误。最终必须调用 submit_api_diagnosis。",
	].join("\n");
}

function renderReportText(report: ApiFlowReportData): string {
	const latestRun = report.runs.at(-1);
	const steps = latestRun?.steps.map((step) => {
		const line = `${step.passed ? "PASS" : "FAIL"} ${step.request.method} ${step.stepId} (${step.response?.status ?? "no response"})`;
		if (step.passed || step.response === undefined) return line;
		// Show what the server actually returned, so a revision can tell a bad token from a bad body.
		return `${line}\n    响应体：${JSON.stringify(step.response.body).slice(0, 300)}`;
	}).join("\n") ?? "没有执行步骤";
	return [
		`目标：${report.goal}`,
		`API：${report.apiTitle}`,
		`Base URL：${report.baseUrl}`,
		`执行次数：${report.runs.length}`,
		`结论：${describeDiagnosis(report.diagnosis.kind)}`,
		steps,
		`分析：${report.diagnosis.analysis}`,
		...(report.warnings?.length ? ["运行提示：", ...report.warnings.map((warning) => `⚠ ${warning}`)] : []),
	].join("\n");
}

function describeDiagnosis(kind: ApiFlowReportData["diagnosis"]["kind"]): string {
	switch (kind) {
		case "passed":
			return "测试通过";
		case "confirmed_api_defect":
			return "确认接口缺陷";
		case "plan_failed_after_revision":
			return "修订后计划仍失败";
	}
}
