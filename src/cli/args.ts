/**
 * Argument parsing for the CLI, kept pure so it can be tested without spawning a process.
 *
 * Unknown flags are an error rather than silently ignored: a typo in `--base-url` would otherwise
 * run the whole suite against `servers[0].url` and look like a passing test.
 */

export type Command = "help" | "inspect" | "preview" | "run" | "test";

export type ParsedArgs =
	| { command: "help" }
	| { command: "inspect"; spec: string; baseUrl?: string; quiet: boolean }
	| { command: "preview"; spec: string; plan: string; baseUrl?: string; quiet: boolean }
	| {
			command: "run";
			spec: string;
			plan: string;
			baseUrl?: string;
			timeoutMs?: number;
			jsonOut?: string;
			htmlOut?: string;
			quiet: boolean;
			readOnly: boolean;
	  }
	| {
			command: "test";
			spec: string;
			goal: string;
			baseUrl?: string;
			/** A recorded plan instead of a model call: the offline reproduction path. */
			plan?: string;
			model?: string;
			modelBaseUrl?: string;
			apiKey?: string;
			timeoutMs?: number;
			maxAttempts?: number;
			jsonOut?: string;
			htmlOut?: string;
			quiet: boolean;
			readOnly: boolean;
	  };

export class UsageError extends Error {}

/** Exit codes. Scripts and CI gates branch on these, so they are part of the interface. */
export const EXIT = {
	/** The API met the contract (or the spec was read successfully). */
	passed: 0,
	/** A deterministic assertion failed: the service violates its contract. */
	defect: 1,
	/** No conclusion could be drawn from the evidence. Never treated as success. */
	inconclusive: 2,
	/** Bad arguments or missing configuration. */
	usage: 3,
	/** The harness itself failed: unreadable spec, unreachable service or model, unwritable output. */
	error: 4,
} as const;

const ALLOWED: Record<Command, readonly string[]> = {
	help: [],
	inspect: ["spec", "base-url", "quiet"],
	preview: ["spec", "plan", "base-url", "quiet"],
	run: ["spec", "plan", "base-url", "timeout", "json", "html", "quiet", "read-only"],
	test: [
		"spec",
		"goal",
		"plan",
		"model",
		"model-base-url",
		"api-key",
		"base-url",
		"timeout",
		"max-attempts",
		"json",
		"html",
		"quiet",
		"read-only",
	],
};

/** Boolean flags that take no value. */
const SWITCHES = new Set(["quiet", "read-only"]);

export function parseArgv(argv: readonly string[], env: Record<string, string | undefined> = process.env): ParsedArgs {
	const [first, ...rest] = argv;
	if (first === undefined || first === "help" || first === "--help" || first === "-h") {
		return { command: "help" };
	}
	if (first.startsWith("-")) throw new UsageError(`未知选项：${first}`);
	if (first !== "inspect" && first !== "preview" && first !== "run" && first !== "test") {
		throw new UsageError(`未知命令：${first}`);
	}

	const flags = readFlags(rest, first);
	const spec = requireString(flags, "spec", first);
	const quiet = flags.has("quiet");
	const readOnly = flags.has("read-only");
	const baseUrl = flags.get("base-url");
	const timeoutMs = positiveNumber(flags, "timeout");
	const jsonOut = flags.get("json");
	const htmlOut = flags.get("html");
	const common = {
		spec,
		...(baseUrl === undefined ? {} : { baseUrl }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		...(jsonOut === undefined ? {} : { jsonOut }),
		...(htmlOut === undefined ? {} : { htmlOut }),
		quiet,
	};

	if (first === "inspect") {
		return {
			command: "inspect",
			spec,
			...(baseUrl === undefined ? {} : { baseUrl }),
			quiet,
		};
	}
	if (first === "preview") {
		return {
			command: "preview",
			spec,
			plan: requireString(flags, "plan", "preview"),
			...(baseUrl === undefined ? {} : { baseUrl }),
			quiet,
		};
	}
	if (first === "run") {
		return { command: "run", plan: requireString(flags, "plan", "run"), readOnly, ...common };
	}

	const plan = flags.get("plan");
	const model = flags.get("model");
	const apiKey = flags.get("api-key") ?? readEnvKey(env);
	const maxAttempts = positiveNumber(flags, "max-attempts");
	if (plan === undefined && (model === undefined || apiKey === undefined)) {
		throw new UsageError(
			"test 需要 --plan <文件>（离线模式）或 --model <名称> 加模型密钥（--api-key 或 CONTRACT_PROBE_API_KEY）",
		);
	}
	const modelBaseUrl = flags.get("model-base-url");
	return {
		command: "test",
		goal: requireString(flags, "goal", "test"),
		...(plan === undefined ? {} : { plan }),
		...(model === undefined ? {} : { model }),
		...(apiKey === undefined ? {} : { apiKey }),
		...(modelBaseUrl === undefined ? {} : { modelBaseUrl }),
		...(maxAttempts === undefined ? {} : { maxAttempts }),
		readOnly,
		...common,
	};
}

function readFlags(argv: readonly string[], command: Command): Map<string, string> {
	const allowed = new Set(ALLOWED[command]);
	const flags = new Map<string, string>();
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (token === undefined) break;
		if (!token.startsWith("--")) throw new UsageError(`无法识别的参数：${token}`);
		const name = token.slice(2);
		if (!allowed.has(name)) throw new UsageError(`命令 ${command} 不支持选项 --${name}`);
		if (flags.has(name)) throw new UsageError(`选项 --${name} 只能出现一次`);
		if (SWITCHES.has(name)) {
			flags.set(name, "");
			continue;
		}
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new UsageError(`选项 --${name} 需要一个值`);
		}
		flags.set(name, value);
		index += 1;
	}
	return flags;
}

function requireString(flags: Map<string, string>, name: string, command: Command): string {
	const value = flags.get(name);
	if (value === undefined || value.trim().length === 0) {
		throw new UsageError(`${command} 需要 --${name} <值>`);
	}
	return value;
}

function positiveNumber(flags: Map<string, string>, name: string): number | undefined {
	const raw = flags.get(name);
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) throw new UsageError(`--${name} 必须是正数，实际为 ${raw}`);
	return value;
}

/** Model credentials, in the order the project documents: its own variable, then the providers'. */
function readEnvKey(env: Record<string, string | undefined>): string | undefined {
	for (const name of ["CONTRACT_PROBE_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) {
		const value = env[name];
		if (value !== undefined && value.length > 0) return value;
	}
	return undefined;
}
