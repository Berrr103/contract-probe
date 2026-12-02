import assert from "node:assert/strict";
import test from "node:test";

import { readJsonPath, validateJsonPath } from "../src/json-path.ts";

const body = {
	id: "order-1",
	items: [
		{ id: "a", ownerId: "alice" },
		{ id: "b", ownerId: "bob" },
	],
	nested: { list: [{ value: 7 }] },
};

test("读取对象字段和嵌套字段", () => {
	assert.equal(readJsonPath(body, "$.id"), "order-1");
	assert.equal(readJsonPath(body, "$.nested.list"), body.nested.list);
});

test("读取数组下标，支持下标后继续取字段", () => {
	assert.deepEqual(readJsonPath(body, "$.items[0]"), { id: "a", ownerId: "alice" });
	assert.equal(readJsonPath(body, "$.items[1].ownerId"), "bob");
	assert.equal(readJsonPath(body, "$.nested.list[0].value"), 7);
});

test("下标越界、类型不符或字段缺失时返回 undefined，而不是抛错", () => {
	assert.equal(readJsonPath(body, "$.items[5]"), undefined);
	assert.equal(readJsonPath(body, "$.id[0]"), undefined);
	assert.equal(readJsonPath(body, "$.items[0].missing"), undefined);
	assert.equal(readJsonPath(body, "$.missing.value"), undefined);
});

test("子集之外的写法仍然被拒绝", () => {
	for (const path of ["$..id", "$.items[*]", "$.items[-1]", "$.items[0:1]", "items[0]", "$.items[a]", "$.items[]"]) {
		assert.throws(() => validateJsonPath(path), /不支持的 JSON Path/, path);
	}
});

test("原型链上的属性不会被当作字段读到", () => {
	assert.equal(readJsonPath(body, "$.constructor"), undefined);
	assert.equal(readJsonPath(body, "$.__proto__"), undefined);
});
