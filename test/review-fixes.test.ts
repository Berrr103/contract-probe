import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import type { SessionEntryLike } from "../src/session-entry.ts";

import { executePlan } from "../src/executor.ts";
import { API_FLOW_STATE_ENTRY, createApiFlowState, restoreApiFlowState } from "../src/workflow-state.ts";
import type { TestPlan } from "../src/types.ts";
import { VariableStore } from "../src/variable-store.ts";

test("最新状态条目损坏时不回退到更早的状态，避免绕过执行预算", () => {
	const valid = createApiFlowState("目标", "openapi.json");
	const entries = [
		stateEntry(valid, "valid"),
		stateEntry({ ...valid, runs: "broken" }, "corrupt-latest"),
	];

	assert.equal(restoreApiFlowState(entries), undefined);
});

test("最新状态条目有效时仍然恢复它", () => {
	const first = createApiFlowState("第一个目标", "openapi.json");
	const latest = createApiFlowState("最新目标", "openapi.json");
	const entries = [stateEntry(first, "first"), stateEntry(latest, "latest")];

	assert.equal(restoreApiFlowState(entries)?.goal, "最新目标");
});

test("URL 路径变量的值被百分号编码，不能改变请求路径", () => {
	const variables = new VariableStore({ id: "a/../b", q: "x&y=1" });

	assert.equal(variables.resolveUrlTemplate("/orders/{{id}}"), "/orders/a%2F..%2Fb");
	assert.equal(variables.resolveUrlTemplate("/search?q={{q}}"), "/search?q=x%26y%3D1");
});

test("URL 模板不能嵌入 null 或对象变量", () => {
	const variables = new VariableStore({ empty: null, obj: { a: 1 } });

	assert.throws(() => variables.resolveUrlTemplate("/x/{{empty}}"), /不能嵌入 URL/);
	assert.throws(() => variables.resolveUrlTemplate("/x/{{obj}}"), /不能嵌入 URL/);
});

test("保存变量失败时，plan_error 步骤仍保留已计算的断言结果", async (t) => {
	const server = createServer((_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ token: "t" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "save failure keeps assertions",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: {},
				// The status assertion passes, then the save path does not exist, so the step becomes plan_error.
				save: { missing: "$.nope" },
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	};

	const run = await executePlan(plan, { baseUrl: `http://127.0.0.1:${address.port}` });
	const step = run.steps[0];
	assert.equal(step?.outcome, "plan_error");
	assert.equal(step?.assertions.length, 1);
	assert.equal(step?.assertions[0]?.passed, true);
});

function stateEntry(data: unknown, id: string): SessionEntryLike {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-12-01T00:00:00.000Z",
		customType: API_FLOW_STATE_ENTRY,
		data,
	} as unknown as SessionEntryLike;
}
