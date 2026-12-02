/** JSON values accepted in API request bodies, variables, and expected values. */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| { [key: string]: JsonValue };

/** HTTP methods supported by the MVP executor. */
export type HttpMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";

/** How one step's request body is encoded on the wire. */
export type BodyEncoding = "form" | "json" | "multipart" | "raw";

/** Encoding and media type a step must use to send its body. */
export type StepBodyFormat = {
	encoding: BodyEncoding;
	mediaType: string;
};

/** Response body that is not text: recorded as metadata instead of content. */
export type BinaryBody = {
	kind: "binary";
	bytes: number;
	contentType: string;
};

/** A deterministic assertion evaluated without an LLM. */
export type TestAssertion =
	| {
			kind: "status";
			expected: number;
	  }
	| {
			kind: "field_exists";
			path: string;
	  }
	| {
			kind: "field_equals";
			path: string;
			expected: JsonValue;
	  }
	| {
			kind: "number_lte";
			path: string;
			expected: number;
	  };

/** One HTTP action in a stateful test plan. */
export type TestStep = {
	id: string;
	method: HttpMethod;
	path: string;
	headers?: Record<string, string>;
	body?: JsonValue;
	save?: Record<string, string>;
	assertions: TestAssertion[];
};

/** A structured test plan produced by a fixture now and by the Agent later. */
export type TestPlan = {
	name: string;
	steps: TestStep[];
};

/** Result of one deterministic assertion. */
export type AssertionResult = {
	assertion: TestAssertion;
	passed: boolean;
	reason: string;
};

type StepResultBase = {
	stepId: string;
	request: {
		method: HttpMethod;
		url: string;
		headers: Record<string, string>;
		body?: JsonValue;
	};
	response?: {
		status: number;
		body: unknown;
	};
	assertions: AssertionResult[];
};

/** Captured request and response for one plan step. */
export type StepResult =
	| (StepResultBase & { outcome: "passed"; passed: true })
	| (StepResultBase & { outcome: "assertion_failure"; passed: false })
	| (StepResultBase & {
			outcome: "plan_error" | "transport_error";
			passed: false;
			errorMessage: string;
	  });

/** Complete deterministic execution of a test plan. */
export type PlanRun = {
	/** The submitted plan as persisted: request credentials redacted, variables unresolved. */
	plan: TestPlan;
	/** Hash of the submitted plan before redaction; used to require a real revision. */
	planFingerprint: string;
	baseUrl: string;
	startedAt: string;
	finishedAt: string;
	steps: StepResult[];
	passed: boolean;
};
