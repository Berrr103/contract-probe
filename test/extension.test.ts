import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { API_FLOW_STATE_ENTRY } from "../src/workflow-state.ts";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
type ToolRunner = { execute: (...args: unknown[]) => Promise<unknown> };

// src/extension.ts renders its status line through @earendil-works/pi-tui, a host package that a plain
// `npm ci` does not install. When it is absent these host-integration tests are skipped instead of
// failing the whole suite, so the remaining tests still run on a clean checkout and in CI.
const hostModule = await import("../src/extension.ts").then((module) => module, () => undefined);
const skipHost = hostModule === undefined ? "未安装 @earendil-works/pi-tui，跳过宿主集成测试" : false;
const registerExtension = (api: ExtensionAPI): void => {
	if (hostModule === undefined) throw new Error("宿主包缺失时不应执行该测试");
	hostModule.default(api);
};

test("Extension 注册命令和三个工具，并由 /api-test 启动当前 Pi Turn", { skip: skipHost }, async () => {
	const commands = new Map<string, CommandHandler>();
	const toolNames: string[] = [];
	const entries: { customType: string; data: unknown }[] = [];
	const userMessages: string[] = [];
	const api = {
		on: () => () => undefined,
		registerCommand: (name: string, options: { handler: CommandHandler }) => {
			commands.set(name, options.handler);
		},
		registerTool: (tool: { name: string }) => toolNames.push(tool.name),
		registerEntryRenderer: () => undefined,
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
		sendUserMessage: (content: string) => userMessages.push(content),
	} as unknown as ExtensionAPI;

	registerExtension(api);

	assert.deepEqual(toolNames, ["inspect_api_spec", "execute_api_test", "submit_api_diagnosis"]);
	const command = commands.get("api-test");
	assert.ok(command);
	const context = {
		cwd: path.resolve("."),
		isIdle: () => true,
		ui: { notify: () => undefined },
	} as unknown as ExtensionCommandContext;
	await command("--spec demo/openapi.json --base-url https://staging.example.com/api --read-only 检测超额退款", context);

	assert.equal(entries[0]?.customType, API_FLOW_STATE_ENTRY);
	assert.deepEqual(entries[0]?.data, {
		version: 5,
		goal: "检测超额退款",
		specPath: path.resolve("demo/openapi.json"),
		baseUrlOverride: "https://staging.example.com/api",
		readOnly: true,
		runs: [],
	});
	assert.match(userMessages[0] ?? "", /inspect_api_spec/);
	assert.match(userMessages[0] ?? "", /检测超额退款/);
	assert.match(userMessages[0] ?? "", /https:\/\/staging\.example\.com\/api/);
});

test("提交最终诊断后 execute_api_test 不再发送真实请求", { skip: skipHost }, async (t) => {
	let requests = 0;
	const server = createServer((_request, response) => {
		requests += 1;
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ ok: true }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("测试服务器没有 TCP 地址");
	const baseUrl = `http://127.0.0.1:${address.port}`;
	const cwd = await mkdtemp(path.join(tmpdir(), "apiflow-extension-"));
	t.after(async () => {
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		await rm(cwd, { recursive: true, force: true });
	});
	await writeFile(path.join(cwd, "openapi.json"), JSON.stringify({
		openapi: "3.0.3",
		info: { title: "probe", version: "1" },
		servers: [{ url: baseUrl }],
		paths: { "/ping": { get: { responses: { "200": { description: "ok" } } } } },
	}), "utf8");

	const commands = new Map<string, CommandHandler>();
	const tools = new Map<string, ToolRunner>();
	const api = {
		on: () => () => undefined,
		registerCommand: (name: string, options: { handler: CommandHandler }) => {
			commands.set(name, options.handler);
		},
		registerTool: (tool: { name: string }) => {
			tools.set(tool.name, tool as unknown as ToolRunner);
		},
		registerEntryRenderer: () => undefined,
		appendEntry: () => undefined,
		sendUserMessage: () => undefined,
	} as unknown as ExtensionAPI;
	registerExtension(api);

	const command = commands.get("api-test");
	const inspect = tools.get("inspect_api_spec");
	const execute = tools.get("execute_api_test");
	const diagnose = tools.get("submit_api_diagnosis");
	assert.ok(command && inspect && execute && diagnose);
	const context = {
		cwd,
		isIdle: () => true,
		ui: { notify: () => undefined },
	} as unknown as ExtensionCommandContext;
	await command("探测 ping", context);
	await inspect.execute("inspect", {});
	const plan = {
		name: "ping",
		// A passed diagnosis needs a field assertion on a JSON response, not only a status code.
		steps: [{
			id: "ping",
			method: "GET",
			path: "/ping",
			assertions: [
				{ kind: "status", expected: 200 },
				{ kind: "field_equals", path: "$.ok", expected: true },
			],
		}],
	};
	await execute.execute("first", plan);
	await diagnose.execute("diagnosis", { kind: "passed", analysis: "通过" });

	await assert.rejects(() => execute.execute("late", plan), /已经提交最终诊断/);
	assert.equal(requests, 1);
});

test("写计划必须确认，取消确认时不发送请求", { skip: skipHost }, async () => {
	const commands = new Map<string, CommandHandler>();
	const tools = new Map<string, ToolRunner>();
	const api = {
		on: () => () => undefined,
		registerCommand: (name: string, options: { handler: CommandHandler }) => commands.set(name, options.handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as unknown as ToolRunner),
		registerEntryRenderer: () => undefined,
		appendEntry: () => undefined,
		sendUserMessage: () => undefined,
	} as unknown as ExtensionAPI;
	registerExtension(api);

	const command = commands.get("api-test");
	const inspect = tools.get("inspect_api_spec");
	const execute = tools.get("execute_api_test");
	assert.ok(command && inspect && execute);
	await command("注册用户", {
		cwd: path.resolve("."),
		isIdle: () => true,
		ui: { notify: () => undefined },
	} as unknown as ExtensionCommandContext);
	await inspect.execute("inspect", {});

	let confirms = 0;
	const plan = {
		name: "注册用户",
		steps: [{
			id: "register",
			method: "POST",
			path: "/users",
			body: { email: "preview@example.com", password: "secret" },
			assertions: [
				{ kind: "status", expected: 201 },
				{ kind: "field_exists", path: "$.id" },
			],
		}],
	};
	await assert.rejects(
		() => execute.execute("execute", plan, undefined, undefined, {
			hasUI: true,
			ui: {
				confirm: async (_title: string, message: string) => {
					confirms += 1;
					assert.match(message, /\[写\] POST \/users/);
					assert.doesNotMatch(message, /secret/);
					return false;
				},
			},
		}),
		/用户取消.*未发送任何请求/,
	);
	assert.equal(confirms, 1);
});
