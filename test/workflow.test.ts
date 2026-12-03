import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createDemoApiServer } from "../src/demo-api.ts";
import type { DemoDefect } from "../src/demo-api.ts";
import { loadOpenApi } from "../src/openapi-parser.ts";
import type { TestPlan } from "../src/types.ts";
import { executeSinglePlan, runWorkflow } from "../src/workflow.ts";
import type { PlanAttempt } from "../src/workflow.ts";

const SPEC = fileURLToPath(new URL("../demo/openapi.json", import.meta.url));

/** Alice refunds more than the order is worth; a correct service rejects it with 400. */
function refundPlan(): TestPlan {
	return {
		name: "检测超额退款",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { token: "$.token" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_exists", path: "$.token" },
				],
			},
			{
				id: "create-order",
				method: "POST",
				path: "/orders",
				headers: { authorization: "Bearer {{token}}" },
				body: { amount: 100 },
				save: { orderId: "$.id" },
				assertions: [
					{ kind: "status", expected: 201 },
					{ kind: "field_exists", path: "$.id" },
				],
			},
			{
				id: "reject-excessive-refund",
				method: "POST",
				path: "/orders/{{orderId}}/refund",
				headers: { authorization: "Bearer {{token}}" },
				body: { amount: 150 },
				assertions: [
					{ kind: "status", expected: 400 },
					{ kind: "field_equals", path: "$.error", expected: "refund exceeds order amount" },
				],
			},
		],
	};
}

/** Valid against the spec, but saving a field the response does not contain fails at execution time. */
function planSavingMissingField(field: string): TestPlan {
	return {
		name: `保存不存在的字段 ${field}`,
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { token: field },
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	};
}

test("计划通过时结论为 passed，并产出可渲染的报告", async (context) => {
	const api = await startDemoApi();
	context.after(() => closeServer(api.server));

	const result = await runWorkflow({
		specPath: SPEC,
		goal: "检测超额退款",
		baseUrl: api.baseUrl,
		planner: async () => refundPlan(),
	});

	assert.equal(result.outcome, "passed");
	assert.equal(result.state.runs.length, 1);
	assert.deepEqual(result.state.runs[0]?.steps.map((step) => step.passed), [true, true, true]);
	assert.equal(result.report?.diagnosis.kind, "passed");
});

test("断言失败直接判定为接口缺陷，不再消耗第二次执行", async (context) => {
	const api = await startDemoApi(new Set<DemoDefect>(["allow-excessive-refund"]));
	context.after(() => closeServer(api.server));

	let calls = 0;
	const result = await runWorkflow({
		specPath: SPEC,
		goal: "检测超额退款",
		baseUrl: api.baseUrl,
		planner: async () => {
			calls += 1;
			return refundPlan();
		},
	});

	assert.equal(result.outcome, "confirmed_api_defect");
	assert.equal(calls, 1);
	assert.equal(result.state.runs.length, 1);
	assert.match(result.analysis, /reject-excessive-refund/);
	// The failure is attributed to the assertion the plan made, not to a vague error.
	assert.match(result.analysis, /状态码预期为 400，实际为 200/);
});

test("计划在发出请求前被拒绝时不会产生任何副作用", async (context) => {
	let requests = 0;
	const server = createServer((_request, response) => {
		requests += 1;
		response.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	context.after(() => closeServer(server));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	let attempts = 0;
	const result = await runWorkflow({
		specPath: SPEC,
		goal: "检测超额退款",
		baseUrl: `http://127.0.0.1:${address.port}`,
		planner: async () => {
			attempts += 1;
			// Empty steps never passes structural validation.
			return { name: "空计划", steps: [] };
		},
	});

	assert.equal(result.outcome, "inconclusive");
	assert.equal(attempts, 3);
	assert.equal(result.state.runs.length, 0);
	assert.equal(requests, 0);
	assert.equal(result.report, undefined);
});

test("两次计划都在执行期失败时报告 plan_failed_after_revision", async (context) => {
	const api = await startDemoApi();
	context.after(() => closeServer(api.server));

	const seen: PlanAttempt[] = [];
	const result = await runWorkflow({
		specPath: SPEC,
		goal: "读取订单",
		baseUrl: api.baseUrl,
		planner: async (attempt) => {
			seen.push(attempt);
			return planSavingMissingField(attempt.attempt === 1 ? "$.nope" : "$.missing");
		},
	});

	assert.equal(result.outcome, "plan_failed_after_revision");
	assert.equal(result.state.runs.length, 2);
	assert.equal(seen.length, 2);
	// The second attempt is told what actually happened, so a planner can react to it.
	assert.equal(seen[1]?.previous?.run.steps[0]?.outcome, "plan_error");
	assert.match(result.analysis, /计划错误/);
});

test("修订被拒绝时把原因交给下一次尝试", async (context) => {
	const api = await startDemoApi();
	context.after(() => closeServer(api.server));

	const rejections: (string | undefined)[] = [];
	const result = await runWorkflow({
		specPath: SPEC,
		goal: "检测超额退款",
		baseUrl: api.baseUrl,
		planner: async (attempt) => {
			rejections.push(attempt.rejection);
			// First plan references an operation the spec does not document, so it never runs.
			if (attempt.attempt === 1) return { ...refundPlan(), steps: [{ ...refundPlan().steps[0], path: "/nope" }] };
			return refundPlan();
		},
	});

	assert.equal(rejections[0], undefined);
	assert.match(rejections[1] ?? "", /未匹配 OpenAPI 接口/);
	assert.equal(result.outcome, "passed");
	assert.equal(result.state.runs.length, 1);
});

test("executeSinglePlan 在计划不匹配规范时抛出可读错误", async (context) => {
	const api = await startDemoApi();
	context.after(() => closeServer(api.server));
	const spec = await loadOpenApi(SPEC);

	await assert.rejects(
		executeSinglePlan(
			{ name: "错误路径", steps: [{ id: "x", method: "GET", path: "/not-documented", assertions: [{ kind: "status", expected: 200 }] }] },
			spec,
			{ baseUrl: api.baseUrl },
		),
		/未匹配 OpenAPI 接口/,
	);
});

test("只读工作流在发送写请求前拒绝计划", async (context) => {
	let requests = 0;
	const server = createServer((_request, response) => {
		requests += 1;
		response.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	context.after(() => closeServer(server));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const result = await runWorkflow({
		specPath: SPEC,
		goal: "只读检测退款",
		baseUrl: `http://127.0.0.1:${address.port}`,
		planner: async () => refundPlan(),
		readOnly: true,
		maxAttempts: 1,
	});

	assert.equal(result.outcome, "inconclusive");
	assert.equal(result.state.runs.length, 0);
	assert.equal(requests, 0);
});

async function startDemoApi(defects = new Set<DemoDefect>()): Promise<{ baseUrl: string; server: Server }> {
	const server = createDemoApiServer({ defects });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Demo API 没有 TCP 地址");
	return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	});
}
