import assert from "node:assert/strict";
import test from "node:test";

import { parseOpenApi } from "../src/openapi-parser.ts";
import { parseTestPlan } from "../src/plan-loader.ts";
import { validatePlanAgainstOpenApi } from "../src/plan-validator.ts";

/** A spec whose only protected operation is GET /me, documented with 200 alone. */
function specWithMe(securitySchemes: Record<string, unknown>) {
	return parseOpenApi({
		openapi: "3.0.1",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://localhost:8091" }],
		paths: {
			"/me": {
				get: {
					responses: { "200": { description: "ok" } },
				},
			},
		},
		components: { securitySchemes },
	});
}

function meAssertingStatus(expected: number) {
	return parseTestPlan({
		name: "me",
		steps: [{
			id: "me",
			method: "GET",
			path: "/me",
			headers: { authorization: "expired-token" },
			assertions: [{ kind: "status", expected }],
		}],
	});
}

test("带认证方案的接口允许断言未声明的 401", () => {
	const api = specWithMe({ authorization: { type: "apiKey", in: "header", name: "authorization" } });
	const plan = parseTestPlan({
		name: "x",
		steps: [{ id: "login", method: "GET", path: "/me", headers: { authorization: "t" }, assertions: [{ kind: "status", expected: 200 }] }],
	});
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan, api));
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(meAssertingStatus(401), api));
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(meAssertingStatus(403), api));
});

test("没有任何认证方案的接口仍然拒绝未声明的 401", () => {
	const api = specWithMe({});
	assert.throws(() => validatePlanAgainstOpenApi(meAssertingStatus(401), api), /未声明的状态码：401/);
});

test("带认证方案时仍然拒绝其它未声明的状态码", () => {
	const api = specWithMe({ authorization: { type: "apiKey", in: "header", name: "authorization" } });
	assert.throws(() => validatePlanAgainstOpenApi(meAssertingStatus(418), api), /未声明的状态码：418/);
	assert.throws(() => validatePlanAgainstOpenApi(meAssertingStatus(500), api), /未声明的状态码：500/);
});

test("受保护接口允许不带凭据的步骤显式断言 401，但不带凭据的 200 仍被拒绝", () => {
	const api = parseOpenApi({
		openapi: "3.0.1",
		info: { title: "t", version: "1" },
		servers: [{ url: "http://localhost:8091" }],
		paths: {
			"/me": {
				get: {
					security: [{ bearerAuth: [] }],
					responses: { "200": { description: "ok" } },
				},
			},
		},
		components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
	});
	const expectsUnauthorized = parseTestPlan({
		name: "未登录访问",
		steps: [{ id: "anon", method: "GET", path: "/me", assertions: [{ kind: "status", expected: 401 }] }],
	});
	const missingCredential = parseTestPlan({
		name: "漏写凭据",
		steps: [{ id: "anon", method: "GET", path: "/me", assertions: [{ kind: "status", expected: 200 }] }],
	});

	assert.doesNotThrow(() => validatePlanAgainstOpenApi(expectsUnauthorized, api));
	assert.throws(() => validatePlanAgainstOpenApi(missingCredential, api), /认证要求/);
});
