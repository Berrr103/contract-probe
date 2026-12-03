import { MAX_MULTIPART_BYTES, readBinaryPart } from "./binary-part.ts";
import { validateJsonPath } from "./json-path.ts";
import type {
	OpenApiEndpoint,
	OpenApiResponse,
	OpenApiSecurityScheme,
	OpenApiSkippedEndpoint,
	OpenApiSummary,
} from "./openapi-parser.ts";
import type { JsonValue, StepBodyFormat, TestAssertion, TestPlan, TestStep } from "./types.ts";
import { findVariableNames } from "./variable-store.ts";

/**
 * Reject model-generated steps that are incompatible with the parsed OpenAPI facts, and return the
 * body format each step must use when it is executed.
 */
export function validatePlanAgainstOpenApi(plan: TestPlan, api: OpenApiSummary): Record<string, StepBodyFormat> {
	// The executor seeds `$timestamp` before the first step; every other name must come from a save.
	const definedVariables = new Set<string>(["$timestamp"]);
	const bodies: Record<string, StepBodyFormat> = {};
	for (const step of plan.steps) {
		rejectShellStyleVariables(step);
		const endpoint = findEndpoint(api.endpoints, step);
		if (!endpoint) {
			const skipped = findSkippedEndpoint(api.skipped, step);
			if (skipped) {
				throw new Error(`步骤 ${step.id} 的接口存在但不可执行：${skipped.target}（${skipped.reason}）`);
			}
			throw new Error(`步骤 ${step.id} 未匹配 OpenAPI 接口：${step.method} ${step.path}`);
		}
		validateRequiredInputs(step, endpoint, api.securitySchemes);
		validateRequestBody(step, endpoint);
		validateStatusAssertions(step, endpoint, api);
		for (const path of Object.values(step.save ?? {})) validateJsonPath(path);
		for (const assertion of step.assertions) {
			if (assertion.kind !== "status") validateJsonPath(assertion.path);
		}
		validateResponseAssertions(step, endpoint);
		// Runs last so a step with missing inputs or an invalid JSON Path reports that error first.
		validateVariableReferences(step, definedVariables);
		for (const name of Object.keys(step.save ?? {})) definedVariables.add(name);
		if (endpoint.requestBody !== undefined) {
			bodies[step.id] = {
				encoding: endpoint.requestBody.encoding,
				mediaType: endpoint.requestBody.mediaType,
			};
		}
	}
	return bodies;
}

/**
 * Only `{{name}}` is a variable reference. `${name}` is not replaced, so it would reach the server
 * verbatim (for example `Authorization: Bearer ${token}`) and fail with a misleading 401. Reject it
 * here, before any request is sent, and say how to write it.
 */
function rejectShellStyleVariables(step: TestStep): void {
	const locations: [string, string][] = [["path", step.path]];
	for (const [name, value] of Object.entries(step.headers ?? {})) locations.push([`headers.${name}`, value]);
	for (const [name, value] of Object.entries(step.save ?? {})) locations.push([`save.${name}`, value]);
	collectStrings(step.body, "body", locations);
	for (const assertion of step.assertions) {
		if (assertion.kind === "field_equals") collectStrings(assertion.expected, `assertions.${assertion.path}`, locations);
	}
	for (const [where, text] of locations) {
		const match = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(text);
		if (match) {
			throw new Error(
				`步骤 ${step.id} 的 ${where} 使用了 \${${match[1]}}，变量引用必须写成 {{${match[1]}}}（例如 Authorization 写成 "Bearer {{${match[1]}}}"）`,
			);
		}
	}
}

function collectStrings(value: JsonValue | undefined, where: string, out: [string, string][]): void {
	if (typeof value === "string") out.push([where, value]);
	else if (Array.isArray(value)) value.forEach((item, index) => { collectStrings(item, `${where}[${index}]`, out); });
	else if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) collectStrings(item, `${where}.${key}`, out);
	}
}

function matchesPath(planPath: string, documentedPath: string): boolean {
	const planSegments = stripQuery(planPath).split("/");
	const documentedSegments = documentedPath.split("/");
	if (planSegments.length !== documentedSegments.length) return false;
	return documentedSegments.every((segment, index) =>
		/^\{[^{}]+\}$/.test(segment)
			? planSegments[index]?.length > 0 && planSegments[index] !== segment
			: segment === planSegments[index],
	);
}

/** Prefer the exact static path: `/users/{id}` also matches `/users/me`. */
function findEndpoint(endpoints: readonly OpenApiEndpoint[], step: TestStep): OpenApiEndpoint | undefined {
	const matches = endpoints.filter(
		(candidate) => candidate.method === step.method && matchesPath(step.path, candidate.path),
	);
	const exactPath = stripQuery(step.path);
	const exact = matches.filter((candidate) => candidate.path === exactPath);
	if (exact.length > 0) return exact[0];
	if (matches.length > 1) {
		const targets = matches.map((candidate) => `${candidate.method} ${candidate.path}`).join("、");
		throw new Error(`步骤 ${step.id} 匹配到多个 OpenAPI 接口：${targets}`);
	}
	return matches[0];
}

function stripQuery(path: string): string {
	const queryIndex = path.indexOf("?");
	return queryIndex === -1 ? path : path.slice(0, queryIndex);
}

/** A skipped operation must not look like a typo in the plan. */
function findSkippedEndpoint(skipped: readonly OpenApiSkippedEndpoint[], step: TestStep): OpenApiSkippedEndpoint | undefined {
	return skipped.find((entry) => {
		const separator = entry.target.indexOf(" ");
		// Path-only entries mean the whole path item was unreadable.
		if (separator === -1) return matchesPath(step.path, entry.target);
		return entry.target.slice(0, separator) === step.method
			&& matchesPath(step.path, entry.target.slice(separator + 1));
	});
}

function validateRequiredInputs(
	step: TestStep,
	endpoint: OpenApiEndpoint,
	securitySchemes: Readonly<Record<string, OpenApiSecurityScheme>>,
): void {
	// A step that deliberately sends no credentials is allowed when it asserts the 401 it expects.
	const expectsUnauthorized = step.assertions.some((assertion) => assertion.kind === "status" && assertion.expected === 401);
	if (!expectsUnauthorized && endpoint.security.length > 0 && !endpoint.security.some((requirement) =>
		requirement.every((name) => hasSecurityCredential(step, name, securitySchemes)))) {
		throw new Error(`步骤 ${step.id} 没有满足 OpenAPI 的认证要求`);
	}
	if (endpoint.requestBody?.required && step.body === undefined) {
		throw new Error(`步骤 ${step.id} 缺少 OpenAPI 要求的请求体`);
	}
	for (const parameter of endpoint.parameters) {
		if (!parameter.required || parameter.location === "path") continue;
		if (parameter.location === "header" && !hasHeader(step, parameter.name)) {
			throw new Error(`步骤 ${step.id} 缺少必需 Header：${parameter.name}`);
		}
		if (parameter.location === "query" && !new URL(step.path, "http://api-flow.local").searchParams.has(parameter.name)) {
			throw new Error(`步骤 ${step.id} 缺少必需查询参数：${parameter.name}`);
		}
		if (parameter.location === "cookie" && !hasCookie(step, parameter.name)) {
			throw new Error(`步骤 ${step.id} 缺少必需 Cookie：${parameter.name}`);
		}
	}
}

function hasSecurityCredential(
	step: TestStep,
	name: string,
	securitySchemes: Readonly<Record<string, OpenApiSecurityScheme>>,
): boolean {
	const scheme = securitySchemes[name];
	if (scheme === undefined || scheme.kind === "unsupported") return false;
	if (scheme.kind === "authorization") return hasHeader(step, "authorization");
	if (scheme.location === "header") return hasHeader(step, scheme.name);
	if (scheme.location === "query") {
		return new URL(step.path, "http://api-flow.local").searchParams.has(scheme.name);
	}
	return hasCookie(step, scheme.name);
}

function hasHeader(step: TestStep, name: string): boolean {
	return Object.keys(step.headers ?? {}).some((candidate) => candidate.toLowerCase() === name.toLowerCase());
}

function hasCookie(step: TestStep, name: string): boolean {
	const values = Object.entries(step.headers ?? {})
		.filter(([header]) => header.toLowerCase() === "cookie")
		.map(([, value]) => value);
	// A variable may resolve to the cookie at runtime; static validation cannot see its name.
	if (values.some((value) => findVariableNames(value).length > 0)) return true;
	return values.some((value) => value.split(";").some((part) => {
		const separator = part.indexOf("=");
		const cookieName = separator === -1 ? part.trim() : part.slice(0, separator).trim();
		return cookieName === name;
	}));
}

function validateRequestBody(step: TestStep, endpoint: OpenApiEndpoint): void {
	const requestBody = endpoint.requestBody;
	if (requestBody === undefined || step.body === undefined) return;
	switch (requestBody.encoding) {
		case "json":
			if (requestBody.schema !== undefined) {
				validateAgainstSchema(step.body, requestBody.schema, `步骤 ${step.id} 的请求体`);
			}
			return;
		case "form": {
			const body = validateFormBody(step);
			if (requestBody.schema !== undefined) {
				validateFormAgainstSchema(body, requestBody.schema, `步骤 ${step.id} 的请求体`);
			}
			return;
		}
		case "multipart": {
			const body = validateMultipartBody(step);
			// multipart 的 schema 描述的是分段编码，不能当成 JSON 对象去检查；required 仍然可查。
			if (requestBody.schema !== undefined) {
				validateRequiredFields(body, requestBody.schema, `步骤 ${step.id} 的请求体`);
			}
			return;
		}
		case "raw":
			validateRawBody(step);
			return;
	}
}

function validateFormBody(step: TestStep): Record<string, JsonValue> {
	const body = requireBodyObject(step, "表单");
	for (const [name, value] of Object.entries(body)) {
		if (!isPlaceholder(value) && value !== null && typeof value === "object") {
			throw new Error(`步骤 ${step.id} 的表单字段 ${name} 必须是标量`);
		}
	}
	return body;
}

/**
 * Form fields are strings on the wire, so the plan may provide either a scalar of the schema type or
 * its textual form; numeric bounds are checked on the coerced number.
 */
function validateFormAgainstSchema(body: Record<string, JsonValue>, schema: JsonValue, label: string): void {
	if (!isJsonObject(schema)) return;
	validateRequiredFields(body, schema, label);
	const properties = schema.properties;
	if (!isJsonObject(properties)) return;
	for (const [name, propertySchema] of Object.entries(properties)) {
		if (Object.hasOwn(body, name)) {
			validateFormField(body[name], propertySchema, `${label}.${name}`);
		}
	}
}

function validateFormField(value: JsonValue, schema: JsonValue, label: string): void {
	if (typeof value === "string" && findVariableNames(value).length > 0) return;
	if (!isJsonObject(schema)) return;
	const type = schema.type;
	if (typeof type === "string" && !matchesFormType(value, type)) {
		throw new Error(`${label} 类型应为 ${type}`);
	}
	const number = formNumber(value);
	if (number !== undefined) validateNumberBounds(number, schema, label);
}

function matchesFormType(value: JsonValue, type: string): boolean {
	switch (type) {
		case "string":
			return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
		case "number":
			return formNumber(value) !== undefined;
		case "integer": {
			const number = formNumber(value);
			return number !== undefined && Number.isInteger(number);
		}
		case "boolean":
			return typeof value === "boolean" || value === "true" || value === "false";
		case "null":
			return value === null;
		case "array":
		case "object":
			return false;
		default:
			return true;
	}
}

function formNumber(value: JsonValue): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value === "string" && value.trim() !== "") {
		const number = Number(value);
		if (Number.isFinite(number)) return number;
	}
	return undefined;
}

function validateMultipartBody(step: TestStep): Record<string, JsonValue> {
	const body = requireBodyObject(step, "multipart");
	let totalBytes = 0;
	for (const [name, value] of Object.entries(body)) {
		const part = readBinaryPart(value, `步骤 ${step.id} 的字段 ${name}`);
		if (part !== undefined) {
			totalBytes += part.bytes;
			if (totalBytes > MAX_MULTIPART_BYTES) {
				throw new Error(`步骤 ${step.id} 的 multipart 请求体不能超过 ${MAX_MULTIPART_BYTES} 字节`);
			}
			continue;
		}
		if (isPlaceholder(value) || value === null || typeof value !== "object") continue;
		throw new Error(`步骤 ${step.id} 的 multipart 字段 ${name} 必须是标量或 {bytes} 零件`);
	}
	return body;
}

function validateRawBody(step: TestStep): void {
	const body = step.body;
	if (body === undefined) return;
	if (typeof body === "string") return;
	if (readBinaryPart(body, `步骤 ${step.id} 的请求体`) !== undefined) return;
	throw new Error(`步骤 ${step.id} 的原始请求体必须是字符串或 {bytes} 零件`);
}

function requireBodyObject(step: TestStep, kind: string): Record<string, JsonValue> {
	const body = step.body;
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new Error(`步骤 ${step.id} 的${kind}请求体必须是对象`);
	}
	return body;
}

function isPlaceholder(value: JsonValue): boolean {
	return typeof value === "string" && findVariableNames(value).length > 0;
}

/**
 * Check the JSON Schema subset the parser keeps: `type`, `required`, `properties`, `items` and
 * `minimum`/`exclusiveMinimum`. Other keywords are ignored; this is not a full JSON Schema engine.
 * A step that sends a body the spec forbids would otherwise produce an assertion failure that
 * looks like an API defect.
 */
function validateAgainstSchema(value: JsonValue, schema: JsonValue, label: string): void {
	// A placeholder resolves to a runtime value of unknown type, so it cannot be checked here.
	if (typeof value === "string" && findVariableNames(value).length > 0) return;
	if (!isJsonObject(schema)) return;

	const type = schema.type;
	if (typeof type === "string" && !matchesType(value, type)) {
		throw new Error(`${label} 类型应为 ${type}`);
	}
	if (typeof value === "number") {
		validateNumberBounds(value, schema, label);
	}
	validateRequiredFields(value, schema, label);

	const properties = schema.properties;
	if (isJsonObject(value) && isJsonObject(properties)) {
		for (const [name, propertySchema] of Object.entries(properties)) {
			if (Object.hasOwn(value, name)) {
				validateAgainstSchema(value[name], propertySchema, `${label}.${name}`);
			}
		}
	}

	const items = schema.items;
	if (Array.isArray(value) && items !== undefined) {
		value.forEach((item, index) => { validateAgainstSchema(item, items, `${label}[${index}]`); });
	}
}

function validateRequiredFields(value: JsonValue, schema: JsonValue, label: string): void {
	if (!isJsonObject(value) || !isJsonObject(schema)) return;
	const required = schema.required;
	if (!Array.isArray(required)) return;
	for (const name of required) {
		if (typeof name === "string" && !Object.hasOwn(value, name)) {
			throw new Error(`${label} 缺少 schema 要求的字段：${name}`);
		}
	}
}

function validateNumberBounds(value: number, schema: Record<string, JsonValue>, label: string): void {
	const minimum = schema.minimum;
	const exclusiveMinimum = schema.exclusiveMinimum;
	if (typeof minimum === "number") {
		// OpenAPI 3.0 writes `exclusiveMinimum: true` beside `minimum`; 3.1 writes a number.
		const exclusive = exclusiveMinimum === true;
		if (exclusive ? value <= minimum : value < minimum) {
			throw new Error(`${label} 必须${exclusive ? "大于" : "不小于"} ${minimum}`);
		}
	}
	if (typeof exclusiveMinimum === "number" && value <= exclusiveMinimum) {
		throw new Error(`${label} 必须大于 ${exclusiveMinimum}`);
	}
}

function matchesType(value: JsonValue, type: string): boolean {
	switch (type) {
		case "array":
			return Array.isArray(value);
		case "boolean":
			return typeof value === "boolean";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "null":
			return value === null;
		case "number":
			return typeof value === "number";
		case "object":
			return isJsonObject(value);
		case "string":
			return typeof value === "string";
		default:
			// Unknown or composite `type` values (OpenAPI 3.1 allows arrays) are not enforced.
			return true;
	}
}

/** Schema keywords come from the OpenAPI file, so their JSON shape is decided at runtime. */
function isJsonObject(value: JsonValue): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Auth failures (401/403) are rarely written into generated specs, yet "unauthenticated requests are
 * rejected" is a core behaviour to test. When the API declares any security scheme, these two codes
 * are accepted even if the operation does not list them; every other undeclared code is still rejected.
 */
const IMPLICIT_AUTH_STATUSES = new Set(["401", "403"]);

function validateStatusAssertions(step: TestStep, endpoint: OpenApiEndpoint, api: OpenApiSummary): void {
	const apiHasSecurity = Object.keys(api.securitySchemes).length > 0;
	for (const assertion of step.assertions) {
		if (assertion.kind !== "status") continue;
		const expected = String(assertion.expected);
		const documented = endpoint.responses.some((response) =>
			response.status === expected || response.status.toUpperCase() === `${expected[0]}XX` || response.status === "default");
		const implicitAuthFailure = IMPLICIT_AUTH_STATUSES.has(expected) && (apiHasSecurity || endpoint.security.length > 0);
		if (!documented && !implicitAuthFailure) {
			throw new Error(`步骤 ${step.id} 断言了 OpenAPI 未声明的状态码：${expected}`);
		}
	}
}

/** Check assertion paths and expected types against the response schema for the asserted status. */
function validateResponseAssertions(step: TestStep, endpoint: OpenApiEndpoint): void {
	const statusAssertions = step.assertions.filter((assertion) => assertion.kind === "status");
	if (statusAssertions.length !== 1) return;
	const statusAssertion = statusAssertions[0];
	if (statusAssertion?.kind !== "status") return;
	const response = findResponse(endpoint.responses, String(statusAssertion.expected));
	if (response?.schema === undefined) return;
	for (const assertion of step.assertions) {
		if (assertion.kind === "status") continue;
		validateAssertionSchema(assertion, response.schema);
	}
}

function findResponse(responses: readonly OpenApiResponse[], expected: string): OpenApiResponse | undefined {
	const exact = responses.find((response) => response.status === expected);
	if (exact !== undefined) return exact;
	const statusClass = `${expected[0]}XX`;
	const matchingClass = responses.find((response) => response.status.toUpperCase() === statusClass);
	if (matchingClass !== undefined) return matchingClass;
	return responses.find((response) => response.status === "default");
}

function validateAssertionSchema(assertion: TestAssertion, schema: JsonValue): void {
	if (assertion.kind === "status") return;
	const target = schemaAtPath(schema, assertion.path);
	if (target === undefined) return;
	if (assertion.kind === "field_equals") {
		// A placeholder resolves to a runtime value of unknown type.
		if (typeof assertion.expected === "string" && findVariableNames(assertion.expected).length > 0) return;
		validateExpectedType(target, assertion.expected, assertion.path);
		return;
	}
	if (assertion.kind === "number_lte" && isJsonObject(target)) {
		const type = target.type;
		if (typeof type === "string" && type !== "number" && type !== "integer") {
			throw new Error(`断言 ${assertion.path} 在 OpenAPI 响应 schema 中不是数字`);
		}
	}
}

function schemaAtPath(schema: JsonValue, path: string): JsonValue | undefined {
	if (path === "$") return schema;
	let current = schema;
	for (const segment of path.slice(2).split(".")) {
		if (!isJsonObject(current)) return undefined;
		const properties = current.properties;
		if (isJsonObject(properties) && Object.hasOwn(properties, segment)) {
			current = properties[segment];
			continue;
		}
		if (current.additionalProperties === false) {
			// Composition keywords may define the property in a branch this subset does not merge.
			const composed = current.allOf !== undefined
				|| current.anyOf !== undefined
				|| current.oneOf !== undefined
				|| current.patternProperties !== undefined
				|| current.unevaluatedProperties !== undefined;
			if (composed) return undefined;
			throw new Error(`断言路径不在 OpenAPI 响应 schema 中：${path}`);
		}
		return undefined;
	}
	return current;
}

function validateExpectedType(schema: JsonValue, expected: JsonValue, path: string): void {
	if (!isJsonObject(schema) || typeof schema.type !== "string") return;
	if (expected === null && schema.nullable === true) return;
	if (!matchesType(expected, schema.type)) {
		throw new Error(`断言 ${path} 的期望值类型应为 ${schema.type}`);
	}
}

function validateVariableReferences(step: TestStep, definedVariables: ReadonlySet<string>): void {
	for (const name of referencedVariables(step)) {
		if (!definedVariables.has(name)) {
			throw new Error(`步骤 ${step.id} 引用了未定义的变量：${name}`);
		}
	}
}

function referencedVariables(step: TestStep): Set<string> {
	const names = new Set<string>(findVariableNames(step.path));
	for (const value of Object.values(step.headers ?? {})) {
		for (const name of findVariableNames(value)) names.add(name);
	}
	if (step.body !== undefined) collectJsonVariables(step.body, names);
	for (const assertion of step.assertions) {
		if (assertion.kind === "field_equals") collectJsonVariables(assertion.expected, names);
	}
	return names;
}

function collectJsonVariables(value: JsonValue, names: Set<string>): void {
	if (typeof value === "string") {
		for (const name of findVariableNames(value)) names.add(name);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectJsonVariables(item, names);
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) collectJsonVariables(item, names);
	}
}
