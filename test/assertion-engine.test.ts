import assert from "node:assert/strict";
import test from "node:test";

import { evaluateAssertion } from "../src/assertion-engine.ts";

test("field_exists 要求字段存在且不为 null", () => {
	assert.equal(
		evaluateAssertion({ kind: "field_exists", path: "$.token" }, 200, { token: "abc" }).passed,
		true,
	);

	const nullField = evaluateAssertion({ kind: "field_exists", path: "$.token" }, 200, { token: null });
	assert.equal(nullField.passed, false);
	assert.match(nullField.reason, /不存在或为 null/);

	assert.equal(
		evaluateAssertion({ kind: "field_exists", path: "$.missing" }, 200, { token: "abc" }).passed,
		false,
	);
});

test("field_equals 对嵌套对象做顺序无关的深比较", () => {
	const passed = evaluateAssertion(
		{ kind: "field_equals", path: "$.profile", expected: { second: 2, first: 1 } },
		200,
		{ profile: { first: 1, second: 2 } },
	);
	assert.equal(passed.passed, true);

	const differentLength = evaluateAssertion(
		{ kind: "field_equals", path: "$.profile", expected: { first: 1 } },
		200,
		{ profile: { first: 1, second: 2 } },
	);
	assert.equal(differentLength.passed, false);
});

test("number_lte 只接受数字，不接受数字字符串", () => {
	assert.equal(
		evaluateAssertion({ kind: "number_lte", path: "$.refundAmount", expected: 100 }, 200, { refundAmount: 80 })
			.passed,
		true,
	);
	assert.equal(
		evaluateAssertion({ kind: "number_lte", path: "$.refundAmount", expected: 100 }, 200, { refundAmount: 150 })
			.passed,
		false,
	);
	assert.equal(
		evaluateAssertion({ kind: "number_lte", path: "$.refundAmount", expected: 100 }, 200, { refundAmount: "80" })
			.passed,
		false,
	);
});

test("JSON Path 不读取 Object.prototype 上的属性", () => {
	assert.equal(
		evaluateAssertion({ kind: "field_exists", path: "$.constructor" }, 200, {}).passed,
		false,
	);
	assert.equal(
		evaluateAssertion({ kind: "field_exists", path: "$.__proto__" }, 200, {}).passed,
		false,
	);
});
