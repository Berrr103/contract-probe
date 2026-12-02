import assert from "node:assert/strict";
import type { Server } from "node:http";
import path from "node:path";
import test from "node:test";

import { loadDefectCatalog } from "../src/defect-catalog.ts";
import { createDemoApiServer } from "../src/demo-api.ts";
import type { DemoDefect } from "../src/demo-api.ts";
import { executePlan } from "../src/executor.ts";
import { loadTestPlan } from "../src/plan-loader.ts";

// The catalog in eval/defects.json is the single source of truth for every switchable defect.
const catalog = await loadDefectCatalog(path.resolve("."));

for (const entry of catalog.defects) {
	test(`${entry.name}：正常服务通过`, async (context) => {
		const { baseUrl, server } = await startDemoApi();
		context.after(() => closeServer(server));
		const plan = await loadTestPlan(path.resolve(entry.plan));

		const run = await executePlan(plan, { baseUrl });

		assert.equal(run.passed, true);
	});

	test(`${entry.name}：对应缺陷打开后被发现`, async (context) => {
		const { baseUrl, server } = await startDemoApi(new Set([entry.id]));
		context.after(() => closeServer(server));
		const plan = await loadTestPlan(path.resolve(entry.plan));

		const run = await executePlan(plan, { baseUrl });

		assert.equal(run.passed, false);
		assert.equal(run.steps.at(-1)?.passed, false);
	});
}

test("缺陷目录覆盖 12 个缺陷，其中至少 4 个需要跨步骤", () => {
	assert.equal(catalog.defects.length, 12);
	assert.ok(catalog.defects.filter((entry) => entry.category === "cross-step").length >= 4);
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
