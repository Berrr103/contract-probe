import { Type } from "typebox";

const AssertionSchema = Type.Union([
	Type.Object({
		kind: Type.Literal("status"),
		expected: Type.Integer({ minimum: 100, maximum: 599 }),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("field_exists"),
		path: Type.String({ minLength: 1 }),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("field_equals"),
		path: Type.String({ minLength: 1 }),
		expected: Type.Unknown(),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("number_lte"),
		path: Type.String({ minLength: 1 }),
		expected: Type.Number(),
	}, { additionalProperties: false }),
]);

export const TestPlanSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	steps: Type.Array(Type.Object({
		id: Type.String({ minLength: 1 }),
		method: Type.Union([
			Type.Literal("DELETE"),
			Type.Literal("GET"),
			Type.Literal("PATCH"),
			Type.Literal("POST"),
			Type.Literal("PUT"),
		]),
		path: Type.String({ minLength: 1, description: "请求路径，可含 {{name}} 变量，例如 /orders/{{orderId}}。" }),
		headers: Type.Optional(Type.Record(Type.String(), Type.String(), {
			description: "请求头。引用变量必须写成 {{name}}，不要用 ${name}。鉴权头写成 \"Bearer {{token}}\"。",
		})),
		body: Type.Optional(Type.Unknown({
			description: "请求体。字符串值中可用 {{name}} 引用前序步骤保存的变量；不要用 ${name}。",
		})),
		save: Type.Optional(Type.Record(Type.String(), Type.String(), {
			description: "把响应 JSON Path（如 $.token、$.items[0].id）保存为变量名，后续步骤用 {{变量名}} 引用。",
		})),
		assertions: Type.Array(AssertionSchema, { minItems: 1 }),
	}, { additionalProperties: false }), { minItems: 1 }),
}, { additionalProperties: false });

export const DiagnosisSchema = Type.Union([
	Type.Object({
		kind: Type.Literal("passed"),
		analysis: Type.String({ minLength: 1 }),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("confirmed_api_defect"),
		analysis: Type.String({ minLength: 1 }),
	}, { additionalProperties: false }),
	Type.Object({
		kind: Type.Literal("plan_failed_after_revision"),
		analysis: Type.String({ minLength: 1 }),
	}, { additionalProperties: false }),
]);
