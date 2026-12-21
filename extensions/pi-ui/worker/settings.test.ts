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
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, path: join(dir, "settings.json") };
};

/** On disk: no version, nested preset, routes as alias refs or provider/model:thinking strings. */
const assertDisk = (file: string, expected: unknown) => {
	const disk = JSON.parse(readFileSync(file, "utf8"));
	assert.equal("version" in disk, false);
	assert.ok(disk.preset);
	assert.deepEqual(parseSettings(disk), expected);
};

for (const mode of ["tui", "rpc"]) {
	test(`${mode} settings cancellation does not write`, async (t) => {
		const fixture = setup(t);
		let menus = 0;
		const ctx = { mode, hasUI: true, modelRegistry: registry, ui: {
			select: async (title: string) => { assert.match(title, /Worker 设置/); menus++; return undefined; },
		} };
		assert.equal(await configureWorkerSettings(ctx, settings(), fixture.path), undefined);
		assert.equal(menus, 1);
		assert.equal(existsSync(fixture.path), false);
	});
}

test("RPC uses standard Pi dialogs and preserves aliases and overrides when saving", async (t) => {
	const fixture = setup(t);
	const current = {
		...settings(),
		normal: { ...settings().normal, ref: "base" },
		aliases: { base: "test/model:off" },
		overrides: { executor: { enabled: false } },
	};
	const choices = ["并发上限", "保存并退出"];
	const ctx = { mode: "rpc", hasUI: true, modelRegistry: registry, ui: {
		select: async (title: string, items: string[]) => {
			assert.match(title, /Worker 设置/);
			assert.ok(choices.length);
			const prefix = choices.shift()!;
			const item = items.find(label => label.startsWith(prefix));
			assert.ok(item);
			return item;
		},
		input: async (title: string) => { assert.equal(title, "并发上限"); return "5"; },
		notify: () => assert.fail("the capability owns save notifications"),
	} };
	const saved = await configureWorkerSettings(ctx, current, fixture.path);
	assert.deepEqual(saved, { ...current, maxConcurrentWorkers: 5 });
	assert.equal(choices.length, 0);
	assertDisk(fixture.path, saved);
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
