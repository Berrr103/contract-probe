import assert from "node:assert/strict";
import test from "node:test";

import { UsageError, parseArgv } from "../src/cli/args.ts";

test("没有参数或 help 返回帮助，而不是报错", () => {
	assert.deepEqual(parseArgv([]), { command: "help" });
	assert.deepEqual(parseArgv(["--help"]), { command: "help" });
	assert.deepEqual(parseArgv(["help"]), { command: "help" });
});

test("inspect 只需要 --spec，quiet 是开关而不是取值", () => {
	assert.deepEqual(parseArgv(["inspect", "--spec", "api.json"]), {
		command: "inspect",
		spec: "api.json",
		quiet: false,
	});
	assert.deepEqual(parseArgv(["inspect", "--spec", "api.json", "--quiet"]), {
		command: "inspect",
		spec: "api.json",
		quiet: true,
	});
	assert.deepEqual(parseArgv(["inspect", "--spec", "api.json", "--base-url", "https://staging.example.com"]), {
		command: "inspect",
		spec: "api.json",
		baseUrl: "https://staging.example.com",
		quiet: false,
	});
});

test("run 解析出计划、覆盖地址和两个输出路径", () => {
	assert.deepEqual(
		parseArgv([
			"run",
			"--spec", "api.json",
			"--plan", "plan.json",
			"--base-url", "http://127.0.0.1:8080",
			"--timeout", "2500",
			"--json", "out/result.json",
			"--html", "out/report.html",
		]),
		{
			command: "run",
			spec: "api.json",
			plan: "plan.json",
			baseUrl: "http://127.0.0.1:8080",
			timeoutMs: 2500,
			jsonOut: "out/result.json",
			htmlOut: "out/report.html",
			quiet: false,
			readOnly: false,
		},
	);
});

test("preview 只校验计划，run 和 test 支持只读开关", () => {
	assert.deepEqual(parseArgv(["preview", "--spec", "api.json", "--plan", "plan.json"]), {
		command: "preview",
		spec: "api.json",
		plan: "plan.json",
		quiet: false,
	});
	const run = parseArgv(["run", "--spec", "api.json", "--plan", "plan.json", "--read-only"]);
	assert.equal(run.command === "run" ? run.readOnly : false, true);
	const modeled = parseArgv(
		["test", "--spec", "api.json", "--goal", "只读检查", "--model", "m", "--read-only"],
		{ CONTRACT_PROBE_API_KEY: "secret" },
	);
	assert.equal(modeled.command === "test" ? modeled.readOnly : false, true);
});

test("test 支持离线计划，也支持模型加密钥", () => {
	const offline = parseArgv(["test", "--spec", "api.json", "--goal", "检测退款", "--plan", "p.json"]);
	assert.equal(offline.command, "test");
	if (offline.command !== "test") return;
	assert.equal(offline.plan, "p.json");
	assert.equal(offline.goal, "检测退款");

	const modeled = parseArgv(
		["test", "--spec", "api.json", "--goal", "检测退款", "--model", "deepseek-chat", "--max-attempts", "4"],
		{ CONTRACT_PROBE_API_KEY: "sk-test" },
	);
	if (modeled.command !== "test") throw new Error("应当是 test 命令");
	assert.equal(modeled.model, "deepseek-chat");
	assert.equal(modeled.apiKey, "sk-test");
	assert.equal(modeled.maxAttempts, 4);
});

test("模型密钥按项目变量、DeepSeek、OpenAI 的顺序回退", () => {
	const fromDeepseek = parseArgv(["test", "--spec", "s.json", "--goal", "g", "--model", "m"], {
		DEEPSEEK_API_KEY: "sk-deepseek",
		OPENAI_API_KEY: "sk-openai",
	});
	assert.equal(fromDeepseek.command === "test" ? fromDeepseek.apiKey : undefined, "sk-deepseek");
});

test("缺少必要参数时给出可执行的用法错误", () => {
	assert.throws(() => parseArgv(["inspect"]), (error: unknown) => error instanceof UsageError);
	assert.throws(() => parseArgv(["run", "--spec", "s.json"]), /需要 --plan/);
	assert.throws(() => parseArgv(["test", "--spec", "s.json", "--goal", "g"]), /--plan.*--model/s);
});

test("未知命令、未知选项、缺值和重复选项都报错", () => {
	assert.throws(() => parseArgv(["deploy"]), /未知命令/);
	assert.throws(() => parseArgv(["--verbose"]), /未知选项/);
	assert.throws(() => parseArgv(["inspect", "--spec", "s.json", "--plan", "p.json"]), /不支持选项/);
	assert.throws(() => parseArgv(["inspect", "--spec"]), /需要一个值/);
	assert.throws(() => parseArgv(["inspect", "--spec", "a", "--spec", "b"]), /只能出现一次/);
	assert.throws(() => parseArgv(["inspect", "stray"]), /无法识别的参数/);
});

test("数字选项必须是正数", () => {
	assert.throws(() => parseArgv(["run", "--spec", "s", "--plan", "p", "--timeout", "0"]), /必须是正数/);
	assert.throws(() => parseArgv(["run", "--spec", "s", "--plan", "p", "--timeout", "abc"]), /必须是正数/);
});
