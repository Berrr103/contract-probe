import assert from "node:assert/strict";
import test from "node:test";

import { assertReadOnlyPlan, planHasWrites, renderPlanPreview } from "../src/plan-safety.ts";
import type { TestPlan } from "../src/types.ts";

const readPlan: TestPlan = {
	name: "读取健康状态",
	steps: [{ id: "health", method: "GET", path: "/health", assertions: [{ kind: "status", expected: 200 }] }],
};

const writePlan: TestPlan = {
	name: "创建订单",
	steps: [
		...readPlan.steps,
		{ id: "create", method: "POST", path: "/orders", body: { amount: 1 }, assertions: [{ kind: "status", expected: 201 }] },
	],
};

test("只读计划通过，写计划在 HTTP 前被拒绝", () => {
	assert.doesNotThrow(() => assertReadOnlyPlan(readPlan));
	assert.equal(planHasWrites(readPlan), false);
	assert.equal(planHasWrites(writePlan), true);
	assert.throws(() => assertReadOnlyPlan(writePlan), /只读模式拒绝.*POST \/orders/);
});

test("计划预览标出读写步骤，但不暴露 header 和 body", () => {
	const preview = renderPlanPreview({
		...writePlan,
		steps: writePlan.steps.map((step) => ({ ...step, headers: { authorization: "Bearer secret" } })),
	});
	assert.match(preview, /1\. \[读\] GET \/health/);
	assert.match(preview, /2\. \[写\] POST \/orders/);
	assert.doesNotMatch(preview, /secret|amount/);
});
