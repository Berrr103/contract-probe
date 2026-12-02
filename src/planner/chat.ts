/**
 * A minimal client for any OpenAI-compatible `/chat/completions` endpoint.
 *
 * No SDK: the CLI advertises itself as dependency-free, and every provider this project targets
 * (DeepSeek, Qwen, GLM, Moonshot, OpenAI, a local vLLM) speaks the same wire format.
 */

export type ChatMessage = {
	role: "system" | "user" | "assistant";
	content: string;
};

export type ChatOptions = {
	/** Base URL without `/chat/completions`, e.g. `https://api.deepseek.com` or `https://api.openai.com/v1`. */
	baseUrl: string;
	apiKey: string;
	model: string;
	messages: ChatMessage[];
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
};

export type ChatResult = {
	text: string;
	inputTokens?: number;
	outputTokens?: number;
};

export async function chatCompletion(options: ChatOptions): Promise<ChatResult> {
	const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);

	let response: Response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${options.apiKey}`,
			},
			body: JSON.stringify({
				model: options.model,
				messages: options.messages,
				temperature: options.temperature ?? 0,
				...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
				stream: false,
			}),
			signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
		});
	} catch (error) {
		throw new Error(`无法连接模型服务 ${endpoint}：${describe(error)}`);
	}

	const raw = await response.text();
	if (!response.ok) {
		// The body can contain the provider's own diagnostics; it never contains our key.
		throw new Error(`模型服务返回 HTTP ${response.status}：${raw.slice(0, 500)}`);
	}

	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		throw new Error(`模型服务返回的不是 JSON：${raw.slice(0, 200)}`);
	}

	const choice = isRecord(payload) && Array.isArray(payload.choices) ? payload.choices[0] : undefined;
	if (!isRecord(choice) || !isRecord(choice.message)) {
		throw new Error("模型响应缺少 choices[0].message");
	}
	const content = choice.message.content;
	const text = typeof content === "string"
		? content
		// Some providers return content parts instead of a string.
		: Array.isArray(content)
			? content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("")
			: "";
	if (text.trim().length === 0) throw new Error("模型返回了空内容");

	const usage = isRecord(payload) && isRecord(payload.usage) ? payload.usage : undefined;
	return {
		text,
		...(typeof usage?.prompt_tokens === "number" ? { inputTokens: usage.prompt_tokens } : {}),
		...(typeof usage?.completion_tokens === "number" ? { outputTokens: usage.completion_tokens } : {}),
	};
}

/**
 * Extract the first balanced JSON object from model output.
 *
 * Models wrap JSON in prose or fences often enough that `JSON.parse(text)` alone is not viable. The
 * scan tracks string state so a `}` inside a string value does not end the object early.
 */
export function extractJsonObject(text: string): string {
	const start = text.indexOf("{");
	if (start === -1) throw new Error("模型输出中没有 JSON 对象");

	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	throw new Error("模型输出中的 JSON 对象没有闭合");
}

/** Parse the JSON object a model produced, with an error that shows what actually came back. */
export function parseJsonObject(text: string): unknown {
	const slice = extractJsonObject(text);
	try {
		return JSON.parse(slice) as unknown;
	} catch (error) {
		throw new Error(`模型输出的 JSON 无法解析（${describe(error)}）：${slice.slice(0, 300)}`);
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
