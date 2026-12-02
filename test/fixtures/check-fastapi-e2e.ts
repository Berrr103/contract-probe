/**
 * End-to-end check against a real FastAPI app (not part of the Node test suite).
 *
 * Run from the package root: node test/fixtures/check-fastapi-e2e.ts
 * Requires Python with fastapi and uvicorn installed.
 *
 * It starts the fixture app, parses the framework-generated OpenAPI document, validates a
 * form-encoded login plan, and executes it: login -> reuse access_token -> read orders.
 */

import { spawn } from "node:child_process";
import path from "node:path";

import { executePlan } from "../../src/executor.ts";
import { loadOpenApi } from "../../src/openapi-parser.ts";
import { parseTestPlan } from "../../src/plan-loader.ts";
import { validatePlanAgainstOpenApi } from "../../src/plan-validator.ts";
import type { TestPlan } from "../../src/types.ts";

const port = 8123;
const baseUrl = `http://127.0.0.1:${port}`;

const server = spawn(
	"python",
	["-m", "uvicorn", "fastapi_app:app", "--port", String(port), "--log-level", "warning"],
	{ cwd: path.resolve("test/fixtures"), stdio: "inherit" },
);

try {
	await waitForServer();
	const api = await loadOpenApi(path.resolve("test/fixtures/fastapi-openapi.json"));
	const plan = parseTestPlan({
		name: "表单登录后读取订单",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { username: "alice", password: "correct-password" },
				save: { token: "$.access_token" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_exists", path: "$.access_token" },
				],
			},
			{
				id: "list-orders",
				method: "GET",
				path: "/orders",
				headers: { authorization: "Bearer {{token}}" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_exists", path: "$.items" },
				],
			},
			{
				id: "upload-avatar",
				method: "POST",
				path: "/me/avatar",
				headers: { authorization: "Bearer {{token}}" },
				body: { file: { bytes: 32, filename: "avatar.png", contentType: "image/png" } },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_exists", path: "$.file" },
				],
			},
			{
				id: "download-invoice",
				method: "GET",
				path: "/orders/order-1/invoice",
				headers: { authorization: "Bearer {{token}}" },
				// 二进制响应只能断言状态码，响应体记录为元信息。
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	} satisfies TestPlan);

	const bodies = validatePlanAgainstOpenApi(plan, api);
	const run = await executePlan(plan, { baseUrl, bodies });

	console.log(JSON.stringify({
		bodies,
		passed: run.passed,
		steps: run.steps.map((step) => ({
			stepId: step.stepId,
			outcome: step.outcome,
			status: step.response?.status,
			requestHeaders: step.request.headers,
		})),
	}, null, 2));

	if (!run.passed) process.exitCode = 1;
} finally {
	server.kill();
}

async function waitForServer(): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			await fetch(`${baseUrl}/orders`);
			return;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	throw new Error("FastAPI 服务没有启动");
}
