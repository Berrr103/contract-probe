import type { ProbeReport } from "./report-html.ts";

/**
 * The terminal rendering of a {@link ProbeReport}.
 *
 * Plain text with no escape codes: it is also what CI logs and pasted bug reports show, and the HTML
 * report is the surface that can afford colour.
 */
export function renderTextReport(report: ProbeReport): string {
	const lines: string[] = [];
	lines.push(`目标：${report.goal}`);
	lines.push(`API：${report.api.title} ${report.api.version}（${report.api.baseUrl}）`);
	lines.push(`规范：${report.api.specPath}`);
	if (report.model !== undefined) lines.push(`模型：${report.model}`);
	lines.push("");

	for (const [runIndex, run] of report.runs.entries()) {
		lines.push(`运行 ${runIndex + 1}/${report.runs.length} · ${run.passed ? "通过" : "失败"} · ${run.steps.length} 步`);
		for (const step of run.steps) {
			const status = step.response === undefined ? "无响应" : String(step.response.status);
			lines.push(`  ${step.passed ? "PASS" : "FAIL"} ${step.request.method.padEnd(6)} ${step.stepId} -> ${status}`);
			for (const result of step.assertions) {
				if (result.passed) continue;
				lines.push(`       ✗ ${result.reason}`);
			}
			if (step.outcome === "plan_error" || step.outcome === "transport_error") {
				lines.push(`       错误：${step.errorMessage}`);
			}
			if (!step.passed && step.response !== undefined) {
				lines.push(`       响应体：${clip(JSON.stringify(step.response.body), 300)}`);
			}
		}
		lines.push("");
	}

	lines.push(`结论：${outcomeTitle(report.outcome.kind)}`);
	lines.push(report.outcome.analysis);
	if (report.warnings && report.warnings.length > 0) {
		lines.push("");
		lines.push("运行提示：");
		for (const warning of report.warnings) lines.push(`  ⚠ ${warning}`);
	}
	if (report.api.skipped.length > 0) {
		lines.push("");
		lines.push(`无法执行的接口（${report.api.skipped.length}）：`);
		for (const entry of report.api.skipped) lines.push(`  ${entry.target} — ${entry.reason}`);
	}
	return lines.join("\n");
}

export function outcomeTitle(kind: ProbeReport["outcome"]["kind"]): string {
	switch (kind) {
		case "passed":
			return "测试通过";
		case "confirmed_api_defect":
			return "确认接口缺陷";
		case "plan_failed_after_revision":
			return "修订后仍无法判定";
		case "plan_error":
			return "计划错误";
		case "transport_error":
			return "无法连接被测服务";
		case "inconclusive":
			return "证据不足";
	}
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}
