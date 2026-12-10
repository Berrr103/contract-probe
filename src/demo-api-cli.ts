import { DEMO_DEFECTS, createDemoApiServer } from "./demo-api.ts";
import type { DemoDefect } from "./demo-api.ts";

const argumentsList = process.argv.slice(2);
const defects = new Set<DemoDefect>();

for (let index = 0; index < argumentsList.length; index += 2) {
	if (argumentsList[index] !== "--defect" || !argumentsList[index + 1]) {
		printUsageAndExit();
	}
	const candidate = argumentsList[index + 1];
	if (!DEMO_DEFECTS.some((defect) => defect === candidate)) {
		console.error(`未知缺陷：${candidate}`);
		printUsageAndExit();
	}
	defects.add(candidate as DemoDefect);
}

const port = 3000;
const host = process.env.DEMO_API_HOST ?? "127.0.0.1";
const server = createDemoApiServer({ defects });
server.listen(port, host, () => {
	console.log(`Demo API：http://${host}:${port}`);
	console.log(`预埋缺陷：${defects.size === 0 ? "无" : [...defects].join(", ")}`);
});

function printUsageAndExit(): never {
	console.error("用法：node src/demo-api-cli.ts [--defect <name>]...");
	console.error(`可用缺陷：${DEMO_DEFECTS.join(", ")}`);
	process.exit(1);
}
