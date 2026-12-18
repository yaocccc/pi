// Standalone OP checks; the SDK permission probe runs in an isolated subprocess.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs, { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createObservationPackExtension } from "../extensions/observation-pack/index.ts";
import { registerOnlineTools } from "../extensions/online-context-compact/tools.ts";
import { runtimeRoot } from "../runtime-paths.ts";
import {
  countLines, createObservation, ensureStored, FULL_SENDS, hash, PLACEHOLDER_EXCERPT_BYTES, placeholderFor, readRecallChunk,
} from "../extensions/observation-pack/observation.ts";

function setup() {
  let tool;
  let contextHandler;
  createObservationPackExtension()({
    registerTool: (definition) => { tool = definition; },
    on: (event, handler) => {
      assert.equal(event, "context");
      // Pi owns the projection. Copy message content per request, leaving the
      // non-cloneable details sentinel in the serialization test untouched.
      contextHandler = ({ messages }, ctx) => handler({
        type: "context", messages: messages.map(m => ({ ...m, content: structuredClone(m.content) })),
      }, ctx);
    },
  });
  return { tool, contextHandler };
}

// The previous implementation is an explicit semantic oracle, not a timing
// assertion: whole-line boundaries, trailing newlines and byte budgets stay exact.
function legacyLineExcerpt(text, budgetBytes, fromEnd) {
  const lines = text.split(/(?<=\n)/);
  const selected = [];
  let selectedBytes = 0;
  for (let index = fromEnd ? lines.length - 1 : 0;
       index >= 0 && index < lines.length; index += fromEnd ? -1 : 1) {
    const line = lines[index];
    const bytes = Buffer.byteLength(line, "utf8");
    if (selectedBytes + bytes > budgetBytes) break;
    if (fromEnd) selected.unshift(line);
    else selected.push(line);
    selectedBytes += bytes;
  }
  return selected.join("");
}

function legacyCountLines(text) {
  if (text.length === 0) return 0;
  let lines = text.endsWith("\n") ? 0 : 1;
  for (const character of text) if (character === "\n") lines++;
  return lines;
}

function legacyPlaceholder(observation) {
  const headBudget = Math.floor(PLACEHOLDER_EXCERPT_BYTES / 2);
  const tailBudget = PLACEHOLDER_EXCERPT_BYTES - headBudget;
  return [
    "[full for first 1 provider request; now packed]",
    `id: ${observation.id}`, `tool: ${observation.toolName}`,
    `original_bytes: ${observation.bytes}`, `original_lines: ${observation.lines}`,
    `estimated_tokens: ${observation.tokens}`,
    `retrieve: obs_recall {"id":"${observation.id}","offset":0}; continue with next_offset`,
    `[first whole lines, <=${headBudget} bytes]`,
    legacyLineExcerpt(observation.text, headBudget, false),
    `[middle omitted; last whole lines, <=${tailBudget} bytes]`,
    legacyLineExcerpt(observation.text, tailBudget, true), `[end excerpts]`,
  ].join("\n");
}

function observationFixture(text) {
  return {
    id: "obs_" + "a".repeat(24), contentHash: hash(text),
    filePath: "/unused/synthetic-observation", toolName: "bash", text,
    bytes: Buffer.byteLength(text), lines: legacyCountLines(text), tokens: Math.ceil(text.length / 4),
  };
}

function resultFixture(text) {
  return { role: "toolResult", toolCallId: "synthetic-call", toolName: "bash", isError: false,
    content: [{ type: "text", text }] };
}

test("bounded excerpts preserve exact legacy UTF-8, CRLF and whole-line output", () => {
  const samples = ["", "\n", "\n\n", "a", "a\n", "a\r\n", "\r", "a\r\nb\r\nlast",
    "界🙂\n".repeat(300), "\ud800\n\udc00\n".repeat(300),
    "x".repeat(2 * 1024 * 1024), "head\n" + "x".repeat(2 * 1024 * 1024) + "\ntail",
    "\n".repeat(2000), "😀".repeat(400) + "\nsmall\n"];
  for (const bytes of [511, 512, 513]) {
    for (const line of ["x".repeat(bytes), "界".repeat(Math.floor(bytes / 3)) + "x".repeat(bytes % 3)]) {
      samples.push(line, line + "\n", "prefix\n" + line, line + "\nsuffix\n");
    }
  }
  let seed = 0x1badf00d;
  const parts = ["a", "🙂", "界", "\r", "\n", "\ud800", "\udc00", "x".repeat(509)];
  for (let i = 0; i < 150; i++) {
    let text = "";
    for (let j = 0; j < 40; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += parts[(seed >>> 16) % parts.length];
    }
    samples.push(text);
  }
  for (const [index, text] of samples.entries()) {
    assert.equal(countLines(text), legacyCountLines(text), `line count sample ${index}`);
    const observation = observationFixture(text);
    assert.equal(placeholderFor(observation), legacyPlaceholder(observation), `excerpt sample ${index}`);
  }
});

test("receipt detection still requires an exact complete LF-delimited line", () => {
  const marker = "sol_pi_evidence_receipt_v1";
  const padding = "payload\n".repeat(2000);
  for (const text of [marker + "\n" + padding, padding + marker, padding + marker + "\n",
    padding + marker + "\n" + padding, marker + "_suffix\n" + padding + marker]) {
    assert.equal(createObservation(resultFixture(text), "/unused/root"), undefined);
  }
  for (const text of ["prefix_" + marker + "\n" + padding, marker + "_suffix\n" + padding,
    marker + "\r\n" + padding, " " + marker + "\n" + padding, marker + marker + "\n" + padding]) {
    const observation = createObservation(resultFixture(text), "/unused/root");
    assert.ok(observation, "embedded markers must not exclude ordinary observations");
    assert.equal(observation.text, text);
    assert.equal(observation.contentHash, hash(text));
    assert.equal(observation.id, `obs_${hash(`bash\0synthetic-call\0${hash(text)}`).slice(0, 24)}`);
    assert.equal(observation.lines, legacyCountLines(text));
  }
  const message = resultFixture(padding);
  message.content.push({ type: "text", text: marker });
  assert.equal(createObservation(message, "/unused/root"), undefined, "joined content blocks preserve LF boundaries");
});

test("large observations never split the full text and excerpts only encode bounded lines", t => {
  const texts = ["0123456789abcdef0123456789abcdef0123456789abc\n".repeat(400000),
    "head\n" + "x".repeat(8 * 1024 * 1024) + "\ntail\n"];
  const expected = texts.map(text => legacyPlaceholder(observationFixture(text)));
  const split = String.prototype.split;
  const byteLength = Buffer.byteLength;
  const splitMock = t.mock.method(String.prototype, "split", function (...args) {
    assert.ok(this.length < 1024 * 1024, "metadata and excerpts must not split the full observation");
    return split.apply(this, args);
  });
  for (const [index, text] of texts.entries()) {
    const observation = createObservation(resultFixture(text), "/unused/root");
    assert.equal(observation.bytes, byteLength(text));
    assert.equal(observation.lines, legacyCountLines(text));
    let encodedUnits = 0;
    const encodingMock = t.mock.method(Buffer, "byteLength", (value, encoding) => {
      if (typeof value === "string") {
        assert.ok(value.length <= PLACEHOLDER_EXCERPT_BYTES / 2, "never encode a huge rejected line");
        encodedUnits += value.length;
      }
      return byteLength(value, encoding);
    });
    const placeholder = placeholderFor(observation);
    encodingMock.mock.restore();
    assert.ok(encodedUnits <= PLACEHOLDER_EXCERPT_BYTES);
    assert.ok(byteLength(placeholder) < 2000);
    assert.equal(placeholder, expected[index].replaceAll("obs_" + "a".repeat(24), observation.id));
  }
  splitMock.mock.restore();
});

// Opt-in, reproducible before/after benchmark; functional tests above assert
// bounded work instead of using a machine-dependent elapsed-time threshold.
// SOL_PI_OBSERVATION_BENCHMARK=1 node --expose-gc --experimental-transform-types \
//   --test --test-name-pattern='synthetic OP benchmark' <this file>
if (process.env.SOL_PI_OBSERVATION_BENCHMARK === "1") {
  test("synthetic OP benchmark compares legacy scans with bounded metadata/excerpts", t => {
    const text = "0123456789abcdef0123456789abcdef0123456789abc\n".repeat(400000);
    const message = resultFixture(text);
    const root = "/unused/no-io-benchmark";
    const legacyCreate = () => {
      const body = message.content.map(block => block.text).join("\n");
      if (body.split("\n").some(line => line === "sol_pi_evidence_receipt_v1")) return undefined;
      const bytes = Buffer.byteLength(body);
      const contentHash = hash(body);
      const id = `obs_${hash(`${message.toolName}\0${message.toolCallId}\0${contentHash}`).slice(0, 24)}`;
      return { id, contentHash, filePath: `${root}/observation-pack/objects/${id}.txt`,
        toolName: message.toolName, text: body, bytes, lines: legacyCountLines(body), tokens: Math.ceil(body.length / 4) };
    };
    const results = { legacy: [], bounded: [] };
    for (let round = 0; round < 6; round++) {
      for (const phase of round % 2 ? ["bounded", "legacy"] : ["legacy", "bounded"]) {
        globalThis.gc?.();
        const heap = process.memoryUsage().heapUsed;
        const started = performance.now();
        const observation = phase === "legacy" ? legacyCreate() : createObservation(message, root);
        const prepared = performance.now();
        const placeholder = phase === "legacy" ? legacyPlaceholder(observation) : placeholderFor(observation);
        const ended = performance.now();
        results[phase].push({ metadata_ms: prepared - started, placeholder_ms: ended - prepared,
          total_ms: ended - started, observed_heap_delta_bytes: process.memoryUsage().heapUsed - heap });
        assert.equal(observation.bytes, 18400000);
        assert.equal(observation.lines, 400000);
        assert.equal(placeholder, legacyPlaceholder(observation));
      }
    }
    const median = values => {
      values.sort((a, b) => a - b);
      return +((values[2] + values[3]) / 2).toFixed(3);
    };
    const summary = {};
    for (const [phase, samples] of Object.entries(results)) {
      summary[phase] = Object.fromEntries(Object.keys(samples[0]).map(key => [key, median(samples.map(sample => sample[key]))]));
    }
    t.diagnostic(JSON.stringify({ bytes: 18400000, lines: 400000, rounds: 6,
      exposed_gc: typeof globalThis.gc === "function", median: summary }));
  });
}

test("background capabilities do not register terminal renderers", () => {
  const tools = [setup().tool];
  registerOnlineTools({ registerTool: (tool) => tools.push(tool) }, {
    updatePlan: async () => { throw new Error("registration must not execute tools"); },
  });
  assert.deepEqual(tools.map((tool) => tool.name), ["obs_recall", "update_plan"]);
  for (const tool of tools) {
    assert.equal(tool.renderShell, undefined);
    assert.equal(tool.renderCall, undefined);
    assert.equal(tool.renderResult, undefined);
  }
});

test("standalone pack and paged recall preserve UTF-8 data and stored message history", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "op-refactor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { tool, contextHandler } = setup();
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "op-refactor",
    getBranch: () => [{ type: "message", message }] } };
  const original = `first\n${"large observation 编译🙂\n".repeat(1100)}last\n`;
  const message = { role: "toolResult", toolCallId: "op-test", toolName: "bash", isError: false, content: [{ type: "text", text: original }] };
  const project = async () => (await contextHandler({ messages: [message] }, ctx)).messages[0].content[0].text;
  assert.equal(await project(), original);
  const packed = await project();
  assert.notEqual(packed, original);
  assert.equal(await project(), packed);
  assert.equal(message.content[0].text, original);
  const id = packed.match(/^id: (obs_[a-f0-9]{24})$/m)?.[1];
  assert.ok(id);
  let offset = 0;
  let recalled = "";
  for (;;) {
    const result = await tool.execute("recall-test", { id, offset }, undefined, undefined, ctx);
    const text = result.content[0].text;
    assert.ok(Buffer.byteLength(text) <= 16 * 1024);
    recalled += text.slice(text.indexOf("\n", text.indexOf("\n") + 1) + 1);
    if (result.details.eof) break;
    assert.ok(result.details.nextOffset > offset);
    offset = result.details.nextOffset;
  }
  assert.equal(recalled, original);
});

async function storageFixture(t, text = "archive\n".repeat(2048)) {
  const root = await mkdtemp(join(tmpdir(), "op-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const observation = createObservation(resultFixture(text), root);
  const directory = dirname(observation.filePath);
  await fs.mkdir(directory, { recursive: true });
  return { observation, directory, file: observation.filePath };
}

// Keep named node:fs/promises imports in sync with the test-local fault injection.
function mockFs(t, method, implementation) {
  const stub = t.mock.method(fs, method, implementation);
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  return stub.mock;
}

test("a partial write is never published, leaves no residue and permits concurrent retries", async t => {
  const { observation, directory, file } = await storageFixture(t);
  const open = fs.open;
  let during;
  mockFs(t, "open", async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if ((flags & fs.constants.O_CREAT) && !during) {
      t.mock.method(handle, "writeFile", async text => {
        await handle.write(text.slice(0, text.length / 2));
        during = await readdir(directory);
        throw new Error("interrupted write");
      });
    }
    return handle;
  });
  await t.test("a transient unlink failure is retried without masking the write failure", async t => {
    const unlink = fs.unlink;
    let attempts = 0;
    mockFs(t, "unlink", async path => {
      if (++attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return unlink(path);
    });
    await assert.rejects(ensureStored(observation), /interrupted write/);
    assert.equal(attempts, 2);
  });
  assert.deepEqual(
    { visibleDuringWrite: during.includes(basename(file)), leftovers: await readdir(directory) },
    { visibleDuringWrite: false, leftovers: [] },
  );
  await Promise.all(Array.from({ length: 8 }, () => ensureStored(observation)));
  assert.equal(await readFile(file, "utf8"), observation.text);
  assert.deepEqual(await readdir(directory), [basename(file)]);
});

test("a persistent cleanup failure is reported alongside the original write error", async t => {
  const { observation, file } = await storageFixture(t);
  const open = fs.open;
  const writeError = new Error("interrupted write");
  const cleanupError = Object.assign(new Error("cleanup denied"), { code: "EACCES" });
  let temp;
  mockFs(t, "open", async (path, flags, mode) => {
    const handle = await open(path, flags, mode);
    if (flags & fs.constants.O_CREAT) {
      temp = path;
      t.mock.method(handle, "writeFile", async () => { throw writeError; });
    }
    return handle;
  });
  const attempts = [];
  mockFs(t, "unlink", async path => {
    attempts.push(path);
    throw cleanupError;
  });
  await assert.rejects(ensureStored(observation), error => {
    assert.match(error.message, /interrupted write/);
    assert.match(error.message, /cleanup denied/);
    assert.equal(error.errors[0], writeError);
    assert.equal(error.errors[1], cleanupError);
    return true;
  });
  assert.notEqual(temp, file);
  assert.deepEqual(attempts, [temp, temp]);
});

test("hard-link fallback publishes only if still missing and validates competing objects", async t => {
  const { observation, directory, file } = await storageFixture(t);
  for (const [code, competing, rejection] of [
    ["ENOTSUP", undefined],
    ["ENOTSUP", observation.text],
    ["ENOTSUP", "x".repeat(observation.bytes), /hash mismatch/],
    ["EEXIST", "short", /size mismatch/],
    ["EEXIST", observation.text],
  ]) {
    const scenario = rejection?.source ?? (competing === undefined ? "missing" : "matching winner");
    await t.test(`${code}: ${scenario}`, async t => {
      if (competing === undefined) {
        mockFs(t, "unlink", async () => assert.fail("rename already consumed the temporary path"));
      } else {
        mockFs(t, "rename", async () => assert.fail("must not replace the competing object"));
      }
      const link = mockFs(t, "link", async (temp, target) => {
        assert.equal(target, file);
        assert.equal(await readFile(temp, "utf8"), observation.text);
        if (competing !== undefined) await writeFile(file, competing);
        if (code === "ENOTSUP" && competing === observation.text) await fs.unlink(temp); // Already gone at cleanup.
        throw Object.assign(new Error(code), { code });
      });
      if (rejection) await assert.rejects(ensureStored(observation), rejection);
      else await ensureStored(observation);
      assert.equal(link.callCount(), 1);
      assert.equal(await readFile(file, "utf8"), competing ?? observation.text);
      assert.deepEqual(await readdir(directory), [basename(file)]);
      await rm(file);
    });
  }
});

test("existing observation symlinks are neither followed nor replaced", async t => {
  if (process.platform === "win32") return t.skip("symlink creation can require elevated privileges");
  const { observation, file } = await storageFixture(t);
  const target = file + ".target";
  await fs.symlink(target, file);
  await assert.rejects(ensureStored(observation));
  assert.equal(await fs.readlink(file), target);
  await writeFile(target, observation.text, { flag: "wx" });
  await assert.rejects(ensureStored(observation));
  await assert.rejects(readRecallChunk(observation, 0, { maxBytes: 4096, maxLines: 398 }));
  assert.equal(await fs.readlink(file), target);
  assert.equal(await readFile(target, "utf8"), observation.text);
});

test("packed observations still validate archive bytes and recreate missing objects", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-archive-integrity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const errors = [];
  t.mock.method(console, "error", value => errors.push(value));
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "archive-integrity" } };
  const { contextHandler } = setup();
  const text = "原始🙂 observation\r\n".repeat(3000) + "no final newline";
  const message = resultFixture(text);
  const project = async () => (await contextHandler({ messages: [message] }, ctx)).messages[0].content[0].text;
  assert.equal(await project(), text);
  const packed = await project();
  const observation = createObservation(message, runtimeRoot(ctx));
  assert.equal(packed, placeholderFor(observation));
  const bytes = await readFile(observation.filePath);
  const corrupted = Buffer.from(bytes);
  corrupted[0] ^= 1;
  await writeFile(observation.filePath, corrupted);
  assert.equal(await project(), text, "a same-size corrupted archive must fail open to the original result");
  assert.match(errors.pop(), /hash mismatch/);
  await rm(observation.filePath);
  assert.equal(await project(), packed, "a missing object is recreated before reusing its stable placeholder");
  assert.deepEqual(await readFile(observation.filePath), bytes);
  assert.equal(message.content[0].text, text, "native history is never rewritten");
});

test("recall checks later pages and archive length against the current branch, even after a good read", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-recall-integrity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const message = resultFixture("编译🙂 observation\n".repeat(2000));
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "recall-integrity",
    getBranch: () => [{ type: "message", message }] } };
  const { tool } = setup();
  const { id, filePath } = createObservation(message, runtimeRoot(ctx));
  const recall = offset => tool.execute("recall", { id, offset }, undefined, undefined, ctx);
  const { nextOffset } = (await recall(0)).details;
  const bytes = await readFile(filePath);
  const corrupted = Buffer.from(bytes);
  corrupted[nextOffset + 10] ^= 1;
  await writeFile(filePath, corrupted);
  await assert.rejects(recall(nextOffset), /mismatch/);
  await writeFile(filePath, bytes.subarray(0, -1));
  await assert.rejects(recall(0), /size mismatch/);
  await writeFile(filePath, bytes);
  assert.equal((await recall(nextOffset)).details.offset, nextOffset);
  const seek = await recall(Buffer.byteLength("编译"));
  assert.ok(seek.content[0].text.split("\n")[2].startsWith("🙂 observation"));
  assert.equal((await recall(seek.details.nextOffset)).details.offset, seek.details.nextOffset);
  await assert.rejects(recall(bytes.length + 1), /exceeds observation size/);
  message.content[0].text = "changed in place".repeat(2000);
  await assert.rejects(recall(0), /Unknown observation id/);
});

test("projection skips compacted blocks and recall reuses only unchanged effective block strings", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-blocks-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { tool, contextHandler } = setup();
  const block = "historical block ".repeat(2048);
  const history = Array.from({ length: 12 }, (_, i) => ({
    type: "message", id: String(i), message: { ...resultFixture(block + i), toolCallId: "old-" + i },
  }));
  for (const { message } of history) message.content.push({ type: "text", text: block });
  const target = history.at(-1);
  const edit = { type: "context_edit", targetId: target.id, replacement: { content: structuredClone(target.message.content) } };
  const active = resultFixture("visible ".repeat(2048));
  const branch = [...history, edit, { type: "compaction" }, { type: "message", message: active }];
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "blocks", getBranch: () => branch } };
  const { id } = createObservation(target.message, runtimeRoot(ctx));
  const recall = offset => tool.execute("recall", { id, offset }, undefined, undefined, ctx);
  let joins = 0;
  class Blocks extends Array {
    join(separator) { joins++; return super.join(separator); }
  }
  for (const { message } of history) message.content = Blocks.from(message.content);
  edit.replacement.content = Blocks.from(edit.replacement.content);
  await contextHandler({ messages: [active] }, ctx);
  assert.equal(joins, 0, "projection must not join unrelated historical text");
  const first = await recall(0);
  assert.ok(joins <= history.length);
  joins = 0;
  await recall(first.details.nextOffset);
  await recall(0);
  assert.equal(joins, 0, "unchanged multi-block results need no new joins on subsequent pages");
  edit.replacement.content[0].text += "!";
  await assert.rejects(recall(0), /Unknown observation id/);
  assert.ok(joins <= 1);
  branch.splice(history.length, 1);
  assert.equal((await recall(0)).details.id, id);
  delete target.message.content[1];
  await assert.rejects(recall(0), /Unknown observation id/);
  target.message.content[1] = { type: "text", text: block + "!" };
  await assert.rejects(recall(0), /Unknown observation id/);
});

test("pending calls still pack before their result is recorded; only recording authorizes recall", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-pending-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { tool, contextHandler } = setup();
  const pending = { ...resultFixture("pending output ".repeat(1500)), toolCallId: "new" };
  const call = fauxAssistantMessage(fauxToolCall("bash", {}, { id: pending.toolCallId }), { stopReason: "toolUse" });
  const branch = [{ type: "message", message: resultFixture("older") }, { type: "message", message: call }];
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "pending", getBranch: () => branch } };
  const project = async () => (await contextHandler({ messages: [call, pending] }, ctx)).messages[1];
  assert.deepEqual(await project(), pending);
  const observation = createObservation(pending, runtimeRoot(ctx));
  assert.equal((await project()).content[0].text, placeholderFor(observation));
  const recall = () => tool.execute("recall", { id: observation.id }, undefined, undefined, ctx);
  await assert.rejects(recall(), /Unknown observation id/);
  branch.push({ type: "message", message: pending });
  assert.equal((await recall()).details.id, observation.id);
});

test("recall fills short reads across UTF-8 pages but rejects premature EOF", async t => {
  const text = "编🙂译ab".repeat(1024);
  const { observation, file } = await storageFixture(t, text);
  await ensureStored(observation);
  const open = fs.open;
  let stopEarly = false;
  mockFs(t, "open", async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === file) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, "read", (buffer, start, length, position) => {
        if (stopEarly && start > 0) {
          stopEarly = false;
          return { bytesRead: 0, buffer };
        }
        return read(buffer, start, Math.min(length, 173), position);
      });
    }
    return handle;
  });
  const pageAt = offset => readRecallChunk(observation, offset, { maxBytes: 4096, maxLines: 398 });
  let result = "", offset = 0;
  while (offset < observation.bytes) {
    const page = await pageAt(offset);
    assert.ok(page.nextOffset > offset);
    result += page.text;
    offset = page.nextOffset;
  }
  assert.equal(result, text);
  stopEarly = true;
  await assert.rejects(pageAt(0), /content mismatch/);
});

test("large UTF-8 seeks verify bounded windows, including lookahead, without encoding the prefix at EOF", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-seek-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The first 8192-unit window would cut the emoji's surrogate pair.
  const text = "编🙂译ab".repeat(1024 * 1024) + "\ud800end";
  const observation = createObservation(resultFixture(text), directory);
  const bytes = Buffer.from(text);
  await ensureStored(observation);
  const limits = { maxBytes: 4096, maxLines: 398 };
  const read = offset => readRecallChunk(observation, offset, limits);
  const from = Buffer.from, byteLength = Buffer.byteLength;
  let encoded = 0, measured = 0;
  t.mock.method(Buffer, "byteLength", (value, encoding) => {
    if (typeof value === "string") measured += value.length;
    return byteLength(value, encoding);
  });
  t.mock.method(Buffer, "from", function (value, ...args) {
    if (typeof value === "string") encoded += value.length;
    return from(value, ...args);
  });
  const eof = await read(bytes.length);
  assert.deepEqual(eof, { text: "", bytes: 0, lines: 0, nextOffset: bytes.length, eof: true });
  assert.ok(encoded + measured < 1024);
  const check = async offset => {
    encoded = 0;
    const page = await read(offset);
    let end = Math.min(bytes.length, offset + limits.maxBytes);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    assert.equal(page.text, bytes.toString("utf8", offset, end));
    assert.equal(page.nextOffset, end);
    assert.equal(page.eof, end === bytes.length);
    assert.ok(encoded < 64 * 1024, `encoded ${encoded} units at offset ${offset}`);
    return end;
  };
  const tail = bytes.length - 9606;
  const next = await check(tail);
  measured = 0;
  await check(next);
  await check(await check(123457)); // starts inside a code point
  await check(bytes.length - 1206);
  await check(tail);
  assert.ok(measured < 64 * 1024, "later seeks must not measure the prefix again");
  bytes[tail + limits.maxBytes + 3] ^= 1;
  await writeFile(observation.filePath, bytes);
  await assert.rejects(read(tail), /content mismatch/);
  await writeFile(observation.filePath, bytes.subarray(0, -1));
  await assert.rejects(read(bytes.length), /size mismatch/);
});

test("large hidden toolResult details are never serialized or counted as visible observations", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-hidden-details-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "hidden-details" } };
  const { contextHandler } = setup();
  let serialized = 0;
  const details = { payload: "x".repeat(2 * 1024 * 1024), toJSON() {
    serialized++;
    throw new Error("hidden details must not be serialized by OP");
  } };
  const visible = "visible observation\n".repeat(2000);
  const messages = Array.from({ length: 24 }, (_, i) => ({
    role: "toolResult", toolCallId: `details-${i}`, toolName: "bash", isError: false,
    content: [{ type: "text", text: i < 12 ? "small visible result" : visible }], details,
  }));
  for (let send = 0; send < 4; send++) {
    const projected = (await contextHandler({ messages }, ctx)).messages;
    for (let i = 0; i < messages.length; i++) {
      assert.equal(projected[i].details, details, "native details stay untouched");
      if (i < 12 || send === 0) assert.equal(projected[i].content[0].text, messages[i].content[0].text);
      else assert.match(projected[i].content[0].text, /now packed/);
    }
  }
  assert.equal(serialized, 0, "24 × 2 MiB hidden payloads must never enter JSON.stringify");
  assert.equal(createObservation(messages[0], runtimeRoot(ctx)), undefined, "details alone cannot trigger packing");
  const observation = createObservation(messages[12], runtimeRoot(ctx));
  assert.equal(observation.bytes, Buffer.byteLength(visible));
  assert.equal(await readFile(observation.filePath, "utf8"), visible);
});

test("one OP instance isolates temporary sessions and send counts, and refuses unsafe recall IDs", async t => {
  const roots = new Set();
  t.after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });
  const { tool, contextHandler } = setup();
  const histories = new Map();
  const contexts = [0, 1].map(() => {
    const id = randomUUID();
    return { sessionManager: { getSessionDir: () => "", getSessionId: () => id, getBranch: () => histories.get(id) ?? [] } };
  });
  for (const ctx of contexts) roots.add(runtimeRoot(ctx));
  const original = "isolated observation\n".repeat(2000);
  const message = { role: "toolResult", toolCallId: "same-call", toolName: "bash", isError: false, content: [{ type: "text", text: original }] };
  const project = async ctx => {
    histories.set(ctx.sessionManager.getSessionId(), [{ type: "message", message }]);
    return (await contextHandler({ messages: [message] }, ctx)).messages[0].content[0].text;
  };
  assert.equal(await project(contexts[0]), original);
  const packed = await project(contexts[0]);
  assert.notEqual(packed, original);
  const id = createObservation(message, runtimeRoot(contexts[0])).id;
  await assert.rejects(tool.execute("foreign", { id }, undefined, undefined, contexts[1]), /Unknown observation id/);
  assert.equal(await project(contexts[1]), original, "no inherited sends from the first session");
  assert.equal(await project(contexts[0]), packed, "switching contexts does not reset the first session");
  assert.equal(await project(contexts[1]), packed);
  for (const ctx of contexts) {
    const recall = await tool.execute("same-session", { id }, undefined, undefined, ctx);
    assert.match(recall.content[0].text, /isolated observation/);
    for (const badId of ["../escape", "obs_" + "f".repeat(24) + "/../escape", "obs_" + "f".repeat(23), "obs_" + "F".repeat(24)]) {
      await assert.rejects(tool.execute("unsafe", { id: badId }, undefined, undefined, ctx), /Unknown observation id/);
    }
  }
});

test("SDK recall follows the latest branch edit, including after compaction and archive loss", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-edits-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const ctx = { sessionManager: manager };
  const { tool, contextHandler } = setup();
  const recall = id => tool.execute("recall", { id }, undefined, undefined, ctx);
  const original = { role: "toolResult", toolName: "read", toolCallId: "edited", isError: false,
    content: [{ type: "text", text: "private".repeat(2000) }], timestamp: 1 };
  const target = manager.appendMessage(original);
  const root = runtimeRoot(ctx);
  const old = createObservation(original, root);
  await contextHandler({ messages: manager.buildSessionProjection().messages }, ctx);
  assert.equal((await recall(old.id)).details.id, old.id);

  manager.appendContextEdit(target, null);
  await assert.rejects(recall(old.id), /Unknown observation id/);
  const replacement = "public".repeat(2000);
  manager.appendContextEdit(target, { content: replacement });
  const messages = manager.buildSessionProjection().messages;
  const edited = createObservation(messages.find(m => m.role === "toolResult"), root);
  assert.notEqual(edited.id, old.id);
  for (let i = 0; i <= FULL_SENDS; i++) {
    const projection = await contextHandler({ messages }, ctx);
    if (i === FULL_SENDS) assert.match(projection.messages[0].content[0].text, new RegExp(`id: ${edited.id}`));
  }
  assert.ok((await recall(edited.id)).content[0].text.endsWith(replacement));
  await assert.rejects(recall(old.id), /Unknown observation id/);
  const kept = manager.appendMessage({ role: "user", content: "keep", timestamp: 2 });
  const compacted = manager.appendCompaction("summary", kept, 20000);
  await rm(edited.filePath);
  await assert.rejects(recall(old.id), /Unknown observation id/);
  assert.ok((await recall(edited.id)).content[0].text.endsWith(replacement));
  assert.equal(await readFile(edited.filePath, "utf8"), replacement);
  manager.appendContextEdit(target, null);
  await assert.rejects(recall(edited.id), /Unknown observation id/);
  await assert.rejects(recall(old.id), /Unknown observation id/);
  manager.branch(compacted);
  assert.equal((await recall(edited.id)).details.id, edited.id);
  manager.appendContextEdit(target, { content: "short" });
  await assert.rejects(recall(edited.id), /Unknown observation id/);
  await assert.rejects(recall(old.id), /Unknown observation id/);
});

for (const persistent of [false, true]) test(`SDK ${persistent ? "persistent" : "in-memory"} compaction then fork rebuilds inherited observations from the raw branch`, async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-compacted-fork-"));
  const roots = new Set();
  t.after(async () => {
    for (const root of roots) await rm(root, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  });
  const manager = persistent ? SessionManager.create(directory, join(directory, "sessions")) : SessionManager.inMemory(directory);
  const ctx = { sessionManager: manager };
  const parentRoot = runtimeRoot(ctx);
  roots.add(parentRoot);
  const { tool, contextHandler } = setup();
  const original = `head\n${"编译🙂 exact bytes ".repeat(2200)}\ntail\n`;
  const message = { role: "toolResult", toolCallId: "inherited-large", toolName: "read", isError: false,
    content: [{ type: "text", text: original }], timestamp: 2 };
  manager.appendMessage({ role: "user", content: "read", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id: message.toolCallId }), { stopReason: "toolUse" }));
  manager.appendMessage(message);
  const id = createObservation(message, parentRoot).id;
  await contextHandler({ messages: manager.buildSessionProjection().messages }, ctx);
  const parentRecall = await tool.execute("parent-recall", { id }, undefined, undefined, ctx);
  assert.equal(parentRecall.details.id, id);
  assert.equal(await readFile(createObservation(message, parentRoot).filePath, "utf8"), original);

  const kept = manager.appendMessage({ role: "user", content: `Remember observation ${id}`, timestamp: 3 });
  const forkPoint = manager.appendCompaction(`Stored observation ${id}`, kept, 20000);
  const foreign = { ...message, toolCallId: "abandoned-branch", content: [{ type: "text", text: "foreign\n".repeat(3000) }] };
  manager.appendMessage(foreign);
  await contextHandler({ messages: manager.buildSessionProjection().messages }, ctx);
  const foreignId = createObservation(foreign, parentRoot).id;
  manager.branch(forkPoint);
  await assert.rejects(tool.execute("abandoned", { id: foreignId }, undefined, undefined, ctx), /Unknown observation id/,
    "an archive still on disk cannot authorize a result outside the active branch");
  const beforeFork = JSON.stringify(manager.getBranch());
  manager.createBranchedSession(forkPoint);
  const childRoot = runtimeRoot(ctx);
  roots.add(childRoot);
  assert.notEqual(childRoot, parentRoot);
  assert.ok(manager.getBranch().some(entry => entry.type === "message" && entry.message.toolCallId === message.toolCallId));
  const projection = manager.buildSessionProjection().messages;
  assert.ok(!projection.some(result => result.role === "toolResult" && result.toolCallId === message.toolCallId));
  assert.ok(!manager.getBranch().some(entry => entry.type === "message" && entry.message.toolCallId === foreign.toolCallId));
  const childPath = createObservation(message, childRoot).filePath;
  await assert.rejects(stat(childPath), { code: "ENOENT" });
  await contextHandler({ messages: projection }, ctx);
  await assert.rejects(stat(childPath), { code: "ENOENT" }, "projected context cannot rebuild the compacted result");

  let offset = 0, recalled = "", pages = 0;
  for (;;) {
    const result = await tool.execute("child-recall", { id, offset }, undefined, undefined, ctx);
    const text = result.content[0].text;
    assert.ok(Buffer.byteLength(text) <= 16 * 1024);
    assert.ok(countLines(text) <= 400);
    assert.equal(result.details.offset, offset);
    recalled += text.slice(text.indexOf("\n", text.indexOf("\n") + 1) + 1);
    pages++;
    if (result.details.eof) break;
    assert.ok(result.details.nextOffset > offset);
    offset = result.details.nextOffset;
  }
  assert.ok(pages > 1);
  assert.equal(recalled, original);
  assert.equal(await readFile(childPath, "utf8"), original);
  assert.equal(await readFile(createObservation(message, parentRoot).filePath, "utf8"), original);
  assert.equal(JSON.stringify(manager.getBranch()), beforeFork, "recall never edits the original history");
  for (const missing of [foreignId, "obs_" + "f".repeat(24)]) {
    await assert.rejects(tool.execute("missing", { id: missing }, undefined, undefined, ctx), /Unknown observation id/);
    await assert.rejects(stat(join(childRoot, "observation-pack", "objects", `${missing}.txt`)), { code: "ENOENT" });
  }
});

test("OP never archives obs_recall itself or reducer receipts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "op-excluded-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "excluded" } };
  const { contextHandler } = setup();
  const messages = [
    { role: "toolResult", toolCallId: "recall", toolName: "obs_recall", isError: false, content: [{ type: "text", text: "x".repeat(16000) }] },
    { role: "toolResult", toolCallId: "receipt", toolName: "bash", isError: false, content: [{ type: "text", text: "sol_pi_evidence_receipt_v1\n" + "x".repeat(16000) }] },
  ];
  for (let i = 0; i < 5; i++) assert.deepEqual((await contextHandler({ messages }, ctx)).messages, messages);
  assert.deepEqual(await readdir(directory), []);
});

test("runtime-root failures fail open without throwing away any messages", async t => {
  const { contextHandler } = setup();
  const messages = [{ role: "toolResult", toolCallId: "failure", toolName: "bash", isError: false, content: [{ type: "text", text: "x".repeat(20000) }] }];
  const errors = [];
  t.mock.method(console, "error", message => errors.push(message));
  for (const ctx of [
    { sessionManager: { getSessionDir: () => "", getSessionId: () => "../unsafe" } },
    { sessionManager: { getSessionDir: () => { throw new Error("unavailable directory"); } } },
  ]) {
    for (let i = 0; i < 3; i++) assert.deepEqual((await contextHandler({ messages }, ctx)).messages, messages);
  }
  assert.equal(errors.length, 6);
  assert.ok(errors.every(message => message.includes("fail-open for runtime root")));
});

test("unwritable archive directory fails open and does not consume successful full sends", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires POSIX permission enforcement for an unprivileged user");
  const directory = await mkdtemp(join(tmpdir(), "op-unwritable-"));
  const ctx = { sessionManager: { getSessionDir: () => directory, getSessionId: () => "readonly" } };
  const { contextHandler } = setup();
  const original = "still visible\n".repeat(2000);
  const message = { role: "toolResult", toolCallId: "readonly", toolName: "bash", isError: false, content: [{ type: "text", text: original }] };
  t.after(async () => { await chmod(directory, 0o700); await rm(directory, { recursive: true, force: true }); });
  await chmod(directory, 0o500);
  const errors = [];
  t.mock.method(console, "error", message => errors.push(message));
  for (let i = 0; i < 4; i++) assert.deepEqual((await contextHandler({ messages: [message] }, ctx)).messages, [message]);
  assert.equal(errors.length, 4);
  assert.ok(errors.every(message => /fail-open.*EACCES/.test(message)));
  assert.deepEqual(await readdir(directory), []);
  await chmod(directory, 0o700);
  assert.deepEqual((await contextHandler({ messages: [message] }, ctx)).messages, [message]);
  const packed = (await contextHandler({ messages: [message] }, ctx)).messages[0].content[0].text;
  assert.match(packed, /now packed/);
  const observation = createObservation(message, runtimeRoot(ctx));
  assert.equal(await readFile(observation.filePath, "utf8"), original);
  assert.equal((await stat(observation.filePath)).mode & 0o777, 0o600);
  const objects = dirname(observation.filePath);
  await chmod(objects, 0o500);
  try {
    await ensureStored(observation);
  } finally {
    await chmod(objects, 0o700);
  }
});

test("real SDK in-memory root creation in an unwritable TMPDIR fails open and retries safely", async t => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("requires POSIX permission enforcement for an unprivileged user");
  const directory = await mkdtemp(join(tmpdir(), "op-denied-tmp-"));
  t.after(async () => { await chmod(directory, 0o700); await rm(directory, { recursive: true, force: true }); });
  await chmod(directory, 0o500);
  const script = `
    import assert from "node:assert/strict";
    import { chmod, readFile } from "node:fs/promises";
    import { SessionManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
    import { createObservationPackExtension } from ${JSON.stringify(new URL("../extensions/observation-pack/index.ts", import.meta.url).href)};
    import { runtimeRoot } from ${JSON.stringify(new URL("../runtime-paths.ts", import.meta.url).href)};
    import { createObservation } from ${JSON.stringify(new URL("../extensions/observation-pack/observation.ts", import.meta.url).href)};
    let handler;
    createObservationPackExtension()({ registerTool() {}, on: (_event, fn) => { handler = (event, ctx) => fn(structuredClone(event), ctx); } });
    const ctx = { sessionManager: SessionManager.inMemory() };
    assert.equal(ctx.sessionManager.getSessionDir(), "");
    const message = { role: "toolResult", toolName: "bash", toolCallId: "denied-temp", isError: false, content: [{ type: "text", text: "exact observation\\n".repeat(2000) }] };
    for (let i = 0; i < 4; i++) assert.deepEqual((await handler({ messages: [message] }, ctx)).messages, [message]);
    await chmod(process.env.TMPDIR, 0o700);
    assert.deepEqual((await handler({ messages: [message] }, ctx)).messages, [message]);
    assert.match((await handler({ messages: [message] }, ctx)).messages[0].content[0].text, /now packed/);
    const observation = createObservation(message, runtimeRoot(ctx));
    assert.equal(await readFile(observation.filePath, "utf8"), message.content[0].text);
    console.log("temporary-root fail-open and recovery passed");
  `;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory }, timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /temporary-root fail-open and recovery passed/);
  assert.equal(result.stderr.match(/fail-open for runtime root:.*EACCES/g)?.length, 4);
});
