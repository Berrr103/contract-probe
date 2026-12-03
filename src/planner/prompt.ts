import type { PlanRun } from "../types.ts";
import type { PlanAttempt, Planner } from "../workflow.ts";
import { chatCompletion, parseJsonObject } from "./chat.ts";
import { getSensitiveRequestNames } from "../openapi-parser.ts";
import { redactTestPlan } from "../redaction.ts";

/**
 * The planning prompt and the model-backed planner.
 *
 * The prompt is deliberately strict about the shape: the model's only job is to translate documented
 * behaviour into a plan the deterministic kernel can execute. Everything about judgement — which
 * status code is correct, whether a field came back — is decided by the executor and the assertions.
 */
export const PLANNER_SYSTEM_PROMPT = [
	"你是 HTTP 接口测试工程师。根据 OpenAPI 规范，为给定的测试目标编写一个可执行的有状态测试计划。",
	"只输出一个 JSON 对象，不要输出解释、不要说 Markdown。结构：",
	'{"name":"计划名","steps":[{"id":"唯一字符串","method":"GET|POST|PUT|PATCH|DELETE","path":"规范中的路径，可带查询参数","headers":{"Authorization":"Bearer {{token}}"},"body":{},"save":{"变量名":"$.字段路径"},"assertions":[]}]}',
	"断言只有四种：{\"kind\":\"status\",\"expected\":200}、{\"kind\":\"field_exists\",\"path\":\"$.field\"}、{\"kind\":\"field_equals\",\"path\":\"$.field\",\"expected\":\"值\"}、{\"kind\":\"number_lte\",\"path\":\"$.field\",\"expected\":100}。",
	"跨步骤变量写成 {{name}}，必须由前序步骤的 save 定义；不要写成 ${name}。JSON Path 只支持 $、$.field、$.a.b 和 $.items[0].id。",
	"需要认证的步骤先调用登录接口并 save token。需要上传文件时 body 字段写成 {\"bytes\":1024,\"filename\":\"a.png\",\"contentType\":\"image/png\"}，由执行器生成内容。",
	"只使用 endpoints 中列出的接口；skipped 中的接口不可执行，不要为它们编造计划。",
	"返回 JSON 响应体的步骤必须至少有一条字段断言：只断言状态码的测试证明不了接口正确，会被判定为无效。",
	"断言要表达规范要求的结果，不要照着某个实现的实际返回值去写。",
].join("\n");

export type ModelPlannerOptions = {
	/** Base URL of an OpenAI-compatible API, e.g. `https://api.deepseek.com`. */
	baseUrl: string;
	apiKey: string;
	model: string;
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
	onUsage?: (usage: { inputTokens?: number; outputTokens?: number; latencyMs: number }) => void;
};

/** A planner backed by any OpenAI-compatible chat completion endpoint. */
export function createModelPlanner(options: ModelPlannerOptions): Planner {
	return async (attempt: PlanAttempt): Promise<unknown> => {
		const startedAt = Date.now();
		const result = await chatCompletion({
			baseUrl: options.baseUrl,
			apiKey: options.apiKey,
			model: options.model,
			messages: [
				{ role: "system", content: PLANNER_SYSTEM_PROMPT },
				{ role: "user", content: buildPlannerPrompt(attempt) },
			],
			...(options.temperature === undefined ? {} : { temperature: options.temperature }),
			...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		});
		options.onUsage?.({
			...(result.inputTokens === undefined ? {} : { inputTokens: result.inputTokens }),
			...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
			latencyMs: Date.now() - startedAt,
		});
		return parseJsonObject(result.text);
	};
}

/** Build the user turn: the goal, the facts, and whatever went wrong last time. */
export function buildPlannerPrompt(attempt: PlanAttempt): string {
	const lines = [
		`测试目标：${attempt.goal}`,
		`这是第 ${attempt.attempt} 次尝试。`,
		"",
		"OpenAPI 事实：",
		JSON.stringify(
			{
				title: attempt.api.title,
				version: attempt.api.version,
				baseUrl: attempt.api.baseUrl,
				securitySchemes: attempt.api.securitySchemes,
				endpoints: attempt.api.endpoints,
				skipped: attempt.api.skipped,
			},
			null,
			2,
		),
	];

	if (attempt.rejection !== undefined) {
		lines.push(
			"",
			"上一次计划在发出任何请求之前就被拒绝了，原因：",
			attempt.rejection,
			"请修正这个问题后重新提交完整计划。",
		);
	}

	if (attempt.previous !== undefined) {
		// The previous plan is untrusted user/model input. Redact it before it is sent to a
		// model provider again; the execution record is already redacted, but the raw plan may
		// contain literal bearer tokens, API keys, or passwords.
		const sensitive = getSensitiveRequestNames(attempt.api);
		const safePreviousPlan = redactTestPlan(attempt.previous.plan, {
			sensitiveHeaderNames: sensitive.headerNames,
			sensitiveQueryNames: sensitive.queryNames,
		});
		lines.push(
			"",
			"上一次计划已经执行，结果如下：",
			renderRun(attempt.previous.run),
			"",
			"上一次的计划：",
			JSON.stringify(safePreviousPlan, null, 2),
			"",
			"修订规则：不得删除或放宽已经失败的断言。相同步骤 id 与断言目标下，status 和 field_equals 的期望值必须保持不变，number_lte 只能更严格。",
			"如果失败原因是接口确实违反了规范，请保留能证明它的断言，不要为了让它通过而改写期望值。",
		);
	}

	return lines.join("\n");
}

function renderRun(run: PlanRun): string {
	// Persisted/session state is an untrusted boundary. Older entries (and recovery paths) may not
	// contain a complete execution record; the revision prompt must still be buildable so the model
	// can receive the redacted previous plan and repair it.
	if (!Array.isArray(run?.steps)) return "（上一轮没有可用的执行结果）";
	const steps = run.steps.map((step) => {
		const head = `${step.passed ? "PASS" : "FAIL"} ${step.request.method} ${step.stepId} -> HTTP ${step.response?.status ?? "无响应"}`;
		const assertions = step.assertions
			.map((result) => `    ${result.passed ? "ok" : "失败"} ${describeAssertionText(result.assertion)}：${result.reason}`)
			.join("\n");
		const error = step.outcome === "plan_error" || step.outcome === "transport_error"
			? `\n    错误：${step.errorMessage}`
			: "";
		const body = step.passed
			? ""
			: `\n    响应体：${JSON.stringify(step.response?.body ?? null).slice(0, 500)}`;
		return [head, assertions, error, body].filter((line) => line.length > 0).join("\n");
	});
	return steps.join("\n");
}

function describeAssertionText(assertion: PlanRun["steps"][number]["assertions"][number]["assertion"]): string {
	switch (assertion.kind) {
		case "status":
			return `status ${assertion.expected}`;
		case "field_exists":
			return `field_exists ${assertion.path}`;
		case "field_equals":
			return `field_equals ${assertion.path}`;
		case "number_lte":
			return `number_lte ${assertion.path} <= ${assertion.expected}`;
	}
}
