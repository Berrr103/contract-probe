import assert from "node:assert/strict";
import test from "node:test";

import { escapeHtml, renderHtmlReport } from "../src/report-html.ts";
import type { ProbeReport } from "../src/report-html.ts";
import { renderTextReport } from "../src/report-text.ts";
import type { PlanRun } from "../src/types.ts";

function run(overrides: Partial<PlanRun> = {}): PlanRun {
	return {
		plan: { name: "示例", steps: [] },
		planFingerprint: "0".repeat(64),
		baseUrl: "http://127.0.0.1:3000",
		startedAt: "2026-12-02T03:00:00.000Z",
		finishedAt: "2026-12-02T03:00:01.500Z",
		steps: [
			{
				outcome: "assertion_failure",
				stepId: "reject-refund",
				request: {
					method: "POST",
					url: "http://127.0.0.1:3000/orders/1/refund",
					headers: { authorization: "[REDACTED]", "content-type": "application/json" },
					body: { amount: 150 },
				},
				response: { status: 200, body: { error: "ok" } },
				assertions: [
					{ assertion: { kind: "status", expected: 400 }, passed: false, reason: "状态码预期为 400，实际为 200" },
					{ assertion: { kind: "status", expected: 401 }, passed: true, reason: "状态码为 401" },
				],
				passed: false,
			},
		],
		passed: false,
		...overrides,
	};
}

function report(overrides: Partial<ProbeReport> = {}): ProbeReport {
	return {
		goal: "检测超额退款",
		outcome: { kind: "confirmed_api_defect", analysis: "步骤 reject-refund 返回 200。" },
		api: {
			title: "Demo Shop",
			version: "1.0.0",
			baseUrl: "http://127.0.0.1:3000",
			specPath: "demo/openapi.json",
			endpointCount: 11,
			skipped: [],
		},
		runs: [run()],
		generatedAt: "2026-12-02T03:00:02.000Z",
		...overrides,
	};
}

test("escapeHtml 覆盖文本节点和属性值需要的五个字符", () => {
	assert.equal(escapeHtml(`<img src="x" onerror='alert(1)'> & done`), "&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp; done");
});

test("报告是自包含的：没有脚本、外链和外部资源", () => {
	const html = renderHtmlReport(report());
	assert.ok(html.startsWith("<!doctype html>"));
	assert.equal(/<script/i.test(html), false);
	assert.equal(/https?:\/\/[^"<\s]+\.(js|css|woff|png|svg)/i.test(html), false);
	assert.match(html, /<style>/);
});

test("目标、响应体和错误信息里的标记都被转义", () => {
	const html = renderHtmlReport(report({
		goal: `<script>alert("goal")</script>`,
		outcome: { kind: "confirmed_api_defect", analysis: "</p><img src=x onerror=alert(1)>" },
		runs: [run({
			steps: [{
				outcome: "assertion_failure",
				stepId: "<b>step</b>",
				request: { method: "POST", url: "http://127.0.0.1:3000/x", headers: { "x-evil": "<script>" } },
				response: { status: 200, body: { error: "</script><script>alert(1)</script>" } },
				assertions: [{
					assertion: { kind: "field_equals", path: "$.error", expected: "<img>" },
					passed: false,
					reason: "<script>reason</script>",
				}],
				passed: false,
			}],
		})],
	}));

	assert.equal(html.includes("<script>alert"), false);
	assert.equal(html.includes("<img src=x"), false);
	assert.equal(html.includes("<b>step</b>"), false);
	assert.match(html, /&lt;script&gt;alert\(&quot;goal&quot;\)&lt;\/script&gt;/);
	assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("失败的断言同时显示期望与原因，通过的断言不重复结论", () => {
	const html = renderHtmlReport(report());
	assert.match(html, /status == 400/);
	assert.match(html, /状态码预期为 400，实际为 200/);
	// "状态码为 401" would only repeat the assertion text that is already shown.
	assert.equal(html.includes("状态码为 401"), false);
});

test("判定、统计和跳过清单都进入报告", () => {
	const html = renderHtmlReport(report({
		api: {
			title: "Demo Shop",
			version: "1.0.0",
			baseUrl: "http://127.0.0.1:3000",
			specPath: "demo/openapi.json",
			endpointCount: 11,
			skipped: [{ target: "HEAD /orders", reason: "不支持的 HTTP 方法" }],
		},
	}));
	assert.match(html, /确认接口缺陷/);
	assert.match(html, /失败断言/);
	assert.match(html, /HEAD \/orders/);
	assert.match(html, /不支持的 HTTP 方法/);
});

test("证据不足的报告不会被渲染成通过", () => {
	const html = renderHtmlReport(report({ outcome: { kind: "inconclusive", analysis: "没有计划通过校验。" } }));
	assert.match(html, /证据不足/);
	assert.equal(html.includes("测试通过"), false);
});

test("文本报告保留退出码之外需要人看到的信息", () => {
	const text = renderTextReport(report());
	assert.match(text, /目标：检测超额退款/);
	assert.match(text, /FAIL POST\s+reject-refund -> 200/);
	assert.match(text, /✗ 状态码预期为 400，实际为 200/);
	assert.match(text, /结论：确认接口缺陷/);
});

test("重试前已写入数据时，报告明确提示可能存在副作用", () => {
	const secondRun = run({
		planFingerprint: "1".repeat(64),
		startedAt: "2026-12-02T03:01:00.000Z",
		finishedAt: "2026-12-02T03:01:01.000Z",
	});
	const withRetry = report({
		runs: [run(), secondRun],
		warnings: ["此前运行已发出可能改变数据的请求；修订重试不会自动回滚这些副作用，请在隔离环境中复核数据。"],
	});
	const text = renderTextReport(withRetry);
	assert.match(text, /不会自动回滚/);
	assert.match(renderHtmlReport(withRetry), /运行提示/);
});
