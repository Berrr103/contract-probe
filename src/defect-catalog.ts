import { readFile } from "node:fs/promises";
import path from "node:path";

import type { DemoDefect } from "./demo-api.ts";

/** One ground-truth entry: a switchable defect, the plan that detects it, and the endpoint it lives on. */
export type DefectEntry = {
	id: DemoDefect;
	name: string;
	category: "single-step" | "cross-step";
	/** Plan path relative to the project root. */
	plan: string;
	endpoint: { method: string; path: string };
	truth: string;
};

export type DefectCatalog = {
	version: number;
	description: string;
	defects: DefectEntry[];
};

/** Load the ground-truth defect list from eval/defects.json under the project root. */
export async function loadDefectCatalog(projectRoot: string): Promise<DefectCatalog> {
	const raw: unknown = JSON.parse(await readFile(path.join(projectRoot, "eval", "defects.json"), "utf8"));
	if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { defects?: unknown }).defects)) {
		throw new Error("eval/defects.json 缺少 defects 数组");
	}
	return raw as DefectCatalog;
}
