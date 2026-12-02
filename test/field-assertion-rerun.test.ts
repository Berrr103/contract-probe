import assert from "node:assert/strict";
import test from "node:test";

import {
	createApiFlowState,
	recordDiagnosis,
	recordInspection,
	recordRun,
} from "../src/extension-state.ts";
import type { OpenApiSummary } from "../src/openapi-parser.ts";
import { planFingerprint } from "../src/redaction.ts";
import type { PlanRun, TestPlan } from "../src/types.ts";

const api: OpenApiSummary = {
	title: "Demo",
	version: "1",
	baseUrl: "http://127.0.0.1:3000",
	securitySchemes: {},
	endpoints: [],
	skipped: [],
};

/** A passing run whose only step is a 401 JSON response; optionally asserts a field of that body. */
function passedLoginRun(withFieldAssertion: boolean): PlanRun {
	const plan: TestPlan = {
		name: "login-after-change",
		steps: [{
			id: "login-old",
			method: "POST",
			path: "/login",
			assertions: withFieldAssertion
				? [{ kind: "status", expected: 401 }, { kind: "field_equals", path: "$.error", expected: "invalid credentials" }]
				: [{ kind: "status", expected: 401 }],
		}],
	};
	const assertions: PlanRun["steps"][number]["assertions"] = [
		{ assertion: { kind: "status", expected: 401 }, passed: true, reason: "状态码为 401" },
	];
	if (withFieldAssertion) {
		assertions.push({
			assertion: { kind: "field_equals", path: "$.error", expected: "invalid credentials" },
			passed: true,
			reason: "$.error 与预期一致",
		});
	}
	return {
		plan,
		planFingerprint: planFingerprint(plan),
		baseUrl: "http://127.0.0.1:3000",
		startedAt: "2026-12-01T00:00:00.000Z",
		finishedAt: "2026-12-01T00:00:01.000Z",
		steps: [{
			outcome: "passed",
			stepId: "login-old",
			request: { method: "POST", url: "http://127.0.0.1:3000/login", headers: {} },
			response: { status: 401, body: { error: "invalid credentials" } },
			assertions,
			passed: true,
		} as PlanRun["steps"][number]],
		passed: true,
	};
}

test("通过但 JSON 步骤只有状态码断言时，允许再执行一次补充字段断言", () => {
	const inspected = recordInspection(createApiFlowState("改密", "demo/openapi.json"), api);
	const first = recordRun(inspected, passedLoginRun(false));

	assert.throws(
		() => recordDiagnosis(first, { kind: "passed", analysis: "只看状态码" }),
		/只有状态码断言/,
	);

	const second = recordRun(first, passedLoginRun(true));
	assert.equal(second.runs.length, 2);
	const completed = recordDiagnosis(second, { kind: "passed", analysis: "字段断言已补齐" });
	assert.equal(completed.diagnosis?.kind, "passed");
});

test("字段断言已齐全的通过结果不能再执行新计划", () => {
	const inspected = recordInspection(createApiFlowState("改密", "demo/openapi.json"), api);
	const complete = recordRun(inspected, passedLoginRun(true));
	assert.throws(() => recordRun(complete, passedLoginRun(true)), /最新执行已通过/);
});
