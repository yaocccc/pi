import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, buildSessionProjection, estimateTokens, createEventBus } from "@earendil-works/pi-coding-agent";
import { sessionActivities } from "../capabilities.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createOnlineContextCompactExtension, ONLINE_METRICS_ENTRY } from "../extensions/online-context-compact/extension.ts";
import { resolveOnlineSettings, resolveSummarySettings } from "../extensions/online-context-compact/settings.ts";
import { initialOnlineState, recordProviderRequest, recordBoundary, recordCompaction, recordCompletedPlanHandoff, recordCorrection, restoreOnlineState, ONLINE_STATE_ENTRY } from "../extensions/online-context-compact/state.ts";
import { prepareWithContext, OCC_FILE_TRACKING } from "../extensions/online-context-compact/native-preparation.ts";
import { analyzePlanTransition, parsePlanSteps } from "../extensions/online-context-compact/plan.ts";
import { decideCompaction, DEFAULT_COMPACTION_ECONOMICS } from "../extensions/online-context-compact/economics.ts";

const steps = [{ id: "done", goal: "work", status: "completed" }, { id: "next", goal: "verify", status: "pending" }];
const settings = { compaction: { enabled: true, keepRecentTokens: 150, reserveTokens: 1024 }, retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 } };

function harness({ summaryResult = () => fauxAssistantMessage("Checkpoint"), ...options } = {}) {
  let manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "history " + "x".repeat(16000), timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("prior " + "x".repeat(16000)));
  manager.appendMessage({ role: "user", content: "work now", timestamp: 2 });
  const handlers = new Map(), tools = new Map();
  let active = ["update_plan"], nestedSignal, started, finish;
  const notices = [], requests = [];
  const ready = new Promise(resolve => { started = resolve; });
  const release = new Promise(resolve => { finish = resolve; });
  let model = { id: "test", provider: "faux", api: "faux", contextWindow: 1000000, maxTokens: 4096, reasoning: false };
  const parent = new AbortController();
  const pi = {
    events: createEventBus(),
    on(name, fn) { handlers.set(name, fn); },
    registerTool(tool) { tools.set(tool.name, tool); },
    getActiveTools() { return active; }, setActiveTools(next) { active = next; },
    appendEntry(type, data) { manager.appendCustomEntry(type, data); },
  };
  pi.events.on("pi:frontend-event:v1", ({ event }) => notices.push(event));
  const ctx = {
    sessionManager: { getSessionFile: () => "persistent-test.jsonl", getSessionId: () => manager.getSessionId(), getBranch: () => manager.getBranch(), getLeafId: () => manager.getLeafId() },
    get model() { return model; }, signal: parent.signal, getSystemPrompt: () => "test", thinkingLevel: "off",
    mode: "tui", hasUI: true,
    modelRegistry: { streamSimple(_model, _context, options) {
      nestedSignal = options.signal;
      requests.push({ model: _model, options });
      return { result: async () => { started(); await release; return summaryResult(); } };
    } },
  };
  createOnlineContextCompactExtension({
    // Keep small synthetic histories eligible for summary lifecycle tests.
    economics: { minimumSavingTokens: 1, minimumRequestsSinceCompaction: 2 },
    cacheWriteReadRatio: 0, resolveSettings: () => settings, ...options,
  })(pi);
  const boundary = async ({ observe = true } = {}) => {
    await tools.get("update_plan").execute("open", { steps: steps.map(s => ({ ...s, status: "pending" })) }, parent.signal, undefined, ctx);
    handlers.get("turn_start")({}, ctx);
    if (observe) handlers.get("context_with_system")({ messages: buildSessionProjection(manager.getBranch()).messages }, ctx);
    const message = fauxAssistantMessage(fauxToolCall("update_plan", { steps }, { id: "boundary" }), { stopReason: "toolUse" });
    manager.appendMessage(message);
    const result = await tools.get("update_plan").execute("boundary", { steps }, parent.signal, undefined, ctx);
    const toolResult = { role: "toolResult", toolCallId: "boundary", toolName: "update_plan", ...result, isError: false, timestamp: 3 };
    manager.appendMessage(toolResult);
    return handlers.get("turn_end")({ outcome: "completed", message, toolResults: [toolResult], entries: [], continue: false }, ctx);
  };
  return { pi, handlers, tools, ctx, ready, finish, boundary, notices, requests, parent, manager: () => manager, signal: () => nestedSignal,
    replaceSession: () => { manager = SessionManager.inMemory(); },
    replaceModel: () => { model = { ...model, id: "changed" }; },
    mutateModel: () => { model.id = "mutated-in-place"; },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = h => h.handlers.get("agent_before_settle")({ entries: [], outcome: "completed" }, h.ctx);

test("ordinary turns do not read history for diagnostic-only economic evaluation", async () => {
  const h = harness();
  let reads = 0;
  h.ctx.sessionManager.getBranch = () => { reads++; return h.manager().getBranch(); };
  const result = h.handlers.get("turn_end")({ outcome: "completed", message: fauxAssistantMessage("done"),
    toolResults: [], entries: [], continue: false }, h.ctx);
  assert.equal(result, undefined);
  assert.equal(reads, 0);
  assert.equal(h.requests.length, 0);
});

test("default savings floor prevents launching a small summary even at zero cache cost", async () => {
  const h = harness({ economics: undefined });
  await h.boundary();
  await tick();
  assert.equal(h.requests.length, 0);
});

test("background decision prices verified replayed reasoning at an unchanged plan boundary", async () => {
  const h = harness({ economics: undefined, cacheWriteReadRatio: 12.5,
    resolveSummarySettings: () => ({ model: { id: "test", provider: "faux", api: "faux" }, thinking: "off" }) });
  Object.assign(h.ctx.model, { id: "same-model", provider: "openai-codex", api: "openai-codex-responses", contextWindow: 800000 });
  h.manager().appendMessage({ role: "user", content: "x".repeat(500000), timestamp: 100 });
  const old = fauxAssistantMessage("old");
  Object.assign(old, { model: h.ctx.model.id, provider: h.ctx.model.provider, api: h.ctx.model.api, timestamp: 101,
    content: [{ type: "thinking", thinking: "hint", thinkingSignature: JSON.stringify({
      type: "reasoning", id: "reasoning-old", encrypted_content: "not-a-token-estimate" }) }] });
  old.usage = { ...old.usage, reasoning: 190000, output: 190020, input: 328339, totalTokens: 518359 };
  h.manager().appendMessage(old);
  h.manager().appendMessage({ role: "user", content: "tail ".repeat(200), timestamp: 102 });
  h.manager().appendCustomEntry(ONLINE_STATE_ENTRY, { ...initialOnlineState(), nativeCompactionCount: 1,
    requestCount: 32, lastCompactionRequestCount: 0, completedBoundaryRequestCounts: [50] });
  await h.boundary({ observe: true });
  await tick();
  assert.equal(h.requests.length, 1, "replayed reasoning savings make the registered boundary economic");
  h.finish(); await tick();
  assert.ok(settle(h)?.entries.some(e => e.type === "compaction"));
});

test("background summary does not block, survives another run, preserves new messages and current plan", async () => {
  const h = harness();
  assert.deepEqual(sessionActivities(h.pi), [{ name: "Online compaction" }]);
  assert.equal(await h.boundary(), undefined); // Must resolve before the summary is released.
  await h.ready;
  assert.match(sessionActivities(h.pi)[0].reason, /still running/);
  assert.equal(settle(h), undefined); // Not ready: never wait.
  h.handlers.get("before_agent_start")({}, h.ctx);
  h.manager().appendMessage({ role: "user", content: "NEW MESSAGE", timestamp: 4 });
  const currentSteps = [...steps, { id: "later", goal: "new work", status: "pending" }];
  await h.tools.get("update_plan").execute("later", { steps: currentSteps }, h.parent.signal, undefined, h.ctx);
  const requestsBefore = restoreOnlineState(h.manager().getBranch()).requestCount;
  h.handlers.get("turn_start")({}, h.ctx);
  h.handlers.get("context_with_system")({ messages: buildSessionProjection(h.manager().getBranch()).messages }, h.ctx);
  h.finish(); await tick();
  assert.deepEqual(sessionActivities(h.pi), [{ name: "Online compaction" }], "a prepared idle checkpoint is not an active model request");
  assert.equal(h.requests.length, 1);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].name, "context.ready");
  assert.equal(h.manager().getBranch().some(e => e.type === "compaction"), false);
  const draft = settle(h);
  assert.equal(draft.entries[0].type, "compaction");
  assert.ok(h.manager().getBranch().some(e => e.id === draft.entries[0].firstKeptEntryId));
  const state = draft.entries.find(e => e.customType === ONLINE_STATE_ENTRY).data;
  assert.deepEqual(state.plan, currentSteps);
  assert.equal(state.requestCount, requestsBefore + 1);
  assert.match(draft.entries.at(-1).content, /new work/);
  assert.equal(settle(h), undefined); // Consume exactly once; no uncommitted success notice.
  assert.equal(h.notices.length, 1);
});

test("applied notification measures the committed boundary, includes the reminder, and separates generation from waiting", async t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const h = harness(); await h.boundary(); await h.ready;
  h.manager().appendMessage({ role: "user", content: "DURING SUMMARY " + "x".repeat(1000), timestamp: 4 });
  now = 3500;
  h.finish(); await tick();
  assert.deepEqual(h.notices[0], { name: "context.ready", data: { generationMs: 2500 } });
  now = 8500;
  const draft = settle(h), compacted = draft.entries[0];
  assert.equal(h.notices.length, 1, "not applied until the draft is committed");
  assert.ok(!h.manager().getBranch().some(e => e.customType === ONLINE_METRICS_ENTRY));
  const estimate = () => buildSessionProjection(h.manager().getBranch()).messages.reduce((sum, m) => sum + estimateTokens(m), 0);
  const before = estimate();
  h.manager().appendCompaction(compacted.summary, compacted.firstKeptEntryId, 1000, compacted.details);
  const withoutReminder = estimate();
  for (const entry of draft.entries.slice(1)) {
    if (entry.type === "custom") h.manager().appendCustomEntry(entry.customType, entry.data);
    else h.manager().appendCustomMessageEntry(entry.customType, entry.content, entry.display);
  }
  const after = estimate();
  assert.ok(after > withoutReminder);
  h.manager().appendMessage({ role: "user", content: "AFTER COMMIT " + "x".repeat(5000), timestamp: 5 });
  now = 9000;
  const messages = buildSessionProjection(h.manager().getBranch()).messages;
  h.handlers.get("agent_settled")({}, h.ctx);
  const metrics = h.manager().getBranch().filter(e => e.customType === ONLINE_METRICS_ENTRY);
  assert.equal(metrics.length, 1);
  assert.deepEqual(metrics[0].data, {
    version: 1, compactionId: h.manager().getBranch().find(e => e.type === "compaction").id,
    estimated: true, beforeTokens: before, afterTokens: after, generationMs: 2500, durationMs: 8000,
  });
  assert.deepEqual(buildSessionProjection(h.manager().getBranch()).messages, messages, "metrics are display-only");
  assert.equal(h.notices.length, 2);
  assert.equal(h.notices[1].name, "context.applied");
  assert.deepEqual(h.notices[1].data, metrics[0].data);
  h.handlers.get("agent_settled")({}, h.ctx);
  assert.equal(h.notices.length, 2);
  assert.equal(h.manager().getBranch().filter(e => e.customType === ONLINE_METRICS_ENTRY).length, 1);
});

for (const hasUI of [false, true]) test(`committed metrics persist with hasUI=${hasUI} and match in-process facts`, async () => {
  const h = harness();
  h.ctx.hasUI = hasUI;
  h.ctx.mode = hasUI ? "rpc" : "json";
  await h.boundary(); await h.ready;
  h.finish(); await tick();
  const draft = settle(h);
  for (const entry of draft.entries) {
    if (entry.type === "compaction") h.manager().appendCompaction(entry.summary, entry.firstKeptEntryId, 1000, entry.details);
    else if (entry.type === "custom") h.manager().appendCustomEntry(entry.customType, entry.data);
    else h.manager().appendCustomMessageEntry(entry.customType, entry.content, entry.display);
  }
  h.handlers.get("turn_start")({}, h.ctx);
  const metrics = h.manager().getBranch().find(e => e.customType === ONLINE_METRICS_ENTRY);
  assert.ok(metrics?.data.beforeTokens > metrics?.data.afterTokens);
  const notice = h.notices.at(-1);
  assert.equal(notice.name, "context.applied");
  assert.deepEqual(notice.data, metrics.data, "facts are available without a frontend");
  h.handlers.get("agent_settled")({}, h.ctx);
  assert.equal(h.manager().getBranch().filter(e => e.customType === ONLINE_METRICS_ENTRY).length, 1);
});

test("missing projection or a newly packed prefix cannot finance compaction", async () => {
  const h = harness();
  await h.boundary({ observe: false });
  assert.equal(h.requests.length, 0);
  await h.boundary();
  assert.equal(h.requests.length, 1);
  h.handlers.get("context_with_system")({ messages: [] }, h.ctx);
  h.finish(); await tick();
  assert.equal(settle(h), undefined);
});

test("generation spend gates economic work but window protection wins and paid spend is sunk", async () => {
  const cost = { input: 10, output: 30, cacheRead: 1, cacheWrite: 10 };
  const h = harness({
    resolveSummarySettings: () => ({ model: { ...h.ctx.model, id: "expensive", cost }, thinking: "off" }),
    summaryResult: () => {
      const response = fauxAssistantMessage("short");
      response.usage = { ...response.usage, cost: { ...response.usage.cost, total: 1, totalFromProvider: true } };
      return response;
    },
  });
  h.ctx.model.cost = { input: 0.01, output: 0.01, cacheRead: 1, cacheWrite: 0.01 };
  await h.boundary();
  assert.equal(h.requests.length, 0);
  h.ctx.model.contextWindow = 8000;
  await h.boundary();
  assert.equal(h.requests.length, 1);
  h.finish(); await tick();
  const draft = settle(h);
  assert.equal(draft.entries[0].type, "compaction");
  const state = draft.entries.find(e => e.customType === ONLINE_STATE_ENTRY).data;
  assert.equal(h.requests.length, 2, "the split turn incurred two $1 summary calls");
  assert.equal(state.cacheDebtTokens, 2_000_000, "zero incremental cache cost; only the billed generation is carried");
  assert.ok(state.cacheDebtRepaymentTokens > 0);
});

test("billed summary spend uses the main cache-read tier at commit, not capture", async () => {
  const h = harness({ summaryResult: () => {
    const response = fauxAssistantMessage("short");
    response.usage = { ...response.usage, cost: { ...response.usage.cost, total: 1, totalFromProvider: true } };
    return response;
  } });
  h.ctx.model.contextWindow = 8000;
  h.ctx.model.cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, tiers: [
    { inputTokensAbove: 15000, input: 3, output: 3, cacheRead: 2, cacheWrite: 3 },
  ] };
  await h.boundary(); await h.ready;
  h.manager().appendMessage({ role: "user", content: "x".repeat(80000), timestamp: 4 });
  h.finish(); await tick();
  assert.equal(h.notices[0]?.name, "context.ready", JSON.stringify(h.notices));
  const state = settle(h).entries.find(e => e.customType === ONLINE_STATE_ENTRY).data;
  assert.equal(state.cacheDebtTokens, h.requests.length * 500000);
});

test("without main usage a newly packed projection plus the unsent tail sets rewrite debt and cache tier", async () => {
  const h = harness({ cacheWriteReadRatio: 2, summaryResult: () => {
    const reply = fauxAssistantMessage("short");
    reply.usage = { ...reply.usage, cost: { ...reply.usage.cost, total: 0.001, totalFromProvider: true } };
    return reply;
  } });
  h.ctx.model.contextWindow = 8000;
  h.ctx.model.cost = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, tiers: [
    { inputTokensAbove: 15000, input: 2, output: 2, cacheRead: 2, cacheWrite: 2 },
  ] };
  const sm = h.manager();
  sm.appendMessage(fauxAssistantMessage(fauxToolCall("read", { path: "file" }, { id: "old" }), { stopReason: "toolUse" }));
  sm.appendMessage({ role: "toolResult", toolCallId: "old", toolName: "read", isError: false, timestamp: 4,
    content: [{ type: "text", text: "x".repeat(40000) }] });
  sm.appendMessage({ role: "user", content: "next", timestamp: 5 });
  await h.boundary(); await h.ready;
  const messages = structuredClone(buildSessionProjection(sm.getBranch()).messages);
  messages.find(m => m.toolCallId === "old").content = [{ type: "text", text: "[packed]" }];
  h.handlers.get("context_with_system")({ messages }, h.ctx);
  const tail = [fauxAssistantMessage(fauxToolCall("read", { path: "other" }, { id: "new" }), { stopReason: "toolUse" }),
    { role: "toolResult", toolCallId: "new", toolName: "read", isError: false, timestamp: 6,
      content: [{ type: "text", text: "y".repeat(4000) }] }];
  for (const message of tail) sm.appendMessage(message);
  h.finish(); await tick();
  const state = settle(h).entries.find(e => e.customType === ONLINE_STATE_ENTRY).data;
  const projected = [...messages, ...tail].reduce((sum, m) => sum + estimateTokens(m), 0);
  assert.ok(projected < 15000 && projected + 9998 > 15000);
  assert.ok(state.cacheDebtRepaymentTokens > 0 && state.cacheDebtRepaymentTokens < projected);
  assert.equal(state.cacheDebtTokens, projected - state.cacheDebtRepaymentTokens + h.requests.length * 1000);
});

test("split summaries with unpriced usage bill each request's actual tier and unequal output", async () => {
  let calls = 0;
  const h = harness({
    resolveSettings: () => ({ ...settings, compaction: { ...settings.compaction, keepRecentTokens: 1 } }),
    summaryResult: () => {
      const reply = fauxAssistantMessage("summary");
      const [input, output] = ++calls === 1 ? [4000, 10] : [200, 90];
      reply.usage = { ...reply.usage, input, output, totalTokens: input + output };
      return reply;
    },
  });
  h.ctx.model.contextWindow = 8000;
  h.ctx.model.cost = { input: 0, output: 4, cacheRead: 1, cacheWrite: 0, tiers: [
    { inputTokensAbove: 3000, input: 0, output: 8, cacheRead: 1, cacheWrite: 0 },
  ] };
  await h.boundary(); h.finish(); await tick();
  assert.equal(calls, 2);
  const draft = settle(h);
  assert.equal(draft.entries[0].usage.output, 100);
  const debt = draft.entries.find(e => e.customType === ONLINE_STATE_ENTRY).data.cacheDebtTokens;
  assert.ok(Math.abs(debt - (10 * 8 + 90 * 4)) < 1e-9, `unexpected debt: ${debt}`);
});

test("missing summary usage bills generated text only, not carried history or local files", async () => {
  const h = harness({
    resolveSettings: () => ({ ...settings, compaction: { ...settings.compaction, keepRecentTokens: 1 } }),
    summaryResult: () => fauxAssistantMessage("s".repeat(400)),
  });
  h.ctx.model.contextWindow = 8000;
  h.ctx.model.cost = { input: 0, output: 8, cacheRead: 1, cacheWrite: 0 };
  const sm = h.manager();
  const kept = sm.appendMessage({ role: "user", content: "new".repeat(8000), timestamp: 5 });
  const previous = "old".repeat(4000);
  sm.appendCompaction(previous, kept, 9000, { readFiles: ["old-read.ts"], modifiedFiles: [], preparation: OCC_FILE_TRACKING }, true);
  await h.boundary(); h.finish(); await tick();
  assert.equal(h.requests.length, 1);
  const draft = settle(h);
  assert.ok(draft.entries[0].summary.startsWith(previous));
  assert.match(draft.entries[0].summary, /old-read.ts/);
  const debt = draft.entries.find(e => e.customType === ONLINE_STATE_ENTRY).data.cacheDebtTokens;
  assert.ok(Math.abs(debt - 100 * 8) < 1e-9, `unexpected debt: ${debt}`);
});

test("a growing summary cannot announce readiness, commit, continue or book debt", async () => {
  const h = harness({ summaryResult: () => fauxAssistantMessage("x".repeat(100000)) });
  await h.boundary(); await h.ready;
  h.finish(); await tick();
  assert.deepEqual(h.notices, []);
  assert.equal(settle(h), undefined);
  h.handlers.get("agent_settled")({}, h.ctx);
  assert.equal(h.notices.some(n => n.name === "context.applied"), false);
  assert.equal(restoreOnlineState(h.manager().getBranch()).cacheDebtTokens, 0);
});

test("an unserializable branch skips only this boundary and releases the job slot", async () => {
  const h = harness();
  const metadata = { value: 1n };
  h.manager().appendCustomEntry("transient", metadata);
  assert.equal(await h.boundary(), undefined);
  assert.equal(h.requests.length, 0);
  assert.equal(settle(h), undefined);
  assert.deepEqual(h.notices, []);
  assert.deepEqual(sessionActivities(h.pi), [{ name: "Online compaction" }]);

  metadata.value = 1;
  await h.boundary();
  assert.equal(h.requests.length, 1, "no cancellation or session reset required");
  h.finish(); await tick();
  assert.equal(settle(h).entries[0].type, "compaction");
});

test("one running job deduplicates further boundaries; completed plan needs no continuation", async () => {
  const h = harness();
  await h.boundary(); await h.ready;
  await h.boundary();
  assert.equal(h.requests.length, 1);
  await h.tools.get("update_plan").execute("all", { steps: steps.map(s => ({ ...s, status: "completed" })) }, h.parent.signal, undefined, h.ctx);
  h.finish(); await tick();
  const draft = settle(h);
  assert.equal(draft.continue, false);
  assert.equal(draft.entries.length, 2);
});

for (const change of ["compaction", "context_edit", "branch", "mutate", "native", "abort", "draft"]) {
  test(`background summary cannot overwrite ${change}`, async () => {
    const h = harness(); await h.boundary(); await h.ready;
    h.finish(); await tick(); // Invalidate even an already-ready result.
    if (change === "compaction") h.manager().appendCompaction("other", h.manager().getLeafId(), 1000);
    if (change === "context_edit") h.manager().appendContextEdit(h.manager().getBranch().find(e => e.type === "message").id, null);
    if (change === "branch") h.manager().branch(h.manager().getBranch()[0].id);
    if (change === "mutate") h.manager().getBranch()[0].message.content = "changed";
    if (change === "native") h.handlers.get("session_before_compact")({ branchEntries: [] });
    if (change === "abort") h.parent.abort();
    const draft = h.handlers.get("agent_before_settle")({ entries: change === "draft" ? [{ type: "compaction" }] : [], outcome: "completed" }, h.ctx);
    assert.equal(draft, undefined);
    assert.equal(h.notices.length, 1); // Never says applied.
  });
}

test("cancelled late result cannot erase a newer background job", async () => {
  const h = harness(); await h.boundary(); await h.ready;
  h.handlers.get("model_select")({}, h.ctx);
  await h.boundary();
  assert.equal(h.requests.length, 2);
  h.finish(); await tick();
  assert.equal(settle(h).entries[0].type, "compaction");
  assert.equal(h.notices.length, 1);
});

test("summary model and thinking are frozen independently of the main session", async () => {
  const summaryModel = { id: "summary", provider: "other", api: "faux", maxTokens: 2000, contextWindow: 100000, reasoning: true };
  const h = harness({ resolveSummarySettings: () => ({ model: summaryModel, thinking: "high" }) });
  await h.boundary(); await h.ready;
  assert.equal(h.requests[0].model.id, "summary");
  assert.equal(h.requests[0].options.reasoning, "high");
  assert.equal(h.ctx.model.id, "test");
  h.finish(); await tick(); assert.ok(settle(h));
});

for (const tier of [undefined, "auto", "priority", "fast", "ultrafast"]) {
  test(`summary service_tier ${tier ?? "omitted"} is request-local, literal and frozen`, async () => {
    let summarySettings;
    const h = harness({ resolveSummarySettings: ctx => {
      summarySettings = { model: { ...structuredClone(ctx.model), reasoning: true }, thinking: "low", service_tier: tier };
      return summarySettings;
    } });
    await h.boundary(); await h.ready;
    const { model, options } = h.requests[0];
    assert.equal(model.provider, "faux", "injection must not require an OpenAI provider/model");
    assert.equal(options.reasoning, "low");
    assert.equal(options.cacheRetention, "none");
    assert.equal(options.signal, h.signal());
    summarySettings.service_tier = tier === "ultrafast" ? "fast" : "ultrafast";
    const payload = Object.freeze({ model: "test", messages: [] });
    if (tier === undefined || tier === "auto") {
      assert.equal(options.onPayload, undefined, "auto must not install a tier hook");
      assert.equal(Object.hasOwn(options, "service_tier"), false);
    } else {
      assert.deepEqual(await options.onPayload(payload, model), { ...payload, service_tier: tier });
      assert.equal(Object.hasOwn(payload, "service_tier"), false, "do not mutate the provider payload");
      assert.equal((await options.onPayload({ ...payload, service_tier: "provider-default" }, model)).service_tier, tier);
      for (const body of [null, "text", []]) assert.equal(await options.onPayload(body, model), body);
    }
    assert.equal(h.ctx.model.service_tier, undefined);
    h.finish(); await tick(); assert.ok(settle(h));
  });
}

test("summary configuration defaults, explicit provider/model, reload and validation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "occ-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "online-compact-settings.json");
  const model = { provider: "main", id: "main" }, other = { provider: "summary", id: "org/model" };
  const ctx = { model, thinkingLevel: "medium", modelRegistry: { find: (p, id) => p === other.provider && id === other.id ? other : undefined } };
  assert.deepEqual(resolveSummarySettings(ctx, path), { model, thinking: "medium", service_tier: "auto" });
  assert.notEqual(resolveSummarySettings(ctx, path).model, model);
  await writeFile(path, JSON.stringify({ model: "summary/org/model", thinking: "high" }));
  assert.deepEqual(resolveSummarySettings(ctx, path), { model: other, thinking: "high", service_tier: "auto" });
  await writeFile(path, JSON.stringify({ model: "auto", thinking: "auto" }));
  ctx.thinkingLevel = "low";
  assert.deepEqual(resolveSummarySettings(ctx, path), { model, thinking: "low", service_tier: "auto" });
  for (const service_tier of ["priority", "fast", "ultrafast", "auto"]) {
    await writeFile(path, JSON.stringify({ service_tier }));
    assert.deepEqual(resolveSummarySettings(ctx, path), { model, thinking: "low", service_tier });
  }
  for (const config of ["{", "null", "[]", '{"model":"unknown"}', '{"model":"bad/id"}', '{"thinking":"invalid"}',
    ...["invalid", 1, true, [], {}].map(service_tier => JSON.stringify({ service_tier }))]) {
    await writeFile(path, config); assert.throws(() => resolveSummarySettings(ctx, path));
  }
});

test("provider summary failure displays its reason without changing the configured tier", async () => {
  const h = harness({
    resolveSummarySettings: ctx => ({ model: ctx.model, thinking: "off", service_tier: "fast" }),
    summaryResult: () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 Unsupported value for service_tier: fast" }),
  });
  await h.boundary(); await h.ready; h.finish(); await tick();
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].name, "context.failed");
  assert.match(h.notices[0].data.reason, /400 Unsupported value for service_tier: fast/);
  assert.equal(settle(h), undefined);
  assert.equal(h.requests.length, 1, "no silent fallback or extra request");
  assert.equal((await h.requests[0].options.onPayload({}, h.ctx.model)).service_tier, "fast");
});

test("summary failure details are bounded, single-line and redact common credentials", async () => {
  const h = harness({ summaryResult: () => { throw new Error(
    '\u001b[31m401 denied\u001b[0m\nBearer bearer-secret api_key="api-secret" token=token-secret ' +
    "https://user:pass@example.test/api?key=url-secret sk-key-secret eyJhbGci.test.signature " + "x".repeat(500),
  ); } });
  await h.boundary(); await h.ready; h.finish(); await tick();
  const reason = h.notices[0].data.reason;
  assert.match(reason, /^401 denied/);
  assert.match(reason, /\[REDACTED\]/);
  assert.match(reason, /\[URL\]/);
  assert.ok(reason.length <= 301);
  assert.ok(reason.endsWith("…"));
  assert.doesNotMatch(reason, /bearer-secret|api-secret|token-secret|user:pass|url-secret|key-secret|eyJhbGci|[\u0000-\u001f\u007f-\u009f]/);
  assert.equal(settle(h), undefined);
});

for (const thrown of ["network disconnected", {}, undefined]) {
  test(`non-Error summary failure remains safe: ${typeof thrown}`, async () => {
    const h = harness({ summaryResult: () => { throw thrown; } });
    await h.boundary(); await h.ready; h.finish(); await tick();
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].data.reason, typeof thrown === "string" ? thrown : "未知错误");
    assert.equal(settle(h), undefined);
  });
}

test("obsolete summary failures stay silent and do not prevent the next job", async () => {
  let failing = true;
  const h = harness({ summaryResult: () => {
    if (failing) throw new Error("late provider failure");
    return fauxAssistantMessage("Checkpoint");
  } });
  await h.boundary(); await h.ready;
  h.handlers.get("model_select")({}, h.ctx);
  h.finish(); await tick();
  assert.equal(h.notices.length, 0);
  const requestsBefore = h.requests.length;
  failing = false;
  await h.boundary(); await tick();
  assert.ok(h.requests.length > requestsBefore, "a fresh job can generate its native summary sections");
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].name, "context.ready");
  assert.ok(settle(h));
});

test("invalid summary configuration fails open with one warning", async () => {
  const h = harness({ resolveSummarySettings: () => { throw new Error("bad config"); } });
  assert.equal(await h.boundary(), undefined); await tick();
  assert.equal(h.requests.length, 0);
  assert.equal(settle(h), undefined);
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].name, "context.failed");
  assert.equal(h.notices[0].data.reason, "bad config");
  assert.ok(h.notices[0].data.durationMs >= 0);
});

test("update_plan capability does not register terminal renderers", () => {
  const tool = harness().tools.get("update_plan");
  assert.equal(tool.renderShell, undefined);
  assert.equal(tool.renderCall, undefined);
  assert.equal(tool.renderResult, undefined);
});

for (const event of ["session_start", "session_tree", "session_before_tree", "session_before_switch", "session_before_fork", "model_select", "session_shutdown", "input"]) {
  test(`${event} cancels nested summary and invalidates generation`, async () => {
    const h = harness();
    const pending = h.boundary();
    await h.ready;
    await h.handlers.get(event)(event === "input" ? { streamingBehavior: "steer", text: "CORRECTION: different task" } : {}, h.ctx);
    assert.equal(h.signal().aborted, true);
    assert.match(sessionActivities(h.pi)[0].reason, /still running/, "abort does not finish a pending summary");
    h.finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sessionActivities(h.pi), [{ name: "Online compaction" }]);
    assert.equal(await pending, undefined);
    assert.equal(await h.handlers.get("turn_end")({ outcome: "completed", message: fauxAssistantMessage("final"), toolResults: [], entries: [] }, h.ctx), undefined);
  });
}
for (const change of ["replaceSession", "replaceModel", "mutateModel"]) test(`${change} without event still rejects obsolete summary`, async () => {
  const h = harness();
  const pending = h.boundary();
  await h.ready;
  h[change](); h.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await pending, undefined);
  assert.equal(h.handlers.get("agent_before_settle")({ entries: [], outcome: "completed" }, h.ctx), undefined);
  assert.deepEqual(h.notices, []);
});

for (const event of ["session_shutdown", "session_before_switch", "no_lifecycle_event"]) {
  for (const failure of [false, true]) test(`invalidated ctx after ${event}: late summary ${failure ? "failure" : "success"} is discarded`, async () => {
    const h = harness({ summaryResult: () => {
      if (failure) throw new Error("late provider failure");
      return fauxAssistantMessage("obsolete summary");
    } });
    await h.boundary(); await h.ready;
    const fresh = { ...h.ctx };
    let staleReads = 0;
    Object.defineProperty(h.ctx, "sessionManager", { get() {
      staleReads++;
      throw new Error("This extension ctx is stale after session replacement or reload.");
    } });
    if (event !== "no_lifecycle_event") h.handlers.get(event)({}, fresh);
    h.finish(); await tick(); await tick();
    assert.equal(staleReads, event === "no_lifecycle_event" ? 1 : 0,
      "cancelled jobs must short-circuit before touching stale ctx; unannounced invalidation is checked only once");
    assert.equal(h.notices.length, 0, "obsolete jobs must not notify through captured ctx");
    assert.equal(h.handlers.get("agent_before_settle")({ entries: [], outcome: "completed" }, fresh), undefined);
  });
}

test("a throwing observer cannot break an optional background job", async () => {
  const h = harness();
  await h.boundary(); await h.ready;
  h.pi.events.emit = () => { throw new Error("Observer became unavailable"); };
  h.finish(); await tick(); await tick();
  assert.ok(settle(h), "observers cannot discard a successful summary");
});

test("Worker mode skips all OCC registration, not just execution", () => {
  const previous = process.env.PI_WORKER_MODE;
  try {
    process.env.PI_WORKER_MODE = "executor";
    createOnlineContextCompactExtension()({ on() { assert.fail("worker registered OCC handler"); }, registerTool() { assert.fail("worker registered update_plan"); } });
  } finally {
    if (previous === undefined) delete process.env.PI_WORKER_MODE;
    else process.env.PI_WORKER_MODE = previous;
  }
});

test("default settings reach the summary transport with Pi provider and idle timeout precedence", async t => {
  const agent = await mkdtemp(join(tmpdir(), "occ-transport-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    await rm(agent, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = agent;
  for (const [httpIdleTimeoutMs, override, timeoutMs] of [[5000, 1234, 1234], [5000, undefined, 5000], [0, undefined, 2147483647]]) {
    await writeFile(join(agent, "settings.json"), JSON.stringify({
      compaction: settings.compaction, httpIdleTimeoutMs, websocketConnectTimeoutMs: 3200,
      retry: { ...settings.retry, provider: { timeoutMs: override, maxRetries: 0, maxRetryDelayMs: 4000 } },
    }));
    const h = harness({ resolveSettings: resolveOnlineSettings });
    h.ctx.isProjectTrusted = () => false;
    await h.boundary();
    assert.equal(h.requests.length, 1);
    const { options } = h.requests[0];
    assert.equal(options.timeoutMs, timeoutMs);
    assert.equal(options.websocketConnectTimeoutMs, 3200);
    assert.equal(options.maxRetries, 0);
    assert.equal(options.maxRetryDelayMs, 4000);
    assert.equal(options.cacheRetention, "none");
    h.finish(); await tick();
  }
});

test("default settings resolver is read-only, respects trust and recursive model overrides", async t => {
  const dir = await mkdtemp(join(tmpdir(), "occ-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "agent"), project = join(dir, "workspace");
  await mkdir(agent); await mkdir(join(project, ".pi"), { recursive: true });
  const globalPath = join(agent, "settings.json"), localPath = join(project, ".pi/settings.json");
  const global = JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 100, reserveTokens: 200, modelOverrides: { "test/a": { reserveTokens: 500 } } } });
  const local = JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 300, reserveTokens: 400 } });
  await writeFile(globalPath, global); await writeFile(localPath, local);
  const old = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = agent;
    const ctx = { cwd: project, model: { provider: "test", id: "a" }, isProjectTrusted: () => false };
    assert.deepEqual(resolveOnlineSettings(ctx).compaction, { enabled: false, keepRecentTokens: 100, reserveTokens: 500 });
    ctx.isProjectTrusted = () => true;
    assert.deepEqual(resolveOnlineSettings(ctx).compaction, { enabled: true, keepRecentTokens: 300, reserveTokens: 500 });
    assert.equal(await readFile(globalPath, "utf8"), global);
    assert.equal(await readFile(localPath, "utf8"), local);
    assert.deepEqual(await readdir(agent), ["settings.json"]);
    await writeFile(localPath, "invalid untrusted settings");
    ctx.isProjectTrusted = () => false;
    assert.equal(resolveOnlineSettings(ctx).compaction.enabled, false);
    ctx.isProjectTrusted = () => true;
    assert.throws(() => resolveOnlineSettings(ctx));
    await writeFile(localPath, JSON.stringify({ compaction: { modelOverrides: { "test/a": { keepRecentTokens: -1 } } } }));
    assert.throws(() => resolveOnlineSettings(ctx), /non-negative|invalid/i);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
  }
});

test("upstream plan/state semantics: transitions, horizon counts, debt repayment, correction and branch restore", () => {
  assert.equal(parsePlanSteps([...steps, steps[0]]), undefined);
  assert.equal(analyzePlanTransition(steps, steps).completedSteps.length, 0);
  let state = initialOnlineState();
  state = recordProviderRequest(state, 8000);
  state = recordProviderRequest(state, 9000);
  state = recordBoundary(state, steps);
  assert.deepEqual(state.completedBoundaryRequestCounts, [2]);
  assert.equal(state.positiveContextDeltaTotal, 1000);
  state = recordCompaction(state, { debtTokens: 1000, repaymentTokens: 400 });
  state = recordProviderRequest(state, 1000);
  assert.equal(state.cacheDebtTokens, 600);
  const sm = SessionManager.inMemory();
  const saved = sm.appendCustomEntry(ONLINE_STATE_ENTRY, state);
  sm.appendCustomEntry(ONLINE_STATE_ENTRY, recordCorrection(state));
  assert.equal(restoreOnlineState(sm.getBranch()).epoch, 2);
  sm.branch(saved);
  assert.equal(restoreOnlineState(sm.getBranch()).epoch, 1);
  sm.appendCustomEntry(ONLINE_STATE_ENTRY, { malformed: true });
  assert.equal(restoreOnlineState(sm.getBranch()).epoch, 1);
});

test("economics keeps upstream saving, subsequent margin and carried debt gates", () => {
  const input = { writeTokens: 40000, archiveTokens: 36000, memoTokens: 4000, contextTokens: 40000,
    completedBoundaryRequestCounts: [2], remainingBoundaries: 20, averageContextTokenIncrement: null,
    contextWindowTokens: 1000000, priorCompactionCount: 0, carriedDebtTokens: 0, cacheDebtRepaymentTokens: 0,
    cacheWriteReadRatio: 12.5, economics: DEFAULT_COMPACTION_ECONOMICS };
  assert.equal(decideCompaction(input).reason, "economic");
  assert.equal(decideCompaction({ ...input, archiveTokens: 500 }).reason, "non_positive_saving");
  assert.equal(decideCompaction({ ...input, priorCompactionCount: 1, remainingBoundaries: 1 }).reason, "deferred_subsequent_margin");
  assert.equal(decideCompaction({ ...input, priorCompactionCount: 1, carriedDebtTokens: 10000000 }).reason, "deferred_carried_debt");
});

test("native preparation preserves tool pairs and cumulative OCC-marked file tracking", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: "old " + "x".repeat(8000), timestamp: 1 });
  sm.appendMessage(fauxAssistantMessage("done"));
  const kept = sm.appendMessage({ role: "user", content: "new " + "x".repeat(8000), timestamp: 2 });
  sm.appendCompaction("prior checkpoint", kept, 9000, { readFiles: ["old-read.ts"], modifiedFiles: ["old-edit.ts"], preparation: OCC_FILE_TRACKING }, true);
  sm.appendMessage(fauxAssistantMessage(fauxToolCall("read", { path: "next-read.ts" }, { id: "read" }), { stopReason: "toolUse" }));
  sm.appendMessage({ role: "toolResult", toolCallId: "read", toolName: "read", content: [{ type: "text", text: "read" }], isError: false, timestamp: 3 });
  const tool = sm.appendMessage(fauxAssistantMessage(fauxToolCall("write", { path: "last.ts", content: "done" }, { id: "write" }), { stopReason: "toolUse" }));
  sm.appendMessage({ role: "toolResult", toolCallId: "write", toolName: "write", content: [{ type: "text", text: "written".repeat(1000) }], isError: false, timestamp: 4 });
  const prep = prepareWithContext(sm.getBranch(), settings.compaction)?.preparation;
  assert.equal(prep.firstKeptEntryId, tool, "large final result keeps its assistant tool call");
  assert.equal(prep.previousSummary, "prior checkpoint");
  assert.ok(prep.fileOps.read.has("old-read.ts"));
  assert.ok(prep.fileOps.read.has("next-read.ts"));
  assert.ok(prep.fileOps.edited.has("old-edit.ts"));
  assert.ok(!prep.fileOps.written.has("last.ts"), "kept tool is not summarized yet");
});
