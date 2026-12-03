import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { executePlan } from "../../src/executor.ts";
import { parseOpenApi } from "../../src/openapi-parser.ts";
import { loadTestPlan } from "../../src/plan-loader.ts";
import { validatePlanAgainstOpenApi } from "../../src/plan-validator.ts";

type Manifest = {
	name: string;
	repository: string;
	specSource: string;
	specVersion: string;
	spec: string;
	baseUrl: string;
	expectedOperations: number;
	plans: string[];
};

export type ExternalScenarioResult = {
	name: string;
	steps: number;
	passed: boolean;
	failure: string;
};

export type ExternalEvaluation = {
	service: string;
	repository: string;
	specSource: string;
	specVersion: string;
	specSha256: string;
	baseUrl: string;
	runAt: string;
	operations: number;
	results: ExternalScenarioResult[];
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function runExternalEvaluation(): Promise<ExternalEvaluation> {
	const manifest = await readJson<Manifest>(path.join(ROOT, "eval", "external", "manifest.json"));
	const specPath = path.join(ROOT, manifest.spec);
	const specBytes = await readFile(specPath);
	const document = JSON.parse(specBytes.toString("utf8")) as Record<string, unknown>;
	const actualSpecVersion = readSpecVersion(document);
	if (actualSpecVersion !== manifest.specVersion) {
		throw new Error(`固定规范版本应为 ${manifest.specVersion}，实际 ${actualSpecVersion ?? "缺失"}`);
	}
	const normalized = { ...document, servers: [{ url: manifest.baseUrl }] };
	const pinned = parseOpenApi(normalized);
	if (pinned.endpoints.length !== manifest.expectedOperations) {
		throw new Error(`固定规范操作数应为 ${manifest.expectedOperations}，实际 ${pinned.endpoints.length}`);
	}
	await verifyLiveOperations(manifest.baseUrl, pinned.endpoints.map((entry) => `${entry.method} ${entry.path}`));

	const results: ExternalScenarioResult[] = [];
	for (const relativePlan of manifest.plans) {
		const plan = await loadTestPlan(path.join(ROOT, relativePlan));
		const bodies = validatePlanAgainstOpenApi(plan, pinned);
		const run = await executePlan(plan, {
			baseUrl: manifest.baseUrl,
			bodies,
			sensitiveHeaderNames: ["api_key"],
			sensitiveQueryNames: ["password"],
			timeoutMs: 15_000,
		});
		const failed = run.steps.find((step) => !step.passed);
		results.push({
			name: plan.name,
			steps: plan.steps.length,
			passed: run.passed,
			failure: failed === undefined
				? "-"
				: `${failed.stepId}（${failed.outcome}${"errorMessage" in failed ? `：${failed.errorMessage}` : ""}）`,
		});
	}

	return {
		service: manifest.name,
		repository: manifest.repository,
		specSource: manifest.specSource,
		specVersion: manifest.specVersion,
		specSha256: createHash("sha256").update(specBytes).digest("hex"),
		baseUrl: manifest.baseUrl,
		runAt: new Date().toISOString(),
		operations: pinned.endpoints.length,
		results,
	};
}

export function renderExternalEvaluation(evaluation: ExternalEvaluation): string {
	const passed = evaluation.results.filter((result) => result.passed).length;
	const failures = evaluation.results.length - passed;
	return [
		"# 第三方服务执行评测",
		"",
		`服务：[${evaluation.service}](${evaluation.baseUrl})；上游：[${evaluation.repository}](${evaluation.repository})。`,
		`规范来源：[线上 OpenAPI](${evaluation.specSource})；快照版本：\`${evaluation.specVersion}\`；SHA-256：\`${evaluation.specSha256}\`。`,
		`运行时间：${evaluation.runAt}。`,
		"",
		`固定规范与线上服务操作集合一致（${evaluation.operations} 个操作）；只读场景通过 ${passed}/${evaluation.results.length}，失败 ${failures}/${evaluation.results.length}。`,
		"",
		"| 场景 | 请求步骤 | 结果 | 失败位置 |",
		"|---|---:|---|---|",
		...evaluation.results.map((result) =>
			`| ${result.name} | ${result.steps} | ${result.passed ? "通过" : "失败"} | ${result.failure} |`),
		"",
		"## 口径与限制",
		"",
		"- 场景只发送 GET 请求，不创建、更新或删除上游数据；登录参数来自 Petstore 规范中的文档示例。",
		"- 评测验证规范兼容与真实线上请求的 smoke test，不注入缺陷，也不能据此估算普遍误报率或声称发现上游 Bug。",
		"- 固定规范使用相对 servers.url；评测清单显式提供受信任的绝对目标地址，因此不放宽解析器的默认 URL 安全策略。",
		"- 目标是上游公开演示服务，可能维护、限流或改变数据；结果只代表上面记录的运行时间。",
		"",
	].join("\n");
}

async function verifyLiveOperations(baseUrl: string, expected: string[]): Promise<void> {
	let response: Response;
	try {
		response = await fetch(new URL("openapi.json", withTrailingSlash(baseUrl)), {
			signal: AbortSignal.timeout(10_000),
		});
	} catch (error) {
		throw new Error(`无法连接第三方服务 ${baseUrl}：${message(error)}`);
	}
	if (!response.ok) throw new Error(`读取线上 OpenAPI 失败：HTTP ${response.status}`);
	const document = await response.json() as Record<string, unknown>;
	const live = parseOpenApi({ ...document, servers: [{ url: baseUrl }] });
	const actual = live.endpoints.map((entry) => `${entry.method} ${entry.path}`);
	const missing = expected.filter((target) => !actual.includes(target));
	const extra = actual.filter((target) => !expected.includes(target));
	if (missing.length > 0 || extra.length > 0) {
		throw new Error(`线上服务与固定规范操作集合不一致；缺少 [${missing.join("、")}], 新增 [${extra.join("、")}]`);
	}
}

function withTrailingSlash(value: string): string {
	return value.endsWith("/") ? value : `${value}/`;
}

function readSpecVersion(document: Record<string, unknown>): string | undefined {
	const info = document.info;
	if (typeof info !== "object" || info === null || Array.isArray(info)) return undefined;
	const version = (info as Record<string, unknown>).version;
	return typeof version === "string" ? version : undefined;
}

async function readJson<T>(file: string): Promise<T> {
	return JSON.parse(await readFile(file, "utf8")) as T;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
	const evaluation = await runExternalEvaluation();
	const markdown = renderExternalEvaluation(evaluation);
	const output = path.join(ROOT, "EXTERNAL-EVALUATION.md");
	await writeFile(output, markdown, "utf8");
	process.stdout.write(markdown);
	process.stdout.write(`已写入 ${output}\n`);
	process.exitCode = evaluation.results.every((result) => result.passed) ? 0 : 1;
}
