#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { EXIT, UsageError, parseArgv } from "./cli/args.ts";
import type { ParsedArgs } from "./cli/args.ts";
import { loadOpenApi } from "./openapi-parser.ts";
import type { OpenApiSummary } from "./openapi-parser.ts";
import { loadTestPlan } from "./plan-loader.ts";
import { renderPlanPreview } from "./plan-safety.ts";
import { createModelPlanner } from "./planner/prompt.ts";
import { renderHtmlReport } from "./report-html.ts";
import type { ProbeOutcomeKind, ProbeReport } from "./report-html.ts";
import { outcomeTitle, renderTextReport } from "./report-text.ts";
import { potentialSideEffectWarning } from "./workflow-state.ts";
import type { PlanRun } from "./types.ts";
import { executeSinglePlan, preparePlan, runWorkflow } from "./workflow.ts";
import type { WorkflowEvent } from "./workflow.ts";
import { needsFieldAssertions } from "./workflow-state.ts";

/**
 * ContractProbe without a conversation host.
 *
 * The extension in this repository is a thin front-end over `workflow.ts`; this file is the second
 * one. It has no runtime dependencies, so it runs from a clean checkout, a container or a CI job.
 */

const DEFAULT_MODEL_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_TIMEOUT_MS = 10_000;

async function main(argv: readonly string[]): Promise<number> {
	const args = parseArgv(argv);
	switch (args.command) {
		case "help":
			process.stdout.write(`${USAGE}\n`);
			return EXIT.passed;
		case "inspect":
			return inspect(args);
		case "preview":
			return preview(args);
		case "run":
			return run(args);
		case "test":
			return test(args);
	}
}

async function preview(args: Extract<ParsedArgs, { command: "preview" }>): Promise<number> {
	const api = await loadOpenApi(args.spec);
	const baseUrl = args.baseUrl ?? api.baseUrl;
	if (baseUrl === undefined) {
		throw new UsageError("OpenAPI 没有 servers[0].url，请用 --base-url 指定被测服务地址");
	}
	const effectiveApi: OpenApiSummary = api.baseUrl === baseUrl ? api : { ...api, baseUrl };
	const plan = await loadTestPlan(args.plan);
	preparePlan(plan, effectiveApi);
	if (!args.quiet) process.stdout.write(`${renderPlanPreview(plan)}\n目标：${baseUrl}\n校验：通过（未发送请求）\n`);
	return EXIT.passed;
}

async function inspect(args: Extract<ParsedArgs, { command: "inspect" }>): Promise<number> {
	const api = await loadOpenApi(args.spec);
	if (!args.quiet) process.stdout.write(`${JSON.stringify(api, null, 2)}\n`);
	return EXIT.passed;
}

async function run(args: Extract<ParsedArgs, { command: "run" }>): Promise<number> {
	const api = await loadOpenApi(args.spec);
	const baseUrl = args.baseUrl ?? api.baseUrl;
	if (baseUrl === undefined) {
		throw new UsageError("OpenAPI 没有 servers[0].url，请用 --base-url 指定被测服务地址");
	}
	const effectiveApi: OpenApiSummary = api.baseUrl === baseUrl ? api : { ...api, baseUrl };
	const plan = await loadTestPlan(args.plan);

	let runs: PlanRun[];
	let outcome: ProbeReport["outcome"];
	try {
		const executed = await executeSinglePlan(plan, effectiveApi, {
			baseUrl,
			...(args.readOnly ? { readOnly: true } : {}),
			...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
		});
		runs = [executed];
		outcome = classifySingleRun(executed);
	} catch (error) {
		// Raised by the planner-side validators: nothing was sent, and the plan is what is wrong.
		runs = [];
		outcome = { kind: "plan_error", analysis: errorMessage(error) };
	}

	const report: ProbeReport = buildReport({
		goal: `执行计划：${plan.name}`,
		api: effectiveApi,
		specPath: args.spec,
		runs,
		outcome,
	});
	return emit(report, args);
}

async function test(args: Extract<ParsedArgs, { command: "test" }>): Promise<number> {
	const model = args.plan === undefined
		? args.model ?? process.env.CONTRACT_PROBE_MODEL ?? DEFAULT_MODEL
		: undefined;
	const planner = args.plan !== undefined
		? async () => loadTestPlan(args.plan as string)
		: createModelPlanner({
				baseUrl: args.modelBaseUrl ?? process.env.CONTRACT_PROBE_MODEL_BASE_URL ?? DEFAULT_MODEL_BASE_URL,
				apiKey: args.apiKey as string,
				model: model as string,
				onUsage: (usage) => {
					if (args.quiet) return;
					process.stderr.write(
						`[model] ${usage.inputTokens ?? "?"} in / ${usage.outputTokens ?? "?"} out / ${(usage.latencyMs / 1000).toFixed(1)}s\n`,
					);
				},
			});

	const result = await runWorkflow({
		specPath: args.spec,
		goal: args.goal,
		planner,
		...(args.baseUrl === undefined ? {} : { baseUrl: args.baseUrl }),
		...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
		...(args.maxAttempts === undefined ? {} : { maxAttempts: args.maxAttempts }),
		...(args.readOnly ? { readOnly: true } : {}),
		...(args.quiet ? {} : { onEvent: reportEvent }),
	});

	const report: ProbeReport = buildReport({
		goal: args.goal,
		api: result.api,
		specPath: args.spec,
		runs: result.state.runs,
		outcome: { kind: result.outcome, analysis: result.analysis },
		...(model === undefined ? {} : { model }),
	});
	return emit(report, args);
}

/** Map one deterministic run onto the report's outcome vocabulary. */
function classifySingleRun(run: PlanRun): ProbeReport["outcome"] {
	const failed = run.steps.find((step) => !step.passed);
	if (failed === undefined) {
		const caveat = needsFieldAssertions(run)
			? "\n注意：返回 JSON 的步骤没有字段断言，状态码通过并不能证明响应体正确。"
			: "";
		return {
			kind: "passed",
			analysis: `${run.steps.length} 个步骤全部满足断言。${caveat}`,
		};
	}
	if (failed.outcome === "assertion_failure") {
		const assertion = failed.assertions.find((result) => !result.passed);
		return {
			kind: "confirmed_api_defect",
			analysis: `步骤 ${failed.stepId}（${failed.request.method}）返回 ${failed.response?.status ?? "无响应"}，${assertion?.reason ?? "断言不满足"}。`,
		};
	}
	if (failed.outcome === "transport_error") {
		return { kind: "transport_error", analysis: `步骤 ${failed.stepId} 未能完成请求：${failed.errorMessage}` };
	}
	return { kind: "plan_error", analysis: `步骤 ${failed.stepId} 的计划错误：${failed.errorMessage}` };
}

function reportEvent(event: WorkflowEvent): void {
	switch (event.kind) {
		case "inspected":
			process.stderr.write(
				`[spec] ${event.api.endpoints.length} 个可执行接口，${event.api.skipped.length} 个跳过\n`,
			);
			break;
		case "plan_rejected":
			process.stderr.write(`[plan] 第 ${event.attempt} 次计划被拒绝：${event.reason}\n`);
			break;
		case "run":
			process.stderr.write(
				`[run] 第 ${event.attempt} 次执行：${event.run.passed ? "通过" : "失败"}（${event.run.steps.length} 步）\n`,
			);
			break;
		case "diagnosis":
			process.stderr.write(`[diagnosis] ${outcomeTitle(event.diagnosis)}\n`);
			break;
	}
}

function buildReport(input: {
	goal: string;
	api: OpenApiSummary;
	specPath: string;
	runs: PlanRun[];
	outcome: ProbeReport["outcome"];
	model?: string;
}): ProbeReport {
	const sideEffectWarning = potentialSideEffectWarning(input.runs);
	return {
		goal: input.goal,
		outcome: input.outcome,
		api: {
			title: input.api.title,
			version: input.api.version,
			baseUrl: input.api.baseUrl ?? "",
			specPath: input.specPath,
			endpointCount: input.api.endpoints.length,
			skipped: input.api.skipped,
		},
		runs: input.runs,
		...(sideEffectWarning === undefined ? {} : { warnings: [sideEffectWarning] }),
		generatedAt: new Date().toISOString(),
		...(input.model === undefined ? {} : { model: input.model }),
	};
}

async function emit(
	report: ProbeReport,
	args: { jsonOut?: string; htmlOut?: string; quiet: boolean },
): Promise<number> {
	if (!args.quiet) process.stdout.write(`${renderTextReport(report)}\n`);
	if (args.jsonOut !== undefined) await writeOut(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`);
	if (args.htmlOut !== undefined) await writeOut(args.htmlOut, renderHtmlReport(report));
	const code = exitCodeFor(report.outcome.kind);
	if (args.htmlOut !== undefined && !args.quiet) process.stdout.write(`\nHTML 报告：${path.resolve(args.htmlOut)}\n`);
	return code;
}

function exitCodeFor(kind: ProbeOutcomeKind): number {
	switch (kind) {
		case "passed":
			return EXIT.passed;
		case "confirmed_api_defect":
			return EXIT.defect;
		case "transport_error":
			return EXIT.error;
		default:
			return EXIT.inconclusive;
	}
}

async function writeOut(target: string, contents: string): Promise<void> {
	const resolved = path.resolve(target);
	await mkdir(path.dirname(resolved), { recursive: true });
	await writeFile(resolved, contents, "utf8");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const USAGE = `ContractProbe — 用 OpenAPI 验证有状态业务流程，模型只写计划，判定由确定性内核完成。

用法：
  contract-probe inspect --spec <openapi.json>
	contract-probe preview --spec <openapi.json> --plan <plan.json> [--base-url <url>]
  contract-probe run     --spec <openapi.json> --plan <plan.json> [options]
  contract-probe test    --spec <openapi.json> --goal <目标> [options]

选项（run / test 共用）：
  --base-url <url>       覆盖 OpenAPI 的 servers[0].url
  --timeout <ms>         单个请求超时，默认 ${DEFAULT_TIMEOUT_MS}
  --json <file>          写出机器可读的结果
  --html <file>          写出单文件 HTML 报告
  --quiet                不输出过程信息与文本报告
	--read-only            拒绝 POST/PUT/PATCH/DELETE，且在发送请求前失败

test 额外选项：
  --plan <file>          用录好的计划代替模型调用（离线复现）
  --model <name>         模型名，默认 \${CONTRACT_PROBE_MODEL} 或 ${DEFAULT_MODEL}
  --model-base-url <url> OpenAI 兼容接口地址，默认 \${CONTRACT_PROBE_MODEL_BASE_URL} 或 ${DEFAULT_MODEL_BASE_URL}
  --api-key <key>        模型密钥，默认 \${CONTRACT_PROBE_API_KEY}、\${DEEPSEEK_API_KEY}、\${OPENAI_API_KEY}
  --max-attempts <n>     最多几次生成计划，默认 3

退出码：
  0 通过   1 确认接口缺陷   2 证据不足（计划错误或无法判定）   3 参数错误   4 运行环境错误`;

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		if (error instanceof UsageError) {
			process.stderr.write(`${error.message}\n\n${USAGE}\n`);
			process.exitCode = EXIT.usage;
			return;
		}
		process.stderr.write(`ContractProbe 运行失败：${errorMessage(error)}\n`);
		process.exitCode = EXIT.error;
	},
);
