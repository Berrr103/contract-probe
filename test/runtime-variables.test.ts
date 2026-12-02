import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { createDemoApiServer } from "../src/demo-api.ts";
import { executePlan } from "../src/executor.ts";
import type { TestPlan } from "../src/types.ts";

test("每次执行都为 {{$timestamp}} 生成不同的运行值", async (context) => {
	const { baseUrl, server } = await startDemoApi();
	context.after(() => closeServer(server));
	const plan: TestPlan = {
		name: "runtime timestamp",
		steps: [
			{
				id: "register",
				method: "POST",
				path: "/users",
				body: { email: "user-{{$timestamp}}@example.com", password: "test-password" },
				assertions: [{ kind: "status", expected: 201 }],
			},
		],
	};

	const first = await executePlan(plan, { baseUrl });
	const second = await executePlan(plan, { baseUrl });

	assert.equal(first.passed, true);
	assert.equal(second.passed, true);
	assert.notEqual(
		readEmail(first.steps[0]?.response?.body),
		readEmail(second.steps[0]?.response?.body),
	);
});

function readEmail(value: unknown): string {
	// Recorded HTTP response data remains an external trust boundary in this test.
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("响应不是对象");
	const email = (value as Record<string, unknown>).email;
	if (typeof email !== "string") throw new Error("响应没有 email");
	return email;
}

async function startDemoApi(): Promise<{ baseUrl: string; server: Server }> {
	const server = createDemoApiServer();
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
