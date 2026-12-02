/**
 * The only shape the workflow state machine needs from a conversation host.
 *
 * ContractProbe used to import the Pi host's `SessionEntry` type, which meant the core could not be
 * type-checked (and therefore not trusted) without the host package installed. The state machine only
 * ever reads `type`, `customType` and `data`, so it depends on those three fields instead. The Pi type
 * satisfies this structurally, and the CLI can resume state from a plain JSONL transcript.
 *
 * Extra host fields are allowed structurally; this interface deliberately lists only the fields this
 * project reads, without requiring an index signature that Pi's SessionEntry types do not declare.
 */
export type SessionEntryLike = {
	type: string;
	customType?: string;
	data?: unknown;
};
