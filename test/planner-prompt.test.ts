import assert from "node:assert/strict";
import test from "node:test";

import { buildPlannerPrompt } from "../src/planner/prompt.ts";
import type { PlanAttempt } from "../src/workflow.ts";

test("修订 prompt 不把上一轮计划中的凭据再次发送给模型", () => {
	const attempt: PlanAttempt = {
		attempt: 2,
		goal: "检查订单",
		api: {
			title: "Demo",
			version: "1",
			baseUrl: "http://127.0.0.1:3000",
			securitySchemes: { apiKey: { kind: "api_key", name: "X-Api-Key", location: "header" } },
			endpoints: [],
			skipped: [],
		},
		previous: {
			plan: {
				name: "原始计划",
				steps: [{
					id: "call",
					method: "GET",
					path: "/orders?access_token=literal-token",
					headers: { Authorization: "Bearer literal-bearer", "X-Api-Key": "literal-key" },
					body: { password: "literal-password" },
					assertions: [{ kind: "status", expected: 200 }],
				}],
			},
			run: {} as never,
		},
	};

	const prompt = buildPlannerPrompt(attempt);
	assert.equal(prompt.includes("literal-token"), false);
	assert.equal(prompt.includes("literal-bearer"), false);
	assert.equal(prompt.includes("literal-key"), false);
	assert.equal(prompt.includes("literal-password"), false);
	assert.match(prompt, /\[REDACTED\]/);
});
