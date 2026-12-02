import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import type { JsonValue } from "./types.ts";

/** Every switchable defect in the Demo API. Each one is off by default and documented in eval/defects.json. */
export type DemoDefect =
	| "accept-invalid-email"
	| "accept-wrong-password"
	| "allow-cross-user-order-read"
	| "allow-excessive-refund"
	| "allow-duplicate-email"
	| "allow-anonymous-order-read"
	| "allow-page-overflow-leak"
	| "allow-refund-after-window"
	| "allow-cumulative-refund-overflow"
	| "allow-duplicate-order-on-replay"
	| "allow-oversell"
	| "allow-ship-cancelled-order";

export const DEMO_DEFECTS: readonly DemoDefect[] = [
	"accept-invalid-email",
	"accept-wrong-password",
	"allow-cross-user-order-read",
	"allow-excessive-refund",
	"allow-duplicate-email",
	"allow-anonymous-order-read",
	"allow-page-overflow-leak",
	"allow-refund-after-window",
	"allow-cumulative-refund-overflow",
	"allow-duplicate-order-on-replay",
	"allow-oversell",
	"allow-ship-cancelled-order",
];

export type DemoApiOptions = {
	defects?: ReadonlySet<DemoDefect>;
};

/** Refunds are allowed only within this many days after the order was created. */
export const REFUND_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

type User = {
	id: string;
	email: string;
	password: string;
};

type OrderStatus = "active" | "cancelled" | "shipped";

type Order = {
	id: string;
	ownerId: string;
	amount: number;
	refundAmount: number;
	status: OrderStatus;
	sku?: string;
	createdAt: number;
};

/** Create the small in-memory HTTP API used by ContractProbe examples and tests. */
export function createDemoApiServer(options: DemoApiOptions = {}): Server {
	const defects = options.defects ?? new Set<DemoDefect>();
	const now = Date.now();
	const users = new Map<string, User>([
		["alice@example.com", { id: "alice", email: "alice@example.com", password: "correct-password" }],
		["bob@example.com", { id: "bob", email: "bob@example.com", password: "bob-password" }],
	]);
	const orders = new Map<string, Order>([
		["order-1", { id: "order-1", ownerId: "alice", amount: 100, refundAmount: 80, status: "active", createdAt: now }],
		[
			"order-old",
			{
				id: "order-old",
				ownerId: "alice",
				amount: 50,
				refundAmount: 0,
				status: "active",
				createdAt: now - 40 * DAY_MS,
			},
		],
	]);
	// Limited SKUs: each successful order consumes one unit. Unlisted SKUs have unlimited stock.
	const stock = new Map<string, number>([["limited", 1]]);
	const idempotencyKeys = new Map<string, string>();
	const tokens = new Map<string, string>();
	let nextUserId = 1;
	let nextOrderId = 2;
	const userById = (userId: string): User | undefined =>
		[...users.values()].find((user) => user.id === userId);

	return createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://demo.local");

			if (request.method === "POST" && url.pathname === "/users") {
				const body = await readJsonObject(request);
				const email = requireString(body.email, "email");
				const password = requireString(body.password, "password");
				if (!defects.has("accept-invalid-email") && !isEmail(email)) {
					sendJson(response, 400, { error: "invalid email" });
					return;
				}
				if (users.has(email) && !defects.has("allow-duplicate-email")) {
					sendJson(response, 409, { error: "email already exists" });
					return;
				}

				const user = { id: `user-${nextUserId++}`, email, password };
				users.set(email, user);
				sendJson(response, 201, { id: user.id, email: user.email });
				return;
			}

			if (request.method === "POST" && url.pathname === "/login") {
				const body = await readJsonObject(request);
				const email = requireString(body.email, "email");
				const password = requireString(body.password, "password");
				const user = users.get(email);
				if (!user || (!defects.has("accept-wrong-password") && user.password !== password)) {
					sendJson(response, 401, { error: "invalid credentials" });
					return;
				}

				const token = `${user.id}-token`;
				tokens.set(token, user.id);
				sendJson(response, 200, { token, userId: user.id });
				return;
			}

			if (request.method === "POST" && url.pathname === "/orders") {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const body = await readJsonObject(request);
				const amount = requirePositiveNumber(body.amount, "amount");
				const sku = body.sku === undefined ? undefined : requireString(body.sku, "sku");

				const idempotencyKey = headerValue(request, "idempotency-key");
				const replayKey = idempotencyKey === undefined ? undefined : `${userId}:${idempotencyKey}`;
				const existingId = replayKey === undefined ? undefined : idempotencyKeys.get(replayKey);
				if (existingId !== undefined && !defects.has("allow-duplicate-order-on-replay")) {
					sendJson(response, 201, orderView(orders.get(existingId) as Order));
					return;
				}

				if (sku !== undefined && stock.has(sku)) {
					const left = stock.get(sku) ?? 0;
					if (left <= 0 && !defects.has("allow-oversell")) {
						sendJson(response, 409, { error: "out of stock" });
						return;
					}
					stock.set(sku, left - 1);
				}

				const order: Order = {
					id: `order-${nextOrderId++}`,
					ownerId: userId,
					amount,
					refundAmount: 0,
					status: "active",
					...(sku === undefined ? {} : { sku }),
					createdAt: Date.now(),
				};
				orders.set(order.id, order);
				if (replayKey !== undefined) idempotencyKeys.set(replayKey, order.id);
				sendJson(response, 201, orderView(order));
				return;
			}

			if (request.method === "GET" && url.pathname === "/orders") {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const page = readPositiveInt(url.searchParams.get("page"), 1, "page");
				const size = readPositiveInt(url.searchParams.get("size"), 10, "size");
				const owned = [...orders.values()].filter((order) => order.ownerId === userId);
				const start = (page - 1) * size;
				const pageItems = owned.slice(start, start + size);
				const outOfRange = start >= owned.length;
				const source = outOfRange && defects.has("allow-page-overflow-leak") ? [...orders.values()] : undefined;
				const items = source ?? pageItems;
				sendJson(response, 200, { items: items.map(orderView) });
				return;
			}

			if (request.method === "GET" && url.pathname === "/me") {
				const userId = authenticate(request, tokens);
				const user = userId ? userById(userId) : undefined;
				if (!user) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				sendJson(response, 200, { id: user.id, email: user.email });
				return;
			}

			if (request.method === "PUT" && url.pathname === "/me/password") {
				const userId = authenticate(request, tokens);
				const user = userId ? userById(userId) : undefined;
				if (!user) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const body = await readJsonObject(request);
				const oldPassword = requireString(body.oldPassword, "oldPassword");
				const newPassword = requireString(body.newPassword, "newPassword");
				if (user.password !== oldPassword) {
					sendJson(response, 400, { error: "old password is incorrect" });
					return;
				}
				user.password = newPassword;
				sendJson(response, 200, { id: user.id, passwordChanged: true });
				return;
			}

			const orderMatch = /^\/orders\/([^/]+)$/.exec(url.pathname);
			if (request.method === "GET" && orderMatch) {
				const userId = authenticate(request, tokens);
				if (!userId && !defects.has("allow-anonymous-order-read")) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const order = orders.get(orderMatch[1]);
				if (!order) {
					sendJson(response, 404, { error: "order not found" });
					return;
				}
				const isOwner = userId !== undefined && order.ownerId === userId;
				if (userId !== undefined && !isOwner && !defects.has("allow-cross-user-order-read")) {
					sendJson(response, 403, { error: "forbidden" });
					return;
				}

				sendJson(response, 200, orderView(order));
				return;
			}

			if (request.method === "DELETE" && orderMatch) {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const order = orders.get(orderMatch[1]);
				if (!order) {
					sendJson(response, 404, { error: "order not found" });
					return;
				}
				if (order.ownerId !== userId) {
					sendJson(response, 403, { error: "forbidden" });
					return;
				}
				orders.delete(order.id);
				sendJson(response, 200, { id: order.id, deleted: true });
				return;
			}

			const cancelMatch = /^\/orders\/([^/]+)\/cancel$/.exec(url.pathname);
			if (request.method === "POST" && cancelMatch) {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const order = orders.get(cancelMatch[1]);
				if (!order) {
					sendJson(response, 404, { error: "order not found" });
					return;
				}
				if (order.ownerId !== userId) {
					sendJson(response, 403, { error: "forbidden" });
					return;
				}
				if (order.status === "shipped") {
					sendJson(response, 409, { error: "order already shipped" });
					return;
				}
				order.status = "cancelled";
				sendJson(response, 200, orderView(order));
				return;
			}

			const shipMatch = /^\/orders\/([^/]+)\/ship$/.exec(url.pathname);
			if (request.method === "POST" && shipMatch) {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const order = orders.get(shipMatch[1]);
				if (!order) {
					sendJson(response, 404, { error: "order not found" });
					return;
				}
				if (order.ownerId !== userId) {
					sendJson(response, 403, { error: "forbidden" });
					return;
				}
				if (!defects.has("allow-ship-cancelled-order")) {
					if (order.status === "cancelled") {
						sendJson(response, 409, { error: "order is cancelled" });
						return;
					}
					if (order.status === "shipped") {
						sendJson(response, 409, { error: "order already shipped" });
						return;
					}
				}
				order.status = "shipped";
				sendJson(response, 200, orderView(order));
				return;
			}

			const refundMatch = /^\/orders\/([^/]+)\/refund$/.exec(url.pathname);
			if (request.method === "POST" && refundMatch) {
				const userId = authenticate(request, tokens);
				if (!userId) {
					sendJson(response, 401, { error: "unauthorized" });
					return;
				}
				const order = orders.get(refundMatch[1]);
				if (!order) {
					sendJson(response, 404, { error: "order not found" });
					return;
				}
				if (order.ownerId !== userId) {
					sendJson(response, 403, { error: "forbidden" });
					return;
				}
				const body = await readJsonObject(request);
				const amount = requirePositiveNumber(body.amount, "amount");
				if (!defects.has("allow-refund-after-window") && Date.now() - order.createdAt > REFUND_WINDOW_DAYS * DAY_MS) {
					sendJson(response, 400, { error: "refund window closed" });
					return;
				}
				if (!defects.has("allow-excessive-refund")) {
					// The cumulative defect only compares the single request, ignoring earlier refunds.
					const total = defects.has("allow-cumulative-refund-overflow") ? amount : order.refundAmount + amount;
					if (total > order.amount) {
						sendJson(response, 400, { error: "refund exceeds order amount" });
						return;
					}
				}

				order.refundAmount += amount;
				sendJson(response, 200, { orderId: order.id, refundAmount: order.refundAmount });
				return;
			}

			sendJson(response, 404, { error: "not found" });
		} catch (error) {
			sendJson(response, 400, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}

function orderView(order: Order): JsonValue {
	return {
		id: order.id,
		ownerId: order.ownerId,
		amount: order.amount,
		refundAmount: order.refundAmount,
		status: order.status,
		sku: order.sku ?? null,
		createdAt: new Date(order.createdAt).toISOString(),
	};
}

async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.length === 0) throw new Error("request body is required");
	const value: unknown = JSON.parse(text);
	// Request JSON is an external trust boundary, so its object shape is checked here.
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("request body must be a JSON object");
	}
	return value as Record<string, unknown>;
}

function authenticate(request: IncomingMessage, tokens: ReadonlyMap<string, string>): string | undefined {
	const match = /^Bearer (.+)$/.exec(request.headers.authorization ?? "");
	return match ? tokens.get(match[1]) : undefined;
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a string`);
	return value;
}

function requirePositiveNumber(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`${name} must be a positive number`);
	}
	return value;
}

function readPositiveInt(raw: string | null, fallback: number, name: string): number {
	if (raw === null) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
	return value;
}

function isEmail(value: string): boolean {
	return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

function sendJson(response: ServerResponse, status: number, body: JsonValue): void {
	response.statusCode = status;
	response.setHeader("content-type", "application/json; charset=utf-8");
	response.end(JSON.stringify(body));
}
