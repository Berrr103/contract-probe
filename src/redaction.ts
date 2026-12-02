import { createHash } from "node:crypto";

import { jsonValuesEqual } from "./assertion-engine.ts";
import { findVariableNames } from "./variable-store.ts";
import type { AssertionResult, JsonValue, TestAssertion, TestPlan } from "./types.ts";

const REDACTED = "[REDACTED]";
const REDACTED_ASSERTION_PREFIX = "[REDACTED:sha256:";
const REDACTED_ASSERTION_PATTERN = /^\[REDACTED:sha256:([0-9a-f]{64})\]$/;

/** Redact credentials from captured HTTP headers. */
export function redactHeaders(
	headers: Record<string, string>,
	sensitiveNames: readonly string[] = [],
): Record<string, string> {
	const normalizedNames = new Set(["authorization", "cookie", ...sensitiveNames.map((name) => name.toLowerCase())]);
	return Object.fromEntries(
		Object.entries(headers).map(([name, value]) => [
			name,
			normalizedNames.has(name.toLowerCase()) || isSensitiveKey(name) ? REDACTED : value,
		]),
	);
}

/** Redact credential-like query parameters from a captured request URL. */
export function redactUrl(value: string, sensitiveNames: readonly string[] = []): string {
	const url = new URL(value);
	if (url.username !== "" || url.password !== "") {
		url.username = url.username === "" ? "" : REDACTED;
		url.password = url.password === "" ? "" : REDACTED;
	}
	const normalizedNames = new Set(sensitiveNames.map((name) => name.toLowerCase()));
	for (const name of url.searchParams.keys()) {
		if (normalizedNames.has(name.toLowerCase()) || isSensitiveKey(name)) {
			url.searchParams.set(name, REDACTED);
		}
	}
	return url.toString();
}

/** Redact credential-like fields from a typed JSON request value. */
export function redactJsonValue(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(redactJsonValue);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			isSensitiveKey(key) ? REDACTED : redactJsonValue(item),
		]),
	);
}

/** Redact credential-like fields from an untrusted HTTP response value. */
export function redactUnknownJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redactUnknownJson);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			isSensitiveKey(key) ? REDACTED : redactUnknownJson(item),
		]),
	);
}

/**
 * Redact one assertion before it is persisted. `field_equals` keeps a hash of the expected value so
 * a later revision can still be compared without storing the secret itself.
 */
export function redactAssertion(assertion: TestAssertion): TestAssertion {
	if (assertion.kind !== "field_equals") return assertion;
	const finalSegment = assertion.path.split(".").at(-1) ?? "";
	return {
		...assertion,
		expected: isSensitiveKey(finalSegment)
			? redactedAssertionValue(assertion.expected)
			: redactAssertionExpected(assertion.expected),
	};
}

/** Remove resolved credentials from a persisted assertion result. */
export function redactAssertionResult(result: AssertionResult): AssertionResult {
	return { ...result, assertion: redactAssertion(result.assertion) };
}

export type PlanRedactionOptions = {
	sensitiveHeaderNames?: readonly string[];
	sensitiveQueryNames?: readonly string[];
};

/** Create a report-safe copy of a test plan. */
export function redactTestPlan(plan: TestPlan, options: PlanRedactionOptions = {}): TestPlan {
	return {
		...plan,
		steps: plan.steps.map((step) => ({
			...step,
			path: redactPlanPath(step.path, options.sensitiveQueryNames ?? []),
			assertions: step.assertions.map(redactAssertion),
			...(step.headers === undefined ? {} : { headers: redactHeaders(step.headers, options.sensitiveHeaderNames) }),
			...(step.body === undefined ? {} : { body: redactJsonValue(step.body) }),
		})),
	};
}

/** Stable fingerprint of a submitted plan, used to prove a revision actually changed. */
export function planFingerprint(plan: TestPlan): string {
	// TestPlan is JSON by construction; the assertion records the narrowing.
	return digest(plan as unknown as JsonValue);
}

/**
 * Compare a candidate `field_equals` expected value with a persisted one. A persisted value that
 * was replaced by a hash must hash the candidate identically; otherwise credentials would make
 * every legitimate revision fail.
 */
export function redactedValueMatches(candidate: JsonValue, expected: JsonValue): boolean {
	if (typeof expected === "string") {
		const marker = REDACTED_ASSERTION_PATTERN.exec(expected);
		if (marker) return digest(candidate) === marker[1];
	}
	if (Array.isArray(candidate) && Array.isArray(expected)) {
		return candidate.length === expected.length
			&& candidate.every((item, index) => redactedValueMatches(item, expected[index]));
	}
	if (isJsonObject(candidate) && isJsonObject(expected)) {
		const candidateEntries = Object.entries(candidate);
		return candidateEntries.length === Object.keys(expected).length
			&& candidateEntries.every(([key, value]) => Object.hasOwn(expected, key) && redactedValueMatches(value, expected[key]));
	}
	return jsonValuesEqual(candidate, expected);
}

function redactPlanPath(path: string, sensitiveNames: readonly string[]): string {
	const queryIndex = path.indexOf("?");
	if (queryIndex === -1) return path;
	const normalizedNames = new Set(sensitiveNames.map((name) => name.toLowerCase()));
	const query = path.slice(queryIndex + 1).split("&").map((part) => {
		const separator = part.indexOf("=");
		if (separator === -1) return part;
		const rawName = part.slice(0, separator);
		const value = part.slice(separator + 1);
		const name = decodeComponent(rawName);
		if (!normalizedNames.has(name.toLowerCase()) && !isSensitiveKey(name)) return part;
		// A placeholder is not a secret; keep it readable so the revision check can still match it.
		if (findVariableNames(value).length > 0) return part;
		return `${rawName}=${encodeURIComponent(REDACTED)}`;
	});
	return `${path.slice(0, queryIndex + 1)}${query.join("&")}`;
}

function redactAssertionExpected(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(redactAssertionExpected);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			isSensitiveKey(key) ? redactedAssertionValue(item) : redactAssertionExpected(item),
		]),
	);
}

function redactedAssertionValue(value: JsonValue): string {
	return `${REDACTED_ASSERTION_PREFIX}${digest(value)}]`;
}

function digest(value: JsonValue): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function decodeComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function isJsonObject(value: JsonValue): value is Record<string, JsonValue> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitiveKey(key: string): boolean {
	const normalized = key.replaceAll(/[-_]/g, "").toLowerCase();
	return ["apikey", "accesstoken", "password", "refreshtoken", "secret", "token"].includes(normalized);
}
