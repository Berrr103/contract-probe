import { readFile } from "node:fs/promises";

import { isVariableName } from "./variable-store.ts";
import type {
	HttpMethod,
	JsonValue,
	TestAssertion,
	TestPlan,
	TestStep,
} from "./types.ts";

/** Load and validate a test plan from an untrusted JSON file. */
export async function loadTestPlan(planPath: string): Promise<TestPlan> {
	const value: unknown = JSON.parse(await readFile(planPath, "utf8"));
	return parseTestPlan(value);
}

/** Validate a test plan received from an external file or model tool call. */
export function parseTestPlan(value: unknown): TestPlan {
	const plan = requireObject(value, "测试计划");
	const steps = requireArray(plan.steps, "steps").map(parseStep);
	if (steps.length === 0) {
		throw new Error("测试计划至少需要一个步骤");
	}
	const stepIds = new Set<string>();
	for (const step of steps) {
		if (stepIds.has(step.id)) throw new Error(`steps 中存在重复的 id：${step.id}`);
		stepIds.add(step.id);
	}
	return {
		name: requireNonEmptyString(plan.name, "name"),
		steps,
	};
}

function parseStep(value: unknown, index: number): TestStep {
	const step = requireObject(value, `steps[${index}]`);
	const assertions = requireArray(step.assertions, `steps[${index}].assertions`).map(
		(assertion, assertionIndex) => parseAssertion(assertion, index, assertionIndex),
	);
	if (assertions.length === 0) {
		throw new Error(`steps[${index}] 至少需要一个断言`);
	}

	return {
		id: requireNonEmptyString(step.id, `steps[${index}].id`),
		method: parseMethod(step.method, index),
		path: requireNonEmptyString(step.path, `steps[${index}].path`),
		...(step.headers === undefined
			? {}
			: { headers: parseStringRecord(step.headers, `steps[${index}].headers`) }),
		...(step.body === undefined ? {} : { body: parseJsonValue(step.body, `steps[${index}].body`) }),
		...(step.save === undefined
			? {}
			: { save: parseVariableRecord(step.save, `steps[${index}].save`) }),
		assertions,
	};
}

function parseAssertion(value: unknown, stepIndex: number, assertionIndex: number): TestAssertion {
	const label = `steps[${stepIndex}].assertions[${assertionIndex}]`;
	const assertion = requireObject(value, label);
	const kind = requireNonEmptyString(assertion.kind, `${label}.kind`);

	switch (kind) {
		case "status":
			return { kind, expected: requireHttpStatus(assertion.expected, `${label}.expected`) };
		case "field_exists":
			return { kind, path: requireNonEmptyString(assertion.path, `${label}.path`) };
		case "field_equals":
			return {
				kind,
				path: requireNonEmptyString(assertion.path, `${label}.path`),
				expected: parseJsonValue(assertion.expected, `${label}.expected`),
			};
		case "number_lte":
			return {
				kind,
				path: requireNonEmptyString(assertion.path, `${label}.path`),
				expected: requireNumber(assertion.expected, `${label}.expected`),
			};
		default:
			throw new Error(`${label}.kind 不受支持：${kind}`);
	}
}

function parseMethod(value: unknown, stepIndex: number): HttpMethod {
	const method = requireNonEmptyString(value, `steps[${stepIndex}].method`).toUpperCase();
	switch (method) {
		case "DELETE":
		case "GET":
		case "PATCH":
		case "POST":
		case "PUT":
			return method;
		default:
			throw new Error(`steps[${stepIndex}].method 不受支持：${method}`);
	}
}

function parseStringRecord(value: unknown, label: string): Record<string, string> {
	const object = requireObject(value, label);
	return Object.fromEntries(
		Object.entries(object).map(([key, item]) => [key, requireNonEmptyString(item, `${label}.${key}`)]),
	);
}

function parseVariableRecord(value: unknown, label: string): Record<string, string> {
	const record = parseStringRecord(value, label);
	for (const name of Object.keys(record)) {
		if (!isVariableName(name)) throw new Error(`${label}.${name} 不是合法的变量名`);
	}
	return record;
}

function parseJsonValue(value: unknown, label: string): JsonValue {
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${label} 必须是有限数字`);
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item, index) => parseJsonValue(item, `${label}[${index}]`));
	}
	if (typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, parseJsonValue(item, `${label}.${key}`)]),
		);
	}
	throw new Error(`${label} 不是有效 JSON 值`);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
	// Plan JSON is an external trust boundary, so its shape must be checked at runtime.
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} 必须是对象`);
	}
	return value as Record<string, unknown>;
}

function requireArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
	return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${label} 必须是非空字符串`);
	}
	return value;
}

function requireNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} 必须是有限数字`);
	}
	return value;
}

function requireHttpStatus(value: unknown, label: string): number {
	const status = requireNumber(value, label);
	if (!Number.isInteger(status) || status < 100 || status > 599) {
		throw new Error(`${label} 必须是 100 到 599 的整数 HTTP 状态码`);
	}
	return status;
}
