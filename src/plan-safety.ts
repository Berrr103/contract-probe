import type { TestPlan } from "./types.ts";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** True when a plan can change server-side state. */
export function planHasWrites(plan: TestPlan): boolean {
	return plan.steps.some((step) => MUTATING_METHODS.has(step.method));
}

/** Fail before HTTP when the caller requested a read-only run. */
export function assertReadOnlyPlan(plan: TestPlan): void {
	const writes = plan.steps.filter((step) => MUTATING_METHODS.has(step.method));
	if (writes.length === 0) return;
	const summary = writes.map((step) => `${step.method} ${step.path}`).join("、");
	throw new Error(`只读模式拒绝可能修改数据的请求：${summary}`);
}

/** Human-readable preview used before execution. It intentionally omits headers and bodies. */
export function renderPlanPreview(plan: TestPlan): string {
	const lines = plan.steps.map((step, index) => {
		const marker = MUTATING_METHODS.has(step.method) ? "[写]" : "[读]";
		return `${index + 1}. ${marker} ${step.method} ${step.path}`;
	});
	const writeCount = plan.steps.filter((step) => MUTATING_METHODS.has(step.method)).length;
	return [
		`计划：${plan.name}`,
		`步骤：${plan.steps.length}（写请求 ${writeCount}）`,
		...lines,
	].join("\n");
}
