import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { loadOpenApi, parseOpenApi } from "../src/openapi-parser.ts";
import type { JsonValue } from "../src/types.ts";

test("解析 Demo API 的十一个接口", async () => {
	const summary = await loadOpenApi(path.resolve("demo/openapi.json"));

	assert.equal(summary.title, "ContractProbe Demo Shop");
	assert.equal(summary.baseUrl, "http://127.0.0.1:3000");
	assert.equal(summary.endpoints.length, 11);
	assert.deepEqual(summary.skipped, []);

	const refund = summary.endpoints.find(
		(endpoint) => endpoint.method === "POST" && endpoint.path === "/orders/{orderId}/refund",
	);
	assert.ok(refund);
	assert.deepEqual(refund.security, [["bearerAuth"]]);
	assert.deepEqual(refund.parameters.map((parameter) => parameter.name), ["orderId"]);
	assert.equal(refund.requestBody?.encoding, "json");
	assert.deepEqual(refund.responses.map((response) => response.status), ["200", "400", "403", "404"]);
	assert.match(refund.description ?? "", /累计/);
	const successResponse = refund.responses.find((response) => response.status === "200");
	assert.deepEqual(successResponse?.schema, {
		type: "object",
		required: ["orderId", "refundAmount"],
		properties: {
			orderId: { type: "string" },
			refundAmount: { type: "number" },
		},
	});
});

test("解析 FastAPI 生成的规范：解引用 $ref，坏接口只跳过自己", async () => {
	const summary = await loadOpenApi(path.resolve("test/fixtures/fastapi-openapi.json"));

	assert.deepEqual(
		summary.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`),
		[
			"POST /users",
			"POST /login",
			"GET /orders",
			"POST /orders",
			"GET /orders/{order_id}",
			"POST /orders/{order_id}/refund",
			"GET /orders/{order_id}/invoice",
			"POST /me/avatar",
		],
	);
	assert.deepEqual(summary.securitySchemes, { OAuth2PasswordBearer: { kind: "authorization" } });
	// FastAPI 不写 servers，测试地址需要外部提供。
	assert.equal(summary.baseUrl, undefined);

	// 请求体 schema 经过 $ref 解引用后，required 和数值下限才能被计划校验看到。
	const refund = summary.endpoints.find((endpoint) => endpoint.path === "/orders/{order_id}/refund");
	const schema = asObject(refund?.requestBody?.schema, "refund schema");
	assert.deepEqual(schema.required, ["amount"]);
	assert.equal(asObject(schema.properties, "properties").amount !== undefined, true);

	// 表单登录接口被识别为 form 编码，执行器会用 URL 编码发送。
	const login = summary.endpoints.find((endpoint) => endpoint.path === "/login");
	assert.equal(login?.requestBody?.encoding, "form");
	assert.deepEqual(asObject(login?.requestBody?.schema, "login schema").required, ["username", "password"]);

	// multipart 上传接口用合成文件零件执行，不再进跳过清单。
	const avatar = summary.endpoints.find((endpoint) => endpoint.path === "/me/avatar");
	assert.equal(avatar?.requestBody?.encoding, "multipart");
	assert.deepEqual(summary.skipped, []);
});

test("显式 Base URL 可接管缺失或相对的 servers 地址", () => {
	const document = {
		openapi: "3.0.3",
		info: { title: "relative", version: "1" },
		servers: [{ url: "/api/v1" }],
		paths: { "/ping": { get: { responses: { "200": { description: "ok" } } } } },
	};
	assert.throws(() => parseOpenApi(document), /必须是绝对 URL/);
	assert.equal(
		parseOpenApi(document, { baseUrl: "https://staging.example.com/api/v1" }).baseUrl,
		"https://staging.example.com/api/v1",
	);
	assert.throws(
		() => parseOpenApi(document, { baseUrl: "https://user:secret@example.com" }),
		/覆盖的 Base URL 不能包含用户名或密码/,
	);
});

test("递归 schema 解引用会终止", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "recursive", version: "1" },
		paths: {
			"/nodes": {
				post: {
					requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } },
					responses: { "201": { description: "ok" } },
				},
			},
		},
		components: {
			schemas: {
				Node: {
					type: "object",
					required: ["id"],
					properties: {
						id: { type: "string" },
						children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
					},
				},
			},
		},
	});

	const schema = asObject(summary.endpoints[0]?.requestBody?.schema, "Node schema");
	assert.deepEqual(schema.required, ["id"]);
	const children = asObject(asObject(schema.properties, "properties").children, "children");
	assert.deepEqual(children.items, {});
});

test("远程 $ref 只跳过所属接口", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "remote", version: "1" },
		paths: {
			"/ok": { get: { responses: { "200": { description: "ok" } } } },
			"/remote": { get: { responses: { "200": { $ref: "https://example.com/spec.json#/responses/Ok" } } } },
		},
	});

	assert.deepEqual(summary.endpoints.map((endpoint) => endpoint.path), ["/ok"]);
	assert.equal(summary.skipped.length, 1);
	assert.match(summary.skipped[0]?.reason ?? "", /不支持的 \$ref/);
});

test("忽略扩展键、接受 +json 媒体类型和 cookie 参数，并记录不支持的 HTTP 方法", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "extensions", version: "1" },
		paths: {
			"x-ignored": { get: { responses: { "200": { description: "ok" } } } },
			"/docs": {
				head: { responses: { "200": { description: "ok" } } },
				post: {
					parameters: [{ name: "session", in: "cookie", required: false }],
					requestBody: { content: { "application/vnd.api+json": { schema: { type: "object" } } } },
					responses: { "201": { description: "created" } },
				},
			},
		},
	});

	assert.deepEqual(summary.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`), ["POST /docs"]);
	assert.equal(summary.endpoints[0]?.requestBody?.encoding, "json");
	assert.equal(summary.endpoints[0]?.requestBody?.mediaType, "application/vnd.api+json");
	assert.deepEqual(summary.endpoints[0]?.parameters.map((parameter) => parameter.location), ["cookie"]);
	assert.deepEqual(summary.skipped, [{ target: "HEAD /docs", reason: "不支持的 HTTP 方法" }]);
});

test("接受带参数的 JSON 媒体类型并保留实际 mediaType", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "parameters", version: "1" },
		paths: {
			"/items": {
				post: {
					requestBody: {
						content: { "application/json; charset=utf-8": { schema: { type: "object" } } },
					},
					responses: { "201": { description: "created" } },
				},
			},
		},
	});

	assert.equal(summary.endpoints[0]?.requestBody?.encoding, "json");
	assert.equal(summary.endpoints[0]?.requestBody?.mediaType, "application/json; charset=utf-8");
});

test("拒绝相对的 servers[0].url", () => {
	assert.throws(
		() => parseOpenApi({
			openapi: "3.0.3",
			info: { title: "relative", version: "1" },
			servers: [{ url: "/api" }],
			paths: { "/ok": { get: { responses: { "200": { description: "ok" } } } } },
		}),
		/绝对 URL/,
	);
});

test("拒绝包含用户信息的 servers[0].url", () => {
	assert.throws(
		() => parseOpenApi({
			openapi: "3.0.3",
			info: { title: "userinfo", version: "1" },
			servers: [{ url: "http://user:pass@example.com/api" }],
			paths: { "/ok": { get: { responses: { "200": { description: "ok" } } } } },
		}),
		/不能包含用户名或密码/,
	);
});

test("拒绝带查询参数的 servers[0].url", () => {
	assert.throws(
		() => parseOpenApi({
			openapi: "3.0.3",
			info: { title: "query", version: "1" },
			servers: [{ url: "http://example.com/api?tenant=one" }],
			paths: { "/ok": { get: { responses: { "200": { description: "ok" } } } } },
		}),
		/不支持查询参数/,
	);
});

test("拒绝带 fragment 的 servers[0].url", () => {
	assert.throws(
		() => parseOpenApi({
			openapi: "3.0.3",
			info: { title: "fragment", version: "1" },
			servers: [{ url: "http://example.com/api#section" }],
			paths: { "/ok": { get: { responses: { "200": { description: "ok" } } } } },
		}),
		/不支持 fragment/,
	);
});

test("operation 级参数覆盖 path 级参数", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "parameters", version: "1" },
		paths: {
			"/search": {
				parameters: [{ name: "q", in: "query", required: true }],
				get: {
					parameters: [{ name: "q", in: "query", required: false }],
					responses: { "200": { description: "ok" } },
				},
			},
		},
	});

	assert.deepEqual(
		summary.endpoints[0]?.parameters.map((parameter) => ({ name: parameter.name, required: parameter.required })),
		[{ name: "q", required: false }],
	);
});

test("跳过引用未定义或不支持安全方案的接口", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "security", version: "1" },
		paths: {
			"/ok": { get: { responses: { "200": { description: "ok" } } } },
			"/missing": { get: { security: [{ missing: [] }], responses: { "200": { description: "ok" } } } },
			"/tls": { get: { security: [{ tls: [] }], responses: { "200": { description: "ok" } } } },
			"/custom": { get: { security: [{ custom: [] }], responses: { "200": { description: "ok" } } } },
		},
		components: {
			securitySchemes: {
				tls: { type: "mutualTLS" },
				custom: { type: "custom" },
			},
		},
	});

	assert.deepEqual(summary.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`), ["GET /ok"]);
	assert.deepEqual(summary.skipped.map((entry) => entry.target), ["GET /missing", "GET /tls", "GET /custom"]);
	assert.match(summary.skipped[0]?.reason ?? "", /安全方案未定义：missing/);
	assert.match(summary.skipped[1]?.reason ?? "", /mutualTLS/);
	assert.match(summary.skipped[2]?.reason ?? "", /不支持的安全方案类型：custom/);
});

test("拒绝不受支持的 OpenAPI 版本", () => {
	assert.throws(
		() => parseOpenApi({ openapi: "2.0", info: { title: "old", version: "1" }, paths: {} }),
		/只支持 OpenAPI 3.x/,
	);
});

test("没有可执行接口时列出跳过原因", () => {
	assert.throws(
		() => parseOpenApi({
			openapi: "3.0.3",
			info: { title: "empty", version: "1" },
			paths: { "/upload": { post: { requestBody: { content: { "application/xml": { schema: { type: "object" } } } }, responses: { "200": { description: "ok" } } } } },
		}),
		/没有可执行的 HTTP 接口：POST \/upload（.*application\/xml.*）/,
	);
});

test("继承根级安全要求并保留匿名访问选项", () => {
	const summary = parseOpenApi({
		openapi: "3.0.3",
		info: { title: "secured", version: "1" },
		security: [{ apiKey: [] }],
		components: {
			securitySchemes: { apiKey: { type: "apiKey", in: "query", name: "key" } },
		},
		paths: {
			"/private": { get: { responses: { "200": { description: "ok" } } } },
			"/optional": { get: { security: [{}, { apiKey: [] }], responses: { "200": { description: "ok" } } } },
		},
	});

	assert.deepEqual(summary.endpoints[0]?.security, [["apiKey"]]);
	assert.deepEqual(summary.endpoints[1]?.security, [[], ["apiKey"]]);
	assert.deepEqual(summary.securitySchemes.apiKey, { kind: "api_key", location: "query", name: "key" });
});

function asObject(value: JsonValue | undefined, label: string): Record<string, JsonValue> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} 不是对象`);
	}
	return value;
}
