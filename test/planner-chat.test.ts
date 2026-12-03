import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import test from "node:test";

import {
	chatCompletion,
	extractJsonObject,
	parseJsonObject,
} from "../src/planner/chat.ts";

test("模型客户端发送 OpenAI 兼容请求并读取文本、usage 和显式参数", async (t) => {
	let captured: { url?: string; authorization?: string; body?: unknown } = {};
	const baseUrl = await startServer(t, async (request, response) => {
		captured = {
			url: request.url,
			authorization: request.headers.authorization,
			body: JSON.parse(await readBody(request)) as unknown,
		};
		json(response, 200, {
			choices: [{ message: { content: '{"name":"plan"}' } }],
			usage: { prompt_tokens: 12, completion_tokens: 7 },
		});
	});

	const result = await chatCompletion({
		baseUrl: `${baseUrl}/v1/`,
		apiKey: "sk-local",
		model: "test-model",
		messages: [{ role: "user", content: "生成计划" }],
		temperature: 0.2,
		maxTokens: 321,
	});

	assert.deepEqual(result, { text: '{"name":"plan"}', inputTokens: 12, outputTokens: 7 });
	assert.equal(captured.url, "/v1/chat/completions");
	assert.equal(captured.authorization, "Bearer sk-local");
	assert.deepEqual(captured.body, {
		model: "test-model",
		messages: [{ role: "user", content: "生成计划" }],
		temperature: 0.2,
		max_tokens: 321,
		stream: false,
	});
});

test("模型客户端兼容 content parts，并忽略非文本 part", async (t) => {
	const baseUrl = await startServer(t, (_request, response) => json(response, 200, {
		choices: [{ message: { content: [{ text: "第一段" }, { image: "ignored" }, { text: "第二段" }] } }],
	}));

	const result = await chatCompletion({
		baseUrl,
		apiKey: "key",
		model: "model",
		messages: [],
	});
	assert.deepEqual(result, { text: "第一段第二段" });
});

test("模型客户端保留有限的供应商错误，并拒绝非法成功响应", async (t) => {
	const errorUrl = await startServer(t, (_request, response) => {
		response.writeHead(429, { "content-type": "text/plain" });
		response.end(`rate limited ${"x".repeat(600)}`);
	});
	await assert.rejects(
		() => complete(errorUrl),
		(error: unknown) => error instanceof Error
			&& error.message.includes("HTTP 429")
			&& error.message.length < 560,
	);

	const invalidJsonUrl = await startServer(t, (_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("not-json");
	});
	await assert.rejects(() => complete(invalidJsonUrl), /返回的不是 JSON/);

	const missingChoiceUrl = await startServer(t, (_request, response) => json(response, 200, { choices: [] }));
	await assert.rejects(() => complete(missingChoiceUrl), /缺少 choices\[0\]\.message/);

	const emptyUrl = await startServer(t, (_request, response) => json(response, 200, {
		choices: [{ message: { content: [] } }],
	}));
	await assert.rejects(() => complete(emptyUrl), /返回了空内容/);
});

test("模型客户端把连接或取消失败归类为模型服务连接错误", async () => {
	const controller = new AbortController();
	controller.abort(new Error("cancelled"));
	await assert.rejects(
		() => chatCompletion({
			baseUrl: "http://127.0.0.1:1",
			apiKey: "key",
			model: "model",
			messages: [],
			signal: controller.signal,
		}),
		/无法连接模型服务/,
	);
});

test("JSON 提取器处理代码围栏、字符串花括号与错误输出", () => {
	const expected = { text: '} and "quoted"', nested: { ok: true } };
	const json = JSON.stringify(expected);
	const output = `说明\n\`\`\`json\n${json}\n\`\`\`\n尾部`;
	assert.equal(extractJsonObject(output), json);
	assert.deepEqual(parseJsonObject(output), expected);
	assert.throws(() => extractJsonObject("没有对象"), /没有 JSON 对象/);
	assert.throws(() => extractJsonObject('{"open":true'), /没有闭合/);
	assert.throws(() => parseJsonObject("{broken}"), /JSON 无法解析/);
});

function complete(baseUrl: string) {
	return chatCompletion({ baseUrl, apiKey: "key", model: "model", messages: [] });
}

async function startServer(
	t: { after(callback: () => Promise<void>): void },
	handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<string> {
	const server = createServer((request, response) => {
		Promise.resolve(handler(request, response)).catch((error: unknown) => {
			response.writeHead(500);
			response.end(error instanceof Error ? error.message : String(error));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close((error) => error ? reject(error) : resolve());
	}));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	return `http://127.0.0.1:${address.port}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, value: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(value));
}
