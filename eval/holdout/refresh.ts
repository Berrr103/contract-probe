import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Manifest = {
	dataset: string;
	frozenAt: string;
	specs: Array<{
		id: string;
		name: string;
		vendor: string;
		version: string;
		source: string;
		snapshot: string;
		sha256: string;
		expected: unknown;
	}>;
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST = path.join(ROOT, "eval", "holdout", "manifest.json");

/** Explicit maintenance command. CI never refreshes snapshots from the network. */
async function main(): Promise<void> {
	const manifest = JSON.parse(await readFile(MANIFEST, "utf8")) as Manifest;
	for (const spec of manifest.specs) {
		const response = await fetch(spec.source, {
			headers: { "user-agent": "ContractProbe holdout snapshot refresh" },
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new Error(`${spec.id} 下载失败：HTTP ${response.status}`);
		const text = await response.text();
		const document = JSON.parse(text) as Record<string, unknown>;
		const version = readVersion(document);
		if (version !== spec.version) {
			throw new Error(`${spec.id} 版本应为 ${spec.version}，下载内容为 ${version ?? "缺失"}`);
		}
		const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8");
		const target = path.join(ROOT, spec.snapshot);
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, bytes);
		spec.sha256 = createHash("sha256").update(bytes).digest("hex");
		process.stdout.write(`${spec.id} ${spec.sha256} ${bytes.length} bytes\n`);
	}
	manifest.frozenAt = new Date().toISOString().slice(0, 10);
	await writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	process.stdout.write("快照和 SHA-256 已更新；请人工检查差异并更新 expected 基线。\n");
}

function readVersion(document: Record<string, unknown>): string | undefined {
	const info = document.info;
	if (typeof info !== "object" || info === null || Array.isArray(info)) return undefined;
	const version = (info as Record<string, unknown>).version;
	return typeof version === "string" ? version : undefined;
}

await main();
