import assert from "node:assert/strict";
import test from "node:test";
import * as zlib from "node:zlib";
import { normalizeContext } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { FORK_CACHE_ENV, registerForkCache } from "./fork-cache.ts";
import guardEntry from "./guard-entry.ts";

const model = { input: ["text"], provider: "openai-codex", api: "openai-codex-responses", id: "fixture", baseUrl: "https://chatgpt.com/backend-api" };
const hint = { modelId: "openai-codex/fixture", key: "parent-key" };

function host(child = false) {
	const handlers = new Map<string, any>();
	const pi = { events: createEventBus(), on(name: string, handler: any) {
		assert.ok(!handlers.has(name));
		handlers.set(name, handler);
	} } as any;
	if (child) {
		process.env[FORK_CACHE_ENV] = JSON.stringify(hint);
		guardEntry(pi);
		assert.equal(process.env[FORK_CACHE_ENV], undefined);
	}
	const current = registerForkCache(pi, child);
	const ctx = { sessionManager: SessionManager.inMemory(), model } as any;
	const request = (payload: unknown) => handlers.get("before_provider_request")({ payload }, ctx);
	return { current, ctx, request };
}

test("only an observed Pi default key on the current Codex session/model is eligible", () => {
	const { current, ctx, request } = host();
	const sessionId = "🍄".repeat(65);
	ctx.sessionManager = { getSessionId: () => sessionId };
	const payload = { model: model.id, prompt_cache_key: "🍄".repeat(64) };
	assert.equal(current(ctx), undefined);
	assert.equal(request(payload), undefined, "parent request stays untouched");
	assert.deepEqual(current(ctx), { modelId: hint.modelId, key: payload.prompt_cache_key });
	assert.equal(current({ ...ctx, model: { ...model, id: "other" } }), undefined);
	assert.equal(current({ ...ctx, sessionManager: SessionManager.inMemory() }), undefined);
	request({ ...payload, prompt_cache_key: "custom" });
	assert.equal(current(ctx), undefined, "do not keep a stale default key");
});

test("leaf and nested hooks share one hint, not identity, and skip incompatible requests", () => {
	const { current, ctx, request } = host(true);
	const payload = Object.freeze({ model: model.id, prompt_cache_key: ctx.sessionManager.getSessionId(), input: [], service_tier: "priority" });
	for (let turn = 0; turn < 2; turn++) {
		assert.deepEqual(request(payload), { ...payload, prompt_cache_key: hint.key });
		assert.deepEqual(current(ctx), hint);
	}
	for (const other of [{ model: model.id }, { ...payload, prompt_cache_key: "custom" }, { ...payload, model: "redirect" }, null]) {
		assert.equal(request(other), undefined);
		assert.equal(current(ctx), undefined);
	}
	for (const override of [{ provider: "proxy" }, { api: "other" }, { baseUrl: "https://example.invalid" }, { id: "other" }]) {
		ctx.model = { ...model, ...override };
		assert.equal(request({ ...payload, model: ctx.model.id }), undefined);
	}
	ctx.model = model;
	ctx.sessionManager = SessionManager.inMemory();
	assert.equal(request({ ...payload, prompt_cache_key: ctx.sessionManager.getSessionId() }), undefined);
});

test("offline Codex SSE: body hint does not replace child headers or enable disabled retention", async () => {
	const { ctx, request } = host(true);
	const sessionId = ctx.sessionManager.getSessionId();
	const claims = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }));
	for (const cacheRetention of ["short", "none"] as const) {
		const calls: RequestInit[] = [];
		const result = await stream(ctx.model, normalizeContext({ messages: [] }), {
			sessionId, transport: "sse", cacheRetention, maxRetries: 0, apiKey: `fake.${claims}.fake`,
			onPayload: request, fetch: async (_, init) => {
				calls.push(init!);
				return new Response("offline fixture", { status: 400 });
			},
		}).result();
		assert.equal(calls.length, 1, result.errorMessage);
		const headers = new Headers(calls[0].headers);
		const raw = calls[0].body;
		const body = JSON.parse(headers.get("content-encoding") === "zstd" ? zlib.zstdDecompressSync(raw as Uint8Array).toString() : String(raw));
		assert.equal(body.prompt_cache_key, cacheRetention === "none" ? undefined : hint.key);
		assert.equal(body.previous_response_id, undefined);
		for (const name of ["session-id", "x-client-request-id"]) assert.equal(headers.get(name), cacheRetention === "none" ? null : sessionId);
	}
});
