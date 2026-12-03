import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { countOperations, profileSpec } from "../../src/compat.ts";
import type { SpecProfile } from "../../src/compat.ts";
import { parseOpenApi } from "../../src/openapi-parser.ts";

type AcceptedExpectation = {
	parse: "accepted";
	operations: number;
	endpoints: number;
	skipped: number;
	planAccepted: number;
};

type RejectedExpectation = {
	parse: "rejected";
	operations: number;
	reasonIncludes: string;
};

type HoldoutSpec = {
	id: string;
	name: string;
	vendor: string;
	version: string;
	source: string;
	snapshot: string;
	sha256: string;
	expected: AcceptedExpectation | RejectedExpectation;
};

type Manifest = { dataset: string; frozenAt: string; specs: HoldoutSpec[] };

export type HoldoutResult = {
	spec: HoldoutSpec;
	sizeBytes: number;
	operations: number;
	actualSha256: string;
	profile?: SpecProfile;
	rejection?: string;
	mismatch?: string;
};

export type HoldoutEvaluation = {
	dataset: string;
	frozenAt: string;
	results: HoldoutResult[];
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function runHoldoutEvaluation(root = ROOT): Promise<HoldoutEvaluation> {
	const manifest = await readJson<Manifest>(path.join(root, "eval", "holdout", "manifest.json"));
	if (manifest.specs.length < 3) throw new Error("holdout 至少需要 3 个独立第三方规范");
	if (new Set(manifest.specs.map((spec) => spec.vendor)).size !== manifest.specs.length) {
		throw new Error("holdout 的每个规范必须来自不同 vendor");
	}

	const results: HoldoutResult[] = [];
	for (const spec of manifest.specs) results.push(await evaluateSpec(root, spec));
	return { dataset: manifest.dataset, frozenAt: manifest.frozenAt, results };
}

async function evaluateSpec(root: string, spec: HoldoutSpec): Promise<HoldoutResult> {
	const bytes = await readFile(path.join(root, spec.snapshot));
	const actualSha256 = createHash("sha256").update(bytes).digest("hex");
	const document = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
	const operations = countOperations(document).operations;
	const base = { spec, sizeBytes: bytes.length, operations, actualSha256 };
	if (actualSha256 !== spec.sha256) {
		return { ...base, mismatch: `SHA-256 应为 ${spec.sha256}，实际 ${actualSha256}` };
	}
	const actualVersion = readVersion(document);
	if (actualVersion !== spec.version) {
		return { ...base, mismatch: `版本应为 ${spec.version}，实际 ${actualVersion ?? "缺失"}` };
	}

	try {
		const summary = parseOpenApi(document);
		const profile = profileSpec({ document, summary });
		if (spec.expected.parse === "rejected") {
			return { ...base, profile, mismatch: "基线预期拒绝，但实际解析成功" };
		}
		const differences = [
			fieldMismatch("operations", profile.operations, spec.expected.operations),
			fieldMismatch("endpoints", profile.endpoints, spec.expected.endpoints),
			fieldMismatch("skipped", profile.skipped, spec.expected.skipped),
			fieldMismatch("planAccepted", profile.plan.accepted, spec.expected.planAccepted),
		].filter((value): value is string => value !== undefined);
		return { ...base, profile, ...(differences.length === 0 ? {} : { mismatch: differences.join("；") }) };
	} catch (error) {
		const rejection = message(error);
		if (spec.expected.parse === "accepted") {
			return { ...base, rejection, mismatch: `基线预期接受，但解析失败：${rejection}` };
		}
		const differences = [
			fieldMismatch("operations", operations, spec.expected.operations),
			rejection.includes(spec.expected.reasonIncludes)
				? undefined
				: `拒绝原因应包含「${spec.expected.reasonIncludes}」，实际「${rejection}」`,
		].filter((value): value is string => value !== undefined);
		return { ...base, rejection, ...(differences.length === 0 ? {} : { mismatch: differences.join("；") }) };
	}
}

export function renderHoldoutEvaluation(evaluation: HoldoutEvaluation): string {
	const accepted = evaluation.results.filter((result) => result.profile !== undefined).length;
	const totalOperations = evaluation.results.reduce((sum, result) => sum + result.operations, 0);
	const endpoints = evaluation.results.reduce((sum, result) => sum + (result.profile?.endpoints ?? 0), 0);
	const attempted = evaluation.results.reduce((sum, result) => sum + (result.profile?.plan.attempted ?? 0), 0);
	const planAccepted = evaluation.results.reduce((sum, result) => sum + (result.profile?.plan.accepted ?? 0), 0);
	const lines = [
		"# 第三方 OpenAPI Holdout 评测",
		"",
		`数据集：\`${evaluation.dataset}\`；冻结日期：${evaluation.frozenAt}。`,
		"",
		"这些规范来自互不相同的第三方 vendor，不参与特性夹具、提示词或解析规则开发。CI 只读取固定快照，不访问网络；SHA-256、版本和测量基线任一漂移都会失败。",
		"",
		`整份规范可解析 ${accepted}/${evaluation.results.length}；共声明 ${totalOperations} 个操作，当前读出 ${endpoints} 个可执行端点；最小计划可表达 ${planAccepted}/${attempted}。`,
		"",
		"| 规范 | 版本 | SHA-256 | 操作 | 可执行 | 跳过 | 计划可表达 | 结论 |",
		"|---|---|---|---:|---:|---:|---:|---|",
	];
	for (const result of evaluation.results) {
		const profile = result.profile;
		lines.push(
			`| [${result.spec.name}](${result.spec.source}) | ${result.spec.version} | \`${result.actualSha256.slice(0, 12)}…\` | ${result.operations} | ${profile?.endpoints ?? "—"} | ${profile?.skipped ?? "—"} | ${profile === undefined ? "—" : `${profile.plan.accepted}/${profile.plan.attempted}`} | ${result.mismatch === undefined ? (result.rejection === undefined ? "通过基线" : `按预期拒绝：${result.rejection}`) : `**基线漂移**：${result.mismatch}`} |`,
		);
	}
	lines.push("");
	lines.push("## 口径与限制");
	lines.push("");
	lines.push("- 这里只做离线解析、静态计划合成和校验，不向第三方 API 发送请求。");
	lines.push("- 按预期拒绝的规范仍保留在数据集中，用来公开当前产品边界，而不是从分母中删除。");
	lines.push("- 该结果衡量规范泛化能力，不衡量模型生成计划的质量，也不代表第三方服务的缺陷检出率。");
	lines.push("- 缺陷检出率需要带可信 ground truth 的独立实现或缺陷注入；公开服务 smoke test 不能替代它。");
	lines.push("");
	return `${lines.join("\n")}\n`;
}

function fieldMismatch(name: string, actual: number, expected: number): string | undefined {
	return actual === expected ? undefined : `${name} 应为 ${expected}，实际 ${actual}`;
}

function readVersion(document: Record<string, unknown>): string | undefined {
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
	const evaluation = await runHoldoutEvaluation();
	const markdown = renderHoldoutEvaluation(evaluation);
	const output = path.join(ROOT, "HOLDOUT-EVALUATION.md");
	await writeFile(output, markdown, "utf8");
	process.stdout.write(markdown);
	process.stdout.write(`已写入 ${output}\n`);
	if (evaluation.results.some((result) => result.mismatch !== undefined)) process.exitCode = 1;
}
