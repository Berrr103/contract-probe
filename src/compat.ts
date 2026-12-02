import type { OpenApiEndpoint, OpenApiSkippedEndpoint, OpenApiSummary } from "./openapi-parser.ts";
import { validatePlanAgainstOpenApi } from "./plan-validator.ts";
import type { JsonValue, TestPlan, TestStep } from "./types.ts";

/**
 * Measure how much of a real-world OpenAPI document this project can actually use.
 *
 * Two numbers matter and they answer different questions:
 *
 * - **parse coverage** — how many operations become executable endpoints, and why the rest did not.
 *   A skipped operation is an honest capability boundary, not a bug, as long as the reason is true.
 * - **plan expressibility** — for each parsed endpoint, can a minimal plan pass the very same
 *   validator a model's plan has to pass? This exercises the schema subset end to end without
 *   sending a single request, so it can run against third-party specs in CI.
 *
 * Neither number says the API is correct; they say what this tool is able to say about it.
 */

export type SkipCategory =
	| "remote_ref"
	| "broken_ref"
	| "http_method"
	| "media_type"
	| "parameter"
	| "responses"
	| "security"
	| "path_item"
	| "other";

export const SKIP_CATEGORIES: readonly SkipCategory[] = [
	"remote_ref",
	"broken_ref",
	"http_method",
	"media_type",
	"parameter",
	"responses",
	"security",
	"path_item",
	"other",
];

/**
 * What a fixture claims it should do, written into the fixture as `x-contract-probe`.
 *
 * Without this, a feature fixture is just an assertion someone wrote in prose. With it, `npm run
 * compat` fails when the parser's behaviour drifts away from the documented claim.
 */
export type SpecExpectation = {
	parse?: "accepted" | "rejected";
	endpoints?: number;
	/** Expected skip counts. Categories not listed must be zero. */
	skipped?: Partial<Record<SkipCategory, number>>;
	plan?: "all" | "none";
};

export type PlanProbe = {
	target: string;
	accepted: boolean;
	error?: string;
};

export type SpecProfile = {
	openapiVersion: string;
	/** Path items in the document, including ones the parser refused. */
	paths: number;
	/** HTTP operations written in the document, including unsupported methods. */
	operations: number;
	endpoints: number;
	skipped: number;
	/** endpoints / (endpoints + skipped), 1 when nothing was skipped. */
	coverage: number;
	skipByCategory: Record<SkipCategory, number>;
	baseUrl: boolean;
	securitySchemes: { total: number; supported: number };
	bodyEncodings: Record<string, number>;
	plan: { attempted: number; accepted: number; rejected: PlanProbe[] };
};

const OPERATION_KEYS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

/** Count what the document claims, independent of what the parser managed to read. */
export function countOperations(document: unknown): { paths: number; operations: number } {
	if (!isRecord(document) || !isRecord(document.paths)) return { paths: 0, operations: 0 };
	let paths = 0;
	let operations = 0;
	for (const [path, item] of Object.entries(document.paths)) {
		if (!path.startsWith("/")) continue;
		paths += 1;
		if (!isRecord(item)) continue;
		for (const key of Object.keys(item)) {
			if (OPERATION_KEYS.has(key.toLowerCase())) operations += 1;
		}
	}
	return { paths, operations };
}

/**
 * Bucket a skip reason.
 *
 * Matching on the parser's message text is brittle, so every branch is pinned by a test. A new
 * message falls into `other`, which the report shows verbatim instead of hiding.
 */
export function classifySkip(entry: OpenApiSkippedEndpoint): SkipCategory {
	const { reason, target } = entry;
	if (reason.includes("不支持的 $ref")) return "remote_ref";
	if (reason.includes("$ref 指向不存在") || reason.includes("$ref 引用了自身")) return "broken_ref";
	if (reason.includes("不支持的 HTTP 方法")) return "http_method";
	if (reason.includes("请求体不受支持")) return "media_type";
	if (reason.includes(".in 不受支持")) return "parameter";
	if (reason.includes("响应") || reason.includes("responses")) return "responses";
	if (reason.includes("安全方案") || reason.includes("mutualTLS")) return "security";
	// A skip target without a method prefix means the whole path item was unreadable.
	if (!/^[A-Z]+ \//.test(target)) return "path_item";
	return "other";
}

/**
 * Build the smallest plan that expresses one endpoint.
 *
 * It is deliberately status-only: the point is to find out whether the parser and validator can
 * describe a reachable request at all, not to guess what the response should contain.
 */
export function synthesizePlan(endpoint: OpenApiEndpoint, api: OpenApiSummary): TestPlan {
	return { name: `probe ${endpoint.method} ${endpoint.path}`, steps: [synthesizeStep(endpoint, api)] };
}

export function synthesizeStep(endpoint: OpenApiEndpoint, api: OpenApiSummary): TestStep {
	const headers: Record<string, string> = {};
	const query: string[] = [];
	const cookies: string[] = [];

	const path = endpoint.path.replace(/\{([^{}]+)\}/g, (_match, rawName: string) => {
		const parameter = endpoint.parameters.find((candidate) =>
			candidate.location === "path" && candidate.name === rawName
		);
		return encodeURIComponent(scalarText(sampleValue(parameter?.schema, rawName)));
	});

	for (const parameter of endpoint.parameters) {
		if (!parameter.required) continue;
		const value = sampleValue(parameter.schema, parameter.name);
		switch (parameter.location) {
			case "header":
				headers[parameter.name] = scalarText(value);
				break;
			case "query":
				query.push(`${encodeURIComponent(parameter.name)}=${encodeURIComponent(scalarText(value))}`);
				break;
			case "cookie":
				cookies.push(`${parameter.name}=${scalarText(value)}`);
				break;
			case "path":
				break;
		}
	}

	applySecurity(endpoint, api, headers, query, cookies);

	if (cookies.length > 0) headers.cookie = cookies.join("; ");

	const requestPath = query.length === 0 ? path : `${path}?${query.join("&")}`;
	const body = endpoint.requestBody === undefined
		? undefined
		: synthesizeBody(endpoint.requestBody.schema, endpoint.requestBody.encoding);

	return {
		id: "probe",
		method: endpoint.method,
		path: requestPath,
		...(Object.keys(headers).length === 0 ? {} : { headers }),
		...(body === undefined ? {} : { body }),
		assertions: [{ kind: "status", expected: sampleStatus(endpoint) }],
	};
}

/** Pick a security requirement the executor can satisfy, then place a placeholder credential. */
function applySecurity(
	endpoint: OpenApiEndpoint,
	api: OpenApiSummary,
	headers: Record<string, string>,
	query: string[],
	cookies: string[],
): void {
	for (const requirement of endpoint.security) {
		const placements: (() => void)[] = [];
		let satisfiable = true;
		for (const name of requirement) {
			const scheme = api.securitySchemes[name];
			if (scheme === undefined || scheme.kind === "unsupported") {
				satisfiable = false;
				break;
			}
			if (scheme.kind === "authorization") {
				placements.push(() => {
					headers.authorization = "Bearer contract-probe-sample";
				});
				continue;
			}
			const value = "contract-probe-sample";
			if (scheme.location === "header") placements.push(() => { headers[scheme.name] = value; });
			else if (scheme.location === "query") placements.push(() => { query.push(`${scheme.name}=${value}`); });
			else placements.push(() => { cookies.push(`${scheme.name}=${value}`); });
		}
		if (satisfiable) {
			for (const place of placements) place();
			return;
		}
	}
}

function synthesizeBody(schema: JsonValue | undefined, encoding: string): JsonValue {
	switch (encoding) {
		case "raw":
			return "contract-probe";
		case "form": {
			const object = objectSample(schema, 0) ?? {};
			const scalars: Record<string, JsonValue> = {};
			for (const [key, value] of Object.entries(object)) {
				if (value === null || typeof value !== "object") scalars[key] = value;
			}
			return scalars;
		}
		case "multipart": {
			const object = objectSample(schema, 0) ?? {};
			return object;
		}
		default:
			return objectSample(schema, 0) ?? {};
	}
}

const MAX_DEPTH = 4;

function objectSample(schema: JsonValue | undefined, depth: number): Record<string, JsonValue> | undefined {
	if (!isRecord(schema) || depth > MAX_DEPTH) return undefined;

	// An alternative at the top level: any one branch is an acceptable request body.
	const variant = firstVariant(schema);
	if (variant !== undefined) return objectSample(variant, depth + 1);

	// `allOf` composes one object from several; `oneOf`/`anyOf` are alternatives and one is enough.
	const composed = schema.allOf;
	if (Array.isArray(composed)) {
		const merged: Record<string, JsonValue> = {};
		for (const branch of composed) Object.assign(merged, objectSample(branch, depth + 1) ?? {});
		const ownSchema: Record<string, JsonValue> = {};
		for (const [key, value] of Object.entries(schema)) if (key !== "allOf") ownSchema[key] = value;
		return { ...merged, ...(objectSample(ownSchema, depth + 1) ?? {}) };
	}

	const properties = schema.properties;
	const required = Array.isArray(schema.required)
		? schema.required.filter((name): name is string => typeof name === "string")
		: undefined;
	if (!isRecord(properties)) return required === undefined ? undefined : {};

	const names = required ?? Object.keys(properties).slice(0, 3);
	const object: Record<string, JsonValue> = {};
	for (const name of names) {
		const propertySchema = properties[name];
		object[name] = isRecord(propertySchema) && propertySchema.format === "binary"
			? { bytes: 8, filename: "probe.bin", contentType: "application/octet-stream" }
			: sampleValue(propertySchema, name, depth + 1);
	}
	return object;
}

function sampleValue(schema: JsonValue | undefined, name: string, depth = 0): JsonValue {
	if (!isRecord(schema) || depth > MAX_DEPTH) return "contract-probe";

	const variant = firstVariant(schema);
	if (variant !== undefined) return sampleValue(variant, name, depth + 1);

	const type = typeof schema.type === "string" ? schema.type : undefined;
	switch (type) {
		case "integer":
			return sampleNumber(schema, true);
		case "number":
			return sampleNumber(schema, false);
		case "boolean":
			return true;
		case "array":
			return [sampleValue(schema.items, name, depth + 1)];
		case "object":
			return objectSample(schema, depth) ?? {};
		case "null":
			return null;
		default:
			return sampleText(schema, name);
	}
}

function firstVariant(schema: Record<string, JsonValue>): JsonValue | undefined {
	for (const keyword of ["oneOf", "anyOf"]) {
		const branches = schema[keyword];
		if (Array.isArray(branches) && branches.length > 0) return branches[0];
	}
	return undefined;
}

function sampleText(schema: Record<string, JsonValue>, name: string): string {
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const first = schema.enum[0];
		return first === null || typeof first !== "object" ? String(first) : "contract-probe";
	}
	if (typeof schema.default === "string") return schema.default;
	switch (schema.format) {
		case "email":
			return "probe@example.com";
		case "date":
			return "2026-01-01";
		case "date-time":
			return "2026-01-01T00:00:00Z";
		case "uuid":
			return "00000000-0000-4000-8000-000000000000";
		case "uri":
		case "url":
			return "https://example.com/probe";
		case "binary":
			return "contract-probe";
		default:
			return name === "id" ? "probe-id" : "contract-probe";
	}
}

function sampleNumber(schema: Record<string, JsonValue>, integer: boolean): number {
	let value = 1;
	const minimum = schema.minimum;
	const exclusiveMinimum = schema.exclusiveMinimum;
	if (typeof minimum === "number") value = exclusiveMinimum === true ? minimum + 1 : minimum;
	if (typeof exclusiveMinimum === "number") value = Math.max(value, exclusiveMinimum + 1);
	if (!Number.isFinite(value)) value = 1;
	return integer ? Math.ceil(value) : value;
}

/** The first documented 2xx, else the first exact status, else 200. */
export function sampleStatus(endpoint: OpenApiEndpoint): number {
	const statuses = endpoint.responses
		.map((response) => response.status)
		.filter((status) => /^\d{3}$/.test(status))
		.map(Number);
	const success = statuses.find((status) => status >= 200 && status < 300);
	if (success !== undefined) return success;
	const first = statuses[0];
	return first === undefined ? 200 : first;
}

/** Read the `x-contract-probe` claim from a fixture, if there is one. */
export function readExpectation(document: unknown): SpecExpectation | undefined {
	if (!isRecord(document)) return undefined;
	const raw = document["x-contract-probe"];
	if (!isRecord(raw)) return undefined;
	const expectation: SpecExpectation = {};
	if (raw.parse === "accepted" || raw.parse === "rejected") expectation.parse = raw.parse;
	if (typeof raw.endpoints === "number") expectation.endpoints = raw.endpoints;
	if (raw.plan === "all" || raw.plan === "none") expectation.plan = raw.plan;
	if (isRecord(raw.skipped)) {
		const skipped: Partial<Record<SkipCategory, number>> = {};
		for (const category of SKIP_CATEGORIES) {
			const value = raw.skipped[category];
			if (typeof value === "number") skipped[category] = value;
		}
		expectation.skipped = skipped;
	}
	return expectation;
}

/**
 * Compare a measured profile with the fixture's claim.
 *
 * Returns `undefined` when it matches, otherwise one sentence naming the first difference. Every
 * skip category not listed in the claim is required to be zero, so an unexpected new kind of skip
 * fails instead of hiding in the total.
 */
export function checkExpectation(profile: SpecProfile, expected: SpecExpectation): string | undefined {
	if (expected.endpoints !== undefined && profile.endpoints !== expected.endpoints) {
		return `可执行接口应为 ${expected.endpoints}，实际 ${profile.endpoints}`;
	}
	for (const category of SKIP_CATEGORIES) {
		const want = expected.skipped?.[category] ?? 0;
		const actual = profile.skipByCategory[category];
		if (actual !== want) return `${category} 跳过数应为 ${want}，实际 ${actual}`;
	}
	if (expected.plan === "all" && profile.plan.accepted !== profile.plan.attempted) {
		return `所有接口都应能表达，实际 ${profile.plan.accepted}/${profile.plan.attempted}`;
	}
	if (expected.plan === "none" && profile.plan.attempted > 0 && profile.plan.accepted > 0) {
		return `不应有接口能表达，实际 ${profile.plan.accepted}/${profile.plan.attempted}`;
	}
	return undefined;
}

/** Compose the profile of one already-parsed document. */
export function profileSpec(input: { document: unknown; summary: OpenApiSummary }): SpecProfile {
	const { document, summary } = input;
	const counts = countOperations(document);
	const skipByCategory = emptyCategories();
	for (const entry of summary.skipped) skipByCategory[classifySkip(entry)] += 1;

	const bodyEncodings: Record<string, number> = {};
	const rejected: PlanProbe[] = [];
	let accepted = 0;
	for (const endpoint of summary.endpoints) {
		const encoding = endpoint.requestBody?.encoding;
		if (encoding !== undefined) bodyEncodings[encoding] = (bodyEncodings[encoding] ?? 0) + 1;
		const probe = probeEndpoint(endpoint, summary);
		if (probe.accepted) {
			accepted += 1;
			continue;
		}
		if (rejected.length < 20) rejected.push(probe);
	}

	const schemeValues = Object.values(summary.securitySchemes);
	const total = summary.endpoints.length + summary.skipped.length;
	return {
		openapiVersion: isRecord(document) && typeof document.openapi === "string" ? document.openapi : "unknown",
		paths: counts.paths,
		operations: counts.operations,
		endpoints: summary.endpoints.length,
		skipped: summary.skipped.length,
		coverage: total === 0 ? 1 : summary.endpoints.length / total,
		skipByCategory,
		baseUrl: summary.baseUrl !== undefined,
		securitySchemes: {
			total: schemeValues.length,
			supported: schemeValues.filter((scheme) => scheme.kind !== "unsupported").length,
		},
		bodyEncodings,
		plan: {
			attempted: summary.endpoints.length,
			accepted,
			rejected,
		},
	};
}

function probeEndpoint(endpoint: OpenApiEndpoint, api: OpenApiSummary): PlanProbe {
	const target = `${endpoint.method} ${endpoint.path}`;
	try {
		const plan = synthesizePlan(endpoint, api);
		validatePlanAgainstOpenApi(plan, api);
		return { target, accepted: true };
	} catch (error) {
		return { target, accepted: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function emptyCategories(): Record<SkipCategory, number> {
	return Object.fromEntries(SKIP_CATEGORIES.map((category) => [category, 0])) as Record<SkipCategory, number>;
}

function scalarText(value: JsonValue): string {
	if (value === null) return "";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

function isRecord(value: unknown): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
