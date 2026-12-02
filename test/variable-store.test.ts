import assert from "node:assert/strict";
import test from "node:test";

import { VariableStore, findVariableNames } from "../src/variable-store.ts";

test("整串占位符保留原始类型，嵌入字符串时转成文本", () => {
	const variables = new VariableStore({ amount: 100, flag: false });

	assert.equal(variables.resolve("{{amount}}"), 100);
	assert.equal(variables.resolve("{{flag}}"), false);
	assert.equal(variables.resolve("amount={{amount}}&flag={{flag}}"), "amount=100&flag=false");
});

test("递归替换对象和数组里的占位符", () => {
	const variables = new VariableStore({ token: "abc", orderId: "order-2" });

	assert.deepEqual(
		variables.resolve({ headers: { authorization: "Bearer {{token}}" }, ids: ["{{orderId}}", 1] }),
		{ headers: { authorization: "Bearer abc" }, ids: ["order-2", 1] },
	);
});

test("null 和容器不能嵌入字符串", () => {
	const variables = new VariableStore({ token: null, user: { id: 1 } });

	assert.throws(() => variables.resolve("Bearer {{token}}"), /变量 token 不能嵌入字符串/);
	assert.throws(() => variables.resolve("user={{user}}"), /变量 user 不能嵌入字符串/);
	assert.equal(variables.resolve("{{token}}"), null);
});

test("引用不存在的变量时报错", () => {
	assert.throws(() => new VariableStore().resolve("{{missing}}"), /缺少变量：missing/);
});

test("findVariableNames 收集模板中的所有引用", () => {
	assert.deepEqual(findVariableNames("/orders/{{orderId}}/refund?k={{token}}"), ["orderId", "token"]);
	assert.deepEqual(findVariableNames("{{$timestamp}}"), ["$timestamp"]);
	assert.deepEqual(findVariableNames("no placeholder"), []);
});
