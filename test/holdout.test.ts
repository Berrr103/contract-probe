import assert from "node:assert/strict";
import test from "node:test";

import { renderHoldoutEvaluation, runHoldoutEvaluation } from "../eval/holdout/run.ts";

test("第三方 holdout 快照、版本和测量基线保持冻结", async () => {
	const evaluation = await runHoldoutEvaluation();
	assert.equal(evaluation.results.length, 3);
	assert.equal(new Set(evaluation.results.map((result) => result.spec.vendor)).size, 3);
	assert.deepEqual(evaluation.results.map((result) => result.mismatch), [undefined, undefined, undefined]);
	assert.equal(evaluation.results.filter((result) => result.profile !== undefined).length, 2);
	assert.equal(evaluation.results.reduce((sum, result) => sum + result.operations, 0), 52);
	assert.equal(evaluation.results.reduce((sum, result) => sum + (result.profile?.plan.accepted ?? 0), 0), 4);
});

test("holdout 报告明确区分泛化评测与缺陷检出率", async () => {
	const markdown = renderHoldoutEvaluation(await runHoldoutEvaluation());
	assert.match(markdown, /整份规范可解析 2\/3/);
	assert.match(markdown, /按预期拒绝/);
	assert.match(markdown, /不代表第三方服务的缺陷检出率/);
	assert.doesNotMatch(markdown, /基线漂移/);
});
