import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	checkExpectation,
	classifySkip,
	countOperations,
	profileSpec,
	readExpectation,
	sampleStatus,
	synthesizePlan,
} from "../src/compat.ts";
import { parseOpenApi } from "../src/openapi-parser.ts";

const FEATURES = fileURLToPath(new URL("../compat/features/", import.meta.url));

test("跳过原因被分成可统计的类别", () => {
	assert.equal(classifySkip({ target: "/x", reason: "不支持的 $ref：https://example.com/a.json" }), "remote_ref");
	assert.equal(classifySkip({ target: "/x", reason: "$ref 指向不存在的节点：#/components/schemas/X" }), "broken_ref");
	assert.equal(classifySkip({ target: "HEAD /x", reason: "不支持的 HTTP 方法" }), "http_method");
	assert.equal(classifySkip({ target: "POST /x", reason: "paths./x.post.requestBody 的请求体不受支持：application/xml" }), "media_type");
	assert.equal(classifySkip({ target: "GET /x", reason: "paths./x.get.parameters[0].in 不受支持：body" }), "parameter");
	assert.equal(classifySkip({ target: "GET /x", reason: "paths./x.get.responses 至少需要一个响应" }), "responses");
	assert.equal(classifySkip({ target: "GET /x", reason: "mutualTLS 需要客户端证书，执行器不支持" }), "security");
	assert.equal(classifySkip({ target: "GET /x", reason: "安全方案未定义：oauth" }), "security");
	assert.equal(classifySkip({ target: "/x", reason: "paths./x 必须是对象" }), "path_item");
});

test("统计操作数时忽略非路径键和 vendor 扩展", () => {
	const document = {
		openapi: "3.0.3",
		paths: {
			"/a": { get: {}, post: {}, "x-spring-paginated": true },
			"/b": { delete: {} },
			"x-tag-groups": { name: "tag" },
		},
	};
	assert.deepEqual(countOperations(document), { paths: 2, operations: 3 });
	assert.deepEqual(countOperations({}), { paths: 0, operations: 0 });
});

test("合成计划时把四种参数位置都写进请求", async () => {
	const document = await load("path-level-parameters.json");
	const api = parseOpenApi(document);
	const plan = synthesizePlan(api.endpoints[0]!, api);
	const step = plan.steps[0]!;

	assert.match(step.path, /^\/items\/[^/]+\?page=/);
	assert.equal(step.headers?.["X-Tenant"], "contract-probe");
	assert.match(step.headers?.cookie ?? "", /session=/);
	assert.deepEqual(step.assertions, [{ kind: "status", expected: 200 }]);
});

test("数值型请求体避开 schema 的下界", async () => {
	const document = await load("path-level-parameters.json");
	const api = parseOpenApi(document);
	const plan = synthesizePlan(api.endpoints[0]!, api);
	// page 的 schema 是 integer、minimum 1，合出来的值必须满足它。
	assert.match(plan.steps[0]!.path, /page=1$/);
});

test("状态码优先取第一个 2xx", () => {
	assert.equal(sampleStatus({
		method: "POST",
		path: "/x",
		security: [],
		parameters: [],
		responses: [
			{ status: "default", description: "err" },
			{ status: "400", description: "bad" },
			{ status: "201", description: "created" },
		],
	}), 201);
	assert.equal(sampleStatus({
		method: "GET",
		path: "/x",
		security: [],
		parameters: [],
		responses: [{ status: "default", description: "err" }],
	}), 200);
});

test("profileSpec 把跳过计入分类并保留计划失败的原因", async () => {
	const document = await load("remote-ref.json");
	const profile = profileSpec({ document, summary: parseOpenApi(document) });
	assert.equal(profile.endpoints, 1);
	assert.equal(profile.skipped, 1);
	assert.equal(profile.skipByCategory.remote_ref, 1);
	assert.equal(profile.coverage, 0.5);
	assert.equal(profile.openapiVersion, "3.0.3");
});

test("声明与实测不符时被指出，而不是被吞掉", async () => {
	const document = await load("unsupported-methods.json");
	const profile = profileSpec({ document, summary: parseOpenApi(document) });
	assert.equal(checkExpectation(profile, { endpoints: 1, skipped: { http_method: 3 }, plan: "all" }), undefined);
	assert.match(checkExpectation(profile, { endpoints: 2 }) ?? "", /可执行接口应为 2/);
	assert.match(checkExpectation(profile, { skipped: { http_method: 2 } }) ?? "", /http_method 跳过数应为 2/);
	// 未在声明里列出的分类必须为零，避免新的跳过原因悄悄混进总数。
	assert.notEqual(checkExpectation(profile, { skipped: { remote_ref: 1 } }), undefined);
});

test("每个特性夹具都符合它自己声明的期望", async () => {
	const files = (await readdir(FEATURES)).filter((name) => name.endsWith(".json")).sort();
	assert.ok(files.length >= 8, `特性夹具太少：${files.join(", ")}`);

	for (const name of files) {
		const document = await load(name);
		const expectation = readExpectation(document);
		assert.notEqual(expectation, undefined, `${name} 缺少 x-contract-probe 声明`);

		if (expectation?.parse === "rejected") {
			assert.throws(() => parseOpenApi(document), Error, `${name} 声明为不可解析，但解析成功了`);
			continue;
		}
		const profile = profileSpec({ document, summary: parseOpenApi(document) });
		assert.equal(checkExpectation(profile, expectation ?? {}), undefined, `${name} 与声明不符`);
	}
});

async function load(name: string): Promise<unknown> {
	return JSON.parse(await readFile(path.join(FEATURES, name), "utf8"));
}
