import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefectCatalog } from "./defect-catalog.ts";
import type { DefectEntry } from "./defect-catalog.ts";
import { createDemoApiServer } from "./demo-api.ts";
import type { DemoDefect } from "./demo-api.ts";
import { executePlan } from "./executor.ts";
import { loadTestPlan } from "./plan-loader.ts";

/**
 * Deterministic detection benchmark for the executor and assertion kernel.
 *
 * Every defect in eval/defects.json is run twice: once against a correct Demo API (must pass: false
 * positive check) and once with its matching defect switched on (must fail: detection check). Plans are
 * hand-written examples, so this measures the kernel only. Model-written plans are measured separately
 * by eval/model-eval.ts.
 */

export type ScenarioResult = {
	name: string;
	category: DefectEntry["category"];
	defect: DemoDefect;
	/** The correct service passed the plan (true means no false positive). */
	correctServicePassed: boolean;
	/** The defective service failed the plan (true means the defect was detected). */
	defectDetected: boolean;
	failingStep?: string;
};

export async function runBenchmark(projectRoot: string): Promise<ScenarioResult[]> {
	const catalog = await loadDefectCatalog(projectRoot);
	const results: ScenarioResult[] = [];
	for (const entry of catalog.defects) {
		const plan = await loadTestPlan(path.join(projectRoot, entry.plan));
		const correct = await withDemoApi(new Set(), (baseUrl) => executePlan(plan, { baseUrl }));
		const defective = await withDemoApi(new Set([entry.id]), (baseUrl) => executePlan(plan, { baseUrl }));
		const failing = defective.steps.find((step) => !step.passed);
		results.push({
			name: entry.name,
			category: entry.category,
			defect: entry.id,
			correctServicePassed: correct.passed,
			defectDetected: !defective.passed,
			...(failing === undefined ? {} : { failingStep: `${failing.stepId} (${failing.outcome})` }),
		});
	}
	return results;
}

export function renderMarkdown(results: readonly ScenarioResult[]): string {
	const detected = results.filter((result) => result.defectDetected).length;
	const falsePositives = results.filter((result) => !result.correctServicePassed).length;
	const rows = results.map((result) =>
		`| ${result.name} | ${result.category === "cross-step" ? "跨步骤" : "单步骤"} | \`${result.defect}\` | ${
			result.correctServicePassed ? "通过" : "误报"
		} | ${result.defectDetected ? "检出" : "漏报"} | ${result.failingStep ?? "-"} |`,
	);
	return [
		"# ContractProbe 确定性内核检测基准",
		"",
		`检出 ${detected}/${results.length}，正常服务误报 ${falsePositives}/${results.length}。`,
		"",
		"| 场景 | 类别 | 预埋缺陷 | 正常服务 | 缺陷服务 | 失败步骤 |",
		"|---|---|---|---|---|---|",
		...rows,
		"",
		"本基准只验证执行器与断言引擎，计划由手写示例提供，不代表模型生成计划的成功率。模型评测见 EVALUATION.md。",
		"",
	].join("\n");
}

async function withDemoApi<T>(
	defects: ReadonlySet<DemoDefect>,
	run: (baseUrl: string) => Promise<T>,
): Promise<T> {
	const server = createDemoApiServer({ defects });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("Demo API 没有 TCP 地址");
		return await run(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
}

const here = path.dirname(fileURLToPath(import.meta.url));
const isEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
	const projectRoot = path.resolve(here, "..");
	const results = await runBenchmark(projectRoot);
	const markdown = renderMarkdown(results);
	const outputPath = path.join(projectRoot, "BENCHMARK.md");
	await writeFile(outputPath, markdown, "utf8");
	console.log(markdown);
	console.log(`已写入 ${outputPath}`);
	const ok = results.every((result) => result.correctServicePassed && result.defectDetected);
	process.exitCode = ok ? 0 : 1;
}
