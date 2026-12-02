import type { DemoDefect } from "../src/demo-api.ts";

/** One model run recorded by eval/model-eval.ts. */
export type StoredRun = {
	model: string;
	defect: DemoDefect;
	run: number;
	parsed: boolean;
	valid: boolean;
	falseAlarm: boolean;
	detected: boolean;
	misattributed: boolean;
	inputTokens: number;
	outputTokens: number;
	latencyMs: number;
	note?: string;
	/** The submitted plan, so any run can be reproduced from runs.json. */
	planJson?: string;
	/** The first failing step when the plan ran against the correct service (a false alarm). */
	correctFailingStep?: string;
	/** The first failing step when the plan ran against the defective service. */
	defectFailingStep?: string;
};

/**
 * A run counts as a detection only when the plan passes on the correct service and fails at the target
 * endpoint on the defective service. If it also fails on the correct service it proves nothing about the
 * defect, so it is reported as a false alarm instead of inflating recall.
 */
export function isStrictDetection(run: StoredRun): boolean {
	return run.detected && !run.falseAlarm;
}

export function renderSummary(records: readonly StoredRun[], models: readonly string[]): string {
	const runsPerDefect = Math.max(0, ...records.map((record) => record.run));
	const lines: string[] = ["# ContractProbe 模型评测结果", ""];
	lines.push(`每个模型对 ${new Set(records.map((record) => record.defect)).size} 个缺陷各运行 ${runsPerDefect} 次。`, "");
	lines.push("| 模型 | 运行数 | 计划一次通过率 | 误报率 | 检出率 | 精确率 | 中位输入 token | 中位输出 token | P50 延迟（秒） |");
	lines.push("|---|---|---|---|---|---|---|---|---|");
	for (const model of models) {
		const rows = records.filter((record) => record.model === model);
		const valid = rows.filter((record) => record.valid);
		const detected = rows.filter(isStrictDetection).length;
		const falseAlarms = valid.filter((record) => record.falseAlarm).length;
		const misattributed = rows.filter((record) => record.misattributed).length;
		const precisionDenominator = detected + falseAlarms + misattributed;
		lines.push(
			`| ${model} | ${rows.length} | ${pct(valid.length, rows.length)} | ${pct(falseAlarms, valid.length)} | ${pct(
				detected,
				rows.length,
			)} | ${pct(detected, precisionDenominator)} | ${median(rows.map((record) => record.inputTokens))} | ${median(
				rows.map((record) => record.outputTokens),
			)} | ${(percentile(rows.map((record) => record.latencyMs), 50) / 1000).toFixed(1)} |`,
		);
	}
	lines.push("", "## 每个缺陷的检出次数", "");
	const defects = [...new Set(records.map((record) => record.defect))];
	lines.push(`| 缺陷 | ${models.join(" | ")} |`, `|---|${models.map(() => "---").join("|")}|`);
	for (const defect of defects) {
		const cells = models.map((model) => {
			const rows = records.filter((record) => record.model === model && record.defect === defect);
			return `${rows.filter(isStrictDetection).length}/${rows.length}`;
		});
		lines.push(`| \`${defect}\` | ${cells.join(" | ")} |`);
	}
	const failures = records.filter((record) => !record.valid);
	if (failures.length > 0) {
		lines.push("", "## 无效运行的原因", "");
		const counted = new Map<string, number>();
		for (const failure of failures) {
			const key = `${failure.model} | ${failure.note ?? "未注明"}`;
			counted.set(key, (counted.get(key) ?? 0) + 1);
		}
		lines.push("| 模型 | 原因 | 次数 |", "|---|---|---|");
		for (const [key, count] of counted) {
			const separator = key.indexOf(" | ");
			lines.push(`| ${key.slice(0, separator)} | ${key.slice(separator + 3)} | ${count} |`);
		}
		lines.push("");
	}
	lines.push(
		"计划一次通过率：模型输出可解析、通过 OpenAPI 校验且在正常服务上执行无计划错误的比例。误报率：有效计划在正常服务上失败的比例。检出率：所有运行中，计划在正常服务上通过、且在缺陷服务的目标接口上以断言失败被发现的比例。精确率：检出 / (检出 + 误报 + 归因到非目标接口的失败)。",
		"",
	);
	return lines.join("\n");
}

function pct(part: number, whole: number): string {
	return whole === 0 ? "-" : `${((part / whole) * 100).toFixed(0)}% (${part}/${whole})`;
}

function median(values: readonly number[]): number {
	return Math.round(percentile(values, 50));
}

function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
