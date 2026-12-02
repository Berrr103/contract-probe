import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { renderSummary } from "./summary.ts";
import type { StoredRun } from "./summary.ts";

/** Rerender a saved model-eval summary without calling any model: node eval/recompute-summary.ts <runs.json> */
const runsFile = process.argv[2];
if (runsFile === undefined) {
	console.error("用法：node eval/recompute-summary.ts <eval/results/<stamp>/runs.json>");
	process.exitCode = 2;
} else {
	const resolved = path.resolve(runsFile);
	const records = JSON.parse(await readFile(resolved, "utf8")) as StoredRun[];
	const models = [...new Set(records.map((record) => record.model))];
	const summary = renderSummary(records, models);
	const outputPath = path.join(path.dirname(resolved), "summary.md");
	await writeFile(outputPath, summary, "utf8");
	console.log(summary);
	console.log(`已写入 ${outputPath}`);
}
