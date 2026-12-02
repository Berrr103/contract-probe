import type { JsonValue } from "./types.ts";

/** Values saved from earlier HTTP responses and referenced by later steps. */
export class VariableStore {
	readonly #values = new Map<string, JsonValue>();

	constructor(initialValues: Record<string, JsonValue> = {}) {
		for (const [name, value] of Object.entries(initialValues)) this.#values.set(name, value);
	}

	/** Save one JSON value under a plan-visible name. */
	set(name: string, value: JsonValue): void {
		this.#values.set(name, value);
	}

	/** Resolve all `{{name}}` references in a JSON value. */
	resolve(value: JsonValue): JsonValue {
		if (typeof value === "string") {
			return this.#resolveString(value);
		}
		if (Array.isArray(value)) {
			return value.map((item) => this.resolve(item));
		}
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, this.resolve(item)]),
			);
		}
		return value;
	}

	/**
	 * Resolve placeholders inside a URL path or query. Every substituted value is percent-encoded, so a
	 * value such as `a/../b` or `x&y` stays one path segment or one query value instead of changing the
	 * request target.
	 */
	resolveUrlTemplate(template: string): string {
		return template.replaceAll(
			/\{\{(\$timestamp|[A-Za-z_][A-Za-z0-9_]*)\}\}/g,
			(_match, name: string) => {
				const value = this.#required(name);
				if (value === null || typeof value === "object") {
					throw new Error(`变量 ${name} 不能嵌入 URL`);
				}
				return encodeURIComponent(String(value));
			},
		);
	}

	#resolveString(template: string): JsonValue {
		const exact = /^\{\{(\$timestamp|[A-Za-z_][A-Za-z0-9_]*)\}\}$/.exec(template);
		if (exact) {
			return this.#required(exact[1]);
		}

		return template.replaceAll(
			/\{\{(\$timestamp|[A-Za-z_][A-Za-z0-9_]*)\}\}/g,
			(_match, name: string) => {
				const value = this.#required(name);
				// null and containers have no text form; embedding them would silently produce "null".
				if (value === null || typeof value === "object") {
					throw new Error(`变量 ${name} 不能嵌入字符串`);
				}
				return String(value);
			},
		);
	}

	#required(name: string): JsonValue {
		const value = this.#values.get(name);
		if (value === undefined) {
			throw new Error(`缺少变量：${name}`);
		}
		return value;
	}
}

/** Whether a save key can be referenced later as `{{name}}`. */
export function isVariableName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/** Every `{{name}}` reference in one template string, in order of appearance. */
export function findVariableNames(template: string): string[] {
	return Array.from(
		template.matchAll(/\{\{(\$timestamp|[A-Za-z_][A-Za-z0-9_]*)\}\}/g),
		(match) => match[1],
	);
}
