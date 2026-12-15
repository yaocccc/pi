/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager, createEventBus } from "@earendil-works/pi-coding-agent";
import entry from "../index.ts";
import { THRESHOLD_BYTES } from "../extensions/observation-pack/index.ts";

const extensionDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "sol-pi-local-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fakePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    events: createEventBus(),
    tools,
    handlers,
    registerTool(tool) {
      assert.ok(!tools.has(tool.name), `duplicate tool: ${tool.name}`);
      tools.set(tool.name, tool);
    },
    on(name, handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
  };
}

function context(cwd, sessionDir = cwd) {
  return {
    cwd,
    mode: "json",
    hasUI: false,
    ui: {},
    sessionManager: { getSessionDir: () => sessionDir, getSessionId: () => "isolated-session", getSessionFile: () => undefined },
  };
}

async function project(pi, messages, ctx) {
  let result = structuredClone(messages);
  for (const handler of pi.handlers.get("context") ?? []) {
    result = (await handler({ type: "context", messages: result }, ctx)).messages;
  }
  return result;
}

function resultText(result) {
  return result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

test("entry registers only OP/OCC tools without overriding native mutations", () => {
  const pi = fakePi();
  entry(pi);
  assert.deepEqual([...pi.tools.keys()], ["obs_recall", "update_plan"]);
  assert.equal(pi.handlers.get("turn_end").length, 1);
  assert.equal(pi.handlers.get("context").length, 1);
});

test("mixed tool results use their own full-send counts after resuming", async t => {
  const cwd = await sandbox(t);
  const pi = fakePi();
  entry(pi);
  const ctx = context(cwd);
  const text = "x".repeat(THRESHOLD_BYTES + 1);
  const messages = ["bash", "codemode", "read", "worker", "custom"].map(toolName => ({
    role: "toolResult", toolCallId: toolName, toolName, isError: false, content: [{ type: "text", text }],
  }));
  // A fresh extension infers one previous send from the following assistant message.
  const history = [...messages, { role: "assistant", content: [] }];
  const second = await project(pi, history, ctx);
  const third = await project(pi, [...history, { role: "assistant", content: [] }], ctx);
  for (const [i, message] of messages.entries()) {
    if (message.toolName === "bash" || message.toolName === "codemode") {
      assert.match(resultText(second[i]), /full for first 1 provider request;/);
      assert.equal(resultText(third[i]), resultText(second[i]));
    } else {
      assert.equal(resultText(second[i]), text);
      assert.match(resultText(third[i]), /full for first 2 provider requests;/);
    }
  }
});

test("large bash text is sent once, then referenced; recall reconstructs the original bytes", async t => {
  const cwd = await sandbox(t);
  const pi = fakePi();
  entry(pi);
  const original = `head ☾\n${"middle observation\n".repeat(1100)}tail\n`;
  const message = { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: original }], isError: false, timestamp: 1 };
  const ctx = context(cwd);
  ctx.sessionManager.getBranch = () => [{ type: "message", message }];
  const first = await project(pi, [message], ctx);
  const second = await project(pi, [message], ctx);
  const third = await project(pi, [message], ctx);
  assert.equal(resultText(first[0]), original);
  assert.notEqual(resultText(second[0]), original);
  assert.equal(resultText(third[0]), resultText(second[0]));
  assert.equal(resultText((await project(pi, [message], ctx))[0]), resultText(third[0]));
  assert.equal(resultText(message), original, "stored history stays unmodified");
  const id = resultText(third[0]).match(/id: (obs_[a-f0-9]{24})/)?.[1];
  assert.ok(id);
  assert.equal(await readFile(join(cwd, "sol-pi", "isolated-session", "observation-pack", "objects", `${id}.txt`), "utf8"), original);
  assert.match(await readFile(join(cwd, "sol-pi", "isolated-session", "observation-pack", "ledger.jsonl"), "utf8"), /"event":"placeholder"/);
  let offset = 0;
  let recalled = "";
  for (;;) {
    const response = await pi.tools.get("obs_recall").execute("recall", { id, offset }, undefined, undefined, ctx);
    const text = resultText(response);
    recalled += text.slice(text.indexOf("\n", text.indexOf("\n") + 1) + 1);
    offset = response.details.nextOffset;
    if (response.details.eof) break;
  }
  assert.equal(recalled, original);
});

test("error, short, mixed results stay unmodified even after three projections", async t => {
  const cwd = await sandbox(t);
  const pi = fakePi();
  entry(pi);
  const large = "x".repeat(THRESHOLD_BYTES + 1);
  const base = { role: "toolResult", toolCallId: "call-1", toolName: "bash", isError: false, timestamp: 1 };
  for (const message of [
    { ...base, toolCallId: "err", isError: true, content: [{ type: "text", text: large }] },
    { ...base, toolCallId: "boundary", content: [{ type: "text", text: "x".repeat(THRESHOLD_BYTES) }] },
    { ...base, toolCallId: "mixed", content: [{ type: "text", text: large }, { type: "image", mimeType: "image/png", data: "AA==" }] },
  ]) {
    for (let i = 0; i < 3; i++) assert.deepEqual((await project(pi, [message], context(cwd)))[0], message);
  }
});

test("real Pi resource loader discovers the single directory entry without a provider", async t => {
  const cwd = await sandbox(t);
  const agentDir = join(cwd, "agent");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await symlink(extensionDir, join(agentDir, "extensions", "sol-pi"), "dir");
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  assert.deepEqual([...extensions[0].tools.keys()], ["obs_recall", "update_plan"]);
  assert.equal(extensions[0].handlers.get("context").length, 1);
  assert.equal(extensions[0].handlers.get("turn_end").length, 1);
});
