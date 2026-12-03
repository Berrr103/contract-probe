import type { Dirent } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SKIP_CATEGORIES, checkExpectation, profileSpec, readExpectation } from "../src/compat.ts";
import type { SpecExpectation, SpecProfile } from "../src/compat.ts";
import { parseOpenApi } from "../src/openapi-parser.ts";
import type { OpenApiSummary } from "../src/openapi-parser.ts";

/**
 * Measure parser and validator coverage over a folder of OpenAPI documents.
 *
 * Two inputs, kept apart on purpose:
 *
 * - `compat/specs/` — third-party specs someone downloaded. The checked-in Petstore snapshot lives
 *   here; adding another spec makes the coverage table grow. It is the only place the coverage table
 *   gets its numbers from.
 * - `compat/features/` — small fixtures written for this repository, one documented OpenAPI feature
 *   each, with the expected outcome written into the fixture as `x-contract-probe`. They answer
 *   "which features are supported", and a mismatch fails the run.
 *
 * The output is committed as COMPATIBILITY.md and CI fails when it changes, so nothing
 * time-dependent is allowed into the file.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPECS = path.join(ROOT, "compat", "specs");
const FEATURES = path.join(ROOT, "compat", "features");

type Row = {
	kind: "ok" | "unparsed";
	label: string;
	sizeBytes: number;
	description: string;
	profile?: SpecProfile;
	reason?: string;
	expectation?: SpecExpectation;
	/** Filled for feature rows: why the measured behaviour differs from the claim. */
	mismatch?: string;
};

const BUILT_IN: { label: string; file: string }[] = [
	{ label: "`demo/openapi.json`（本仓库 Demo）", file: "demo/openapi.json" },
	{ label: "`test/fixtures/fastapi-openapi.json`（FastAPI 0.136.3 生成，非本仓库手写）", file: "test/fixtures/fastapi-openapi.json" },
];

async function main(): Promise<void> {
	const specs: Row[] = [];
	for (const entry of BUILT_IN) {
		const loaded = await loadSpec(path.join(ROOT, entry.file), entry.label, false);
		if (loaded !== undefined) specs.push(loaded);
	}
	const thirdParty = await listSpecs(SPECS);
	for (const file of thirdParty) {
		const label = `\`${path.relative(ROOT, file).replaceAll("\\", "/")}\``;
		const loaded = await loadSpec(file, label, false);
		if (loaded !== undefined) specs.push(loaded);
	}

	const features: Row[] = [];
	for (const file of await listSpecs(FEATURES)) {
		const label = `\`${path.basename(file)}\``;
		const loaded = await loadSpec(file, label, true);
		if (loaded !== undefined) features.push(loaded);
	}

	specs.sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
	features.sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));

	const markdown = render(specs, features, thirdParty.length);
	await writeFile(path.join(ROOT, "COMPATIBILITY.md"), markdown, "utf8");
	process.stdout.write(markdown);

	const broken = features.filter((row) => row.mismatch !== undefined);
	if (broken.length > 0) {
		process.stderr.write("\n特性夹具与声明不符：\n");
		for (const row of broken) process.stderr.write(`- ${row.label}：${row.mismatch}\n`);
		process.exitCode = 1;
	}
}

async function loadSpec(file: string, label: string, isFeature: boolean): Promise<Row | undefined> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return undefined;
	}
	const sizeBytes = Buffer.byteLength(text, "utf8");

	let document: unknown;
	try {
		document = JSON.parse(text);
	} catch (error) {
		return { kind: "unparsed", label, sizeBytes, description: "", reason: `不是合法 JSON：${message(error)}` };
	}

	const description = isFeature ? readDescription(document) : "";
	const expectation = isFeature ? readExpectation(document) : undefined;

	if (expectation?.parse === "rejected") {
		// The fixture claims it cannot be parsed; only a parse failure matches that claim.
		try {
			parseOpenApi(document);
		} catch (error) {
			return { kind: "unparsed", label, sizeBytes, description, reason: message(error), expectation };
		}
		return {
			kind: "unparsed",
			label,
			sizeBytes,
			description,
			reason: "声明为不可解析，但实际解析成功",
			expectation,
			mismatch: "声明为拒绝，实际被接受",
		};
	}

	let summary: OpenApiSummary;
	try {
		summary = parseOpenApi(document);
	} catch (error) {
		const reason = message(error);
		return {
			kind: "unparsed",
			label,
			sizeBytes,
			description,
			reason,
			expectation,
			...(expectation === undefined ? {} : { mismatch: `解析失败：${reason}` }),
		};
	}

	const profile = profileSpec({ document, summary });
	const mismatch = expectation === undefined ? undefined : checkExpectation(profile, expectation);
	return { kind: "ok", label, sizeBytes, description, profile, expectation, mismatch };
}

async function listSpecs(directory: string, depth = 0): Promise<string[]> {
	if (depth > 3) return [];
	let entries: Dirent[];
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch {
		return [];
	}
	const files: string[] = [];
	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		const full = path.join(directory, entry.name);
		if (entry.isDirectory()) files.push(...await listSpecs(full, depth + 1));
		else if (entry.name.toLowerCase().endsWith(".json")) files.push(full);
	}
	return files;
}

function render(specs: readonly Row[], features: readonly Row[], thirdPartyCount: number): string {
	const lines: string[] = [];
	lines.push("# OpenAPI 兼容性");
	lines.push("");
	lines.push("这份表由 `npm run compat` 生成，CI 在本文件被改写时失败，所以表中的数字必须是跑出来的，不能手改。");
	lines.push("");
	lines.push("两个指标回答不同的问题：**覆盖率**是解析器读懂了规范里的多少操作（读不懂的进入跳过清单并给出原因）；**计划可表达**是对于读懂的接口，能不能合成一份能通过 `validatePlanAgainstOpenApi` 的最小计划。后者不发任何请求，因此可以对任何规范反复跑。");
	lines.push("");
	lines.push("它不衡量接口对不对，只衡量这个工具能对规范说多少话。");
	lines.push("");

	lines.push("## 一、真实规范");
	lines.push("");
	if (thirdPartyCount === 0) {
		lines.push("`compat/specs/` 目前是空的，所以这一节只有仓库自带的规范。接入第三方规范的方法见文末。");
		lines.push("");
	}
	lines.push("| 规范 | 版本 | 路径 | 操作 | 可执行 | 跳过 | 覆盖率 | 计划可表达 | 大小 |");
	lines.push("|---|---|---|---|---|---|---|---|---|");
	for (const row of specs) {
		if (row.kind === "unparsed") {
			lines.push(`| ${row.label} | — | — | — | — | — | **解析失败** | — | ${kb(row.sizeBytes)} |`);
			continue;
		}
		const profile = row.profile as SpecProfile;
		lines.push(
			`| ${row.label} | ${profile.openapiVersion} | ${profile.paths} | ${profile.operations} | ${profile.endpoints} | ${profile.skipped} | ${percent(profile.coverage)} | ${profile.plan.accepted}/${profile.plan.attempted} | ${kb(row.sizeBytes)} |`,
		);
	}
	lines.push("");

	const failures = specs.filter((row) => row.kind === "unparsed");
	if (failures.length > 0) {
		lines.push("### 无法解析的文档");
		lines.push("");
		for (const row of failures) lines.push(`- ${row.label}：${row.reason ?? "未知原因"}`);
		lines.push("");
	}

	lines.push("### 跳过的原因");
	lines.push("");
	const withSkips = specs.filter((row) => (row.profile?.skipped ?? 0) > 0);
	if (withSkips.length === 0) {
		lines.push("本次运行的规范里没有被跳过的操作。");
	} else {
		lines.push(`| 规范 | ${SKIP_CATEGORIES.join(" | ")} |`);
		lines.push(`|---|${SKIP_CATEGORIES.map(() => "---").join("|")}|`);
		for (const row of withSkips) {
			const profile = row.profile as SpecProfile;
			lines.push(`| ${row.label} | ${SKIP_CATEGORIES.map((category) => String(profile.skipByCategory[category])).join(" | ")} |`);
		}
	}
	lines.push("");

	lines.push("### 计划无法表达的接口");
	lines.push("");
	const rejected = specs.filter((row) => (row.profile?.plan.rejected.length ?? 0) > 0);
	if (rejected.length === 0) {
		lines.push("所有可执行接口都能合成出通过校验的最小计划。");
		lines.push("");
	} else {
		for (const row of rejected) {
			lines.push(`**${row.label}**`);
			lines.push("");
			for (const probe of (row.profile as SpecProfile).plan.rejected) {
				lines.push(`- \`${probe.target}\` — ${probe.error ?? "未知原因"}`);
			}
			lines.push("");
		}
	}

	lines.push("### 其他事实");
	lines.push("");
	lines.push("| 规范 | servers[0].url | 安全方案（支持/总数） | 请求体编码 |");
	lines.push("|---|---|---|---|");
	for (const row of specs) {
		const profile = row.profile;
		if (profile === undefined) continue;
		const encodings = Object.entries(profile.bodyEncodings)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([encoding, count]) => `${encoding}:${count}`)
			.join("、") || "无";
		lines.push(
			`| ${row.label} | ${profile.baseUrl ? "有" : "无"} | ${profile.securitySchemes.supported}/${profile.securitySchemes.total} | ${encodings} |`,
		);
	}
	lines.push("");

	lines.push("## 二、特性夹具");
	lines.push("");
	lines.push("这一节不是第三方规范，是 `compat/features/` 下每个文件针对一个 OpenAPI 特性写的夹具。每个夹具用 `x-contract-probe` 声明期望的可执行接口数、跳过分类和计划可表达性；**实测与声明不符时 `npm run compat` 以非零退出**，所以这张表是断言，不是描述。");
	lines.push("");
	lines.push("| 夹具 | 覆盖的特性 | 可执行 | 跳过 | 跳过原因 | 计划可表达 | 结论 |");
	lines.push("|---|---|---|---|---|---|---|");
	for (const row of features) {
		if (row.kind === "unparsed") {
			lines.push(`| ${row.label} | ${row.description} | 0 | — | — | — | ${row.mismatch === undefined ? "拒绝（符合声明）" : `不符合声明：${row.mismatch}`} |`);
			continue;
		}
		const profile = row.profile as SpecProfile;
		lines.push(
			`| ${row.label} | ${row.description} | ${profile.endpoints} | ${profile.skipped} | ${describeSkips(profile)} | ${profile.plan.accepted}/${profile.plan.attempted} | ${row.mismatch === undefined ? "符合声明" : `不符合声明：${row.mismatch}`} |`,
		);
	}
	lines.push("");

	lines.push("## 三、接入第三方规范");
	lines.push("");
	lines.push("把规范的 JSON 放进 `compat/specs/`，再跑一次 `npm run compat`，第一节就会多出一行。建议的来源和已知坑见 [compat/specs/README.md](./compat/specs/README.md)。YAML 暂不支持，需要先转成 JSON。");
	lines.push("");
	return `${lines.join("\n")}\n`;
}

function describeSkips(profile: SpecProfile): string {
	const parts = SKIP_CATEGORIES
		.filter((category) => profile.skipByCategory[category] > 0)
		.map((category) => `${category}:${profile.skipByCategory[category]}`);
	return parts.length === 0 ? "—" : parts.join("、");
}

function readDescription(document: unknown): string {
	if (typeof document !== "object" || document === null || Array.isArray(document)) return "";
	const info = (document as Record<string, unknown>).info;
	if (typeof info !== "object" || info === null || Array.isArray(info)) return "";
	const description = (info as Record<string, unknown>).description;
	return typeof description === "string" ? description : "";
}

function percent(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function kb(bytes: number): string {
	return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

await main();
