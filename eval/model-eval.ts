import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefectCatalog } from "../src/defect-catalog.ts";
import type { DefectEntry } from "../src/defect-catalog.ts";
import { createDemoApiServer } from "../src/demo-api.ts";
import type { DemoDefect } from "../src/demo-api.ts";
import { executePlan } from "../src/executor.ts";
import { loadTestPlan, parseTestPlan } from "../src/plan-loader.ts";
import { loadOpenApi } from "../src/openapi-parser.ts";
import type { OpenApiSummary } from "../src/openapi-parser.ts";
import { validatePlanAgainstOpenApi } from "../src/plan-validator.ts";
import type { PlanRun, TestPlan } from "../src/types.ts";
import { isStrictDetection, renderSummary } from "./summary.ts";
import type { StoredRun } from "./summary.ts";

/**
 * Model evaluation: does a language model write a usable test plan from the OpenAPI spec?
 *
 * For every defect and every model, the model is asked for a test plan scoped to the defect's endpoint.
 * The plan is then run by the deterministic executor against a correct Demo API (false-alarm check) and
 * against the Demo API with the defect on (detection and attribution check). The model never sees the
 * defect name or the ground-truth description.
 *
 * Environment:
 *   DEEPSEEK_API_KEY        required unless MODEL_EVAL_MOCK=1
 *   DEEPSEEK_BASE_URL       default https://api.deepseek.com
 *   MODEL_EVAL_MODELS       comma-separated model ids (default: deepseek-flash,deepseek-v4-pro)
 *   MODEL_EVAL_RUNS         runs per defect per model (default 3)
 *   MODEL_EVAL_MOCK=1       replace the model with the hand-written example plan (pipeline check, no API)
 *
 * Scope: this calls the chat API directly with one planning turn. It does not drive the pi extension loop
 * and does not measure the single revision round, so it measures first-pass plan quality only.
 */

type ModelCall = { text: string; inputTokens: number; outputTokens: number; latencyMs: number };
type Generator = (model: string, prompt: string, entry: DefectEntry) => Promise<ModelCall>;

type RunRecord = StoredRun;

/** Read a `--name value` CLI flag. */
function flag(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	const value = index === -1 ? undefined : process.argv[index + 1];
	return value === undefined || value.startsWith("--") ? undefined : value;
}

function splitList(raw: string): string[] {
	return raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
}

const SYSTEM_PROMPT = [
	"你是 HTTP API 测试工程师。根据给出的 OpenAPI 规范，为指定接口编写一个测试计划，验证服务行为是否符合规范描述。",
	"只输出一个 JSON 对象，不要输出解释或 Markdown。JSON 结构为：",
	'{"name": "字符串", "steps": [{"id": "字符串", "method": "GET|POST|PUT|DELETE|PATCH", "path": "规范中的路径，可含查询参数", "headers": {可选}, "body": 可选, "save": {"变量名": "JSONPath"}, "assertions": [...]}]}',
	'断言只能是以下四种：{"kind":"status","expected":数字}、{"kind":"field_exists","path":"$.字段"}、{"kind":"field_equals","path":"$.字段","expected":值}、{"kind":"number_lte","path":"$.字段","expected":数字}。',
	"引用已保存的变量用 {{变量名}}，例如 path 写 /orders/{{orderId}}，headers 写 {\"authorization\": \"Bearer {{token}}\"}。",
	"需要登录的步骤必须先调用 /login，并用 save 保存 token。规范中的演示账号可以直接使用。",
	"断言要覆盖规范描述的关键行为（状态码和关键字段），不要只检查 200。",
].join("\n");

async function main(): Promise<void> {
	const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	// CLI flag first: `VAR=1 cmd` does not work in PowerShell.
	const mock = process.argv.includes("--mock") || process.env.MODEL_EVAL_MOCK === "1";
	const apiKey = process.env.DEEPSEEK_API_KEY ?? "";
	if (!mock && apiKey.length === 0) {
		console.error("缺少 DEEPSEEK_API_KEY。设置环境变量后再运行，或用 MODEL_EVAL_MOCK=1 做流程检查。");
		process.exitCode = 2;
		return;
	}

	const baseUrl = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
	const models = mock
		? ["mock-example-plans"]
		: splitList(flag("--models") ?? process.env.MODEL_EVAL_MODELS ?? "deepseek-flash,deepseek-v4-pro");
	const runsPerDefect = Number(flag("--runs") ?? process.env.MODEL_EVAL_RUNS ?? "3");
	const onlyDefects = splitList(flag("--defects") ?? process.env.MODEL_EVAL_DEFECTS ?? "");
	const fullCatalog = await loadDefectCatalog(projectRoot);
	const catalog = onlyDefects.length === 0
		? fullCatalog
		: { ...fullCatalog, defects: fullCatalog.defects.filter((entry) => onlyDefects.includes(entry.id)) };
	if (catalog.defects.length === 0) {
		console.error(`--defects 没有匹配到任何缺陷：${onlyDefects.join(",")}`);
		process.exitCode = 2;
		return;
	}
	const api = await loadOpenApi(path.join(projectRoot, "demo", "openapi.json"));
	const specText = await readFile(path.join(projectRoot, "demo", "openapi.json"), "utf8");
	const generate: Generator = mock ? mockGenerator(projectRoot) : deepseekGenerator(apiKey, baseUrl);

	const records: RunRecord[] = [];
	for (const model of models) {
		for (const entry of catalog.defects) {
			for (let run = 1; run <= runsPerDefect; run += 1) {
				const record = await evaluateOne({ entry, model, run, api, specText, generate });
				records.push(record);
				const verdict = !record.valid ? `无效：${record.note ?? ""}` : isStrictDetection(record) ? "检出" : record.falseAlarm ? "误报" : "漏报";
				console.log(`${model} | ${entry.id} | run ${run} | ${verdict}`);
			}
		}
	}

	// Mock runs are pipeline checks, not measurements: keep them out of the real result directories.
	const stamp = mock ? "mock" : new Date().toISOString().replace(/[:.]/g, "-");
	const outDir = path.join(projectRoot, "eval", "results", stamp);
	await mkdir(outDir, { recursive: true });
	await writeFile(path.join(outDir, "runs.json"), JSON.stringify(records, null, 2), "utf8");
	// A model whose calls all failed is a platform problem, not a model score. Say so instead of printing 0%.
	const deadModels = models.filter((model) => records.filter((record) => record.model === model).every((record) => !record.valid));
	if (!mock && deadModels.length > 0) {
		console.warn(`以下模型的全部调用都失败了，结果表中的 0% 不代表模型能力：${deadModels.join(", ")}`);
	}
	const summary = renderSummary(records, models);
	await writeFile(path.join(outDir, "summary.md"), summary, "utf8");
	console.log(summary);
	console.log(`已写入 ${outDir}`);
}

async function evaluateOne(input: {
	entry: DefectEntry;
	model: string;
	run: number;
	api: OpenApiSummary;
	specText: string;
	generate: Generator;
}): Promise<RunRecord> {
	const { entry, model, run, api, specText, generate } = input;
	const endpointLabel = `${entry.endpoint.method} ${entry.endpoint.path}`;
	const prompt = `以下是 OpenAPI 规范：\n\`\`\`json\n${specText}\n\`\`\`\n\n请为接口 ${endpointLabel} 编写一个测试计划，验证它的行为是否符合规范描述。`;
	const base = { model, defect: entry.id, run, detected: false, misattributed: false, falseAlarm: false };

	let call: ModelCall;
	try {
		call = await generate(model, prompt, entry);
	} catch (error) {
		return {
			...base,
			parsed: false,
			valid: false,
			inputTokens: 0,
			outputTokens: 0,
			latencyMs: 0,
			note: `模型调用失败：${errorMessage(error)}`,
		};
	}
	const usage = { inputTokens: call.inputTokens, outputTokens: call.outputTokens, latencyMs: call.latencyMs };

	let plan: TestPlan;
	try {
		plan = parseTestPlan(JSON.parse(stripFence(call.text)));
		validatePlanAgainstOpenApi(plan, api);
	} catch (error) {
		return { ...base, ...usage, parsed: false, valid: false, note: `计划无效：${errorMessage(error)}` };
	}

	const correct = await withDemoApi(new Set(), (baseUrl) => executePlan(plan, { baseUrl }));
	const correctPlanError = correct.steps.find((step) => step.outcome === "plan_error");
	if (correctPlanError) {
		return {
			...base,
			...usage,
			parsed: true,
			valid: false,
			note: `计划执行错误：${correctPlanError.stepId}`,
		};
	}
	const falseAlarm = !correct.passed;

	const defective = await withDemoApi(new Set([entry.id]), (baseUrl) => executePlan(plan, { baseUrl }));
	const failing = defective.steps.find((step) => !step.passed);
	let detected = false;
	let misattributed = false;
	if (failing !== undefined && !defective.passed) {
		if (failing.outcome === "assertion_failure" && endpointMatches(failing.request.method, failing.request.url, entry.endpoint)) {
			detected = true;
		} else if (failing.outcome === "assertion_failure") {
			misattributed = true;
		}
	}

	// Keep the plan and the failing assertion: without them a false alarm or a contradiction cannot be
	// explained later, and an unexplainable number is not evidence.
	const correctFailure = correct.steps.find((step) => !step.passed);
	return {
		...base,
		...usage,
		parsed: true,
		valid: true,
		falseAlarm,
		detected,
		misattributed,
		planJson: JSON.stringify(plan),
		...(correctFailure === undefined ? {} : { correctFailingStep: describeStep(correctFailure) }),
		...(failing === undefined ? {} : { defectFailingStep: describeStep(failing) }),
	};
}

function deepseekGenerator(apiKey: string, baseUrl: string): Generator {
	return async (model, prompt) => {
		// Network errors are retried: a single dropped connection must not be recorded as a model failure.
		let lastError: unknown;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			try {
				return await callDeepSeek(apiKey, baseUrl, model, prompt);
			} catch (error) {
				lastError = error;
				if (error instanceof FatalModelError) throw error;
				if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
			}
		}
		throw lastError;
	};
}

/** An error that retrying cannot fix (bad key, unknown model, bad request): reported without a retry. */
class FatalModelError extends Error {}

async function callDeepSeek(apiKey: string, baseUrl: string, model: string, prompt: string): Promise<ModelCall> {
	const started = performance.now();
	let response: Response;
	try {
		response = await fetch(`${baseUrl}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(Number(process.env.MODEL_EVAL_TIMEOUT_MS ?? "300000")),
			body: JSON.stringify({
				model,
				messages: [
					{ role: "system", content: SYSTEM_PROMPT },
					{ role: "user", content: prompt },
				],
				response_format: { type: "json_object" },
				temperature: 0,
				stream: false,
			}),
		});
	} catch (error) {
		throw new Error(describeNetworkError(error, baseUrl));
	}
	// fetch() resolves when the response headers arrive, so the body must be read before stopping the clock.
	const raw = await response.text();
	const latencyMs = performance.now() - started;
	if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404) {
		throw new FatalModelError(`HTTP ${response.status}：${raw.slice(0, 300)}`);
	}
	if (!response.ok) throw new Error(`HTTP ${response.status}：${raw.slice(0, 300)}`);
	const body = JSON.parse(raw) as ChatResponse;
	const choice = body.choices?.[0];
	const text = choice?.message?.content ?? "";
	const reasoning = choice?.message?.reasoning_content ?? "";
	if (text.length === 0) {
		// A reasoning model can spend the whole budget on reasoning_content and return no answer.
		if (reasoning.length > 0) {
			throw new Error(
				`只有 reasoning_content，没有 content（${choice?.finish_reason ?? "未知"}，输出 ${body.usage?.completion_tokens ?? 0} token）`,
			);
		}
		throw new Error(`响应没有内容：${raw.slice(0, 200)}`);
	}
	return {
		text,
		inputTokens: body.usage?.prompt_tokens ?? 0,
		outputTokens: body.usage?.completion_tokens ?? 0,
		latencyMs,
	};
}

/** Node's fetch reports "fetch failed" and hides the real cause; surface it. */
function describeNetworkError(error: unknown, baseUrl: string): string {
	const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
	const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : cause === undefined ? "" : String(cause);
	return `连接 ${baseUrl} 失败：${errorMessage(error)}${detail === "" ? "" : `（${detail}）`}`;
}

type ChatResponse = {
	choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[];
	usage?: { prompt_tokens?: number; completion_tokens?: number };
};

/** Mock generator: returns the hand-written example plan for the defect. Checks the pipeline, not a model. */
function mockGenerator(projectRoot: string): Generator {
	return async (_model, _prompt, entry) => {
		const plan = await loadTestPlan(path.join(projectRoot, entry.plan));
		return { text: JSON.stringify(plan), inputTokens: 0, outputTokens: 0, latencyMs: 0 };
	};
}

/** One failing step, compact enough to store for every run. */
function describeStep(step: PlanRun["steps"][number]): string {
	const failed = step.assertions.find((assertion) => !assertion.passed);
	const detail = failed === undefined ? step.outcome : `${failed.assertion.kind}：${failed.reason}`;
	return `${step.stepId} | ${step.request.method} ${new URL(step.request.url).pathname} | ${detail}`;
}

function endpointMatches(method: string, url: string, endpoint: { method: string; path: string }): boolean {
	if (method !== endpoint.method) return false;
	const pattern = endpoint.path.split(/\{[^}]+\}/).map(escapeRegex).join("[^/]+");
	return new RegExp(`^${pattern}$`).test(new URL(url).pathname);
}

function pct(part: number, whole: number): string {
	return whole === 0 ? "-" : `${((part / whole) * 100).toFixed(0)}% (${part}/${whole})`;
}

function median(values: number[]): number {
	return Math.round(percentile(values, 50));
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function stripFence(text: string): string {
	const trimmed = text.trim();
	const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
	return match ? match[1] : trimmed;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function withDemoApi<T>(defects: ReadonlySet<DemoDefect>, run: (baseUrl: string) => Promise<T>): Promise<T> {
	const server = createDemoApiServer({ defects });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("Demo API 没有 TCP 地址");
		return await run(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

await main();
