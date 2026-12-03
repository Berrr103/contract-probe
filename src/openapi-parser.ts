import { readFile } from "node:fs/promises";

import type { BodyEncoding, HttpMethod, JsonValue } from "./types.ts";

export type OpenApiParameter = {
	name: string;
	location: "cookie" | "header" | "path" | "query";
	required: boolean;
	schema?: JsonValue;
};

export type OpenApiRequestBody = {
	required: boolean;
	encoding: BodyEncoding;
	/** Exact media type to send, e.g. `text/plain` for a raw body. */
	mediaType: string;
	schema?: JsonValue;
};

export type OpenApiResponse = {
	status: string;
	description: string;
	schema?: JsonValue;
};

export type OpenApiEndpoint = {
	method: HttpMethod;
	path: string;
	summary?: string;
	description?: string;
	security: string[][];
	parameters: OpenApiParameter[];
	requestBody?: OpenApiRequestBody;
	responses: OpenApiResponse[];
};

export type OpenApiSecurityScheme =
	| { kind: "api_key"; name: string; location: "header" | "query" | "cookie" }
	| { kind: "authorization" }
	| { kind: "unsupported"; reason: string };

/** One documented operation that ContractProbe cannot read, kept so callers can report it. */
export type OpenApiSkippedEndpoint = {
	/** `"POST /orders"`, or just the path when the whole path item is unreadable. */
	target: string;
	reason: string;
};

export type OpenApiSummary = {
	title: string;
	version: string;
	baseUrl?: string;
	securitySchemes: Record<string, OpenApiSecurityScheme>;
	endpoints: OpenApiEndpoint[];
	skipped: OpenApiSkippedEndpoint[];
};

export type OpenApiLoadOptions = {
	/** Use this deployment address without requiring servers[0].url to be usable. */
	baseUrl?: string;
};

/** Return credential locations that must be hidden from persisted HTTP traces. */
export function getSensitiveRequestNames(api: OpenApiSummary): {
	headerNames: string[];
	queryNames: string[];
} {
	const headerNames = ["authorization", "cookie"];
	const queryNames: string[] = [];
	for (const scheme of Object.values(api.securitySchemes)) {
		if (scheme.kind !== "api_key") continue;
		if (scheme.location === "header") headerNames.push(scheme.name);
		if (scheme.location === "query") queryNames.push(scheme.name);
	}
	return { headerNames, queryNames };
}

/** Load the small OpenAPI 3.x subset needed by the ContractProbe planner. */
export async function loadOpenApi(
	openApiPath: string,
	options: OpenApiLoadOptions = {},
): Promise<OpenApiSummary> {
	const value: unknown = JSON.parse(await readFile(openApiPath, "utf8"));
	return parseOpenApi(value, options);
}

/** Parse OpenAPI JSON received at the file trust boundary into planner-facing facts. */
export function parseOpenApi(value: unknown, options: OpenApiLoadOptions = {}): OpenApiSummary {
	const document = requireObject(value, "OpenAPI document");
	const version = requireString(document.openapi, "openapi");
	if (!version.startsWith("3.")) throw new Error(`只支持 OpenAPI 3.x，实际为 ${version}`);

	const info = requireObject(document.info, "info");
	const paths = requireObject(document.paths, "paths");
	const rootSecurity = document.security === undefined
		? []
		: parseSecurity(document.security, "security");
	const resolver = createResolver(document);
	const securitySchemes = parseSecuritySchemes(resolver, document.components);
	const endpoints: OpenApiEndpoint[] = [];
	const skipped: OpenApiSkippedEndpoint[] = [];

	for (const [path, rawPathItem] of Object.entries(paths)) {
		// Non-`/` keys are vendor extensions such as `x-spring-paginated`; they annotate, not serve.
		if (!path.startsWith("/")) continue;
		let pathItem: Record<string, unknown>;
		try {
			pathItem = requireObject(resolver.resolve(rawPathItem), `paths.${path}`);
		} catch (error) {
			skipped.push({ target: path, reason: errorMessage(error) });
			continue;
		}

		for (const [key, method] of HTTP_METHODS) {
			if (pathItem[key] === undefined) continue;
			const result = parseOperation(resolver, path, key, method, pathItem, rootSecurity);
			if (result.kind === "endpoint") endpoints.push(result.endpoint);
			else skipped.push({ target: `${method} ${path}`, reason: result.reason });
		}
		for (const key of UNSUPPORTED_METHODS) {
			if (pathItem[key] !== undefined) {
				skipped.push({ target: `${key.toUpperCase()} ${path}`, reason: "不支持的 HTTP 方法" });
			}
		}
	}

	const executableEndpoints: OpenApiEndpoint[] = [];
	for (const endpoint of endpoints) {
		const problem = securitySchemeProblem(endpoint, securitySchemes);
		if (problem === undefined) executableEndpoints.push(endpoint);
		else skipped.push({ target: `${endpoint.method} ${endpoint.path}`, reason: problem });
	}

	if (executableEndpoints.length === 0) {
		const detail = skipped.length === 0
			? ""
			: `：${skipped.slice(0, 3).map((entry) => `${entry.target}（${entry.reason}）`).join("；")}`;
		throw new Error(`OpenAPI document 没有可执行的 HTTP 接口${detail}`);
	}

	const baseUrl = options.baseUrl === undefined
		? document.servers === undefined ? undefined : parseBaseUrl(document.servers)
		: parseHttpBaseUrl(options.baseUrl, "覆盖的 Base URL");
	return {
		title: requireString(info.title, "info.title"),
		version: requireString(info.version, "info.version"),
		...(baseUrl === undefined ? {} : { baseUrl }),
		securitySchemes,
		endpoints: executableEndpoints,
		skipped,
	};
}

const HTTP_METHODS: readonly [string, HttpMethod][] = [
	["delete", "DELETE"],
	["get", "GET"],
	["patch", "PATCH"],
	["post", "POST"],
	["put", "PUT"],
];

/** Operations OpenAPI allows but the executor does not send. */
const UNSUPPORTED_METHODS = ["head", "options", "trace"];

type OperationResult =
	| { kind: "endpoint"; endpoint: OpenApiEndpoint }
	| { kind: "skipped"; reason: string };

/** One unreadable operation must not make the rest of the document unusable. */
function parseOperation(
	resolver: RefResolver,
	path: string,
	key: string,
	method: HttpMethod,
	pathItem: Record<string, unknown>,
	rootSecurity: string[][],
): OperationResult {
	const label = `paths.${path}.${key}`;
	try {
		const operation = requireObject(resolver.resolve(pathItem[key]), label);
		const sharedParameters = pathItem.parameters === undefined
			? []
			: parseParameters(resolver, pathItem.parameters, `paths.${path}.parameters`);
		const operationParameters = operation.parameters === undefined
			? []
			: parseParameters(resolver, operation.parameters, `${label}.parameters`);
		return {
			kind: "endpoint",
			endpoint: {
				method,
				path,
				...(operation.summary === undefined
					? {}
					: { summary: requireString(operation.summary, `${label}.summary`) }),
				...(operation.description === undefined
					? {}
					: { description: requireString(operation.description, `${label}.description`) }),
				security: operation.security === undefined
					? rootSecurity
					: parseSecurity(operation.security, `${label}.security`),
				parameters: mergeParameters(sharedParameters, operationParameters),
				...(operation.requestBody === undefined
					? {}
					: { requestBody: parseRequestBody(resolver, operation.requestBody, `${label}.requestBody`) }),
				responses: parseResponses(resolver, operation.responses, `${label}.responses`),
			},
		};
	} catch (error) {
		return { kind: "skipped", reason: errorMessage(error) };
	}
}

type RefResolver = {
	/** Follow a local `$ref` chain to the referenced node. */
	resolve(value: unknown): unknown;
	/** Deeply resolve a schema, cutting self-references so recursion terminates. */
	schema(value: unknown): JsonValue;
};

/**
 * Resolve local `$ref` pointers (`#/components/...`). Remote references are refused: they are a
 * network dependency the parser does not take on. Keyword siblings next to `$ref` are dropped.
 */
function createResolver(document: unknown): RefResolver {
	const schemaCache = new Map<string, JsonValue>();

	const resolve = (value: unknown): unknown => {
		const visited = new Set<string>();
		let current = value;
		while (isReference(current)) {
			const ref = current.$ref;
			if (visited.has(ref)) throw new Error(`$ref 引用了自身：${ref}`);
			visited.add(ref);
			current = lookupPointer(document, ref);
		}
		return current;
	};

	const schema = (value: unknown): JsonValue => {
		if (Array.isArray(value)) return value.map((item) => schema(item));
		if (value === null || typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
			return value;
		}
		if (typeof value !== "object") throw new Error("OpenAPI document 包含不是 JSON 的值");
		if (!isReference(value)) {
			return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, schema(item)]));
		}

		const ref = value.$ref;
		const cached = schemaCache.get(ref);
		if (cached) return cached;
		// The placeholder cuts recursive schemas: validation needs a finite depth, not the full graph.
		const placeholder: JsonValue = {};
		schemaCache.set(ref, placeholder);
		const resolved = schema(resolve(value));
		schemaCache.set(ref, resolved);
		return resolved;
	};

	return { resolve, schema };
}

function isReference(value: unknown): value is { $ref: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	return typeof (value as Record<string, unknown>).$ref === "string";
}

function lookupPointer(document: unknown, ref: string): unknown {
	if (!ref.startsWith("#/")) throw new Error(`不支持的 $ref：${ref}`);
	let current: unknown = document;
	for (const raw of ref.slice(2).split("/")) {
		// JSON Pointer escapes `/` as `~1` and `~` as `~0` before URI encoding.
		const segment = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~");
		if (typeof current !== "object" || current === null || Array.isArray(current)) {
			throw new Error(`$ref 指向不存在的节点：${ref}`);
		}
		current = (current as Record<string, unknown>)[segment];
		if (current === undefined) throw new Error(`$ref 指向不存在的节点：${ref}`);
	}
	return current;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function parseSecurity(value: unknown, label: string): string[][] {
	return requireArray(value, label).map((item, index) =>
		Object.keys(requireObject(item, `${label}[${index}]`)),
	);
}

function parseSecuritySchemes(resolver: RefResolver, value: unknown): Record<string, OpenApiSecurityScheme> {
	if (value === undefined) return {};
	const components = requireObject(value, "components");
	if (components.securitySchemes === undefined) return {};
	const schemes = requireObject(components.securitySchemes, "components.securitySchemes");
	return Object.fromEntries(Object.entries(schemes).map(([name, rawScheme]) => {
		const scheme = requireObject(resolver.resolve(rawScheme), `components.securitySchemes.${name}`);
		const type = requireString(scheme.type, `components.securitySchemes.${name}.type`);
		if (type === "apiKey") {
			const location = requireString(scheme.in, `components.securitySchemes.${name}.in`);
			if (location !== "header" && location !== "query" && location !== "cookie") {
				throw new Error(`components.securitySchemes.${name}.in 不受支持：${location}`);
			}
			return [name, {
				kind: "api_key",
				name: requireString(scheme.name, `components.securitySchemes.${name}.name`),
				location,
			}];
		}
		if (type === "http" || type === "oauth2" || type === "openIdConnect") {
			return [name, { kind: "authorization" }];
		}
		if (type === "mutualTLS") {
			return [name, { kind: "unsupported", reason: "mutualTLS 需要客户端证书，执行器不支持" }];
		}
		return [name, { kind: "unsupported", reason: `不支持的安全方案类型：${type}` }];
	}));
}

/** Why an endpoint's security requirements cannot be executed, or undefined when one can. */
function securitySchemeProblem(
	endpoint: OpenApiEndpoint,
	securitySchemes: Readonly<Record<string, OpenApiSecurityScheme>>,
): string | undefined {
	if (endpoint.security.length === 0) return undefined;
	let firstProblem: string | undefined;
	for (const requirement of endpoint.security) {
		let problem: string | undefined;
		for (const name of requirement) {
			const scheme = securitySchemes[name];
			if (scheme === undefined) {
				problem = `安全方案未定义：${name}`;
				break;
			}
			if (scheme.kind === "unsupported") {
				problem = scheme.reason;
				break;
			}
		}
		// An empty requirement means anonymous access is allowed.
		if (problem === undefined) return undefined;
		firstProblem ??= problem;
	}
	return firstProblem;
}

function parseParameters(resolver: RefResolver, value: unknown, label: string): OpenApiParameter[] {
	return requireArray(value, label).map((item, index) => {
		const parameter = requireObject(resolver.resolve(item), `${label}[${index}]`);
		const location = requireString(parameter.in, `${label}[${index}].in`);
		if (location !== "cookie" && location !== "header" && location !== "path" && location !== "query") {
			throw new Error(`${label}[${index}].in 不受支持：${location}`);
		}
		return {
			name: requireString(parameter.name, `${label}[${index}].name`),
			location,
			required: parameter.required === true,
			...(parameter.schema === undefined
				? {}
				: { schema: resolver.schema(parameter.schema) }),
		};
	});
}

/** Operation-level parameters override path-level ones with the same name and location. */
function mergeParameters(
	shared: readonly OpenApiParameter[],
	operation: readonly OpenApiParameter[],
): OpenApiParameter[] {
	const merged = new Map<string, OpenApiParameter>();
	for (const parameter of [...shared, ...operation]) {
		merged.set(`${parameter.location}:${parameter.name}`, parameter);
	}
	return [...merged.values()];
}

function parseRequestBody(resolver: RefResolver, value: unknown, label: string): OpenApiRequestBody {
	const requestBody = requireObject(resolver.resolve(value), label);
	const content = requireObject(requestBody.content, `${label}.content`);
	const selected = selectRequestBodyContent(content);
	if (selected === undefined) {
		throw new Error(`${label} 的请求体不受支持：${Object.keys(content).join("、") || "没有 content"}`);
	}
	return {
		required: requestBody.required === true,
		encoding: selected.encoding,
		mediaType: selected.mediaType,
		...(selected.schema === undefined ? {} : { schema: resolver.schema(selected.schema) }),
	};
}

/** JSON first: assertions only read JSON, so a JSON-capable endpoint is the better target. */
function selectRequestBodyContent(
	content: Record<string, unknown>,
): { encoding: BodyEncoding; mediaType: string; schema?: unknown } | undefined {
	const json = selectJsonContent(content);
	if (json !== undefined) return withSchema({ encoding: "json", mediaType: json.mediaType }, json.media);
	for (const [mediaType, value] of Object.entries(content)) {
		const encoding = REQUEST_BODY_ENCODINGS.get(baseMediaType(mediaType));
		if (encoding === undefined) continue;
		return withSchema({ encoding, mediaType }, requireObject(value, mediaType));
	}
	return undefined;
}

const REQUEST_BODY_ENCODINGS: ReadonlyMap<string, BodyEncoding> = new Map([
	["application/x-www-form-urlencoded", "form"],
	["multipart/form-data", "multipart"],
	["text/plain", "raw"],
	["application/octet-stream", "raw"],
]);

function withSchema(
	selected: { encoding: BodyEncoding; mediaType: string },
	media: Record<string, unknown>,
): { encoding: BodyEncoding; mediaType: string; schema?: unknown } {
	return { ...selected, ...(media.schema === undefined ? {} : { schema: media.schema }) };
}

/** `application/json` first, then vendor types such as `application/vnd.api+json`. */
function selectJsonContent(
	content: Record<string, unknown>,
): { mediaType: string; media: Record<string, unknown> } | undefined {
	const entries = Object.entries(content);
	const exact = entries.find(([mediaType]) => baseMediaType(mediaType) === "application/json");
	const vendor = entries.find(([mediaType]) => {
		const base = baseMediaType(mediaType);
		return base.startsWith("application/") && base.endsWith("+json");
	});
	const selected = exact ?? vendor;
	if (selected === undefined) return undefined;
	const [mediaType, value] = selected;
	return { mediaType, media: requireObject(value, mediaType) };
}

function baseMediaType(mediaType: string): string {
	return mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function parseResponses(resolver: RefResolver, value: unknown, label: string): OpenApiResponse[] {
	const responses = requireObject(value, label);
	const parsed = Object.entries(responses).map(([status, rawResponse]) => {
		const response = requireObject(resolver.resolve(rawResponse), `${label}.${status}`);
		const content = response.content === undefined
			? undefined
			: requireObject(response.content, `${label}.${status}.content`);
		const jsonContent = content === undefined ? undefined : selectJsonContent(content);
		return {
			status,
			description: requireString(response.description, `${label}.${status}.description`),
			...(jsonContent?.media.schema === undefined
				? {}
				: { schema: resolver.schema(jsonContent.media.schema) }),
		};
	});
	if (parsed.length === 0) throw new Error(`${label} 至少需要一个响应`);
	return parsed;
}

function parseBaseUrl(value: unknown): string {
	const servers = requireArray(value, "servers");
	if (servers.length === 0) throw new Error("servers 不能为空");
	const url = requireString(requireObject(servers[0], "servers[0]").url, "servers[0].url");
	return parseHttpBaseUrl(url, "servers[0].url");
}

function parseHttpBaseUrl(url: string, label: string): string {
	if (url.includes("{") || url.includes("}")) throw new Error(`${label} 不支持模板变量`);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`${label} 必须是绝对 URL`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`${label} 必须是 http(s) URL，实际为 ${url}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error(`${label} 不能包含用户名或密码`);
	}
	if (parsed.search !== "") {
		throw new Error(`${label} 不支持查询参数；请把参数放进测试计划的请求路径`);
	}
	if (parsed.hash !== "") {
		throw new Error(`${label} 不支持 fragment`);
	}
	return url;
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
	// OpenAPI files are an external trust boundary, so object shapes are checked here.
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${label} 必须是对象`);
	}
	return value as Record<string, unknown>;
}

function requireArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`${label} 必须是数组`);
	return value;
}

function requireString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${label} 必须是非空字符串`);
	return value;
}
