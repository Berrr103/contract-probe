/** Read the small JSON Path subset used by the MVP: `$.field`, `$.field.nested`, `$.items[0].id`, `$[0]`. */
export function readJsonPath(value: unknown, path: string): unknown {
	const segments = parseJsonPath(path);
	let current = value;
	for (const segment of segments) {
		if (typeof segment === "number") {
			// HTTP responses are untrusted input, so each traversal step is validated at this boundary.
			if (!Array.isArray(current) || segment >= current.length) return undefined;
			current = current[segment];
			continue;
		}
		if (typeof current !== "object" || current === null || Array.isArray(current)) {
			return undefined;
		}
		// HTTP response objects inherit Object.prototype; a missing field must not resolve to it.
		if (!Object.hasOwn(current, segment)) return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

/** Validate the JSON Path syntax supported by the MVP without reading a response. */
export function validateJsonPath(path: string): void {
	parseJsonPath(path);
}

/** Split a path into object keys and array indices. Throws for anything outside the supported subset. */
function parseJsonPath(path: string): (string | number)[] {
	const pattern = /^\$(?:\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\])*$/;
	if (!pattern.test(path)) {
		throw new Error(`不支持的 JSON Path：${path}`);
	}
	const segments: (string | number)[] = [];
	for (const match of path.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]/g)) {
		segments.push(match[1] !== undefined ? match[1] : Number(match[2]));
	}
	return segments;
}
