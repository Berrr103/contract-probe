import { randomUUID } from "node:crypto";

import { binaryPartContent, readBinaryPart } from "./binary-part.ts";
import { evaluateAssertion } from "./assertion-engine.ts";
import { readJsonPath } from "./json-path.ts";
import {
	planFingerprint,
	redactAssertionResult,
	redactHeaders,
	redactJsonValue,
	redactTestPlan,
	redactUnknownJson,
	redactUrl,
} from "./redaction.ts";
import type {
	BinaryBody,
	JsonValue,
	PlanRun,
	StepBodyFormat,
	StepResult,
	TestAssertion,
	TestPlan,
	TestStep,
} from "./types.ts";
import { VariableStore } from "./variable-store.ts";

export type ExecutePlanOptions = {
	baseUrl: string;
	/** Body format for each step that sends one; steps default to JSON. */
	bodies?: Readonly<Record<string, StepBodyFormat>>;
	timeoutMs?: number;
	maxResponseBytes?: number;
	/** Aborts the current and remaining requests, e.g. when the Pi tool call is cancelled. */
	signal?: AbortSignal;
	sensitiveHeaderNames?: readonly string[];
	sensitiveQueryNames?: readonly string[];
};

const DEFAULT_BODY_FORMAT: StepBodyFormat = { encoding: "json", mediaType: "application/json" };

type ReadResponseBody =
	| { kind: "binary"; body: BinaryBody }
	| { kind: "text"; body: unknown };

/** Execute a structured API test plan from top to bottom. */
export async function executePlan(plan: TestPlan, options: ExecutePlanOptions): Promise<PlanRun> {
	const startedAt = new Date().toISOString();
	const fingerprint = planFingerprint(plan);
	const variables = new VariableStore({ $timestamp: `${Date.now()}-${randomUUID()}` });
	const cookies = new CookieJar();
	const steps: StepResult[] = [];

	for (const step of plan.steps) {
		const result = await executeStep(step, options, variables, cookies);
		steps.push(result);
		if (!result.passed) break;
	}

	return {
		plan: redactTestPlan(plan, {
			sensitiveHeaderNames: options.sensitiveHeaderNames,
			sensitiveQueryNames: options.sensitiveQueryNames,
		}),
		planFingerprint: fingerprint,
		baseUrl: redactUrl(options.baseUrl, options.sensitiveQueryNames),
		startedAt,
		finishedAt: new Date().toISOString(),
		steps,
		passed: steps.length === plan.steps.length && steps.every((step) => step.passed),
	};
}

async function executeStep(
	step: TestStep,
	options: ExecutePlanOptions,
	variables: VariableStore,
	cookies: CookieJar,
): Promise<StepResult> {
	let request: StepResult["request"] = {
		method: step.method,
		url: "",
		headers: {},
	};
	let capturedResponse: StepResult["response"];
	// Kept outside try so a later plan_error (e.g. a failed save) still reports the assertions already evaluated.
	let assertions: StepResult["assertions"] = [];

	try {
		const resolvedPath = variables.resolveUrlTemplate(step.path);
		const url = resolveRequestUrl(options.baseUrl, resolvedPath);
		const headers = Object.fromEntries(
			Object.entries(step.headers ?? {}).map(([name, value]) => [
				name,
				requireString(variables.resolve(value), `${step.id}.headers.${name}`),
			]),
		);
		cookies.apply(url, headers);
		const body = step.body === undefined ? undefined : variables.resolve(step.body);
		const format = options.bodies?.[step.id] ?? DEFAULT_BODY_FORMAT;
		if (body !== undefined) {
			if (format.encoding === "multipart") {
				// FormData generates its own boundary; a plan-supplied header would keep the body
				// but drop the boundary, so the server could not parse it.
				for (const name of Object.keys(headers)) {
					if (name.toLowerCase() === "content-type") delete headers[name];
				}
			} else if (!hasHeader(headers, "content-type")) {
				headers["content-type"] = format.mediaType;
			}
		}

		request = {
			method: step.method,
			url: redactUrl(url, options.sensitiveQueryNames),
			headers: redactHeaders(headers, options.sensitiveHeaderNames),
			...(body === undefined ? {} : { body: redactJsonValue(body) }),
		};

		// Encoding is plan-side work: a malformed body must be a plan_error, not a transport error.
		const bodyText = body === undefined ? undefined : encodeBody(body, format, step.id);

		let response: Response;
		try {
			const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
			response = await fetch(url, {
				method: step.method,
				headers,
				...(bodyText === undefined ? {} : { body: bodyText }),
				signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
				redirect: "manual",
			});
		} catch (error) {
			return failedStep("transport_error", step.id, request, [], error);
		}
		let read: ReadResponseBody;
		try {
			read = await readResponseBody(response, options.maxResponseBytes ?? 1_048_576);
		} catch (error) {
			return failedStep(
				"transport_error",
				step.id,
				request,
				[],
				error,
				{ status: response.status, body: "[RESPONSE_BODY_NOT_CAPTURED]" },
			);
		}
		const responseBody = read.body;
		cookies.store(url, response.headers);
		capturedResponse = { status: response.status, body: redactUnknownJson(responseBody) };
		if (read.kind === "binary") {
			if (step.assertions.some((assertion) => assertion.kind !== "status")) {
				throw new Error(`${step.id} 的响应不是 JSON（${read.body.contentType}），只能断言状态码`);
			}
			if (Object.keys(step.save ?? {}).length > 0) {
				throw new Error(`${step.id} 的响应不是 JSON（${read.body.contentType}），不能保存变量`);
			}
		}
		assertions = step.assertions.map((assertion) => redactAssertionResult(
			evaluateAssertion(resolveAssertion(assertion, variables), response.status, responseBody),
		));
		const assertionsPassed = assertions.every((assertion) => assertion.passed);

		if (assertionsPassed) {
			for (const [name, path] of Object.entries(step.save ?? {})) {
				const value = readJsonPath(responseBody, path);
				if (value === undefined) throw new Error(`无法从 ${path} 保存变量 ${name}`);
				variables.set(name, toJsonValue(value, `${step.id}.save.${name}`));
			}
		}

		const result = {
			stepId: step.id,
			request,
			response: capturedResponse,
			assertions,
		};
		return assertionsPassed
			? { ...result, outcome: "passed", passed: true }
			: { ...result, outcome: "assertion_failure", passed: false };
	} catch (error) {
		return failedStep("plan_error", step.id, request, assertions, error, capturedResponse);
	}
}

function encodeBody(body: JsonValue, format: StepBodyFormat, stepId: string): string | Uint8Array<ArrayBuffer> | FormData {
	switch (format.encoding) {
		case "json":
			return JSON.stringify(body);
		case "form":
			return encodeFormBody(body, stepId);
		case "multipart":
			return encodeMultipartBody(body, stepId);
		case "raw":
			return encodeRawBody(body, stepId);
	}
}

function encodeFormBody(body: JsonValue, stepId: string): string {
	const object = requireBodyObject(body, `${stepId}.body`, "表单");
	const form = new URLSearchParams();
	for (const [name, value] of Object.entries(object)) {
		if (value !== null && typeof value === "object") {
			throw new Error(`${stepId}.body.${name} 的表单字段必须是标量`);
		}
		form.append(name, value === null ? "" : String(value));
	}
	return form.toString();
}

function encodeMultipartBody(body: JsonValue, stepId: string): FormData {
	const object = requireBodyObject(body, `${stepId}.body`, "multipart");
	const form = new FormData();
	for (const [name, value] of Object.entries(object)) {
		const part = readBinaryPart(value, `${stepId}.body.${name}`);
		if (part !== undefined) {
			form.append(
				name,
				new Blob([binaryPartContent(part)], { type: part.contentType ?? "application/octet-stream" }),
				part.filename ?? name,
			);
			continue;
		}
		if (value !== null && typeof value === "object") {
			throw new Error(`${stepId}.body.${name} 的 multipart 字段必须是标量或 {bytes} 零件`);
		}
		form.append(name, value === null ? "" : String(value));
	}
	return form;
}

function encodeRawBody(body: JsonValue, stepId: string): string | Uint8Array<ArrayBuffer> {
	const part = readBinaryPart(body, `${stepId}.body`);
	if (part !== undefined) return binaryPartContent(part);
	if (typeof body === "string") return body;
	throw new Error(`${stepId}.body 的原始请求体必须是字符串或 {bytes} 零件`);
}

function requireBodyObject(body: JsonValue, label: string, kind: string): Record<string, JsonValue> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new Error(`${label} 的${kind}请求体必须是对象`);
	}
	return body;
}

async function readResponseBody(response: Response, maxBytes: number): Promise<ReadResponseBody> {
	const contentLength = Number(response.headers.get("content-length"));
	if (Number.isFinite(contentLength) && contentLength > maxBytes) {
		throw new Error(`响应体超过 ${maxBytes} 字节限制`);
	}
	if (!response.body) return { kind: "text", body: null };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let receivedBytes = 0;
	while (true) {
		const result = await reader.read();
		if (result.done) break;
		receivedBytes += result.value.byteLength;
		if (receivedBytes > maxBytes) {
			await reader.cancel();
			throw new Error(`响应体超过 ${maxBytes} 字节限制`);
		}
		chunks.push(result.value);
	}
	if (receivedBytes === 0) return { kind: "text", body: null };

	const contentType = response.headers.get("content-type") ?? "";
	// Binary payloads are recorded as metadata: decoding them as text only produces garbage.
	if (isBinaryContentType(contentType)) {
		return { kind: "binary", body: { kind: "binary", bytes: receivedBytes, contentType } };
	}

	const text = Buffer.concat(chunks, receivedBytes).toString("utf8");
	try {
		return { kind: "text", body: JSON.parse(text) as unknown };
	} catch {
		return { kind: "text", body: text };
	}
}

/** Absent content types stay textual, matching how plain endpoints respond. */
function isBinaryContentType(contentType: string): boolean {
	if (contentType.length === 0) return false;
	if (contentType.includes("json")) return false;
	if (contentType.startsWith("text/")) return false;
	if (contentType.includes("xml") || contentType.includes("javascript")) return false;
	if (contentType.startsWith("application/x-www-form-urlencoded")) return false;
	return true;
}

function resolveRequestUrl(baseUrl: string, requestPath: string): string {
	const base = new URL(baseUrl);
	const request = new URL(requestPath, "http://api-flow.local");
	const basePath = base.pathname.replace(/\/$/, "");
	base.pathname = `${basePath}/${request.pathname.replace(/^\//, "")}`;
	const search = new URLSearchParams(base.search);
	for (const [name, value] of request.searchParams) search.set(name, value);
	base.search = search.toString();
	base.hash = "";
	return base.toString();
}

function failedStep(
	outcome: "plan_error" | "transport_error",
	stepId: string,
	request: StepResult["request"],
	assertions: StepResult["assertions"],
	error: unknown,
	response?: StepResult["response"],
): StepResult {
	return {
		outcome,
		stepId,
		request,
		...(response === undefined ? {} : { response }),
		assertions,
		passed: false,
		errorMessage: error instanceof Error ? error.message : String(error),
	};
}

function hasHeader(headers: Record<string, string>, target: string): boolean {
	return Object.keys(headers).some((name) => name.toLowerCase() === target);
}

function resolveAssertion(assertion: TestAssertion, variables: VariableStore): TestAssertion {
	switch (assertion.kind) {
		case "status":
		case "field_exists":
		case "number_lte":
			return assertion;
		case "field_equals":
			return { ...assertion, expected: variables.resolve(assertion.expected) };
	}
}

function requireString(value: JsonValue, label: string): string {
	if (typeof value !== "string") throw new Error(`${label} 必须解析为字符串`);
	return value;
}

function toJsonValue(value: unknown, label: string): JsonValue {
	// HTTP response data is an external trust boundary and must be narrowed before entering the variable store.
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${label} 不是有限数字`);
		return value;
	}
	if (Array.isArray(value)) return value.map((item, index) => toJsonValue(item, `${label}[${index}]`));
	if (typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, toJsonValue(item, `${label}.${key}`)]),
		);
	}
	throw new Error(`${label} 不是可保存的 JSON 值`);
}

type StoredCookie = {
	name: string;
	value: string;
	domain: string;
	path: string;
	hostOnly: boolean;
	secure: boolean;
	expiresAt?: number;
};

/** Minimal RFC6265 cookie jar for one execution. It intentionally never persists across runs. */
class CookieJar {
	private readonly cookies = new Map<string, StoredCookie>();

	apply(rawUrl: string, headers: Record<string, string>): void {
		if (hasHeader(headers, "cookie")) {
			const explicit = Object.keys(headers).find((name) => name.toLowerCase() === "cookie");
			if (explicit !== undefined) {
				headers[explicit] = mergeCookies(headers[explicit] ?? "", this.cookiesFor(rawUrl));
			}
			return;
		}
		const value = this.cookiesFor(rawUrl);
		if (value !== "") headers.cookie = value;
	}

	store(rawUrl: string, headers: Headers): void {
		const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
		const values = typeof getSetCookie === "function"
			? getSetCookie.call(headers)
			: splitSetCookie(headers.get("set-cookie") ?? "");
		for (const value of values) this.storeOne(rawUrl, value);
	}

	private storeOne(rawUrl: string, header: string): void {
		const url = new URL(rawUrl);
		const parts = header.split(";").map((part) => part.trim());
		const pair = parts.shift() ?? "";
		const separator = pair.indexOf("=");
		if (separator <= 0) return;
		const name = pair.slice(0, separator).trim();
		const value = pair.slice(separator + 1).trim();
		let domain = url.hostname.toLowerCase();
		let hostOnly = true;
		let cookiePath = defaultCookiePath(url.pathname);
		let secure = false;
		let expiresAt: number | undefined;
		for (const attribute of parts) {
			const [rawName, ...rawValue] = attribute.split("=");
			const attr = rawName?.toLowerCase();
			const attrValue = rawValue.join("=").trim();
			if (attr === "domain" && attrValue !== "") {
				domain = attrValue.replace(/^\\./, "").toLowerCase();
				hostOnly = false;
			} else if (attr === "path" && attrValue.startsWith("/")) cookiePath = attrValue;
			else if (attr === "secure") secure = true;
			else if (attr === "max-age") {
				const seconds = Number(attrValue);
				if (Number.isFinite(seconds)) expiresAt = Date.now() + seconds * 1000;
			} else if (attr === "expires") {
				const timestamp = Date.parse(attrValue);
				if (Number.isFinite(timestamp)) expiresAt = timestamp;
			}
		}
		const key = `${name};${domain};${cookiePath}`;
		if (expiresAt !== undefined && expiresAt <= Date.now()) this.cookies.delete(key);
		else this.cookies.set(key, { name, value, domain, path: cookiePath, hostOnly, secure, ...(expiresAt === undefined ? {} : { expiresAt }) });
	}

	private cookiesFor(rawUrl: string): string {
		const url = new URL(rawUrl);
		const now = Date.now();
		const eligible = [...this.cookies.values()].filter((cookie) => {
			if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) return false;
			if (cookie.secure && url.protocol !== "https:") return false;
			if (cookie.hostOnly ? cookie.domain !== url.hostname.toLowerCase() : !domainMatches(url.hostname, cookie.domain)) return false;
			return pathMatches(url.pathname, cookie.path);
		});
		eligible.sort((left, right) => right.path.length - left.path.length);
		return eligible.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
	}
}

function mergeCookies(explicit: string, stored: string): string {
	const values = new Map<string, string>();
	for (const part of `${stored};${explicit}`.split(";")) {
		const separator = part.indexOf("=");
		if (separator > 0) values.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
	}
	return [...values].map(([name, value]) => `${name}=${value}`).join("; ");
}

function domainMatches(hostname: string, domain: string): boolean {
	const host = hostname.toLowerCase();
	return host === domain || host.endsWith(`.${domain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
	return pathname === cookiePath || pathname.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
}

function defaultCookiePath(pathname: string): string {
	if (!pathname.startsWith("/") || pathname === "/") return "/";
	const slash = pathname.lastIndexOf("/");
	return slash <= 0 ? "/" : pathname.slice(0, slash);
}

/** Split a combined `Set-Cookie` header when `Headers.getSetCookie` is unavailable. */
export function splitSetCookie(value: string): string[] {
	return value.split(/,(?=\s*[^;,=]+\s*=)/);
}
