import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import autoname from "./index.ts";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { sessionActivities } from "./capabilities.ts";

const useConfigDir = async (t: test.TestContext, prefix: string): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    t.after(async () => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        await rm(dir, { recursive: true, force: true });
    });
    await writeFile(join(dir, "autoname.json"), JSON.stringify({ notify: false }));
};

const renameResponse = (name: string) => ({
    content: [{ type: "text", text: JSON.stringify({ action: "rename", name }) }],
    usage: { input: 1, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
});

const waitForIdle = async (pi: any): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (sessionActivities(pi)[0].reason !== undefined) {
        assert.ok(Date.now() < deadline, "autoname did not become idle");
        await new Promise((resolve) => setImmediate(resolve));
    }
};

/** Fake session whose leaf advances on every append, like Pi's SessionManager. */
const createHarness = (complete: (request: any, options: any) => Promise<any>) => {
    const handlers = new Map<string, (...args: any[]) => void>();
    const branch: any[] = [];
    let nextId = 0;
    const append = (entry: any) => {
        branch.push({ id: `e${++nextId}`, parentId: branch.at(-1)?.id ?? null, ...entry });
    };
    const calls = { getBranch: 0, getEntry: 0, complete: 0 };
    const state = { name: undefined as string | undefined, kinds: [] as string[] };
    const pi = {
        events: createEventBus(),
        on: (name: string, handler: (...args: any[]) => void) => handlers.set(name, handler),
        getSessionName: () => state.name,
        setSessionName: (name: string) => { state.name = name; },
        appendEntry: (customType: string, data: any) => {
            append({ type: "custom", customType, data });
            state.kinds.push(data.kind);
        },
    } as any;
    autoname(pi);
    const ctx = {
        model: { provider: "fixture", id: "local" },
        sessionManager: {
            getSessionId: () => "current",
            getLeafId: () => branch.at(-1)?.id ?? null,
            getEntry: (id: string) => {
                calls.getEntry++;
                return branch.find(entry => entry.id === id);
            },
            getBranch: (fromId?: string) => {
                calls.getBranch++;
                return fromId ? branch.slice(0, branch.findIndex(entry => entry.id === fromId) + 1) : branch.slice();
            },
        },
        modelRegistry: {
            hasConfiguredAuth: () => true,
            complete: async (_model: any, request: any, options: any) => {
                calls.complete++;
                return complete(request, options);
            },
        },
    };
    const sendUser = (content: string) => {
        const message = { role: "user", content, timestamp: 1 };
        handlers.get("message_end")!({ type: "message_end", message }, ctx);
        append({ type: "message", message }); // Pi persists after extension handlers return.
        return waitForIdle(pi);
    };
    handlers.get("session_start")!({}, ctx);
    return { handlers, pi, ctx, branch, append, calls, state, sendUser };
};

test("autoname names on the first user message without waiting for the assistant", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-first-");
    let request: any;
    const h = createHarness(async (req, options) => {
        assert.ok(options.signal instanceof AbortSignal);
        request = req;
        return renameResponse("自动命名测试");
    });
    assert.deepEqual([...h.handlers.keys()], ["session_start", "message_end", "session_shutdown"]);
    await h.sendUser("实现自动命名");
    assert.match(request.systemPrompt, /^[\x20-\x7e\n]+$/);
    assert.match(request.systemPrompt, /Current session name: null \(unnamed\)/);
    assert.match(request.systemPrompt, /keep the name unchanged/);
    assert.match(request.systemPrompt, /short Chinese title\. Aim for at most 10 Chinese characters/);
    assert.deepEqual(request.messages.map((m: any) => [m.role, m.content[0].text]), [["user", "实现自动命名"]]);
    assert.equal(h.state.name, "自动命名测试");
    assert.deepEqual(h.state.kinds, ["attempt", "set-name"]);
    h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("autoname does not duplicate a user message already on the branch", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-dup-");
    let request: any;
    const h = createHarness(async (req) => { request = req; return renameResponse("去重"); });
    const message = { role: "user", content: "已持久化", timestamp: 1 };
    h.append({ type: "message", message });
    h.handlers.get("message_end")!({ type: "message_end", message }, h.ctx);
    await waitForIdle(h.pi);
    assert.equal(request.messages.length, 1);
    assert.equal(h.state.name, "去重");
    h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("cooldown stops at the latest attempt without reading history or delaying a new branch", async (t) => {
    await useConfigDir(t, "autoname-cooldown-");
    const h = createHarness(async () => ({ stopReason: "error" }));
    let reads = 0;
    h.append({ type: "message", message: { role: "user", get content() { reads++; return "old"; } } });
    await h.sendUser("first");
    assert.deepEqual(h.calls, { getEntry: 1, getBranch: 0, complete: 1 });
    assert.equal(reads, 1);
    const attempt = h.branch.at(-1);
    h.append({ type: "message", message: { role: "assistant", content: "answer" } });
    const before = { ...h.calls };
    await h.sendUser("cooling");
    assert.equal(reads, 1);
    assert.deepEqual(h.calls, { ...before, getEntry: before.getEntry + 2 });
    assert.deepEqual(h.state.kinds, ["attempt"]);

    attempt.data.startedAt -= 600_000;
    await h.sendUser("retry");
    assert.equal(h.calls.complete, 2);

    h.branch.length = 0;
    await h.sendUser("other branch");
    assert.equal(h.calls.complete, 3);
    assert.deepEqual(h.state.kinds, ["attempt", "attempt", "attempt"]);
});

test("only the newest valid attempt controls cooldown, regardless of timestamp order", async (t) => {
    await useConfigDir(t, "autoname-attempt-");
    const h = createHarness(async () => renameResponse("新标题"));
    h.pi.appendEntry("autoname", { version: 1, kind: "attempt", startedAt: Date.now() + 600_000 });
    h.pi.appendEntry("autoname", { version: 1, kind: "attempt", startedAt: 0 });
    await h.sendUser("retry");
    assert.equal(h.state.name, "新标题");

    // Neither the set-name entry nor a malformed attempt hides the fresh attempt.
    h.pi.appendEntry("autoname", { version: 1, kind: "attempt", startedAt: "invalid" });
    const before = { ...h.calls };
    await h.sendUser("cooling");
    assert.deepEqual(h.calls, { ...before, getEntry: before.getEntry + 3 });
});

test("autoname ignores user messages in Worker sessions", async (t) => {
    await useConfigDir(t, "autoname-worker-");
    const previous = process.env.PI_WORKER_MODE;
    process.env.PI_WORKER_MODE = "executor";
    t.after(() => {
        if (previous === undefined) delete process.env.PI_WORKER_MODE;
        else process.env.PI_WORKER_MODE = previous;
    });
    const h = createHarness(async () => assert.fail("Workers must not trigger naming"));
    await h.sendUser("Worker task");
    assert.deepEqual(h.state.kinds, []);
});

test("autoname ignores non-user messages", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-role-");
    const h = createHarness(async () => assert.fail("assistant messages must not trigger naming"));
    h.handlers.get("message_end")!({ type: "message_end", message: { role: "assistant", content: "hi" } }, h.ctx);
    assert.deepEqual(h.state.kinds, []);
    assert.deepEqual(sessionActivities(h.pi), [{ name: "Autoname" }]);
});

test("autoname writes the name even if assistant output advances the leaf", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-leaf-");
    const h = createHarness(async () => {
        h.append({ type: "message", message: { role: "assistant", content: "streamed answer" } });
        return renameResponse("推进叶子");
    });
    await h.sendUser("请求");
    assert.equal(h.state.name, "推进叶子");
    h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("autoname does not overwrite after a branch switch or a manual rename", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-guard-");
    const switched = createHarness(async () => {
        switched.branch.length = 0; // /tree moved to a branch without the attempt anchor.
        switched.append({ type: "message", message: { role: "user", content: "other" } });
        return renameResponse("旧分支");
    });
    await switched.sendUser("请求");
    assert.equal(switched.state.name, undefined);

    const renamed = createHarness(async () => {
        renamed.state.name = "手动名称";
        return renameResponse("覆盖");
    });
    await renamed.sendUser("请求");
    assert.equal(renamed.state.name, "手动名称");
    assert.deepEqual(renamed.state.kinds, ["attempt"]);
});

test("autoname remains active through aborted request cleanup after a newer user message", { timeout: 5_000 }, async (t) => {
    await useConfigDir(t, "autoname-activity-");
    let started!: () => void, finish!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    t.after(finish);
    let signal: AbortSignal | undefined;
    const h = createHarness(async (_req, options) => {
        signal = options.signal;
        started(); await gate;
        return { content: [], usage: { input: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "aborted" };
    });
    h.pi.setSessionName = () => assert.fail("cancelled naming must not persist");
    void h.sendUser("request");
    assert.match(sessionActivities(h.pi)[0].reason!, /still running/, "configuration loading is also active");
    await ready;
    // A newer user message supersedes the in-flight request; cooldown then skips the new one.
    h.handlers.get("message_end")!({ type: "message_end", message: { role: "user", content: "next" } }, h.ctx);
    assert.equal(signal?.aborted, true);
    assert.match(sessionActivities(h.pi)[0].reason!, /still running/);
    finish();
    await waitForIdle(h.pi);
    assert.deepEqual(sessionActivities(h.pi), [{ name: "Autoname" }]);
    h.handlers.get("session_shutdown")!({}, h.ctx);
});
