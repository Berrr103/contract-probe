import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { loadOpenApi } from "../src/openapi-parser.ts";
import { parseTestPlan } from "../src/plan-loader.ts";
import { validatePlanAgainstOpenApi } from "../src/plan-validator.ts";

/** A login step that saves the token, followed by GET /me that uses it in the Authorization header. */
function meAfterLogin(authorization: string) {
	return parseTestPlan({
		name: "variable syntax",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { token: "$.token" },
				assertions: [{ kind: "status", expected: 200 }],
			},
			{
				id: "me",
				method: "GET",
				path: "/me",
				headers: { Authorization: authorization },
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	});
}

test("接受 {{name}} 形式的变量引用", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(meAfterLogin("Bearer {{token}}"), api));
});

test("拒绝 ${name} 形式的变量引用，并给出 {{name}} 的写法", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	assert.throws(
		() => validatePlanAgainstOpenApi(meAfterLogin("Bearer ${token}"), api),
		/使用了 \$\{token\}.*\{\{token\}\}/,
	);
});

test("拒绝路径、请求体和断言 expected 中的 ${name}", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const pathPlan = parseTestPlan({
		name: "path",
		steps: [
			{
				id: "delete",
				method: "DELETE",
				path: "/orders/${orderId}",
				headers: { Authorization: "Bearer {{token}}" },
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	});
	assert.throws(() => validatePlanAgainstOpenApi(pathPlan, api), /\$\{orderId\}/);

	const bodyPlan = parseTestPlan({
		name: "body",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "${email}", password: "x" },
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	});
	assert.throws(() => validatePlanAgainstOpenApi(bodyPlan, api), /\$\{email\}/);

	const expectedPlan = parseTestPlan({
		name: "expected",
		steps: [
			{
				id: "me",
				method: "GET",
				path: "/me",
				headers: { Authorization: "Bearer {{token}}" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_equals", path: "$.id", expected: "${userId}" },
				],
			},
		],
	});
	assert.throws(() => validatePlanAgainstOpenApi(expectedPlan, api), /\$\{userId\}/);
});
