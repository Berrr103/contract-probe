import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { executePlan, splitSetCookie } from "../src/executor.ts";
import type { TestPlan } from "../src/types.ts";

test("executes a stateful plan and passes a saved token to the next request", async (t) => {
	const server = createServer((request, response) => {
		response.setHeader("content-type", "application/json");

		if (request.method === "POST" && request.url === "/login") {
			response.end(JSON.stringify({ token: "alice-token", userId: "alice", profile: { first: 1, second: 2 } }));
			return;
		}

		if (
			request.method === "GET" &&
			request.url === "/orders/order-1" &&
			request.headers.authorization === "Bearer alice-token"
		) {
			response.end(JSON.stringify({ ownerId: "alice", refundAmount: 80 }));
			return;
		}

		response.statusCode = 404;
		response.end(JSON.stringify({ error: "not found" }));
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));

	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "stateful flow",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				body: { email: "alice@example.com", password: "correct-password" },
				save: { token: "$.token", ownerId: "$.userId" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_exists", path: "$.token" },
					{ kind: "field_equals", path: "$.profile", expected: { second: 2, first: 1 } },
				],
			},
			{
				id: "read-order",
				method: "GET",
				path: "/orders/order-1",
				headers: { authorization: "Bearer {{token}}" },
				assertions: [
					{ kind: "status", expected: 200 },
					{ kind: "field_equals", path: "$.ownerId", expected: "{{ownerId}}" },
					{ kind: "number_lte", path: "$.refundAmount", expected: 100 },
				],
			},
		],
	};

	const run = await executePlan(plan, { baseUrl: `http://127.0.0.1:${address.port}` });

	assert.equal(run.passed, true);
	assert.equal(run.plan.name, "stateful flow");
	assert.deepEqual(run.plan.steps[0]?.body, {
		email: "alice@example.com",
		password: "[REDACTED]",
	});
	assert.equal(run.steps.length, 2);
	assert.equal(run.steps[1]?.request.headers.authorization, "[REDACTED]");
	assert.deepEqual(run.steps[0]?.request.body, {
		email: "alice@example.com",
		password: "[REDACTED]",
	});
	assert.deepEqual(run.steps[0]?.response?.body, {
		token: "[REDACTED]",
		userId: "alice",
		profile: { first: 1, second: 2 },
	});
});

test("跨步骤保存 Cookie，遵循 Path，显式 Cookie 覆盖同名值且执行记录脱敏", async (t) => {
	const received: { path: string; cookie?: string }[] = [];
	const server = createServer((request, response) => {
		received.push({ path: request.url ?? "", ...(request.headers.cookie === undefined ? {} : { cookie: request.headers.cookie }) });
		response.setHeader("content-type", "application/json");
		if (request.url === "/api/login") {
			response.setHeader("set-cookie", ["sid=server-session; Path=/api; HttpOnly", "preference=server; Path=/api"]);
			response.end(JSON.stringify({ ok: true }));
			return;
		}
		if (request.url === "/api/private" && request.headers.cookie === "sid=server-session; preference=caller") {
			response.end(JSON.stringify({ authenticated: true }));
			return;
		}
		if (request.url === "/api/private" && request.headers.cookie === undefined) {
			response.statusCode = 401;
			response.end(JSON.stringify({ authenticated: false }));
			return;
		}
		if (request.url === "/outside" && request.headers.cookie === undefined) {
			response.end(JSON.stringify({ isolated: true }));
			return;
		}
		response.statusCode = 400;
		response.end(JSON.stringify({ error: "unexpected cookie" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	const baseUrl = `http://127.0.0.1:${address.port}`;
	const plan: TestPlan = {
		name: "cookie session",
		steps: [
			{ id: "login", method: "POST", path: "/api/login", assertions: [{ kind: "status", expected: 200 }] },
			{
				id: "private",
				method: "GET",
				path: "/api/private",
				headers: { cookie: "preference=caller" },
				assertions: [{ kind: "status", expected: 200 }, { kind: "field_equals", path: "$.authenticated", expected: true }],
			},
			{
				id: "outside",
				method: "GET",
				path: "/outside",
				assertions: [{ kind: "status", expected: 200 }, { kind: "field_equals", path: "$.isolated", expected: true }],
			},
		],
	};

	const run = await executePlan(plan, { baseUrl });

	assert.equal(run.passed, true);
	assert.deepEqual(received, [
		{ path: "/api/login" },
		{ path: "/api/private", cookie: "sid=server-session; preference=caller" },
		{ path: "/outside" },
	]);
	assert.equal(run.steps[1]?.request.headers.cookie, "[REDACTED]");

	const nextRun = await executePlan({
		name: "cookie isolation",
		steps: [{ id: "private", method: "GET", path: "/api/private", assertions: [{ kind: "status", expected: 401 }] }],
	}, { baseUrl });
	assert.equal(nextRun.passed, true);
	assert.deepEqual(received.at(-1), { path: "/api/private" });
});

test("splitSetCookie 在没有 Headers.getSetCookie 时按逗号拆开多个 cookie", () => {
	assert.deepEqual(splitSetCookie("sid=1; Path=/, pref=2; Path=/"), ["sid=1; Path=/", " pref=2; Path=/"]);
	// Expires 里的逗号不是 cookie 分隔符。
	assert.deepEqual(
		splitSetCookie("sid=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/"),
		["sid=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/"],
	);
});

test("stops after the first failed assertion", async (t) => {
	const server = createServer((_request, response) => {
		response.statusCode = 500;
		response.end("failed");
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "failure",
		steps: [
			{
				id: "expected-success",
				method: "GET",
				path: "/health",
				assertions: [{ kind: "status", expected: 200 }],
			},
			{
				id: "must-not-run",
				method: "GET",
				path: "/later",
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	};

	const run = await executePlan(plan, { baseUrl: `http://127.0.0.1:${address.port}` });

	assert.equal(run.passed, false);
	assert.equal(run.steps.length, 1);
	assert.equal(run.steps[0]?.assertions[0]?.passed, false);
	// 修订判定靠 plan.steps[i] 与 steps[i] 按索引对应，这里钉住这个不变量。
	assert.deepEqual(run.steps.map((step) => step.stepId), [run.plan.steps[0]?.id]);
});

test("断言配置异常时仍保留已经收到的 HTTP 响应", async (t) => {
	const server = createServer((_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ token: "secret-token" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	const plan: TestPlan = {
		name: "invalid assertion path",
		steps: [
			{
				id: "login",
				method: "POST",
				path: "/login",
				assertions: [{ kind: "field_exists", path: "token" }],
			},
		],
	};

	const run = await executePlan(plan, { baseUrl: `http://127.0.0.1:${address.port}` });

	assert.equal(run.steps[0]?.response?.status, 200);
	assert.deepEqual(run.steps[0]?.response?.body, { token: "[REDACTED]" });
	assert.equal(run.steps[0]?.outcome, "plan_error");
	if (run.steps[0]?.outcome !== "plan_error") throw new Error("预期计划错误");
	assert.match(run.steps[0].errorMessage, /不支持的 JSON Path/);
});

test("保留 OpenAPI Server URL 的路径前缀并脱敏查询凭据", async (t) => {
	const server = createServer((request, response) => {
		assert.equal(request.url, "/api/v1/health?key=secret-token");
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	const plan: TestPlan = {
		name: "server path",
		steps: [{
			id: "health",
			method: "GET",
			path: "/health?key=secret-token",
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	const run = await executePlan(plan, {
		baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
		sensitiveQueryNames: ["key"],
	});

	assert.equal(run.passed, true);
	assert.match(run.steps[0]?.request.url ?? "", /key=%5BREDACTED%5D/);
	// 持久化的 plan 副本也不能保留 query 凭据。
	assert.equal(run.plan.steps[0]?.path, "/health?key=%5BREDACTED%5D");
});

test("合并 base URL 和请求路径的查询参数", async (t) => {
	let receivedUrl = "";
	const server = createServer((request, response) => {
		receivedUrl = request.url ?? "";
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const run = await executePlan({
		name: "base query",
		steps: [{ id: "health", method: "GET", path: "/health?x=1", assertions: [{ kind: "status", expected: 200 }] }],
	}, { baseUrl: `http://127.0.0.1:${address.port}/api?tenant=one` });

	assert.equal(run.passed, true);
	assert.equal(receivedUrl, "/api/health?tenant=one&x=1");
});

test("Content-Type 为 JSON 时不会把同名业务字段当成二进制", async (t) => {
	const server = createServer((_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ kind: "binary", bytes: 1, contentType: "text/plain" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const run = await executePlan({
		name: "json shape",
		steps: [{
			id: "shape",
			method: "GET",
			path: "/shape",
			assertions: [{ kind: "field_equals", path: "$.kind", expected: "binary" }],
		}],
	}, { baseUrl: `http://127.0.0.1:${address.port}` });

	assert.equal(run.passed, true);
});

test("将连接失败分类为传输错误", async () => {
	const plan: TestPlan = {
		name: "offline",
		steps: [{ id: "offline", method: "GET", path: "/health", assertions: [{ kind: "status", expected: 200 }] }],
	};

	const run = await executePlan(plan, { baseUrl: "http://127.0.0.1:1", timeoutMs: 100 });

	assert.equal(run.steps[0]?.outcome, "transport_error");
});

test("外部 AbortSignal 会取消请求", async (t) => {
	const server = createServer((_request, response) => {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const run = await executePlan({
		name: "aborted",
		steps: [{ id: "health", method: "GET", path: "/health", assertions: [{ kind: "status", expected: 200 }] }],
	}, {
		baseUrl: `http://127.0.0.1:${address.port}`,
		signal: AbortSignal.abort(),
	});

	assert.equal(run.steps[0]?.outcome, "transport_error");
});

test("限制没有 Content-Length 的流式响应体", async (t) => {
	const server = createServer((_request, response) => {
		response.write("12345");
		response.end("67890");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	const plan: TestPlan = {
		name: "large response",
		steps: [{ id: "large", method: "GET", path: "/large", assertions: [{ kind: "status", expected: 200 }] }],
	};

	const run = await executePlan(plan, {
		baseUrl: `http://127.0.0.1:${address.port}`,
		maxResponseBytes: 5,
	});

	assert.equal(run.steps[0]?.outcome, "transport_error");
	if (run.steps[0]?.outcome !== "transport_error") throw new Error("预期响应限制错误");
	assert.match(run.steps[0].errorMessage, /超过 5 字节限制/);
});

test("按表单编码发送请求体", async (t) => {
	const received: { contentType?: string; body: string }[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		received.push({
			contentType: request.headers["content-type"],
			body: Buffer.concat(chunks).toString("utf8"),
		});
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ access_token: "token" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "form login",
		steps: [{
			id: "login",
			method: "POST",
			path: "/login",
			body: { username: "alice", password: "correct-password" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	const run = await executePlan(plan, {
		baseUrl: `http://127.0.0.1:${address.port}`,
		bodies: { login: { encoding: "form", mediaType: "application/x-www-form-urlencoded" } },
	});

	assert.equal(run.passed, true);
	assert.equal(received[0]?.contentType, "application/x-www-form-urlencoded");
	assert.equal(received[0]?.body, "username=alice&password=correct-password");
	// 记录里保留字段结构，不用编码后的字符串。
	assert.deepEqual(run.steps[0]?.request.body, { username: "alice", password: "[REDACTED]" });
});

test("表单请求体包含嵌套值时是计划错误，不发出请求", async () => {
	const plan: TestPlan = {
		name: "bad form",
		steps: [{
			id: "login",
			method: "POST",
			path: "/login",
			body: { username: "alice", profile: { city: "x" } },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};

	const run = await executePlan(plan, {
		baseUrl: "http://127.0.0.1:1",
		bodies: { login: { encoding: "form", mediaType: "application/x-www-form-urlencoded" } },
		timeoutMs: 100,
	});

	assert.equal(run.steps[0]?.outcome, "plan_error");
	if (run.steps[0]?.outcome !== "plan_error") throw new Error("预期计划错误");
	assert.match(run.steps[0].errorMessage, /表单字段必须是标量/);
});

test("按 multipart 发送合成文件零件", async (t) => {
	const received: { contentType?: string; body: string }[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		received.push({
			contentType: request.headers["content-type"],
			body: Buffer.concat(chunks).toString("utf8"),
		});
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "upload",
		steps: [{
			id: "upload",
			method: "POST",
			path: "/upload",
			// 计划里手写 Content-Type 时，执行器必须交给 fetch 生成带 boundary 的 header。
			headers: { "content-type": "multipart/form-data" },
			body: {
				note: "hello",
				file: { bytes: 16, filename: "avatar.png", contentType: "image/png" },
			},
			assertions: [
				{ kind: "status", expected: 200 },
				{ kind: "field_exists", path: "$.ok" },
			],
		}],
	};

	const run = await executePlan(plan, {
		baseUrl: `http://127.0.0.1:${address.port}`,
		bodies: { upload: { encoding: "multipart", mediaType: "multipart/form-data" } },
	});

	assert.equal(run.passed, true);
	assert.match(received[0]?.contentType ?? "", /^multipart\/form-data; boundary=/);
	assert.match(received[0]?.body ?? "", /name="note"\r\n\r\nhello/);
	assert.match(received[0]?.body ?? "", /name="file"; filename="avatar.png"\r\nContent-Type: image\/png/);
	assert.match(received[0]?.body ?? "", /a{16}/);
	// 记录里只有零件元信息，没有文件内容。
	assert.deepEqual(run.steps[0]?.request.body, {
		note: "hello",
		file: { bytes: 16, filename: "avatar.png", contentType: "image/png" },
	});
});

test("按原始字节和文本发送请求体", async (t) => {
	const received: { contentType?: string; bytes: number; body: string }[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		const buffer = Buffer.concat(chunks);
		received.push({
			contentType: request.headers["content-type"],
			bytes: buffer.byteLength,
			body: buffer.toString("utf8"),
		});
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const plan: TestPlan = {
		name: "raw",
		steps: [
			{
				id: "binary",
				method: "POST",
				path: "/binary",
				body: { bytes: 8 },
				assertions: [{ kind: "status", expected: 200 }],
			},
			{
				id: "text",
				method: "POST",
				path: "/text",
				body: "hello",
				assertions: [{ kind: "status", expected: 200 }],
			},
		],
	};

	const run = await executePlan(plan, {
		baseUrl: `http://127.0.0.1:${address.port}`,
		bodies: {
			binary: { encoding: "raw", mediaType: "application/octet-stream" },
			text: { encoding: "raw", mediaType: "text/plain" },
		},
	});

	assert.equal(run.passed, true);
	assert.deepEqual(received[0], { contentType: "application/octet-stream", bytes: 8, body: "aaaaaaaa" });
	assert.deepEqual(received[1], { contentType: "text/plain", bytes: 5, body: "hello" });
});

test("二进制响应只记录元信息，且只允许状态码断言", async (t) => {
	const server = createServer((_request, response) => {
		response.setHeader("content-type", "application/pdf");
		response.end("%PDF-1.4 invoice");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");

	const statusOnly: TestPlan = {
		name: "invoice",
		steps: [{ id: "invoice", method: "GET", path: "/invoice", assertions: [{ kind: "status", expected: 200 }] }],
	};
	const run = await executePlan(statusOnly, { baseUrl: `http://127.0.0.1:${address.port}` });
	assert.equal(run.passed, true);
	assert.deepEqual(run.steps[0]?.response?.body, {
		kind: "binary",
		bytes: 16,
		contentType: "application/pdf",
	});

	const fieldAssertion: TestPlan = {
		name: "invoice fields",
		steps: [{
			id: "invoice",
			method: "GET",
			path: "/invoice",
			assertions: [
				{ kind: "status", expected: 200 },
				{ kind: "field_exists", path: "$.id" },
			],
		}],
	};
	const failed = await executePlan(fieldAssertion, { baseUrl: `http://127.0.0.1:${address.port}` });
	assert.equal(failed.steps[0]?.outcome, "plan_error");
	if (failed.steps[0]?.outcome !== "plan_error") throw new Error("预期计划错误");
	assert.match(failed.steps[0].errorMessage, /只能断言状态码/);
	assert.equal(failed.steps[0].response?.status, 200);

	const savePlan: TestPlan = {
		name: "invoice metadata",
		steps: [{
			id: "invoice",
			method: "GET",
			path: "/invoice",
			save: { bytes: "$.bytes" },
			assertions: [{ kind: "status", expected: 200 }],
		}],
	};
	const saved = await executePlan(savePlan, { baseUrl: `http://127.0.0.1:${address.port}` });
	assert.equal(saved.steps[0]?.outcome, "plan_error");
	if (saved.steps[0]?.outcome !== "plan_error") throw new Error("预期计划错误");
	assert.match(saved.steps[0].errorMessage, /不能保存变量/);
});
