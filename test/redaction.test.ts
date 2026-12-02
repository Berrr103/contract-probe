import assert from "node:assert/strict";
import test from "node:test";

import { redactAssertionResult, redactTestPlan, redactUrl, redactedValueMatches } from "../src/redaction.ts";

test("持久化计划时脱敏请求头和请求体，但保留结构", () => {
	const plan = redactTestPlan({
		name: "login",
		steps: [{
			id: "login",
			method: "POST",
			path: "/login",
			headers: { authorization: "Bearer abc", "x-trace": "1" },
			body: { email: "alice@example.com", password: "correct-password" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	});

	const step = plan.steps[0];
	assert.deepEqual(step?.headers, { authorization: "[REDACTED]", "x-trace": "1" });
	assert.deepEqual(step?.body, { email: "alice@example.com", password: "[REDACTED]" });
	assert.deepEqual(step?.assertions, [{ kind: "status", expected: 200 }]);
	assert.equal(step?.path, "/login");
});

test("断言期望值中的凭据用哈希脱敏，仍可用于比较", () => {
	const plan = redactTestPlan({
		name: "token",
		steps: [{
			id: "login",
			method: "POST",
			path: "/login",
			assertions: [
				{ kind: "field_equals", path: "$.apiKey", expected: "sk-live-secret" },
				{ kind: "field_equals", path: "$.ownerId", expected: "alice" },
			],
		}],
	});

	const [redacted, visible] = plan.steps[0]?.assertions ?? [];
	assert.ok(redacted?.kind === "field_equals");
	assert.match(redacted.expected as string, /^\[REDACTED:sha256:[0-9a-f]{64}\]$/);
	assert.equal(redactedValueMatches("sk-live-secret", redacted.expected), true);
	assert.equal(redactedValueMatches("another-secret", redacted.expected), false);
	assert.deepEqual(visible, { kind: "field_equals", path: "$.ownerId", expected: "alice" });
});

test("断言结果脱敏只影响 field_equals 的期望值", () => {
	const status = { assertion: { kind: "status", expected: 200 }, passed: true, reason: "ok" } as const;
	assert.equal(redactAssertionResult(status).assertion.kind, "status");

	const equals = redactAssertionResult({
		assertion: { kind: "field_equals", path: "$.token", expected: "abc" },
		passed: true,
		reason: "ok",
	});
	assert.equal(equals.assertion.kind, "field_equals");
	if (equals.assertion.kind !== "field_equals") throw new Error("预期 field_equals");
	assert.match(equals.assertion.expected as string, /^\[REDACTED:sha256:[0-9a-f]{64}\]$/);
});

test("持久化计划脱敏 path query 和调用方声明的 API key header", () => {
	const plan = redactTestPlan({
		name: "private",
		steps: [{
			id: "private",
			method: "GET",
			path: "/private?key=super-secret&q=visible",
			headers: { "x-api-key": "super-secret", "x-trace": "1" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	}, {
		sensitiveHeaderNames: ["x-api-key"],
		sensitiveQueryNames: ["key"],
	});

	const step = plan.steps[0];
	assert.equal(step?.path, "/private?key=%5BREDACTED%5D&q=visible");
	assert.deepEqual(step?.headers, { "x-api-key": "[REDACTED]", "x-trace": "1" });
});

test("path query 中的变量占位符不脱敏", () => {
	const plan = redactTestPlan({
		name: "placeholder",
		steps: [{
			id: "private",
			method: "GET",
			path: "/private?key={{key}}",
			assertions: [{ kind: "status", expected: 200 }],
		}],
	}, { sensitiveQueryNames: ["key"] });

	assert.equal(plan.steps[0]?.path, "/private?key={{key}}");
});

test("请求 URL 中的 userinfo 也要脱敏", () => {
	const redacted = redactUrl("http://user:pass@example.com/private?token=abc");
	assert.doesNotMatch(redacted, /user|pass|abc/);
	assert.match(redacted, /%5BREDACTED%5D/);
});
