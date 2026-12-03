import { getSensitiveRequestNames } from "./openapi-parser.ts";
import type { OpenApiEndpoint, OpenApiSecurityScheme, OpenApiSummary } from "./openapi-parser.ts";
import { validateBaseUrlOverride } from "./extension-command.ts";
import { parseTestPlan } from "./plan-loader.ts";
import { redactUrl, redactedValueMatches } from "./redaction.ts";
import type { SessionEntryLike } from "./session-entry.ts";
import type { JsonValue, PlanRun, TestAssertion, TestPlan } from "./types.ts";

export const API_FLOW_STATE_ENTRY = "api-flow-state";
export const API_FLOW_REPORT_ENTRY = "api-flow-report";
export const MAX_EXECUTIONS = 2;

export type ApiFlowDiagnosis =
	| { kind: "passed"; analysis: string }
	| { kind: "confirmed_api_defect"; analysis: string }
	| { kind: "plan_failed_after_revision"; analysis: string };

export type ApiFlowState = {
	version: 5;
	goal: string;
	specPath: string;
	/** Explicit endpoint selected by the user instead of OpenAPI servers[0].url. */
	baseUrlOverride?: string;
	/** When true, mutating HTTP methods are rejected before execution. */
	readOnly?: boolean;
	api?: OpenApiSummary;
	runs: PlanRun[];
	diagnosis?: ApiFlowDiagnosis;
};

export type ApiFlowReportData = {
	goal: string;
	apiTitle: string;
	baseUrl: string;
	runs: PlanRun[];
	diagnosis: ApiFlowDiagnosis;
	warnings?: string[];
};

/** Create the state for one `/api-test` workflow. */
export function createApiFlowState(
	goal: string,
	specPath: string,
	readOnly = false,
	baseUrlOverride?: string,
): ApiFlowState {
	return {
		version: 5,
		goal,
		specPath,
		...(baseUrlOverride === undefined ? {} : { baseUrlOverride }),
		...(readOnly ? { readOnly: true } : {}),
		runs: [],
	};
}

/**
 * Recover the latest ContractProbe state on the active session branch.
 *
 * Fails closed: if the newest state entry is corrupt, this returns undefined instead of falling back to
 * an older entry. Falling back would restore a smaller run count (or a pre-diagnosis state) and let the
 * workflow exceed MAX_EXECUTIONS or reopen a finished test. The user must start a new /api-test instead.
 */
export function restoreApiFlowState(entries: readonly SessionEntryLike[]): ApiFlowState | undefined {
	let latest: SessionEntryLike | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== API_FLOW_STATE_ENTRY) continue;
		latest = entry;
	}
	if (latest === undefined || latest.type !== "custom") return undefined;
	return parseStoredState(latest.data);
}

/** Attach the inspected OpenAPI facts to the active workflow. */
export function recordInspection(state: ApiFlowState, api: OpenApiSummary): ApiFlowState {
	return {
		...state,
		api: state.baseUrlOverride === undefined ? api : { ...api, baseUrl: state.baseUrlOverride },
	};
}

/** Add one deterministic execution while enforcing the workflow retry budget. */
export function recordRun(state: ApiFlowState, run: PlanRun, submittedPlan: TestPlan = run.plan): ApiFlowState {
	if (!state.api) throw new Error("必须先调用 inspect_api_spec");
	if (state.diagnosis) throw new Error("本次 API 测试已经提交最终诊断");
	const latest = state.runs.at(-1);
	if (latest?.passed && !needsFieldAssertions(latest)) throw new Error("最新执行已通过；请提交最终诊断");
	if (state.runs.length >= MAX_EXECUTIONS) {
		throw new Error(`最多执行 ${MAX_EXECUTIONS} 次测试计划；请提交最终诊断`);
	}
	validateRevision(state.runs, submittedPlan);
	return { ...state, runs: [...state.runs, run] };
}

/**
 * Reject a revision that drops or relaxes an assertion which already failed deterministically.
 * Without this, a second plan could hide a confirmed defect or change an expected status to match
 * the observed behaviour.
 */
export function validateRevision(runs: readonly PlanRun[], plan: TestPlan): void {
	for (const failed of failedAssertions(runs)) {
		if (!planKeeps(plan, failed)) {
			throw new Error(
				`修订后的计划丢弃或放宽了失败断言：步骤 ${failed.stepId} 的 ${describeAssertion(failed.assertion)}`,
			);
		}
	}
}

/** Validate and record the model's final diagnosis. */
export function recordDiagnosis(state: ApiFlowState, diagnosis: ApiFlowDiagnosis): ApiFlowState {
	if (state.diagnosis) throw new Error("本次 API 测试已经提交最终诊断");
	validateDiagnosis(state.runs, diagnosis);
	return { ...state, diagnosis };
}

function validateDiagnosis(runs: readonly PlanRun[], diagnosis: ApiFlowDiagnosis): void {
	const latestRun = runs.at(-1);
	if (!latestRun) throw new Error("必须先调用 execute_api_test");

	switch (diagnosis.kind) {
		case "passed":
			if (!latestRun.passed) throw new Error("最新执行失败，不能提交 passed");
			// A status-only check passes on any body, so it cannot show the API is correct.
			for (const step of latestRun.steps) {
				if (hasUncheckedJsonBody(step)) {
					throw new Error(
						`步骤 ${step.stepId} 的 JSON 响应只有状态码断言，不能证明接口正确；请补充字段断言后再提交 passed`,
					);
				}
			}
			break;
		case "confirmed_api_defect":
			if (latestRun.passed) throw new Error("最新执行通过，不能确认接口缺陷");
			if (latestRun.steps.at(-1)?.outcome !== "assertion_failure") {
				throw new Error("只有确定性断言失败才能确认接口缺陷");
			}
			break;
		case "plan_failed_after_revision": {
			if (latestRun.passed) throw new Error("最新执行通过，不能报告计划失败");
			if (runs.length < MAX_EXECUTIONS) {
				throw new Error("只有修订并执行第二次后，才能报告 plan_failed_after_revision");
			}
			const previousRun = runs.at(-2);
			if (!previousRun || previousRun.planFingerprint === latestRun.planFingerprint) {
				throw new Error("第二次计划必须与第一次不同");
			}
			break;
		}
	}
}

/** Build the durable report shown in the Pi transcript. */
export function createReport(state: ApiFlowState): ApiFlowReportData {
	if (!state.api || !state.diagnosis) throw new Error("ContractProbe 状态尚未完成");
	if (!state.api.baseUrl) throw new Error("OpenAPI servers[0].url 缺失");
	const sideEffectWarning = potentialSideEffectWarning(state.runs);
	return {
		goal: state.goal,
		apiTitle: state.api.title,
		baseUrl: redactUrl(state.api.baseUrl, getSensitiveRequestNames(state.api).queryNames),
		runs: state.runs,
		diagnosis: state.diagnosis,
		...(sideEffectWarning === undefined ? {} : { warnings: [sideEffectWarning] }),
	};
}

/** A retry cannot roll back a real API. Surface that uncertainty when earlier runs wrote data. */
export function potentialSideEffectWarning(runs: readonly PlanRun[]): string | undefined {
	if (runs.length < 2) return undefined;
	const mutating = new Set(["POST", "PUT", "PATCH", "DELETE"]);
	const earlier = runs.slice(0, -1);
	if (!earlier.some((run) => run.steps.some((step) => mutating.has(step.request.method)))) return undefined;
	return "此前运行已发出可能改变数据的请求；修订重试不会自动回滚这些副作用，请在隔离环境中复核数据。";
}

function parseStoredState(value: unknown): ApiFlowState | undefined {
	// Session JSONL is a persisted trust boundary. Ignore incompatible or corrupt entries.
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const object = value as Record<string, unknown>;
	if (object.version !== 5 || typeof object.goal !== "string" || typeof object.specPath !== "string") {
		return undefined;
	}
	if (object.baseUrlOverride !== undefined && !isStoredBaseUrlOverride(object.baseUrlOverride)) return undefined;
	if (object.readOnly !== undefined && typeof object.readOnly !== "boolean") return undefined;
	if (!Array.isArray(object.runs) || object.runs.length > MAX_EXECUTIONS || !object.runs.every(isStoredRun)) {
		return undefined;
	}
	const runs = object.runs as PlanRun[];
	if (object.api !== undefined && !isStoredSummary(object.api)) return undefined;
	if (runs.length > 0 && object.api === undefined) return undefined;
	if (object.diagnosis !== undefined && !isStoredDiagnosis(object.diagnosis, runs)) return undefined;
	return value as ApiFlowState;
}

function parseStoredPlan(value: unknown): TestPlan | undefined {
	// A persisted plan must still pass the same parser used for fresh submissions.
	try {
		return parseTestPlan(value);
	} catch {
		return undefined;
	}
}

function isStoredRun(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const run = value as Record<string, unknown>;
	if (typeof run.passed !== "boolean" || typeof run.baseUrl !== "string" || run.baseUrl.length === 0) return false;
	if (typeof run.startedAt !== "string" || typeof run.finishedAt !== "string") return false;
	if (!isPlanFingerprint(run.planFingerprint)) return false;
	const plan = parseStoredPlan(run.plan);
	if (!plan) return false;
	if (!Array.isArray(run.steps)) return false;
	const steps = run.steps as unknown[];
	if (steps.length === 0 || steps.length > plan.steps.length) return false;
	if (!steps.every((step, index) => {
		const planStep = plan.steps[index];
		return planStep !== undefined && isStoredStep(step, planStep);
	})) {
		return false;
	}
	const passed = steps.length === plan.steps.length && steps.every(storedStepPassed);
	return run.passed === passed;
}

function isStoredStep(value: unknown, planStep: TestPlan["steps"][number]): boolean {
	if (!isRecord(value)) return false;
	const step = value as Record<string, unknown>;
	if (step.stepId !== planStep.id || typeof step.passed !== "boolean") return false;
	const outcome = step.outcome;
	if (
		outcome !== "passed"
		&& outcome !== "assertion_failure"
		&& outcome !== "plan_error"
		&& outcome !== "transport_error"
	) {
		return false;
	}
	if ((outcome === "passed") !== step.passed) return false;
	if (!isStoredRequest(step.request, planStep.method)) return false;
	if (step.response !== undefined && !isStoredResponse(step.response)) return false;
	if (!Array.isArray(step.assertions)) return false;
	const assertions = step.assertions as unknown[];
	if (assertions.length > planStep.assertions.length) return false;
	if ((outcome === "passed" || outcome === "assertion_failure") && assertions.length !== planStep.assertions.length) {
		return false;
	}
	if (!assertions.every((result, index) => isStoredAssertionResult(result, planStep.assertions[index]))) {
		return false;
	}
	if ((outcome === "plan_error" || outcome === "transport_error") && typeof step.errorMessage !== "string") {
		return false;
	}
	return true;
}

function storedStepPassed(value: unknown): boolean {
	return isRecord(value) && (value as Record<string, unknown>).passed === true;
}

function isStoredRequest(value: unknown, method: TestPlan["steps"][number]["method"]): boolean {
	if (!isRecord(value)) return false;
	const request = value as Record<string, unknown>;
	return request.method === method
		&& typeof request.url === "string"
		&& isStringRecord(request.headers)
		&& (request.body === undefined || isJsonValue(request.body));
}

function isStoredResponse(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const status = (value as Record<string, unknown>).status;
	return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

function isStoredAssertionResult(value: unknown, planAssertion: TestAssertion | undefined): boolean {
	if (planAssertion === undefined || !isRecord(value)) return false;
	const result = value as Record<string, unknown>;
	if (typeof result.passed !== "boolean" || typeof result.reason !== "string") return false;
	if (!isStoredAssertion(result.assertion)) return false;
	if (result.assertion.kind !== planAssertion.kind) return false;
	if (result.assertion.kind === "status") return true;
	return planAssertion.kind !== "status" && result.assertion.path === planAssertion.path;
}

function isStoredAssertion(value: unknown): value is TestAssertion {
	if (!isRecord(value)) return false;
	const assertion = value as Record<string, unknown>;
	switch (assertion.kind) {
		case "status":
			return typeof assertion.expected === "number"
				&& Number.isInteger(assertion.expected)
				&& assertion.expected >= 100
				&& assertion.expected <= 599;
		case "field_exists":
			return typeof assertion.path === "string";
		case "field_equals":
			return typeof assertion.path === "string" && isJsonValue(assertion.expected);
		case "number_lte":
			return typeof assertion.path === "string" && typeof assertion.expected === "number";
		default:
			return false;
	}
}

const STORED_METHODS = new Set(["DELETE", "GET", "PATCH", "POST", "PUT"]);
const STORED_PARAMETER_LOCATIONS = new Set(["cookie", "header", "path", "query"]);
const STORED_BODY_ENCODINGS = new Set(["form", "json", "multipart", "raw"]);

function isStoredSummary(value: unknown): value is OpenApiSummary {
	if (!isRecord(value)) return false;
	const summary = value as Record<string, unknown>;
	if (typeof summary.title !== "string" || typeof summary.version !== "string") return false;
	if (summary.baseUrl !== undefined && !isHttpUrl(summary.baseUrl)) return false;
	if (!isRecord(summary.securitySchemes)) return false;
	if (!Object.values(summary.securitySchemes).every(isStoredSecurityScheme)) return false;
	if (!Array.isArray(summary.endpoints) || !summary.endpoints.every(isStoredEndpoint)) return false;
	return Array.isArray(summary.skipped) && summary.skipped.every(isStoredSkippedEndpoint);
}

function isStoredSecurityScheme(value: unknown): value is OpenApiSecurityScheme {
	if (!isRecord(value)) return false;
	const scheme = value as Record<string, unknown>;
	switch (scheme.kind) {
		case "api_key":
			return typeof scheme.name === "string"
				&& typeof scheme.location === "string"
				&& STORED_PARAMETER_LOCATIONS.has(scheme.location)
				&& scheme.location !== "path";
		case "authorization":
			return true;
		case "unsupported":
			return typeof scheme.reason === "string";
		default:
			return false;
	}
}

function isStoredEndpoint(value: unknown): value is OpenApiEndpoint {
	if (!isRecord(value)) return false;
	const endpoint = value as Record<string, unknown>;
	if (typeof endpoint.method !== "string" || !STORED_METHODS.has(endpoint.method)) return false;
	if (typeof endpoint.path !== "string") return false;
	if (endpoint.summary !== undefined && typeof endpoint.summary !== "string") return false;
	if (endpoint.description !== undefined && typeof endpoint.description !== "string") return false;
	if (!Array.isArray(endpoint.security) || !endpoint.security.every(isStringArray)) return false;
	if (!Array.isArray(endpoint.parameters) || !endpoint.parameters.every(isStoredParameter)) return false;
	if (endpoint.requestBody !== undefined && !isStoredRequestBody(endpoint.requestBody)) return false;
	return Array.isArray(endpoint.responses)
		&& endpoint.responses.length > 0
		&& endpoint.responses.every(isStoredOpenApiResponse);
}

function isStoredParameter(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const parameter = value as Record<string, unknown>;
	return typeof parameter.name === "string"
		&& typeof parameter.required === "boolean"
		&& typeof parameter.location === "string"
		&& STORED_PARAMETER_LOCATIONS.has(parameter.location)
		&& (parameter.schema === undefined || isJsonValue(parameter.schema));
}

function isStoredRequestBody(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const requestBody = value as Record<string, unknown>;
	return typeof requestBody.required === "boolean"
		&& typeof requestBody.encoding === "string"
		&& STORED_BODY_ENCODINGS.has(requestBody.encoding)
		&& typeof requestBody.mediaType === "string"
		&& (requestBody.schema === undefined || isJsonValue(requestBody.schema));
}

function isStoredOpenApiResponse(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const response = value as Record<string, unknown>;
	return typeof response.status === "string"
		&& typeof response.description === "string"
		&& (response.schema === undefined || isJsonValue(response.schema));
}

function isStoredSkippedEndpoint(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const skipped = value as Record<string, unknown>;
	return typeof skipped.target === "string" && typeof skipped.reason === "string";
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStoredDiagnosis(value: unknown, runs: readonly PlanRun[]): boolean {
	const diagnosis = readStoredDiagnosis(value);
	if (!diagnosis) return false;
	try {
		validateDiagnosis(runs, diagnosis);
		return true;
	} catch {
		return false;
	}
}

function readStoredDiagnosis(value: unknown): ApiFlowDiagnosis | undefined {
	if (!isRecord(value) || typeof value.analysis !== "string") return undefined;
	switch (value.kind) {
		case "passed":
			return { kind: "passed", analysis: value.analysis };
		case "confirmed_api_defect":
			return { kind: "confirmed_api_defect", analysis: value.analysis };
		case "plan_failed_after_revision":
			return { kind: "plan_failed_after_revision", analysis: value.analysis };
		default:
			return undefined;
	}
}

function isHttpUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function isStoredBaseUrlOverride(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		validateBaseUrlOverride(value);
		return true;
	} catch {
		return false;
	}
}

function isStringRecord(value: unknown): boolean {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isPlanFingerprint(value: unknown): boolean {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
	if (depth > 100) return false;
	if (value === null || typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
	if (isRecord(value)) return Object.values(value).every((item) => isJsonValue(item, depth + 1));
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A passed step returned a JSON body that only its status code was checked against. */
/**
 * A run that passed only on status codes, where a JSON step has no field assertion, cannot be
 * submitted as `passed`. The model must be allowed to run a revised plan that adds those assertions;
 * otherwise the run and the diagnosis gate block each other.
 */
export function needsFieldAssertions(run: PlanRun): boolean {
	return run.passed && run.steps.some(hasUncheckedJsonBody);
}

function hasUncheckedJsonBody(step: PlanRun["steps"][number]): boolean {
	const body: unknown = step.response?.body;
	if (step.outcome !== "passed" || body === null || typeof body !== "object") return false;
	// Binary responses are recorded as metadata and can only be checked by status code.
	if (isRecord(body) && body.kind === "binary") return false;
	return !step.assertions.some((result) => result.assertion.kind !== "status");
}

/** Assertions that failed deterministically, paired with the request that submitted them. */
function failedAssertions(runs: readonly PlanRun[]): {
	stepId: string;
	method: TestPlan["steps"][number]["method"];
	path: string;
	assertion: TestAssertion;
}[] {
	const failed: {
		stepId: string;
		method: TestPlan["steps"][number]["method"];
		path: string;
		assertion: TestAssertion;
	}[] = [];
	for (const run of runs) {
		run.steps.forEach((step, stepIndex) => {
			// executePlan records one result per submitted step in order, so indexes line up.
			const submitted = run.plan.steps[stepIndex];
			if (!submitted) return;
			step.assertions.forEach((result, assertionIndex) => {
				if (result.passed) return;
				const assertion = submitted.assertions[assertionIndex];
				if (assertion) {
					failed.push({
						stepId: submitted.id,
						method: submitted.method,
						path: submitted.path,
						assertion,
					});
				}
			});
		});
	}
	return failed;
}

function planKeeps(plan: TestPlan, failed: ReturnType<typeof failedAssertions>[number]): boolean {
	// Query values are request data, not endpoint identity; a redacted query must not break matching.
	return plan.steps
		.filter((step) =>
			step.id === failed.stepId
			&& step.method === failed.method
			&& pathIdentity(step.path) === pathIdentity(failed.path)
		)
		.some((step) => step.assertions.some((assertion) => isSameOrStricter(assertion, failed.assertion)));
}

function pathIdentity(path: string): string {
	const queryIndex = path.indexOf("?");
	return queryIndex === -1 ? path : path.slice(0, queryIndex);
}

function isSameOrStricter(candidate: TestAssertion, failed: TestAssertion): boolean {
	switch (failed.kind) {
		case "status":
			return candidate.kind === "status" && candidate.expected === failed.expected;
		case "field_exists":
			return candidate.kind === "field_exists" && candidate.path === failed.path;
		case "field_equals":
			return candidate.kind === "field_equals"
				&& candidate.path === failed.path
				&& redactedValueMatches(candidate.expected, failed.expected);
		case "number_lte":
			return candidate.kind === "number_lte"
				&& candidate.path === failed.path
				&& candidate.expected <= failed.expected;
	}
}

export function describeAssertion(assertion: TestAssertion): string {
	switch (assertion.kind) {
		case "status":
			return `status ${assertion.expected}`;
		case "field_exists":
			return `field_exists ${assertion.path}`;
		case "field_equals":
			return `field_equals ${assertion.path}`;
		case "number_lte":
			return `number_lte ${assertion.path} <= ${assertion.expected}`;
	}
}
