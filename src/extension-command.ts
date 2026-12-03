export type ApiTestCommandArgs = {
	goal: string;
	readOnly: boolean;
	spec?: string;
	baseUrl?: string;
};

export class ApiTestCommandUsageError extends Error {}

/** Parse `/api-test` without passing user-controlled text through a shell. */
export function parseApiTestCommandArgs(input: string): ApiTestCommandArgs {
	const tokens = tokenize(input);
	const goal: string[] = [];
	let readOnly = false;
	let spec: string | undefined;
	let baseUrl: string | undefined;
	let optionsEnded = false;

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === undefined) break;
		if (optionsEnded || !token.startsWith("--")) {
			goal.push(token);
			continue;
		}
		if (token === "--") {
			optionsEnded = true;
			continue;
		}
		if (token === "--read-only") {
			if (readOnly) throw new ApiTestCommandUsageError("选项 --read-only 只能出现一次");
			readOnly = true;
			continue;
		}
		if (token !== "--spec" && token !== "--base-url") {
			throw new ApiTestCommandUsageError(`未知选项：${token}`);
		}
		const value = tokens[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new ApiTestCommandUsageError(`选项 ${token} 需要一个值`);
		}
		if (token === "--spec") {
			if (spec !== undefined) throw new ApiTestCommandUsageError("选项 --spec 只能出现一次");
			spec = value;
		} else {
			if (baseUrl !== undefined) throw new ApiTestCommandUsageError("选项 --base-url 只能出现一次");
			baseUrl = validateBaseUrlOverride(value);
		}
		index += 1;
	}

	return {
		goal: goal.join(" ").trim(),
		readOnly,
		...(spec === undefined ? {} : { spec }),
		...(baseUrl === undefined ? {} : { baseUrl }),
	};
}

/** Keep the Pi override under the same URL safety policy as OpenAPI servers[0].url. */
export function validateBaseUrlOverride(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ApiTestCommandUsageError(`--base-url 必须是绝对 http(s) URL，实际为 ${value}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ApiTestCommandUsageError(`--base-url 必须使用 http(s)，实际为 ${url.protocol}`);
	}
	if (url.username !== "" || url.password !== "") {
		throw new ApiTestCommandUsageError("--base-url 不能包含用户名或密码");
	}
	if (url.search !== "" || url.hash !== "") {
		throw new ApiTestCommandUsageError("--base-url 不能包含查询参数或 fragment");
	}
	if (value.includes("{") || value.includes("}")) {
		throw new ApiTestCommandUsageError("--base-url 不能包含模板变量");
	}
	return url.toString().replace(/\/$/, "");
}

function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "\"" | "'" | undefined;
	let tokenStarted = false;
	for (let index = 0; index < input.length; index += 1) {
		const char = input[index];
		if (char === undefined) break;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else current += char;
			tokenStarted = true;
			continue;
		}
		if (char === "\"" || char === "'") {
			quote = char;
			tokenStarted = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (tokenStarted) {
				tokens.push(current);
				current = "";
				tokenStarted = false;
			}
			continue;
		}
		current += char;
		tokenStarted = true;
	}
	if (quote !== undefined) throw new ApiTestCommandUsageError("命令参数中的引号没有闭合");
	if (tokenStarted) tokens.push(current);
	return tokens;
}
