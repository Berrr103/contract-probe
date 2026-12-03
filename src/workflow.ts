import { executePlan } from "./executor.ts";
import { getSensitiveRequestNames, loadOpenApi } from "./openapi-parser.ts";
import type { OpenApiSummary } from "./openapi-parser.ts";
import { parseTestPlan } from "./plan-loader.ts";
import { assertReadOnlyPlan } from "./plan-safety.ts";
import { validatePlanAgainstOpenApi } from "./plan-validator.ts";
import type { PlanRun, StepBodyFormat, TestPlan } from "./types.ts";
import {
	MAX_EXECUTIONS,
	createApiFlowState,
	createReport,
	describeAssertion,
	needsFieldAssertions,
	recordDiagnosis,
	recordInspection,
	recordRun,
	validateRevision,
} from "./workflow-state.ts";
import type { ApiFlowDiagnosis, ApiFlowReportData, ApiFlowState } from "./workflow-state.ts";

/**
 * The programmable half of ContractProbe.
 *
 * The Pi extension and the CLI are two front-ends over this module: both feed structured plans to the
 * same validators, the same deterministic executor and the same retry state machine. Nothing here
 * imports a host package, which is why the CLI can run on a clean checkout with no dependencies.
 */

/** Everything a planner needs to write the next plan. */
export type PlanAttempt = {
	/** 1-based: the first plan is attempt 1. */
	attempt: number;
	goal: string;
	api: OpenApiSummary;
	/** The last plan that actually ran, with its deterministic result. */
	previous?: { plan: TestPlan; run: PlanRun };
	/** Why the last plan was rejected before any request was sent. */
	rejection?: string;
};

/**
 * A planner turns the goal plus the OpenAPI facts into a structured plan.
 *
 * It may throw when it cannot produce one; the workflow treats that the same as a rejected plan and
 * spends one attempt on it. The returned value is re-parsed, so an untrusted planner cannot smuggle
 * malformed data into the executor.
 */
export type Planner = (attempt: PlanAttempt) => Promise<unknown>;

export type WorkflowEvent =
	| { kind: "inspected"; api: OpenApiSummary }
	| { kind: "plan_rejected"; attempt: number; reason: string }
	| { kind: "run"; attempt: number; run: PlanRun }
	| { kind: "diagnosis"; diagnosis: ApiFlowDiagnosis["kind"]; analysis: string };

export type RunWorkflowOptions = {
	specPath: string;
	goal: string;
	planner: Planner;
	/** Overrides `servers[0].url`, e.g. a staging deployment of the same API. */
	baseUrl?: string;
	timeoutMs?: number;
	/**
	 * Total planner calls, including plans rejected before execution. The default leaves room for the
	 * one revision the product allows plus one discarded plan, so a planner that keeps emitting
	 * invalid JSON cannot loop forever.
	 */
	maxAttempts?: number;
	onEvent?: (event: WorkflowEvent) => void;
	signal?: AbortSignal;
	/** Reject POST/PUT/PATCH/DELETE before any HTTP request is sent. */
	readOnly?: boolean;
};

export type WorkflowOutcome =
	| "passed"
	| "confirmed_api_defect"
	| "plan_failed_after_revision"
	/** The workflow stopped without evidence for any of the three conclusions. Never reported as success. */
	| "inconclusive";

export type WorkflowResult = {
	goal: string;
	outcome: WorkflowOutcome;
	analysis: string;
	api: OpenApiSummary;
	baseUrl: string;
	state: ApiFlowState;
	/** Present for every outcome the state machine accepts as a diagnosis. */
	report?: ApiFlowReportData;
};

const DEFAULT_TIMEOUT_MS = 10_000;

/** Validation work that must happen before any request leaves the process. */
export type PreparedPlan = {
	bodies: Record<string, StepBodyFormat>;
	sensitiveHeaderNames: string[];
	sensitiveQueryNames: string[];
};

/**
 * Cross-check a plan against the spec and against the previous run, without sending anything.
 *
 * Both checks run before the first request so a plan that would be rejected costs no HTTP side
 * effects; the same order the extension uses.
 */
export function preparePlan(
	plan: TestPlan,
	api: OpenApiSummary,
	runs: readonly PlanRun[] = [],
): PreparedPlan {
	const bodies = validatePlanAgainstOpenApi(plan, api);
	validateRevision(runs, plan);
	const sensitive = getSensitiveRequestNames(api);
	return {
		bodies,
		sensitiveHeaderNames: sensitive.headerNames,
		sensitiveQueryNames: sensitive.queryNames,
	};
}

/** Execute a plan that already passed {@link preparePlan}. */
export async function executePrepared(
	plan: TestPlan,
	prepared: PreparedPlan,
	options: { baseUrl: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<PlanRun> {
	return executePlan(plan, {
		baseUrl: options.baseUrl,
		bodies: prepared.bodies,
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		sensitiveHeaderNames: prepared.sensitiveHeaderNames,
		sensitiveQueryNames: prepared.sensitiveQueryNames,
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
}

export type ExecuteSinglePlanOptions = {
	baseUrl: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	readOnly?: boolean;
};

/**
 * Run one hand-written plan. There is no revision budget here: a plan error is reported as a plan
 * error, and the caller decides what that means.
 */
export async function executeSinglePlan(
	plan: TestPlan,
	api: OpenApiSummary,
	options: ExecuteSinglePlanOptions,
): Promise<PlanRun> {
	const prepared = preparePlan(plan, api);
	if (options.readOnly) assertReadOnlyPlan(plan);
	return executePrepared(plan, prepared, options);
}

/**
 * Run the full inspect -> plan -> execute -> (revise once) -> diagnose loop.
 *
 * The diagnosis is derived from the deterministic run, not asked of the model: the same evidence
 * always produces the same conclusion, and a model cannot talk a failed assertion into a pass.
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowResult> {
	const api = await loadOpenApi(options.specPath);
	const baseUrl = options.baseUrl ?? api.baseUrl;
	if (baseUrl === undefined) {
		throw new Error("OpenAPI 没有 servers[0].url，请用 --base-url 指定被测服务地址");
	}
	// Every later stage reads the effective target from the inspected facts, so a --base-url override
	// shows up in the report instead of the address the spec happens to document.
	const inspected: OpenApiSummary = api.baseUrl === baseUrl ? api : { ...api, baseUrl };

	let state = recordInspection(createApiFlowState(options.goal, options.specPath), inspected);
	options.onEvent?.({ kind: "inspected", api: inspected });

	const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_EXECUTIONS + 1);
	let previous: { plan: TestPlan; run: PlanRun } | undefined;
	let rejection: string | undefined;

	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		if (state.runs.length >= MAX_EXECUTIONS) break;

		let plan: TestPlan;
		let prepared: PreparedPlan;
		try {
			// A planner is an external trust boundary: re-parse whatever it returns.
			plan = parseTestPlan(await options.planner({
				attempt,
				goal: options.goal,
				api: inspected,
				...(previous === undefined ? {} : { previous }),
				...(rejection === undefined ? {} : { rejection }),
			}));
			prepared = preparePlan(plan, inspected, state.runs);
			if (options.readOnly) assertReadOnlyPlan(plan);
		} catch (error) {
			rejection = errorMessage(error);
			options.onEvent?.({ kind: "plan_rejected", attempt, reason: rejection });
			continue;
		}

		rejection = undefined;
		const run = await executePrepared(plan, prepared, {
			baseUrl,
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
		state = recordRun(state, run, plan);
		previous = { plan, run };
		options.onEvent?.({ kind: "run", attempt, run });

		if (run.passed && !needsFieldAssertions(run)) break;
		// A deterministic assertion failure is evidence about the service. Revising the plan cannot
		// change it, and trying again would only add side effects.
		if (!run.passed && run.steps.at(-1)?.outcome === "assertion_failure") break;
	}

	return conclude(state, inspected, options);
}

function conclude(state: ApiFlowState, api: OpenApiSummary, options: RunWorkflowOptions): WorkflowResult {
	const latest = state.runs.at(-1);
	const base = { goal: options.goal, api, baseUrl: api.baseUrl ?? "", state };

	if (latest === undefined) {
		return {
			...base,
			outcome: "inconclusive",
			analysis: "没有计划通过 OpenAPI 校验，因此没有发出任何请求。",
		};
	}

	if (latest.passed && needsFieldAssertions(latest)) {
		return {
			...base,
			outcome: "inconclusive",
			analysis: "执行通过，但返回 JSON 的步骤只断言了状态码；只校验状态码不能证明接口正确，因此不判定通过。",
		};
	}

	const diagnosis = deriveDiagnosis(state, options.goal);
	if (diagnosis === undefined) {
		return {
			...base,
			outcome: "inconclusive",
			analysis: describeRuns(state.runs),
		};
	}

	const completed = recordDiagnosis(state, diagnosis);
	options.onEvent?.({ kind: "diagnosis", diagnosis: diagnosis.kind, analysis: diagnosis.analysis });
	return {
		goal: options.goal,
		api,
		baseUrl: api.baseUrl ?? "",
		state: completed,
		report: createReport(completed),
		outcome: diagnosis.kind,
		analysis: diagnosis.analysis,
	};
}

/**
 * Turn the recorded runs into the strongest conclusion the evidence supports.
 *
 * `undefined` means "not enough evidence"; the caller reports that honestly instead of forcing a
 * three-way verdict the state machine would reject.
 */
function deriveDiagnosis(state: ApiFlowState, goal: string): ApiFlowDiagnosis | undefined {
	const latest = state.runs.at(-1);
	if (latest === undefined) return undefined;

	if (latest.passed) {
		return {
			kind: "passed",
			analysis: `目标「${goal}」在 ${latest.steps.length} 个步骤内全部满足断言，第 ${state.runs.length} 次计划通过。`,
		};
	}

	const failed = latest.steps.find((step) => !step.passed);
	if (failed === undefined) return undefined;

	if (failed.outcome === "assertion_failure") {
		const assertion = failed.assertions.find((result) => !result.passed);
		const detail = assertion === undefined
			? "断言不满足"
			: `${describeAssertion(assertion.assertion)} 失败：${assertion.reason}`;
		return {
			kind: "confirmed_api_defect",
			analysis: `步骤 ${failed.stepId}（${failed.request.method} ${failed.request.url}）返回 ${failed.response?.status ?? "无响应"}，${detail}。该结论来自确定性断言，不取决于模型判断。`,
		};
	}

	// Only a run that got executed twice and still failed on plan-side grounds can be reported as
	// such: the state machine requires two runs with different plans.
	if (state.runs.length < MAX_EXECUTIONS) return undefined;
	if (state.runs.at(-2)?.planFingerprint === latest.planFingerprint) return undefined;

	return {
		kind: "plan_failed_after_revision",
		analysis: `${describeRuns(state.runs)}\n两次计划都没有形成可判定的结果，报告保留了两轮完整请求与响应。`,
	};
}

/** One line per run, naming the step and the reason it stopped. */
export function describeRuns(runs: readonly PlanRun[]): string {
	return runs.map((run, index) => {
		const order = index + 1;
		const failed = run.steps.find((step) => !step.passed);
		if (failed === undefined) {
			return `第 ${order} 次执行通过，${run.steps.length} 个步骤全部满足断言。`;
		}
		const where = `${failed.request.method} ${failed.stepId}（HTTP ${failed.response?.status ?? "无响应"}）`;
		if (failed.outcome === "assertion_failure") {
			const assertion = failed.assertions.find((result) => !result.passed);
			return `第 ${order} 次执行在 ${where} 断言失败：${assertion?.reason ?? "断言不满足"}。`;
		}
		return `第 ${order} 次执行在 ${where} 因${failed.outcome === "plan_error" ? "计划" : "传输"}错误中断：${failed.errorMessage}。`;
	}).join("\n");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
