import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import type { SessionEntryLike } from "../src/session-entry.ts";

import {
	API_FLOW_STATE_ENTRY,
	createApiFlowState,
	createReport,
	recordDiagnosis,
	recordInspection,
	recordRun,
	restoreApiFlowState,
	validateRevision,
} from "../src/workflow-state.ts";
import { loadOpenApi } from "../src/openapi-parser.ts";
import type { OpenApiSummary } from "../src/openapi-parser.ts";
import { redactTestPlan, planFingerprint } from "../src/redaction.ts";
import type { PlanRun, TestPlan } from "../src/types.ts";

const api: OpenApiSummary = {
	title: "Demo",
	version: "1",
	baseUrl: "http://127.0.0.1:3000",
	securitySchemes: {},
	endpoints: [],
	skipped: [],
};

test("用户指定的 Base URL 覆盖规范地址并随状态安全恢复", () => {
	const initial = createApiFlowState(
		"检测退款",
		"demo/openapi.json",
		true,
		"https://staging.example.com/api",
	);
	const inspected = recordInspection(initial, api);
	assert.equal(inspected.api?.baseUrl, "https://staging.example.com/api");
	assert.equal(restoreApiFlowState([customEntry(inspected, "override")])?.baseUrlOverride, "https://staging.example.com/api");
	assert.equal(
		restoreApiFlowState([customEntry({ ...inspected, baseUrlOverride: "https://user:secret@example.com" }, "unsafe")]),
		undefined,
	);
});

test("ContractProbe 状态要求先检查规范，再执行并提交一致的诊断", () => {
	const initial = createApiFlowState("检测退款", "demo/openapi.json");
	assert.throws(() => recordRun(initial, createRun(false)), /先调用 inspect_api_spec/);

	const inspected = recordInspection(initial, api);
	const executed = recordRun(inspected, createRun(false));
	assert.throws(
		() => recordDiagnosis(executed, { kind: "passed", analysis: "错误结论" }),
		/不能提交 passed/,
	);

	const completed = recordDiagnosis(executed, {
		kind: "confirmed_api_defect",
		analysis: "接口返回 200，规范要求 400",
	});
	const report = createReport(completed);
	assert.equal(report.diagnosis.kind, "confirmed_api_defect");
	assert.equal(report.runs.length, 1);
});

test("只有第二次执行失败后才能报告修订计划仍失败", () => {
	const inspected = recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api);
	const first = recordRun(inspected, createRun(false));
	assert.throws(
		() => recordDiagnosis(first, { kind: "plan_failed_after_revision", analysis: "计划错误" }),
		/修订并执行第二次/,
	);

	const revised = createRun(false);
	revised.plan = {
		name: "refund",
		steps: [{
			id: "refund",
			method: "POST",
			path: "/refund",
			headers: { "x-retry": "1" },
			assertions: [{ kind: "status", expected: 400 }],
		}],
	};
	revised.planFingerprint = planFingerprint(revised.plan);
	const second = recordRun(first, revised);
	const completed = recordDiagnosis(second, {
		kind: "plan_failed_after_revision",
		analysis: "第二次仍然是计划错误",
	});
	assert.equal(completed.runs.length, 2);
	assert.throws(() => recordRun(completed, createRun(false)), /已经提交最终诊断/);
});

test("两次计划完全相同不能报告计划失败", () => {
	const first = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		createRun(false),
	);
	const second = recordRun(first, createRun(false));

	assert.throws(
		() => recordDiagnosis(second, { kind: "plan_failed_after_revision", analysis: "原样重放" }),
		/第二次计划必须与第一次不同/,
	);
});

test("传输或计划错误不能确认为接口缺陷", () => {
	const inspected = recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api);
	const failed = createRun(false);
	failed.steps[0] = {
		outcome: "transport_error",
		stepId: "refund",
		request: { method: "POST", url: "http://127.0.0.1:3000/refund", headers: {} },
		assertions: [],
		passed: false,
		errorMessage: "fetch failed",
	};
	const executed = recordRun(inspected, failed);

	assert.throws(
		() => recordDiagnosis(executed, { kind: "confirmed_api_defect", analysis: "服务不可达" }),
		/只有确定性断言失败/,
	);
});

test("从当前分支恢复最后一条有效状态", () => {
	const first = createApiFlowState("第一个目标", "openapi.json");
	const latest = createApiFlowState("最新目标", "demo/openapi.json");
	const entries: SessionEntryLike[] = [
		customEntry(first, "one"),
		customEntry({ broken: true }, "broken"),
		customEntry({ ...first, version: 2 }, "old-version"),
		customEntry({ ...first, version: 3 }, "old-version-3"),
		customEntry(latest, "latest"),
	];

	assert.equal(restoreApiFlowState(entries)?.goal, "最新目标");
});

test("恢复时深度校验 api 和 diagnosis", async () => {
	const demoApi = await loadOpenApi(path.resolve("demo/openapi.json"));
	const inspected = recordInspection(createApiFlowState("目标", "demo/openapi.json"), demoApi);
	assert.equal(restoreApiFlowState([customEntry(inspected, "demo")])?.api?.title, demoApi.title);

	const brokenApi = {
		...inspected,
		api: { ...demoApi, endpoints: [null] },
	};
	assert.equal(restoreApiFlowState([customEntry(brokenApi, "broken-api")]), undefined);

	const withRun = recordRun(inspected, createRun(false));
	const inconsistentDiagnosis = {
		...withRun,
		diagnosis: { kind: "passed", analysis: "与失败运行矛盾" },
	};
	assert.equal(restoreApiFlowState([customEntry(inconsistentDiagnosis, "broken-diagnosis")]), undefined);
});

test("恢复时丢弃计划已损坏的运行记录", () => {
	const state = recordRun(
		recordInspection(createApiFlowState("目标", "openapi.json"), api),
		createRun(false),
	);
	const corrupted = {
		...state,
		runs: state.runs.map((run) => ({ ...run, plan: { name: "refund" } })),
	};

	assert.equal(restoreApiFlowState([customEntry(corrupted, "corrupted")]), undefined);
});

test("修订必须保留已失败的断言，不能丢弃或放宽", () => {
	const inspected = recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api);
	const first = recordRun(inspected, createRun(false));

	const dropped = createRun(false);
	dropped.plan = planWith({ kind: "field_exists", path: "$.error" });
	assert.throws(
		() => validateRevision(first.runs, dropped.plan),
		/丢弃或放宽了失败断言：步骤 refund 的 status 400/,
	);
	assert.throws(() => recordRun(first, dropped), /丢弃或放宽了失败断言/);

	const relaxed = createRun(false);
	relaxed.plan = planWith({ kind: "status", expected: 200 });
	assert.throws(() => recordRun(first, relaxed), /丢弃或放宽了失败断言/);

	const kept = createRun(false);
	assert.doesNotThrow(() => recordRun(first, kept));

	// 重命名步骤等于丢掉那个步骤的断言，必须显式修改而不是绕过规则。
	const renamed = createRun(false);
	renamed.plan = {
		name: "refund",
		steps: [{ id: "refund-2", method: "POST", path: "/refund", assertions: [{ kind: "status", expected: 400 }] }],
	};
	assert.throws(() => recordRun(first, renamed), /丢弃或放宽了失败断言/);
});

test("数字上限只能收紧，不能放宽", () => {
	const boundPlan = (expected: number): TestPlan => planWith({ kind: "number_lte", path: "$.refundAmount", expected });
	const first = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		{ ...createRun(false), plan: boundPlan(80) },
	);

	assert.throws(() => validateRevision(first.runs, boundPlan(90)), /丢弃或放宽了失败断言/);
	assert.doesNotThrow(() => validateRevision(first.runs, boundPlan(80)));
	assert.doesNotThrow(() => validateRevision(first.runs, boundPlan(50)));
});

test("没有失败断言时不限制修订", () => {
	const transportError = createRun(false);
	transportError.steps[0] = {
		outcome: "transport_error",
		stepId: "refund",
		request: { method: "POST", url: "http://127.0.0.1:3000/refund", headers: {} },
		assertions: [],
		passed: false,
		errorMessage: "fetch failed",
	};
	const first = recordRun(recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api), transportError);

	assert.doesNotThrow(() => validateRevision(first.runs, planWith({ kind: "status", expected: 200 })));
});

test("修订不能把同一 id 的失败断言换到另一个接口", () => {
	const first = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		createRun(false),
	);
	const changedEndpoint: TestPlan = {
		name: "login",
		steps: [{
			id: "refund",
			method: "POST",
			path: "/login",
			assertions: [{ kind: "status", expected: 400 }],
		}],
	};

	assert.throws(() => validateRevision(first.runs, changedEndpoint), /丢弃或放宽了失败断言/);
});

test("脱敏后的断言期望值仍能匹配原值，但不能匹配其他值", () => {
	const plan: TestPlan = {
		name: "token",
		steps: [{
			id: "token",
			method: "GET",
			path: "/token",
			assertions: [{ kind: "field_equals", path: "$.token", expected: "secret-value" }],
		}],
	};
	const persisted = redactTestPlan(plan);
	const persistedStep = persisted.steps[0];
	const persistedAssertion = persistedStep?.assertions[0];
	if (!persistedStep || !persistedAssertion) throw new Error("脱敏计划不完整");
	const run: PlanRun = {
		plan: persisted,
		planFingerprint: planFingerprint(plan),
		baseUrl: "http://127.0.0.1:3000",
		startedAt: "2026-11-30T00:00:00.000Z",
		finishedAt: "2026-11-30T00:00:01.000Z",
		steps: [{
			outcome: "assertion_failure",
			stepId: "token",
			request: { method: "GET", url: "http://127.0.0.1:3000/token", headers: {} },
			response: { status: 200, body: {} },
			assertions: [{ assertion: persistedAssertion, passed: false, reason: "不一致" }],
			passed: false,
		}],
		passed: false,
	};
	const first = recordRun(recordInspection(createApiFlowState("检测令牌", "demo/openapi.json"), api), run);

	assert.doesNotThrow(() => validateRevision(first.runs, plan));
	assert.throws(() => validateRevision(first.runs, {
		...plan,
		steps: [{ ...plan.steps[0], assertions: [{ kind: "field_equals", path: "$.token", expected: "other-value" }] }],
	}), /丢弃或放宽了失败断言/);
});

test("执行通过后不能再次执行", () => {
	const passed = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		createRun(true),
	);

	// The run only checks the status code of a JSON body, so it cannot justify a passed verdict yet...
	assert.throws(() => recordDiagnosis(passed, { kind: "passed", analysis: "通过" }), /只有状态码断言/);
	// ...but the model may revise the plan to add field assertions and execute again.
	assert.doesNotThrow(() => recordRun(passed, createRun(false)));
});

test("JSON 响应补充字段断言后才能提交 passed", () => {
	const run = createRun(true);
	const withField: PlanRun = {
		...run,
		steps: run.steps.map((step) => ({
			...step,
			assertions: [...step.assertions, {
				assertion: { kind: "field_exists", path: "$.id" },
				passed: true,
				reason: "$.id 存在",
			}],
		})),
	};
	const passed = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		withField,
	);

	assert.doesNotThrow(() => recordDiagnosis(passed, { kind: "passed", analysis: "通过" }));
});

test("二进制响应只有状态码断言时仍可提交 passed", () => {
	const run = createRun(true);
	const binary: PlanRun = {
		...run,
		steps: run.steps.map((step) => ({
			...step,
			response: { status: 400, body: { kind: "binary", bytes: 10, contentType: "application/pdf" } },
		})),
	};
	const passed = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		binary,
	);

	assert.doesNotThrow(() => recordDiagnosis(passed, { kind: "passed", analysis: "通过" }));
});

test("恢复时丢弃步骤结果缺少断言的运行记录", () => {
	const state = recordRun(
		recordInspection(createApiFlowState("检测退款", "demo/openapi.json"), api),
		createRun(false),
	);
	const corrupted = {
		...state,
		runs: state.runs.map((run) => ({ ...run, steps: [{ outcome: "passed" }] })),
	};

	assert.equal(restoreApiFlowState([customEntry(corrupted, "broken-step")]), undefined);
});

function planWith(assertion: TestPlan["steps"][number]["assertions"][number]): TestPlan {
	return {
		name: "refund",
		steps: [{ id: "refund", method: "POST", path: "/refund", assertions: [assertion] }],
	};
}

function createRun(passed: boolean): PlanRun {
	const plan: TestPlan = {
		name: "refund",
		steps: [{ id: "refund", method: "POST", path: "/refund", assertions: [{ kind: "status", expected: 400 }] }],
	};
	return {
		plan,
		planFingerprint: planFingerprint(plan),
		baseUrl: "http://127.0.0.1:3000",
		startedAt: "2026-11-30T00:00:00.000Z",
		finishedAt: "2026-11-30T00:00:01.000Z",
		steps: [{
			outcome: passed ? "passed" : "assertion_failure",
			stepId: "refund",
			request: { method: "POST", url: "http://127.0.0.1:3000/refund", headers: {} },
			response: { status: passed ? 400 : 200, body: {} },
			assertions: [{
				assertion: { kind: "status", expected: 400 },
				passed,
				reason: passed ? "状态码为 400" : "状态码预期为 400，实际为 200",
			}],
			passed,
		} as PlanRun["steps"][number]],
		passed,
	};
}

function customEntry(data: unknown, id: string): SessionEntryLike {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-11-30T00:00:00.000Z",
		customType: API_FLOW_STATE_ENTRY,
		data,
	} as SessionEntryLike;
}
