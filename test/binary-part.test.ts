import assert from "node:assert/strict";
import test from "node:test";

import { MAX_PART_BYTES, binaryPartContent, readBinaryPart } from "../src/binary-part.ts";

test("读取合成文件零件", () => {
	assert.deepEqual(readBinaryPart({ bytes: 16, filename: "a.png", contentType: "image/png" }, "p"), {
		bytes: 16,
		filename: "a.png",
		contentType: "image/png",
	});
	assert.deepEqual(readBinaryPart({ bytes: 0 }, "p"), { bytes: 0 });
	assert.equal(readBinaryPart({ note: "x" }, "p"), undefined);
	assert.equal(readBinaryPart("text", "p"), undefined);
});

test("拒绝非法零件", () => {
	assert.throws(() => readBinaryPart({ bytes: 1.5 }, "p"), /必须是非负整数/);
	assert.throws(() => readBinaryPart({ bytes: -1 }, "p"), /必须是非负整数/);
	assert.throws(() => readBinaryPart({ bytes: MAX_PART_BYTES + 1 }, "p"), /不能超过/);
	assert.throws(() => readBinaryPart({ bytes: 1, filename: 2 }, "p"), /filename 必须是字符串/);
});

test("零件内容是确定性的", () => {
	const content = binaryPartContent({ bytes: 4 });
	assert.deepEqual(Array.from(content), [0x61, 0x61, 0x61, 0x61]);
	assert.deepEqual(Array.from(binaryPartContent({ bytes: 4 })), Array.from(content));
});
