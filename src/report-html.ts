import type { OpenApiSummary } from "./openapi-parser.ts";
import type { PlanRun } from "./types.ts";

/**
 * A single-file HTML report.
 *
 * Everything here is untrusted: goals and spec text come from the user, response bodies come from the
 * service under test. Every interpolated value goes through {@link escapeHtml}, and the report loads
 * no external fonts, styles or scripts so it can be opened offline and attached to a ticket.
 */

export type ProbeOutcomeKind =
	| "passed"
	| "confirmed_api_defect"
	| "plan_failed_after_revision"
	| "plan_error"
	| "transport_error"
	| "inconclusive";

export type ProbeReport = {
	goal: string;
	outcome: { kind: ProbeOutcomeKind; analysis: string };
	api: {
		title: string;
		version: string;
		baseUrl: string;
		specPath: string;
		endpointCount: number;
		skipped: OpenApiSummary["skipped"];
	};
	runs: PlanRun[];
	warnings?: string[];
	generatedAt: string;
	model?: string;
};

export function renderHtmlReport(report: ProbeReport): string {
	const totals = summarize(report.runs);
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ContractProbe · ${escapeHtml(report.goal)}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main>
	<header class="masthead">
		<div class="eyebrow">ContractProbe</div>
		<h1>${escapeHtml(report.goal)}</h1>
		<div class="meta">
			<span><b>${escapeHtml(report.api.title)}</b> ${escapeHtml(report.api.version)}</span>
			<span class="mono">${escapeHtml(report.api.baseUrl)}</span>
			${report.model === undefined ? "" : `<span>模型 <span class="mono">${escapeHtml(report.model)}</span></span>`}
			<span>${escapeHtml(formatTime(report.generatedAt))}</span>
		</div>
	</header>

	<section class="verdict ${verdictClass(report.outcome.kind)}">
		<div class="verdict-label">${escapeHtml(verdictTitle(report.outcome.kind))}</div>
		<p>${escapeHtml(report.outcome.analysis)}</p>
	</section>
	${renderWarnings(report.warnings)}

	<section class="stats">
		${stat("执行次数", String(report.runs.length))}
		${stat("步骤", String(totals.steps))}
		${stat("失败断言", String(totals.failedAssertions), totals.failedAssertions > 0 ? "bad" : "")}
		${stat("接口", String(report.api.endpointCount))}
		${stat("耗时", formatDuration(totals.durationMs))}
	</section>

	${report.runs.map((run, index) => renderRun(run, index, report.runs.length)).join("\n")}

	${
		report.api.skipped.length === 0
			? ""
			: `<section class="card">
		<h2>规范中无法执行的接口</h2>
		<ul class="skipped">
			${report.api.skipped.map((entry) => `<li><span class="mono">${escapeHtml(entry.target)}</span> — ${escapeHtml(entry.reason)}</li>`).join("\n\t\t\t")}
		</ul>
	</section>`
	}

	<footer>
		<span>规范：<span class="mono">${escapeHtml(report.api.specPath)}</span></span>
		<span>断言由确定性内核判定，模型不参与结论。</span>
	</footer>
</main>
</body>
</html>
`;
}

function renderWarnings(warnings: readonly string[] | undefined): string {
	if (!warnings || warnings.length === 0) return "";
	return `<section class="warning"><strong>运行提示</strong><ul>${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul></section>`;
}

function renderRun(run: PlanRun, index: number, total: number): string {
	const duration = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
	const failed = run.steps.filter((step) => !step.passed).length;
	return `<section class="card run">
		<div class="run-head">
			<h2>运行 ${index + 1} <span class="muted">/ ${total}</span></h2>
			<div class="run-meta">
				<span class="badge ${run.passed ? "badge-pass" : "badge-fail"}">${run.passed ? "通过" : "失败"}</span>
				<span class="mono">${run.steps.length} 步</span>
				<span class="mono">${escapeHtml(formatDuration(Math.max(0, duration)))}</span>
				${failed === 0 ? "" : `<span class="muted">${failed} 步未通过</span>`}
			</div>
		</div>
		<ol class="steps">
			${run.steps.map((step) => renderStep(step)).join("\n\t\t\t")}
		</ol>
	</section>`;
}

function renderStep(step: PlanRun["steps"][number]): string {
	const planStep = stepPlan(step);
	const failedAssertions = step.assertions.filter((result) => !result.passed);
	return `<li class="step ${step.passed ? "is-pass" : "is-fail"}">
		<div class="step-head">
			<span class="method">${escapeHtml(step.request.method)}</span>
			<span class="step-id">${escapeHtml(step.stepId)}</span>
			<span class="mono path">${escapeHtml(planStep)}</span>
			<span class="status ${statusClass(step.response?.status)}">${step.response === undefined ? "无响应" : escapeHtml(String(step.response.status))}</span>
			<span class="outcome">${escapeHtml(outcomeLabel(step.outcome))}</span>
		</div>
		${
			step.outcome === "plan_error" || step.outcome === "transport_error"
				? `<p class="error">${escapeHtml(step.errorMessage)}</p>`
				: ""
		}
		<ul class="assertions">
			${step.assertions
				.map(
					(result) => `<li class="${result.passed ? "ok" : "bad"}">
				<span class="mark">${result.passed ? "✓" : "✗"}</span>
				<span class="mono">${escapeHtml(describeAssertion(result.assertion))}</span>
				${result.passed ? "" : `<span class="reason">${escapeHtml(result.reason)}</span>`}
			</li>`,
				)
				.join("\n\t\t\t")}
		</ul>
		${
			failedAssertions.length === 0
				? ""
				: `<div class="hint">该步骤因 ${failedAssertions.length} 条断言失败而终止后续步骤。</div>`
		}
		<details>
			<summary>请求与响应</summary>
			<div class="pair">
				<div>
					<div class="pair-title">请求</div>
					<pre>${escapeHtml(renderRequest(step))}</pre>
				</div>
				<div>
					<div class="pair-title">响应体</div>
					<pre>${escapeHtml(renderBody(step))}</pre>
				</div>
			</div>
		</details>
	</li>`;
}

function stepPlan(step: PlanRun["steps"][number]): string {
	const url = step.request.url;
	try {
		const parsed = new URL(url);
		return `${parsed.pathname}${parsed.search}`;
	} catch {
		return url;
	}
}

function renderRequest(step: PlanRun["steps"][number]): string {
	const headers = Object.entries(step.request.headers)
		.map(([name, value]) => `${name}: ${value}`)
		.join("\n");
	const body = step.request.body === undefined ? "" : `\n\n${JSON.stringify(step.request.body, null, 2)}`;
	return `${step.request.method} ${step.request.url}\n${headers}${body}`;
}

function renderBody(step: PlanRun["steps"][number]): string {
	if (step.response === undefined) return "（没有收到响应）";
	const body = step.response.body;
	const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
	const clipped = text.length > 4000 ? `${text.slice(0, 4000)}\n…（已截断，共 ${text.length} 字符）` : text;
	return clipped;
}

function describeAssertion(assertion: PlanRun["steps"][number]["assertions"][number]["assertion"]): string {
	switch (assertion.kind) {
		case "status":
			return `status == ${assertion.expected}`;
		case "field_exists":
			return `${assertion.path} 存在`;
		case "field_equals":
			return `${assertion.path} == ${JSON.stringify(assertion.expected)}`;
		case "number_lte":
			return `${assertion.path} <= ${assertion.expected}`;
	}
}

function outcomeLabel(outcome: PlanRun["steps"][number]["outcome"]): string {
	switch (outcome) {
		case "passed":
			return "通过";
		case "assertion_failure":
			return "断言失败";
		case "plan_error":
			return "计划错误";
		case "transport_error":
			return "传输错误";
	}
}

function statusClass(status: number | undefined): string {
	if (status === undefined) return "status-none";
	if (status >= 200 && status < 300) return "status-2xx";
	if (status >= 400 && status < 500) return "status-4xx";
	if (status >= 500) return "status-5xx";
	return "status-other";
}

function verdictTitle(kind: ProbeOutcomeKind): string {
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

function verdictClass(kind: ProbeOutcomeKind): string {
	switch (kind) {
		case "passed":
			return "verdict-pass";
		case "confirmed_api_defect":
			return "verdict-fail";
		default:
			return "verdict-warn";
	}
}

function stat(label: string, value: string, tone = ""): string {
	return `<div class="stat ${tone}"><div class="stat-value">${escapeHtml(value)}</div><div class="stat-label">${escapeHtml(label)}</div></div>`;
}

function summarize(runs: readonly PlanRun[]): { steps: number; failedAssertions: number; durationMs: number } {
	let steps = 0;
	let failedAssertions = 0;
	let durationMs = 0;
	for (const run of runs) {
		steps += run.steps.length;
		for (const step of run.steps) failedAssertions += step.assertions.filter((result) => !result.passed).length;
		const duration = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
		if (Number.isFinite(duration)) durationMs += duration;
	}
	return { steps, failedAssertions, durationMs };
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(1)} s`;
}

function formatTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : iso.replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** Escape text for HTML text nodes and double-quoted attribute values. */
export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

const STYLE = `
:root { color-scheme: light; --ink:#101828; --muted:#667085; --line:#e4e7ec; --bg:#f8fafc; --card:#ffffff;
	--pass:#0f7b52; --pass-bg:#e7f6ef; --fail:#b42318; --fail-bg:#fef3f2; --warn:#8a5a00; --warn-bg:#fff8e6; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink);
	font: 15px/1.6 ui-sans-serif, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 48px 24px 64px; }
.mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; font-size: 13px; }
.muted { color: var(--muted); font-weight: 400; }
.masthead { margin-bottom: 24px; }
.eyebrow { font-size:12px; letter-spacing:.14em; text-transform:uppercase; color:var(--muted); }
h1 { font-size: 30px; line-height:1.25; margin: 6px 0 14px; letter-spacing:-.02em; }
.meta { display:flex; flex-wrap:wrap; gap: 6px 20px; color:var(--muted); font-size:13px; }
.verdict { background:var(--card); border:1px solid var(--line); border-left:4px solid var(--muted);
	border-radius:10px; padding:18px 22px; margin: 22px 0 16px; }
.verdict-label { font-weight:650; font-size:16px; margin-bottom:4px; }
.verdict p { margin:0; color:#344054; white-space:pre-wrap; }
.verdict-pass { border-left-color: var(--pass); background: linear-gradient(0deg, var(--pass-bg), #fff 60%); }
.verdict-pass .verdict-label { color: var(--pass); }
.verdict-fail { border-left-color: var(--fail); background: linear-gradient(0deg, var(--fail-bg), #fff 60%); }
.verdict-fail .verdict-label { color: var(--fail); }
.verdict-warn { border-left-color: var(--warn); background: linear-gradient(0deg, var(--warn-bg), #fff 60%); }
.verdict-warn .verdict-label { color: var(--warn); }
.warning { background:var(--warn-bg); border:1px solid #f1d28a; border-radius:10px; padding:12px 16px; margin: 0 0 16px; color:#694b00; }
.warning strong { display:block; margin-bottom:4px; }
.warning ul { margin:0; padding-left:20px; }
.stats { display:grid; grid-template-columns: repeat(5, minmax(0,1fr)); gap:12px; margin-bottom: 24px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
.stat-value { font-size:20px; font-weight:650; letter-spacing:-.01em; }
.stat-label { font-size:12px; color:var(--muted); }
.stat.bad .stat-value { color:var(--fail); }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px 22px; margin-bottom:18px; }
.card h2 { font-size:15px; margin:0 0 14px; letter-spacing:-.01em; }
.run-head { display:flex; align-items:baseline; justify-content:space-between; gap:14px; flex-wrap:wrap; }
.run-head h2 { margin:0; }
.run-meta { display:flex; align-items:center; gap:12px; font-size:12px; color:var(--muted); }
.badge { padding:2px 9px; border-radius:999px; font-size:12px; font-weight:600; }
.badge-pass { background:var(--pass-bg); color:var(--pass); }
.badge-fail { background:var(--fail-bg); color:var(--fail); }
.steps { list-style:none; margin:14px 0 0; padding:0; display:flex; flex-direction:column; gap:12px; }
.step { border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
.step.is-fail { border-color:#f3c6c2; }
.step-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.method { font: 600 11px/1 ui-monospace, monospace; letter-spacing:.06em; background:#eef2f6; color:#344054;
	padding:5px 7px; border-radius:6px; }
.step-id { font-weight:600; }
.path { color:var(--muted); overflow-wrap:anywhere; }
.status { margin-left:auto; font: 600 12px/1 ui-monospace, monospace; padding:4px 8px; border-radius:6px; background:#eef2f6; }
.status-2xx { background:var(--pass-bg); color:var(--pass); }
.status-4xx { background:var(--warn-bg); color:var(--warn); }
.status-5xx { background:var(--fail-bg); color:var(--fail); }
.outcome { font-size:12px; color:var(--muted); }
.assertions { list-style:none; margin:10px 0 0; padding:0; display:flex; flex-direction:column; gap:3px; }
.assertions li { display:flex; gap:8px; align-items:baseline; font-size:13px; }
.assertions .mark { width:12px; }
.assertions .ok .mark { color:var(--pass); }
.assertions .bad .mark { color:var(--fail); }
.assertions .reason { color:var(--muted); }
.error { margin:8px 0 0; color:var(--fail); font-size:13px; }
.hint { margin-top:10px; font-size:12px; color:var(--warn); }
details { margin-top:10px; }
summary { cursor:pointer; font-size:12px; color:var(--muted); }
.pair { display:grid; grid-template-columns: 1fr 1fr; gap:12px; margin-top:10px; }
.pair-title { font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin-bottom:4px; }
pre { margin:0; background:#0f172a; color:#e2e8f0; padding:10px 12px; border-radius:8px;
	overflow:auto; max-height:320px; font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space:pre-wrap; overflow-wrap:anywhere; }
.skipped { margin:0; padding-left:18px; color:#344054; font-size:13px; }
footer { display:flex; justify-content:space-between; gap:16px; flex-wrap:wrap; color:var(--muted); font-size:12px; margin-top:28px; }
@media (max-width: 760px) { .stats { grid-template-columns: repeat(2, minmax(0,1fr)); } .pair { grid-template-columns: 1fr; } }
@media print { body { background:#fff; } .card, .verdict, .stat { break-inside: avoid; } details { display:block; } }
`;
