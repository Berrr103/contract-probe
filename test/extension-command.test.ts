import assert from "node:assert/strict";
import test from "node:test";

import {
	ApiTestCommandUsageError,
	parseApiTestCommandArgs,
} from "../src/extension-command.ts";

test("Pi 命令支持规范路径、目标地址、只读模式和带空格路径", () => {
	assert.deepEqual(
		parseApiTestCommandArgs('--spec "docs/public api.json" --base-url https://staging.example.com/api --read-only 检查订单'),
		{
			goal: "检查订单",
			readOnly: true,
			spec: "docs/public api.json",
			baseUrl: "https://staging.example.com/api",
		},
	);
});

test("Pi 命令选项可以放在目标后面，-- 可结束选项解析", () => {
	assert.deepEqual(parseApiTestCommandArgs("检查退款 --spec api.json"), {
		goal: "检查退款",
		readOnly: false,
		spec: "api.json",
	});
	assert.deepEqual(parseApiTestCommandArgs("-- --read-only 是目标文本"), {
		goal: "--read-only 是目标文本",
		readOnly: false,
	});
});

test("Pi 命令拒绝未知、重复、缺值和未闭合参数", () => {
	assert.throws(() => parseApiTestCommandArgs("--unknown x 目标"), ApiTestCommandUsageError);
	assert.throws(() => parseApiTestCommandArgs("--spec a --spec b 目标"), /只能出现一次/);
	assert.throws(() => parseApiTestCommandArgs("--base-url --read-only 目标"), /需要一个值/);
	assert.throws(() => parseApiTestCommandArgs('--spec "a b 目标'), /引号没有闭合/);
});

test("Pi Base URL 覆盖只接受不含凭据、查询和 fragment 的绝对 HTTP URL", () => {
	for (const value of [
		"relative/path",
		"ftp://example.com",
		"https://user:secret@example.com",
		"https://example.com?token=secret",
		"https://example.com#section",
		"https://{tenant}.example.com",
	]) {
		assert.throws(() => parseApiTestCommandArgs(`--base-url ${value} 目标`), ApiTestCommandUsageError);
	}
});
