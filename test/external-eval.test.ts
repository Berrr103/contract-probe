import assert from "node:assert/strict";
import test from "node:test";

import { renderExternalEvaluation } from "../eval/external/run.ts";

test("第三方服务评测报告记录来源和只读结果", () => {
	const report = renderExternalEvaluation({
		service: "Swagger Petstore",
		repository: "https://github.com/swagger-api/swagger-petstore",
		specSource: "https://petstore3.swagger.io/api/v3/openapi.json",
		specVersion: "1.0.27",
		specSha256: "deadbeef",
		baseUrl: "https://petstore3.swagger.io/api/v3",
		runAt: "2026-12-02T00:00:00.000Z",
		operations: 19,
		results: [
			{ name: "正常", steps: 1, passed: true, failure: "-" },
			{ name: "失败", steps: 2, passed: false, failure: "read（assertion_failure）" },
		],
	});

	assert.match(report, /只读场景通过 1\/2，失败 1\/2/);
	assert.match(report, /\| 正常 \| 1 \| 通过 \|/);
	assert.match(report, /\| 失败 \| 2 \| 失败 \| read/);
});
