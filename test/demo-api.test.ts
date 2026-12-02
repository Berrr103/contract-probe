import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { createDemoApiServer } from "../src/demo-api.ts";
import type { DemoDefect } from "../src/demo-api.ts";

test("Demo API 默认拒绝四种已知错误行为", async (context) => {
	const { baseUrl, server } = await startDemoApi();
	context.after(() => closeServer(server));

	assert.equal((await post(baseUrl, "/users", { email: "invalid", password: "123456" })).status, 400);
	assert.equal((await post(baseUrl, "/login", { email: "alice@example.com", password: "wrong" })).status, 401);

	const aliceToken = await login(baseUrl, "alice@example.com", "correct-password");
	const bobToken = await login(baseUrl, "bob@example.com", "bob-password");
	assert.equal((await get(baseUrl, "/orders/order-1", bobToken)).status, 403);
	assert.equal((await post(baseUrl, "/orders/order-1/refund", { amount: 150 }, aliceToken)).status, 400);
});

test("Demo API 可以独立打开四个预埋缺陷", async (context) => {
	const defects = new Set<DemoDefect>([
		"accept-invalid-email",
		"accept-wrong-password",
		"allow-cross-user-order-read",
		"allow-excessive-refund",
	]);
	const { baseUrl, server } = await startDemoApi(defects);
	context.after(() => closeServer(server));

	assert.equal((await post(baseUrl, "/users", { email: "invalid", password: "123456" })).status, 201);
	assert.equal((await post(baseUrl, "/login", { email: "alice@example.com", password: "wrong" })).status, 200);

	const aliceToken = await login(baseUrl, "alice@example.com", "wrong");
	const bobToken = await login(baseUrl, "bob@example.com", "bob-password");
	assert.equal((await get(baseUrl, "/orders/order-1", bobToken)).status, 200);
	assert.equal((await post(baseUrl, "/orders/order-1/refund", { amount: 150 }, aliceToken)).status, 200);
});

async function startDemoApi(defects = new Set<DemoDefect>()): Promise<{ baseUrl: string; server: Server }> {
	const server = createDemoApiServer({ defects });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Demo API 没有 TCP 地址");
	return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	});
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
	const response = await post(baseUrl, "/login", { email, password });
	const body: unknown = await response.json();
	if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("登录响应不是对象");
	const token = (body as Record<string, unknown>).token;
	if (typeof token !== "string") throw new Error("登录响应没有 token");
	return token;
}

function get(baseUrl: string, path: string, token: string): Promise<Response> {
	return fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

function post(baseUrl: string, path: string, body: Record<string, JsonPrimitive>, token?: string): Promise<Response> {
	return fetch(`${baseUrl}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});
}

type JsonPrimitive = boolean | number | string | null;
