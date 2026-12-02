/**
 * One-shot connectivity probe for the evaluation models.
 *
 * Usage: node eval/probe-model.ts [model ...]
 *
 * Prints the HTTP status, the raw response body (truncated) and the real network error cause for one
 * tiny request per model, so an "all calls failed" result can be traced to its actual cause instead of
 * being reported as a model score.
 */
const baseUrl = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
const apiKey = process.env.DEEPSEEK_API_KEY ?? "";
const models = process.argv.slice(2).length > 0
	? process.argv.slice(2)
	: (process.env.MODEL_EVAL_MODELS ?? "deepseek-flash,deepseek-v4-pro").split(",").map((item) => item.trim());

if (apiKey.length === 0) {
	console.error("缺少 DEEPSEEK_API_KEY。");
	process.exitCode = 2;
} else {
	for (const model of models) {
		const started = performance.now();
		try {
			const response = await fetch(`${baseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
				signal: AbortSignal.timeout(60_000),
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: "回答一个字：好" }],
					max_tokens: 8,
					stream: false,
				}),
			});
			const raw = await response.text();
			const ms = Math.round(performance.now() - started);
			console.log(`${model} | HTTP ${response.status} | ${ms}ms | ${raw.slice(0, 400)}`);
		} catch (error) {
			const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
			const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause ?? "");
			const code = (cause as { code?: string } | undefined)?.code;
			const ms = Math.round(performance.now() - started);
			console.log(`${model} | 连接失败 | ${ms}ms | ${(error as Error).message} | ${detail}${code ? ` | code=${code}` : ""}`);
		}
	}
}
