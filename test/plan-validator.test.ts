import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { loadOpenApi } from "../src/openapi-parser.ts";
import type { OpenApiSummary } from "../src/openapi-parser.ts";
import { parseTestPlan } from "../src/plan-loader.ts";
import { validatePlanAgainstOpenApi } from "../src/plan-validator.ts";
import type { TestPlan } from "../src/types.ts";

test("拒绝 OpenAPI 中不存在的接口", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "invented endpoint",
		steps: [
			{
				id: "invented",
				method: "GET",
				path: "/invented",
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未匹配 OpenAPI 接口/);
});

test("受保护接口必须提供认证 Header 和必需请求体", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "missing inputs",
		steps: [
			{
				id: "create-order",
				method: "POST",
				path: "/orders",
				assertions: [{ kind: "status", expected: 201 }],
			},
		],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /认证要求/);
	plan.steps[0] = {
		...plan.steps[0],
		headers: { authorization: "Bearer {{token}}" },
	};
	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /缺少 OpenAPI 要求的请求体/);
});

test("拒绝缺少必需查询参数和规范未声明的状态断言", () => {
	const api = {
		title: "parameters",
		version: "1",
		securitySchemes: {},
		endpoints: [{
			method: "GET" as const,
			path: "/search",
			security: [],
			parameters: [{ name: "q", location: "query" as const, required: true }],
			responses: [{ status: "200", description: "ok" }],
		}],
		skipped: [],
	};
	const plan: TestPlan = {
		name: "search",
		steps: [{ id: "search", method: "GET", path: "/search", assertions: [{ kind: "status", expected: 418 }] }],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /必需查询参数：q/);
	plan.steps[0] = { ...plan.steps[0], path: "/search?q=value" };
	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未声明的状态码：418/);
});

test("按安全方案位置校验 API Key，并允许匿名安全选项", () => {
	const endpoints: OpenApiSummary["endpoints"] = [
		{
			method: "POST",
			path: "/login",
			security: [],
			parameters: [],
			responses: [{ status: "200", description: "ok" }],
		},
		{
			method: "GET",
			path: "/private",
			security: [["apiKey"]],
			parameters: [],
			responses: [{ status: "200", description: "ok" }],
		},
	];
	const api: OpenApiSummary = {
		title: "security",
		version: "1",
		securitySchemes: { apiKey: { kind: "api_key", location: "query", name: "key" } },
		endpoints,
		skipped: [],
	};
	// 先登录取得 api key，再访问受保护接口，这样计划才能合法引用 {{key}}。
	const loginStep = {
		id: "login",
		method: "POST",
		path: "/login",
		save: { key: "$.key" },
		assertions: [{ kind: "status", expected: 200 }],
	} satisfies TestPlan["steps"][number];
	const privateStep = (stepPath: string) => ({
		id: "private",
		method: "GET",
		path: stepPath,
		assertions: [{ kind: "status", expected: 200 }],
	}) satisfies TestPlan["steps"][number];
	const plan: TestPlan = { name: "security", steps: [loginStep, privateStep("/private")] };

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /认证要求/);
	plan.steps[1] = privateStep("/private?key={{key}}");
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan, api));
	api.endpoints[1] = { ...api.endpoints[1], security: [[], ["apiKey"]] };
	plan.steps[1] = privateStep("/private");
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan, api));
});

test("模型计划中的 JSON Path 必须在执行前通过语法校验", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "invalid path",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { token: "token" },
				assertions: [{ kind: "field_exists", path: "token" }],
			},
		],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /不支持的 JSON Path：token/);
});

test("路径参数必须替换为具体值，或引用前序 save 定义的变量", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "unresolved path",
		steps: [{
			id: "read-order",
			method: "GET",
			path: "/orders/{orderId}",
			headers: { authorization: "Bearer token" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未匹配 OpenAPI 接口/);
	plan.steps[0] = { ...plan.steps[0], path: "/orders/{{orderId}}" };
	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未定义的变量：orderId/);
});

test("请求体必须满足 OpenAPI schema 的 required、类型和数值下限", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const createOrder = (body: TestPlan["steps"][number]["body"]): TestPlan => ({
		name: "create order",
		steps: [{
			id: "create-order",
			method: "POST",
			path: "/orders",
			headers: { authorization: "Bearer token" },
			body,
			assertions: [{ kind: "status", expected: 201 }],
		}],
	});

	assert.throws(() => validatePlanAgainstOpenApi(createOrder({}), api), /缺少 schema 要求的字段：amount/);
	assert.throws(() => validatePlanAgainstOpenApi(createOrder({ amount: "100" }), api), /类型应为 number/);
	assert.throws(() => validatePlanAgainstOpenApi(createOrder({ amount: 0 }), api), /必须大于 0/);
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(createOrder({ amount: 100 }), api));
	// 占位符在执行时才确定类型，静态校验不裁决；但引用仍需由前序 save 定义。
	const savedAmount: TestPlan = {
		name: "create order",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { amount: "$.amount" },
				assertions: [{ kind: "status", expected: 200 }],
			},
			{
				id: "create-order",
				method: "POST",
				path: "/orders",
				headers: { authorization: "Bearer token" },
				body: { amount: "{{amount}}" },
				assertions: [{ kind: "status", expected: 201 }],
			},
		],
	};
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(savedAmount, api));
});

test("计划只能引用前序步骤 save 定义的变量", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "saved variables",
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
				id: "create-order",
				method: "POST",
				path: "/orders",
				headers: { authorization: "Bearer {{token}}" },
				body: { amount: 100 },
				save: { orderId: "$.id" },
				assertions: [{ kind: "status", expected: 201 }],
			},
			{
				id: "read-order",
				method: "GET",
				path: "/orders/{{orderId}}",
				headers: { authorization: "Bearer {{token}}" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_equals", path: "$.ownerId", expected: "{{ownerId}}" },
				],
			},
		],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未定义的变量：ownerId/);
	plan.steps[2] = {
		...plan.steps[2],
		assertions: [{ kind: "status", expected: 200 }],
	};
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan, api));

	// 同一步 save 的变量在同一步内还不可用。
	plan.steps[1] = { ...plan.steps[1], body: { amount: 100, ref: "{{orderId}}" } };
	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /未定义的变量：orderId/);
});

test("状态断言必须使用有效 HTTP 状态码", () => {
	assert.throws(() => parseTestPlan({
		name: "invalid status",
		steps: [{
			id: "invalid",
			method: "GET",
			path: "/health",
			assertions: [{ kind: "status", expected: 99 }],
		}],
	}), /100 到 599/);
});

test("表单接口只接受平铺标量，并回传每步的编码方式", () => {
	const api: OpenApiSummary = {
		title: "form",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "POST",
			path: "/login",
			security: [],
			parameters: [],
			requestBody: {
				required: true,
				encoding: "form",
				mediaType: "application/x-www-form-urlencoded",
				schema: { type: "object", required: ["username"] },
			},
			responses: [{ status: "200", description: "ok" }],
		}],
	};
	const plan: TestPlan = {
		name: "login",
		steps: [{
			id: "login",
			method: "POST",
			path: "/login",
			body: { username: "alice", profile: { city: "x" } },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	assert.throws(() => validatePlanAgainstOpenApi(plan, api), /表单字段 profile 必须是标量/);
	plan.steps[0] = { ...plan.steps[0], body: { username: "alice", password: "secret-value" } };
	assert.deepEqual(validatePlanAgainstOpenApi(plan, api), {
		login: { encoding: "form", mediaType: "application/x-www-form-urlencoded" },
	});
});

test("没有请求体的步骤不带编码信息", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const plan: TestPlan = {
		name: "read",
		steps: [{
			id: "read-order",
			method: "GET",
			path: "/orders/order-1",
			headers: { authorization: "Bearer token" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	assert.deepEqual(validatePlanAgainstOpenApi(plan, api), {});
});

test("multipart 字段必须是标量或 {bytes} 零件，raw 只能是字符串或 {bytes}", () => {
	const api: OpenApiSummary = {
		title: "bodies",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [
			{
				method: "POST",
				path: "/upload",
				security: [],
				parameters: [],
				requestBody: {
					required: true,
					encoding: "multipart",
					mediaType: "multipart/form-data",
					// multipart 的 schema 描述分段编码，不能当成 JSON 对象来检查。
					schema: { type: "object", properties: { file: { type: "string", format: "binary" } } },
				},
				responses: [{ status: "200", description: "ok" }],
			},
			{
				method: "POST",
				path: "/raw",
				security: [],
				parameters: [],
				requestBody: { required: true, encoding: "raw", mediaType: "application/octet-stream" },
				responses: [{ status: "200", description: "ok" }],
			},
		],
	};
	const plan = (path: string, body: TestPlan["steps"][number]["body"]): TestPlan => ({
		name: "bodies",
		steps: [{ id: "step", method: "POST", path, body, assertions: [{ kind: "status", expected: 200 }] }],
	});

	assert.deepEqual(
		validatePlanAgainstOpenApi(plan("/upload", { note: "x", file: { bytes: 8, filename: "a.png", contentType: "image/png" } }), api),
		{ step: { encoding: "multipart", mediaType: "multipart/form-data" } },
	);
	assert.throws(() => validatePlanAgainstOpenApi(plan("/upload", { file: { kind: "x" } }), api), /必须是标量或 \{bytes\} 零件/);
	assert.throws(() => validatePlanAgainstOpenApi(plan("/upload", { file: { bytes: 6 * 1024 * 1024 } }), api), /不能超过/);

	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan("/raw", "text body"), api));
	assert.deepEqual(validatePlanAgainstOpenApi(plan("/raw", { bytes: 4 }), api), {
		step: { encoding: "raw", mediaType: "application/octet-stream" },
	});
	assert.throws(() => validatePlanAgainstOpenApi(plan("/raw", { code: 1 }), api), /原始请求体必须是字符串或 \{bytes\} 零件/);
});

test("引用被跳过的接口时报出跳过原因而不是路径写错", async () => {
	const api = await loadOpenApi(path.resolve("demo/openapi.json"));
	const skippedApi: OpenApiSummary = {
		...api,
		// 跳过的接口不在 endpoints 里，只能从 skipped 清单认出来。
		endpoints: api.endpoints.filter((endpoint) => endpoint.path !== "/orders/{orderId}/refund"),
		skipped: [{ target: "POST /orders/{orderId}/refund", reason: "请求体不受支持：application/xml" }],
	};
	const plan: TestPlan = {
		name: "skipped",
		steps: [{
			id: "refund",
			method: "POST",
			path: "/orders/{{orderId}}/refund",
			headers: { authorization: "Bearer token" },
			body: { amount: 150 },
			assertions: [{ kind: "status", expected: 400 }],
		}],
	};

	assert.throws(
		() => validatePlanAgainstOpenApi(plan, skippedApi),
		/接口存在但不可执行：POST \/orders\/\{orderId\}\/refund（请求体不受支持：application\/xml）/,
	);
});

test("校验必需 cookie 参数和 cookie 型 API key", () => {
	const cookieParameterApi: OpenApiSummary = {
		title: "cookie",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "GET",
			path: "/private",
			security: [],
			parameters: [{ name: "session", location: "cookie", required: true }],
			responses: [{ status: "200", description: "ok" }],
		}],
	};
	const plan = (headers?: Record<string, string>): TestPlan => ({
		name: "cookie",
		steps: [{ id: "private", method: "GET", path: "/private", headers, assertions: [{ kind: "status", expected: 200 }] }],
	});

	assert.throws(() => validatePlanAgainstOpenApi(plan(), cookieParameterApi), /缺少必需 Cookie：session/);
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan({ cookie: "session=abc" }), cookieParameterApi));
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan({ cookie: "session={{$timestamp}}" }), cookieParameterApi));

	const cookieSecurityApi: OpenApiSummary = {
		...cookieParameterApi,
		securitySchemes: { cookieAuth: { kind: "api_key", location: "cookie", name: "session" } },
		endpoints: [{
			method: "GET",
			path: "/private",
			security: [["cookieAuth"]],
			parameters: [],
			responses: [{ status: "200", description: "ok" }],
		}],
	};
	assert.throws(() => validatePlanAgainstOpenApi(plan({ cookie: "other=1" }), cookieSecurityApi), /认证要求/);
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan({ cookie: "session=abc" }), cookieSecurityApi));
});

test("静态路径优先于模板路径匹配", () => {
	const api: OpenApiSummary = {
		title: "paths",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [
			{
				method: "GET",
				path: "/users/{id}",
				security: [],
				parameters: [],
				responses: [{ status: "200", description: "ok" }],
			},
			{
				method: "GET",
				path: "/users/me",
				security: [],
				parameters: [],
				responses: [{ status: "200", description: "ok" }, { status: "404", description: "missing" }],
			},
		],
	};
	const plan: TestPlan = {
		name: "me",
		steps: [{ id: "me", method: "GET", path: "/users/me", assertions: [{ kind: "status", expected: 404 }] }],
	};

	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan, api));
});

test("multipart 请求体校验 schema 的 required 和总大小", () => {
	const api: OpenApiSummary = {
		title: "multipart",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "POST",
			path: "/upload",
			security: [],
			parameters: [],
			requestBody: {
				required: true,
				encoding: "multipart",
				mediaType: "multipart/form-data",
				schema: { type: "object", required: ["file"] },
			},
			responses: [{ status: "200", description: "ok" }],
		}],
	};
	const plan = (body: TestPlan["steps"][number]["body"]): TestPlan => ({
		name: "upload",
		steps: [{ id: "upload", method: "POST", path: "/upload", body, assertions: [{ kind: "status", expected: 200 }] }],
	});

	assert.throws(() => validatePlanAgainstOpenApi(plan({}), api), /缺少 schema 要求的字段：file/);
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan({ file: { bytes: 4 } }), api));
	const part = { bytes: 5 * 1024 * 1024 };
	assert.throws(
		() => validatePlanAgainstOpenApi(plan({ file: part, a: part, b: part, c: part }), api),
		/multipart 请求体不能超过/,
	);
});

test("响应字段断言对照 response schema 的路径和类型", () => {
	const api: OpenApiSummary = {
		title: "response schema",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "GET",
			path: "/orders/1",
			security: [],
			parameters: [],
			responses: [{
				status: "200",
				description: "ok",
				schema: {
					type: "object",
					additionalProperties: false,
					properties: {
						amount: { type: "number" },
						owner: { type: "string" },
					},
				},
			}],
		}],
	};
	const plan = (assertions: TestPlan["steps"][number]["assertions"]): TestPlan => ({
		name: "order",
		steps: [{ id: "order", method: "GET", path: "/orders/1", assertions }],
	});

	assert.throws(
		() => validatePlanAgainstOpenApi(plan([
			{ kind: "status", expected: 200 },
			{ kind: "field_equals", path: "$.amount", expected: "100" },
		]), api),
		/期望值类型应为 number/,
	);
	assert.throws(
		() => validatePlanAgainstOpenApi(plan([
			{ kind: "status", expected: 200 },
			{ kind: "field_equals", path: "$.missing", expected: "x" },
		]), api),
		/断言路径不在 OpenAPI 响应 schema 中/,
	);
	assert.throws(
		() => validatePlanAgainstOpenApi(plan([
			{ kind: "status", expected: 200 },
			{ kind: "number_lte", path: "$.owner", expected: 10 },
		]), api),
		/不是数字/,
	);
	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan([
		{ kind: "status", expected: 200 },
		{ kind: "field_equals", path: "$.owner", expected: "alice" },
	]), api));
});

test("response schema 的 allOf 和 nullable 不会误拒字段断言", () => {
	const api: OpenApiSummary = {
		title: "composed",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "GET",
			path: "/order",
			security: [],
			parameters: [],
			responses: [{
				status: "200",
				description: "ok",
				schema: {
					type: "object",
					additionalProperties: false,
					allOf: [{ properties: { amount: { type: "number" } } }],
					properties: { note: { type: "string", nullable: true } },
				},
			}],
		}],
	};
	const assertions: TestPlan["steps"][number]["assertions"] = [
		{ kind: "status", expected: 200 },
		{ kind: "field_equals", path: "$.amount", expected: 1 },
		{ kind: "field_equals", path: "$.note", expected: null },
	];

	assert.doesNotThrow(() => validatePlanAgainstOpenApi({
		name: "order",
		steps: [{ id: "order", method: "GET", path: "/order", assertions }],
	}, api));
});

test("表单字段按字符串编码语义校验类型和数值下限", () => {
	const api: OpenApiSummary = {
		title: "form schema",
		version: "1",
		securitySchemes: {},
		skipped: [],
		endpoints: [{
			method: "POST",
			path: "/form",
			security: [],
			parameters: [],
			requestBody: {
				required: true,
				encoding: "form",
				mediaType: "application/x-www-form-urlencoded",
				schema: {
					type: "object",
					required: ["amount"],
					properties: {
						amount: { type: "number", minimum: 1 },
						name: { type: "string" },
					},
				},
			},
			responses: [{ status: "200", description: "ok" }],
		}],
	};
	const plan = (body: TestPlan["steps"][number]["body"]): TestPlan => ({
		name: "form",
		steps: [{ id: "form", method: "POST", path: "/form", body, assertions: [{ kind: "status", expected: 200 }] }],
	});

	assert.doesNotThrow(() => validatePlanAgainstOpenApi(plan({ amount: "100", name: 7 }), api));
	assert.throws(() => validatePlanAgainstOpenApi(plan({ amount: "abc" }), api), /类型应为 number/);
	assert.throws(() => validatePlanAgainstOpenApi(plan({ amount: 0 }), api), /必须不小于 1/);
	assert.throws(() => validatePlanAgainstOpenApi(plan({}), api), /缺少 schema 要求的字段：amount/);
});

test("拒绝重复的 step id 和不合法的 save 变量名", () => {
	const step = (id: string, save?: Record<string, string>) => ({
		id,
		method: "GET" as const,
		path: "/health",
		...(save === undefined ? {} : { save }),
		assertions: [{ kind: "status" as const, expected: 200 }],
	});

	assert.throws(
		() => parseTestPlan({ name: "duplicate", steps: [step("same"), step("same")] }),
		/重复的 id：same/,
	);
	assert.throws(
		() => parseTestPlan({ name: "save", steps: [step("one", { "order-id": "$.id" })] }),
		/不是合法的变量名/,
	);
});
