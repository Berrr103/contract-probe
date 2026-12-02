/** Synthetic binary parts that plans use instead of reading files from disk. */

import type { JsonValue } from "./types.ts";

/** Largest payload a plan may generate, so a typo cannot allocate gigabytes. */
export const MAX_PART_BYTES = 5 * 1024 * 1024;

/** Largest total of synthetic parts in one multipart body. */
export const MAX_MULTIPART_BYTES = 16 * 1024 * 1024;

export type BinaryPart = {
	bytes: number;
	filename?: string;
	contentType?: string;
};

/**
 * Read a plan value as a binary part: `{ bytes, filename?, contentType? }`.
 * Returns undefined for values that are not parts, and throws when a part is malformed.
 */
export function readBinaryPart(value: JsonValue, label: string): BinaryPart | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const object = value as Record<string, JsonValue>;
	if (object.bytes === undefined) return undefined;

	const bytes = object.bytes;
	if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
		throw new Error(`${label}.bytes 必须是非负整数`);
	}
	if (bytes > MAX_PART_BYTES) {
		throw new Error(`${label}.bytes 不能超过 ${MAX_PART_BYTES}`);
	}
	const filename = object.filename;
	const contentType = object.contentType;
	if (filename !== undefined && typeof filename !== "string") {
		throw new Error(`${label}.filename 必须是字符串`);
	}
	if (contentType !== undefined && typeof contentType !== "string") {
		throw new Error(`${label}.contentType 必须是字符串`);
	}
	return {
		bytes,
		...(filename === undefined ? {} : { filename }),
		...(contentType === undefined ? {} : { contentType }),
	};
}

/** Deterministic payload for a synthetic part: no file reads and no random bytes. */
export function binaryPartContent(part: BinaryPart): Uint8Array<ArrayBuffer> {
	return new Uint8Array(part.bytes).fill(0x61);
}
