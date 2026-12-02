import { readJsonPath } from "./json-path.ts";
import type {
	AssertionResult,
	TestAssertion,
} from "./types.ts";

/** Evaluate one assertion against a real HTTP response. */
export function evaluateAssertion(
	assertion: TestAssertion,
	status: number,
	body: unknown,
): AssertionResult {
	switch (assertion.kind) {
		case "status": {
			const passed = status === assertion.expected;
			return {
				assertion,
				passed,
				reason: passed
					? `状态码为 ${status}`
					: `状态码预期为 ${assertion.expected}，实际为 ${status}`,
			};
		}
		case "field_exists": {
			const actual = readJsonPath(body, assertion.path);
			// A null field carries no value: a test asserting "must exist" must not pass on it.
			const passed = actual !== undefined && actual !== null;
			return {
				assertion,
				passed,
				reason: passed ? `${assertion.path} 存在` : `${assertion.path} 不存在或为 null`,
			};
		}
		case "field_equals": {
			const actual = readJsonPath(body, assertion.path);
			const passed = jsonValuesEqual(actual, assertion.expected);
			return {
				assertion,
				passed,
				reason: passed
					? `${assertion.path} 与预期一致`
					: `${assertion.path} 与预期不一致`,
			};
		}
		case "number_lte": {
			const actual = readJsonPath(body, assertion.path);
			const passed = typeof actual === "number" && actual <= assertion.expected;
			return {
				assertion,
				passed,
				reason: passed
					? `${assertion.path}=${actual} 不大于 ${assertion.expected}`
					: `${assertion.path} 未满足数字上限 ${assertion.expected}`,
			};
		}
	}
}

/** Compare two JSON values structurally, ignoring object key order. */
export function jsonValuesEqual(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => jsonValuesEqual(item, right[index]));
	}
	if (typeof left !== "object" || left === null || Array.isArray(left)) return false;
	if (typeof right !== "object" || right === null || Array.isArray(right)) return false;
	const leftEntries = Object.entries(left);
	const rightObject = right as Record<string, unknown>;
	return leftEntries.length === Object.keys(rightObject).length &&
		leftEntries.every(([key, value]) => Object.hasOwn(rightObject, key) && jsonValuesEqual(value, rightObject[key]));
}
