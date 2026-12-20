import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DEFAULT_OPTIONS, supportedThinking } from "../../worker/config.ts";
import { configureWorkerSettings as configureSettings } from "./settings.ts";
import { saveWorkerSettings } from "../../worker/settings.ts";
import { parseSettings, SettingsError } from "../../worker/api.ts";

const configureWorkerSettings = (ctx: any, current: any, path: string) => configureSettings(ctx, {
	getSettings: () => current,
	getModels: () => ctx.modelRegistry.getAvailable().map((model: any) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })),
	saveSettings: (_ctx, value) => saveWorkerSettings(ctx, value, path),
});

const settings = () => ({ ...DEFAULT_OPTIONS, normal: { model: "test/model", thinking: "off" as const }, deep: { model: "test/model", thinking: "off" as const } });
const registry = { getAvailable: () => [{ provider: "test", id: "model", reasoning: false }] };
const setup = (t: any) => {
	const dir = mkdtempSync(join(tmpdir(), "worker-settings-ui-"));
	const previous = { PI_UI_PROTOCOL: process.env.PI_UI_PROTOCOL, PI_GOUI_PROTOCOL: process.env.PI_GOUI_PROTOCOL };
	for (const name of Object.keys(previous)) delete process.env[name];
	t.after(() => { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } rmSync(dir, { recursive: true, force: true }); });
	return { dir, path: join(dir, "settings.json") };
};

/** On disk: no version, nested preset, routes as alias refs or provider/model:thinking strings. */
const assertDisk = (file: string, expected: unknown) => {
	const disk = JSON.parse(readFileSync(file, "utf8"));
	assert.equal("version" in disk, false);
	assert.ok(disk.preset);
	assert.deepEqual(parseSettings(disk), expected);
};

test("RPC settings sends data without protocol flags; cancellation never writes", async (t) => {
	const fixture = setup(t);
	const current = settings();
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (title: string, payload: string) => {
			requests++;
			assert.equal(title, "pi-goui:worker-settings:v1");
			assert.deepEqual(JSON.parse(payload), { config: current, original: current, models: [{ id: "test/model", thinking: ["off"] }] });
			return undefined;
		}, select: () => assert.fail("Go must own menus"), notify: () => assert.fail("cancel must not notify"),
	} };
	assert.equal(await configureWorkerSettings(ctx as any, current, fixture.path), undefined);
	assert.equal(requests, 1);
	assert.equal(existsSync(fixture.path), false);
});

test("RPC upgrades legacy responses and saves only current mode fields", async (t) => {
	const fixture = setup(t);
	const current = settings();
	const legacy = { ...current, maxDepth: 3, overrides: { advisor: { enabled: false }, review: { deep: current.deep } } };
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: { input: async () => JSON.stringify(legacy) } };
	const expected = { ...current, overrides: { planner: { enabled: false }, reviewer: { deep: current.deep } } };
	assert.deepEqual(await configureWorkerSettings(ctx as any, current, fixture.path), expected);
	const disk = JSON.parse(readFileSync(fixture.path, "utf8"));
	assert.equal("maxDepth" in disk, false);
	assert.deepEqual(disk.overrides, { planner: { enabled: false }, reviewer: { deep: "test/model:off" } });
});

test("Go submits explicit responses without duplicating capability completion notices", async (t) => {
	const fixture = setup(t);
	const current = settings();
	const draft = { ...current, maxConcurrentWorkers: 4 };
	const events: string[] = [];
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async () => { assert.equal(existsSync(fixture.path), false); return JSON.stringify(draft); },
		notify: (value: string) => events.push(value),
	} };
	assert.deepEqual(await configureWorkerSettings(ctx as any, current, fixture.path), draft);
	assertDisk(fixture.path, draft);
	assert.deepEqual(events, []);
	assert.equal(current.maxConcurrentWorkers, DEFAULT_OPTIONS.maxConcurrentWorkers);
});

test("mode overrides survive a frontend that returns only the flat fields and are validated on save", async (t) => {
	const fixture = setup(t);
	const overrides = { executor: { allowBackground: true }, reviewer: { allowBackground: false, deep: { model: "test/model", thinking: "off" as const } }, planner: { enabled: false } };
	const current = { ...settings(), overrides };
	const ctx = (response: object) => ({ mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => { assert.deepEqual(JSON.parse(payload).config.overrides, overrides); return JSON.stringify(response); },
	} });
	// A fixed-struct frontend omits overrides, so its response has no overrides key.
	const flat = { ...settings(), maxConcurrentWorkers: 4 };
	assert.deepEqual(await configureWorkerSettings(ctx(flat) as any, current, fixture.path), { ...flat, overrides });
	assertDisk(fixture.path, { ...flat, overrides });
	// A frontend that understands overrides stays authoritative, including removal.
	assert.deepEqual(await configureWorkerSettings(ctx({ ...flat, overrides: {} }) as any, current, fixture.path), { ...flat, overrides: {} });
	const save = (value: unknown) => saveWorkerSettings({ modelRegistry: registry } as any, value, fixture.path);
	const disabled = { ...flat, overrides: { reviewer: { enabled: false, deep: { model: "missing/model", thinking: "off" } } } };
	assert.deepEqual(save(disabled), disabled);
	disabled.overrides.reviewer.enabled = true;
	assert.throws(() => save(disabled), (error: any) => error.data.code === "model-unavailable" && error.data.field === "overrides.reviewer.deep");
	assert.throws(() => save({ ...flat, overrides: { reviewer: { deep: { model: "missing/model", thinking: "off" } } } }), (error: any) => error.data.code === "model-unavailable" && error.data.field === "overrides.reviewer.deep");
	assert.throws(() => save({ ...flat, overrides: { planner: { normal: { model: "test/model", thinking: "high" } } } }), (error: any) => error.data.code === "thinking-unsupported" && error.data.field === "overrides.planner.normal");
});

test("RPC retains invalid numbers and other edits across retries until cancellation", async (t) => {
	const fixture = setup(t);
	const current = settings();
	const draft = { ...current, maxConcurrentWorkers: 17, maxOutputBytes: 131072 };
	const malformed = ["{broken", "[]", "null", "42", '"text"', "false"];
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => {
			if (++requests === 1) return JSON.stringify(draft);
			const request = JSON.parse(payload);
			assert.deepEqual(request.config, draft);
			assert.deepEqual(request.original, settings());
			assert.deepEqual(request.error, requests === 2
				? { code: "invalid-number", field: "maxConcurrentWorkers" }
				: { code: "invalid-config" });
			return malformed.shift();
		},
	} };
	assert.equal(await configureWorkerSettings(ctx as any, current, fixture.path), undefined);
	assert.equal(requests, 8);
	assert.deepEqual(current, settings());
	assert.equal(existsSync(fixture.path), false);
});

test("RPC reopens compact legacy settings expanded after model validation fails", async (t) => {
	const fixture = setup(t);
	const draft = { ...DEFAULT_OPTIONS, preset: { normal: "missing/model:off", deep: "test/model:off" }, overrides: { review: { enabled: false } } };
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => {
			if (++requests === 1) return JSON.stringify(draft);
			const request = JSON.parse(payload);
			assert.deepEqual(request.config, parseSettings(draft));
			assert.equal(request.error.code, "model-unavailable");
			return undefined;
		},
	} };
	assert.equal(await configureWorkerSettings(ctx as any, settings(), fixture.path), undefined);
	assert.equal(requests, 2);
	assert.equal(existsSync(fixture.path), false);
});

test("Go retries unsupported model/thinking with draft and original intact", async (t) => {
	const fixture = setup(t);
	const current = settings();
	const draft = { ...current, normal: { model: "test/model", thinking: "high" } };
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => {
			if (++requests === 1) return JSON.stringify(draft);
			const request = JSON.parse(payload);
			assert.deepEqual(request.config, draft);
			assert.deepEqual(request.original, current);
			assert.deepEqual(request.error, { code: "thinking-unsupported", field: "normal", model: "test/model", thinking: "high" });
			return undefined;
		}, notify: () => assert.fail("invalid settings must not emit saved"),
	} };
	assert.equal(await configureWorkerSettings(ctx as any, current, fixture.path), undefined);
	assert.equal(existsSync(fixture.path), false);
});

test("structured save errors survive separate extension module identities", async (t) => {
	setup(t);
	let calls = 0;
	const error = { code: "thinking-unsupported", field: "normal", model: "test/model", thinking: "high" };
	const ctx: any = { mode: "rpc", hasUI: true, ui: { input: async (_title: string, payload: string) => {
		if (++calls === 1) return JSON.stringify(settings());
		assert.deepEqual(JSON.parse(payload).error, error);
		return undefined;
	} } };
	assert.equal(await configureSettings(ctx, { getSettings: settings, getModels: () => [], saveSettings: () => { throw Object.assign(new Error("foreign module"), { data: error }); } }), undefined);
	assert.equal(calls, 2);
});

test("strict saves reject malformed shape, coercions, ranges and unavailable models without changing file", (t) => {
	const fixture = setup(t);
	writeFileSync(fixture.path, "original");
	const current = settings();
	for (const raw of [null, [], {}, { ...current, extra: true }, { ...current, version: 1 }, { ...current, maxConcurrentWorkers: "3" }, { ...current, maxConcurrentWorkers: 1.5 }, { ...current, defaultTimeoutMs: 0 }, { ...current, maxOutputBytes: 1048577 }, { ...current, normal: { model: "test/model", thinking: "off", extra: true } }, { ...current, normal: { model: "test/model", thinking: "unknown" } }]) {
		assert.throws(() => parseSettings(raw));
		assert.throws(() => saveWorkerSettings({ modelRegistry: registry } as any, raw, fixture.path));
	}
	assert.throws(() => saveWorkerSettings({ modelRegistry: registry } as any, { ...current, normal: { model: "missing/model", thinking: "off" } }, fixture.path), /model-unavailable/);
	assert.equal(readFileSync(fixture.path, "utf8"), "original");
});

test("save errors return structured error and keep draft available until cancellation", async (t) => {
	const fixture = setup(t);
	const current = settings();
	const draft = { ...current, maxConcurrentWorkers: 5 };
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => {
			if (++requests === 1) return JSON.stringify(draft);
			const next = JSON.parse(payload);
			assert.equal(next.error.code, "save-failed");
			assert.deepEqual(next.config, draft);
			return undefined;
		}, notify: () => assert.fail("failed save must not emit saved"),
	} };
	await configureWorkerSettings(ctx as any, current, fixture.dir);
});

test("native mode retains native menu without protocol flags", async (t) => {
	const fixture = setup(t);
	let menus = 0;
	const ctx = { mode: "tui", hasUI: true, modelRegistry: registry, ui: {
		select: async (title: string) => { assert.match(title, /Worker 设置/); menus++; return undefined; },
		input: () => assert.fail("native settings must not use Go request"),
	} };
	assert.equal(await configureWorkerSettings(ctx as any, settings(), fixture.path), undefined);
	assert.equal(menus, 1);
});

test("native menus consume only capability model choices and defer saving validation", async () => {
	const current = { ...settings(), normal: { model: "fixture/model", thinking: "high" as const } };
	const choose = (prefix: string) => (options: string[]) => options.find(value => value.startsWith(prefix));
	const steps = [choose("Normal ·"), choose("模型 ·"),
		(options: string[]) => { assert.ok(options.includes("○ service/only")); return "○ service/only"; },
		choose("Thinking ·"), (options: string[]) => { assert.deepEqual(options, ["○ low"]); return options[0]; },
		choose("返回"), choose("保存并退出")];
	let lookups = 0, saves = 0;
	const notices: string[] = [];
	const ctx = { hasUI: true, mode: "tui", get modelRegistry(): never { throw new Error("UI must not inspect modelRegistry"); }, ui: {
		select: async (_title: string, options: string[]) => { assert.ok(steps.length); return steps.shift()!(options); },
		notify: (message: string) => notices.push(message),
	} };
	const saved = await configureSettings(ctx as any, {
		getSettings: () => current,
		getModels: () => { lookups++; return [{ id: "service/only", thinking: ["low"] }]; },
		saveSettings: (_ctx, value) => { saves++; return structuredClone(value) as any; },
	});
	assert.equal(lookups, 2);
	assert.equal(saves, 1);
	assert.deepEqual(saved?.normal, { model: "service/only", thinking: "low" });
	assert.equal(current.normal.model, "fixture/model");
	assert.equal(steps.length, 0);
	assert.match(notices[0], /保留原值/);
});

test("native save errors keep the draft open and render capability error data", async () => {
	let saves = 0, selects = 0;
	const notices: string[] = [];
	const ctx = { mode: "tui", hasUI: true, get modelRegistry(): never { throw new Error("UI must not inspect modelRegistry"); }, ui: {
		select: async (_title: string, options: string[]) => { const label = ++selects === 1 ? "保存并退出" : "取消"; return options.find(value => value === label); },
		notify: (message: string) => notices.push(message),
	} };
	const result = await configureSettings(ctx as any, {
		getSettings: settings, getModels: () => [],
		saveSettings: () => { saves++; throw new SettingsError({ code: "thinking-unsupported", field: "normal", thinking: "high" }); },
	});
	assert.equal(result, undefined);
	assert.equal(saves, 1);
	assert.deepEqual(notices, ["Normal 模型不支持 high"]);
});

test("malformed JSON response is retried without overwriting configuration", async (t) => {
	const fixture = setup(t);
	let requests = 0;
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		input: async (_: string, payload: string) => {
			if (++requests === 1) return "{broken";
			assert.equal(JSON.parse(payload).error.code, "invalid-config");
			return undefined;
		},
	} };
	await configureWorkerSettings(ctx as any, settings(), fixture.path);
	assert.equal(existsSync(fixture.path), false);
});

test("RPC frontends that omit aliases and refs keep unchanged alias routes", async (t) => {
	const fixture = setup(t);
	const { version: _version, ...options } = DEFAULT_OPTIONS;
	const current = parseSettings({ ...options, aliases: { m: "test/model:off" }, preset: { normal: "m", deep: "test/model:off" }, overrides: { reviewer: { allowBackground: false, deep: "m" } } });
	const strip = (value: any) => JSON.parse(JSON.stringify(value, (key, item) => key === "ref" || key === "aliases" ? undefined : item));
	const run = (response: object) => configureWorkerSettings({ mode: "rpc", hasUI: true, modelRegistry: registry, ui: { input: async () => JSON.stringify(response) } } as any, current, fixture.path);
	const saved = await run({ ...strip(current), maxConcurrentWorkers: 4 });
	assert.deepEqual(saved, { ...current, maxConcurrentWorkers: 4 });
	assertDisk(fixture.path, saved);
	const disk = JSON.parse(readFileSync(fixture.path, "utf8"));
	assert.deepEqual(disk.aliases, { m: "test/model:off" });
	assert.deepEqual(disk.preset, { normal: "m", deep: "test/model:off" });
	assert.deepEqual(disk.overrides, { reviewer: { allowBackground: false, deep: "m" } });
	const legacy = strip(current);
	assert.deepEqual(await run({ ...legacy, overrides: { review: legacy.overrides.reviewer } }), current);
	// No alias matches the new Thinking level: save a complete route instead.
	const edited = { ...strip(current), normal: { model: "test/model", thinking: "low" } };
	const reasoning = { getAvailable: () => [{ provider: "test", id: "model", reasoning: true }] };
	const updated = await configureWorkerSettings({ mode: "rpc", hasUI: true, modelRegistry: reasoning, ui: { input: async () => JSON.stringify(edited) } }, current, fixture.path);
	assert.equal(updated?.normal.ref, undefined);
	assert.equal(JSON.parse(readFileSync(fixture.path, "utf8")).preset.normal, "test/model:low");
	// A frontend that edits aliases owns its routes: no stale refs are restored.
	const owned = await run({ ...strip(current), aliases: {} });
	assert.equal(owned?.normal.ref, undefined);
	assert.equal(JSON.parse(readFileSync(fixture.path, "utf8")).preset.normal, "test/model:off");
});
