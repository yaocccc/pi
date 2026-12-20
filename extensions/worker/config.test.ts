import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_OPTIONS, loadRoutingConfig, normalizeConfig, resolveRoute, serializeSettings, validateTask } from "./config.ts";
import { PRESETS, THINKING_LEVELS, backgroundAllowed, parseSettings } from "./api.ts";
import type { RoutingConfig, WorkerTask } from "./types.ts";
import { context, settings, settingsFile } from "./test-helpers.ts";

const { version: _version, ...OPTIONS } = DEFAULT_OPTIONS;

test("two-tier config requires no max preset and drops legacy max without mutating input", () => {
	assert.deepEqual(PRESETS, ["normal", "deep"]);
	const original = { ...settings(), max: { model: "fixture/old", thinking: "max" } };
	assert.deepEqual(normalizeConfig(original), { config: settings(), migrate: true });
	assert.equal("max" in original, true);
	assert.deepEqual(normalizeConfig(settings()), { config: settings(), migrate: false });
});

test("loadRoutingConfig persists removal of only the legacy top-level max preset", (t) => {
	const file = settingsFile(t);
	fs.writeFileSync(file, JSON.stringify({ ...settings(), max: { model: "fixture/old", thinking: "high" } }));
	const first = loadRoutingConfig();
	assert.equal("max" in first.config, false);
	const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal("max" in onDisk, false);
	assert.deepEqual(onDisk, serializeSettings(settings()));
	assert.deepEqual(loadRoutingConfig().config, first.config);
});

test("thinking is preserved exactly during validation, loading, migration and routing", (t) => {
	const file = settingsFile(t);
	for (const thinking of THINKING_LEVELS) {
		const raw = settings();
		for (const preset of PRESETS) raw[preset].thinking = thinking;
		const original = structuredClone(raw);
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		const loaded = loadRoutingConfig();
		assert.deepEqual(loaded.config, original);
		assert.deepEqual(loaded.warnings, []);
		assert.deepEqual(normalizeConfig(raw), { config: original, migrate: false });
		assert.deepEqual(raw, original);
		assert.equal(fs.readFileSync(file, "utf8"), text, "valid settings must not be rewritten");
		for (const preset of PRESETS) {
			const task: WorkerTask = { mode: "planner", objective: "fixture", preset, sessionMode: "new" };
			assert.equal(resolveRoute(task, loaded.config, context()).thinking, thinking);
		}
		const { maxOutputBytes: _missingDefault, ...legacy } = raw;
		fs.writeFileSync(file, JSON.stringify(legacy));
		assert.deepEqual(loadRoutingConfig().config, original);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(original));
	}
});

test("missing, malformed and unsupported thinking is rejected without conversion", (t) => {
	const file = settingsFile(t);
	for (const preset of PRESETS) {
		for (const thinking of [undefined, null, "", "automatic", "HIGH", false, 0, {}]) {
			const raw = settings();
			(raw[preset] as any).thinking = thinking;
			const text = JSON.stringify(raw);
			fs.writeFileSync(file, text);
			assert.throws(() => loadRoutingConfig(), new RegExp(preset + "\\.thinking"));
			assert.equal(fs.readFileSync(file, "utf8"), text);
		}
	}
	const task: WorkerTask = { mode: "planner", objective: "fixture", preset: "deep", sessionMode: "new" };
	const ctx = { modelRegistry: { getAvailable: () => [{ provider: "fixture", id: "deep", reasoning: false }] } } as any;
	assert.equal(resolveRoute(task, settings("off"), ctx).thinking, "off");
	for (const thinking of THINKING_LEVELS.filter((level) => level !== "off")) {
		const config = settings(thinking);
		assert.throws(() => resolveRoute(task, config, ctx), /不支持 thinking/);
		assert.equal(config.deep.thinking, thinking);
	}
});

test("flat defaults fill only missing options and preserve custom fields", (t) => {
	const file = settingsFile(t);
	const expected = { ...settings(), custom: { enabled: true } };
	for (const key of Object.keys(OPTIONS)) {
		const raw: Record<string, unknown> = { ...expected };
		delete raw[key];
		fs.writeFileSync(file, JSON.stringify(raw));
		assert.deepEqual(normalizeConfig(raw), { config: expected, migrate: true }, key);
		assert.deepEqual(loadRoutingConfig().config, expected, key);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(expected), key);
	}
});

test("only legacy file options coerce, clamp or fall back", () => {
	for (const [field, value, expected] of [
		["maxConcurrentWorkers", "2.5", 2.5],
		["defaultTimeoutMs", Infinity, 3_600_000],
		["maxOutputBytes", -Infinity, 8_192],
		["maxOutputBytes", NaN, DEFAULT_OPTIONS.maxOutputBytes],
	] as const) {
		const raw = { ...settings(), [field]: value };
		assert.equal(normalizeConfig(raw).config[field], expected);
		assert.throws(() => parseSettings(raw), { data: { code: "invalid-number", field } });
	}
});

test("complete options are normalized without rewriting explicit falsy values", (t) => {
	const file = settingsFile(t);
	const raw = { ...settings(), version: 0, maxConcurrentWorkers: 0, defaultTimeoutMs: null, maxOutputBytes: "" };
	const text = JSON.stringify(raw);
	fs.writeFileSync(file, text);
	const { config } = loadRoutingConfig();
	assert.equal(config.version, 0);
	assert.equal(config.maxConcurrentWorkers, DEFAULT_OPTIONS.maxConcurrentWorkers);
	assert.equal(config.defaultTimeoutMs, DEFAULT_OPTIONS.defaultTimeoutMs);
	assert.equal(config.maxOutputBytes, DEFAULT_OPTIONS.maxOutputBytes);
	assert.equal(fs.readFileSync(file, "utf8"), text);
});

test("obsolete delegation switch is removed without changing other settings", (t) => {
	const file = settingsFile(t);
	for (const automaticDelegationEnabled of [true, false]) {
		const expected = { ...settings("minimal"), custom: { enabled: false } };
		const raw = { ...expected, automaticDelegationEnabled };
		const before = structuredClone(raw);
		assert.deepEqual(normalizeConfig(raw), { config: expected, migrate: true });
		assert.deepEqual(raw, before, "validation must not mutate input");
		fs.writeFileSync(file, JSON.stringify(raw));
		assert.deepEqual(loadRoutingConfig().config, expected);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(expected));
		const migrated = fs.readFileSync(file, "utf8");
		assert.deepEqual(loadRoutingConfig().config, expected);
		assert.equal(fs.readFileSync(file, "utf8"), migrated);
	}
});

test("legacy retry and per-preset output limits are removed and persisted", (t) => {
	const file = settingsFile(t);
	for (const raw of [
		{ ...settings(), maxAutomaticRetries: 2 },
		...PRESETS.map((preset) => ({ ...settings(), [preset]: { ...settings()[preset], maxOutputBytes: 100 } })),
	]) {
		fs.writeFileSync(file, JSON.stringify(raw));
		assert.deepEqual(loadRoutingConfig().config, settings());
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(settings()));
	}
});

test("legacy backend pi routes are normalized on load; external backends fail without rewriting", (t) => {
	const file = settingsFile(t);
	const route = { model: "fixture/fast", thinking: "low" } as const;
	const wanted = { ...settings(), overrides: { reviewer: { deep: route } } };
	fs.writeFileSync(file, JSON.stringify({ ...settings(), normal: { ...settings().normal, backend: "pi" }, overrides: { reviewer: { deep: { ...route, backend: "pi" } } } }));
	assert.deepEqual(loadRoutingConfig().config, wanted);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(wanted));
	for (const [raw, field] of [
		[{ ...settings(), deep: { model: "gpt-test", thinking: "low", backend: "codex" } }, "deep"],
		[{ ...settings(), overrides: { advisor: { normal: { model: "opus", thinking: "high", backend: "claude" } } } }, "overrides.advisor.normal"],
	] as const) {
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), new RegExp(`${field.replaceAll(".", "\\.")}\\.backend.*only supports pi`));
		assert.equal(fs.readFileSync(file, "utf8"), text);
	}
	assert.throws(() => parseSettings({ ...settings(), normal: { ...settings().normal, backend: "pi" } }), (error: any) => error.data.field === "normal");
});

test("a legacy fast preset and its overrides are dropped on load; saves reject them", (t) => {
	const file = settingsFile(t);
	const fast = { model: "fixture/fast", thinking: "high" };
	const kept = { reviewer: { deep: { model: "fixture/fast", thinking: "low" } } } as const;
	for (const [overrides, expected] of [
		[undefined, undefined], [{ scout: { fast } }, undefined],
		[{ scout: { fast }, review: { fast, ...kept.reviewer } }, kept],
	] as const) {
		const wanted = { ...settings(), ...(expected ? { overrides: expected } : {}) };
		fs.writeFileSync(file, JSON.stringify({ ...settings(), fast, ...(overrides ? { overrides } : {}) }));
		assert.deepEqual(loadRoutingConfig().config, wanted);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(wanted));
	}
	// A current file is not rewritten.
	const text = JSON.stringify({ ...settings(), overrides: kept });
	fs.writeFileSync(file, text);
	loadRoutingConfig();
	assert.equal(fs.readFileSync(file, "utf8"), text);
	assert.throws(() => parseSettings({ ...settings(), fast }), (error: any) => error.data.code === "invalid-config");
	assert.throws(() => parseSettings({ ...settings(), overrides: { planner: { fast } } }), (error: any) => error.data.field === "overrides.planner.fast");
	// fast under an unknown mode is not migrated away: the mode is rejected and the file kept.
	for (const legacy of [{}, { fast }]) {
		const invalid = JSON.stringify({ ...settings(), ...legacy, overrides: { fix: { fast } } });
		fs.writeFileSync(file, invalid);
		assert.throws(() => loadRoutingConfig(), /overrides\.fix/);
		assert.equal(fs.readFileSync(file, "utf8"), invalid);
	}
});

test("compact aliases, preset and suffix Thinking expand to runtime routes without rewriting", (t) => {
	const file = settingsFile(t);
	const aliases = { fast: "fixture/fast:low", deep: "fixture/deep:max", odd: { model: "fixture/normal:high", thinking: "medium" } };
	const raw = {
		aliases, preset: { normal: "fast", deep: "deep" }, ...OPTIONS,
		overrides: { reviewer: { deep: "fixture/normal:high" }, executor: { normal: "fixture/fast:free:low" }, planner: { enabled: false, normal: "odd" } },
	};
	const text = JSON.stringify(raw);
	fs.writeFileSync(file, text);
	const expected = {
		version: 2, aliases, ...OPTIONS,
		normal: { model: "fixture/fast", thinking: "low", ref: "fast" },
		deep: { model: "fixture/deep", thinking: "max", ref: "deep" },
		overrides: {
			reviewer: { deep: { model: "fixture/normal", thinking: "high" } },
			// Only a final known level is Thinking; earlier colons stay in the model ID.
			executor: { normal: { model: "fixture/fast:free", thinking: "low" } },
			// Object aliases keep an ID ending in a Thinking name intact.
			planner: { enabled: false, normal: { model: "fixture/normal:high", thinking: "medium", ref: "odd" } },
		},
	};
	assert.deepEqual(loadRoutingConfig().config, expected);
	assert.equal(fs.readFileSync(file, "utf8"), text, "a valid compact file must not be rewritten");
	assert.deepEqual(parseSettings(raw), expected);
	assert.deepEqual(parseSettings(expected), expected, "expanded RPC settings with refs round-trip");
	assert.deepEqual(parseSettings(serializeSettings(expected as RoutingConfig)), expected);
	const task = (mode: WorkerTask["mode"], preset: WorkerTask["preset"]): WorkerTask => ({ mode, objective: "work", preset, sessionMode: "new" });
	const config = loadRoutingConfig().config;
	assert.deepEqual([resolveRoute(task("reviewer", "normal"), config, context()).modelId, resolveRoute(task("reviewer", "normal"), config, context()).thinking], ["fixture/fast", "low"]);
	assert.equal(resolveRoute(task("executor", "deep"), config, context()).thinking, "max");
	assert.equal(resolveRoute(task("reviewer", "deep"), config, context()).modelId, "fixture/normal");
	assert.throws(() => resolveRoute(task("planner", "normal"), config, context()), /planner 已停用/);
});

test("top-level presets remain accepted beside compact strings; duplicate or unknown presets fail", (t) => {
	const file = settingsFile(t);
	const legacy = { ...OPTIONS, normal: "fixture/normal:high", deep: { model: "fixture/deep", thinking: "low" } };
	const text = JSON.stringify(legacy);
	fs.writeFileSync(file, text);
	const expected = { version: 2, ...OPTIONS, normal: { model: "fixture/normal", thinking: "high" }, deep: { model: "fixture/deep", thinking: "low" } };
	assert.deepEqual(loadRoutingConfig().config, expected);
	assert.equal(fs.readFileSync(file, "utf8"), text);
	assert.deepEqual(parseSettings(legacy), expected);
	for (const [raw, field] of [
		[{ ...OPTIONS, normal: "fixture/normal:high", preset: { normal: "fixture/fast:low", deep: "fixture/deep:low" } }, "preset.normal"],
		[{ ...OPTIONS, preset: { normal: "fixture/fast:low", deep: "fixture/deep:low", max: "fixture/deep:max" } }, "preset.max"],
		[{ ...OPTIONS, preset: "fixture/fast:low" }, "preset"],
	] as const) {
		const invalid = JSON.stringify(raw);
		fs.writeFileSync(file, invalid);
		assert.throws(() => loadRoutingConfig(), Error, field);
		assert.equal(fs.readFileSync(file, "utf8"), invalid, field);
		assert.throws(() => parseSettings(raw), (error: any) => error.data.field === field, field);
	}
});

test("bad alias references and missing Thinking are rejected without rewriting", (t) => {
	const file = settingsFile(t);
	const base = { ...OPTIONS, aliases: { fast: "fixture/fast:low", deep: "fixture/deep:high" } };
	for (const [extra, field] of [
		[{ preset: { normal: "missing", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "missing:high", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fast:high", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fast:low", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fast", deep: "deep" }, overrides: { planner: { enabled: false, normal: "deep:medium" } } }, "overrides.planner.normal"],
		[{ preset: { normal: "fast", deep: "deep" }, aliases: { ...base.aliases, unused: "fixture/other" } }, "aliases.unused"],
		[{ preset: { normal: "fast", deep: "deep" }, aliases: { ...base.aliases, unused: { model: "fixture/other" } } }, "aliases.unused"],
		[{ preset: { normal: { model: "fixture/fast", thinking: "high", ref: "fast:high" }, deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fast:HIGH", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fixture/fast:free", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "deep", deep: "deep" }, overrides: { reviewer: { deep: "nope:low" } } }, "overrides.reviewer.deep"],
		[{ preset: { normal: "deep", deep: "deep" }, aliases: { ...base.aliases, chain: "deep" } }, "aliases.chain"],
		[{ preset: { normal: "deep", deep: "deep" }, aliases: { ...base.aliases, "bad.name": "fixture/fast:low" } }, "aliases.bad.name"],
		[{ preset: { normal: "deep", deep: "deep" }, aliases: { ...base.aliases, x: { model: "fixture/fast", thinking: "auto" } } }, "aliases.x"],
		[{ preset: { normal: "deep", deep: "deep" }, aliases: { ...base.aliases, x: { model: "fixture/fast", extra: 1 } } }, "aliases.x"],
		[{ preset: { normal: "deep", deep: "deep" }, aliases: [] }, "aliases"],
		// An expanded route must agree with its ref.
		[{ preset: { normal: { model: "fixture/fast", thinking: "low", ref: "deep" }, deep: "deep" } }, "preset.normal"],
	] as const) {
		const raw = { ...base, ...extra };
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), Error, field);
		assert.equal(fs.readFileSync(file, "utf8"), text, field);
		assert.throws(() => parseSettings(raw), (error: any) => error.data.code === "invalid-config" && error.data.field === field, field);
	}
});

test("migration writes the compact format without version, preserving aliases, refs and custom fields", (t) => {
	const file = settingsFile(t);
	fs.writeFileSync(file, JSON.stringify({ ...settings(), maxAutomaticRetries: 1, custom: 1, overrides: { review: { deep: { model: "fixture/fast:free", thinking: "low" } }, advisor: { enabled: false } } }));
	loadRoutingConfig();
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
		preset: { normal: "fixture/normal:high", deep: "fixture/deep:high" },
		overrides: { reviewer: { deep: "fixture/fast:free:low" }, planner: { enabled: false } },
		...OPTIONS, custom: 1,
	});
	const { maxOutputBytes: _missing, ...partial } = OPTIONS;
	const aliases = { fast: "fixture/fast:low", fastHigh: "fixture/fast:high" };
	const preset = { normal: "fast", deep: "fastHigh" };
	fs.writeFileSync(file, JSON.stringify({ aliases, preset, ...partial }));
	const loaded = loadRoutingConfig().config;
	assert.equal(loaded.maxOutputBytes, DEFAULT_OPTIONS.maxOutputBytes);
	const disk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(disk, { aliases, preset, ...partial, maxOutputBytes: DEFAULT_OPTIONS.maxOutputBytes });
	assert.equal("version" in disk, false);
	const migrated = fs.readFileSync(file, "utf8");
	assert.deepEqual(loadRoutingConfig().config, loaded);
	assert.equal(fs.readFileSync(file, "utf8"), migrated);
});


test("legacy modes fill missing fields independently, regardless of key order, and rewrite only once", (t) => {
	const file = settingsFile(t);
	const base = {
		...OPTIONS, maxConcurrentWorkers: 7, aliases: { n: "fixture/normal:low", d: "fixture/deep:high", other: "fixture/fast:medium" },
		preset: { normal: "n", deep: "d" },
	};
	const overrides = {
		planner: { normal: "n" }, reviewer: { enabled: true, deep: "other" },
		scout: { enabled: true, normal: "d", deep: "other" },
		advisor: { enabled: false, normal: "other" },
		review: { enabled: false, normal: "d", deep: "n" },
		executor: { enabled: false, normal: "other", deep: "n" },
	};
	const expected = { ...base, overrides: {
		planner: { enabled: false, normal: "n", deep: "other" },
		reviewer: { enabled: true, normal: "d", deep: "other" },
		executor: overrides.executor,
	} };
	for (const entries of [overrides, Object.fromEntries(Object.entries(overrides).reverse())]) {
		const raw = { ...base, overrides: entries };
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		const loaded = loadRoutingConfig().config;
		assert.deepEqual(loaded, parseSettings(expected));
		assert.deepEqual(parseSettings(raw), loaded);
		assert.deepEqual(normalizeConfig(raw), { config: loaded, migrate: true });
		assert.equal(JSON.stringify(raw), text);
		const migrated = fs.readFileSync(file, "utf8");
		assert.deepEqual(JSON.parse(migrated), expected);
		assert.deepEqual(loadRoutingConfig().config, loaded);
		assert.equal(fs.readFileSync(file, "utf8"), migrated);
	}
});

test("expanded migration drops obsolete depth, preserves refs and rejects unknown modes before writing", (t) => {
	const file = settingsFile(t);
	const route = { model: "fixture/fast", thinking: "low" as const, ref: "fast" };
	const base = { ...settings(), aliases: { fast: "fixture/fast:low" } };
	for (const maxDepth of [1, 3, "invalid", null]) {
		const raw = { ...base, maxDepth };
		fs.writeFileSync(file, JSON.stringify(raw));
		assert.deepEqual(loadRoutingConfig().config, base);
		assert.deepEqual(parseSettings(raw), base);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(base));
	}
	const raw = { ...base, overrides: { scout: { normal: settings().normal, deep: route }, advisor: { normal: route, enabled: false } } };
	const expected = { ...base, overrides: { planner: { normal: route, deep: route, enabled: false } } };
	fs.writeFileSync(file, JSON.stringify(raw));
	assert.deepEqual(loadRoutingConfig().config, expected);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(expected));
	for (const extra of [{ unknown: {} }, { planner: null }, { scout: false }]) {
		const invalid = { ...raw, overrides: { ...raw.overrides, ...extra } };
		const text = JSON.stringify(invalid);
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), /overrides/);
		assert.throws(() => parseSettings(invalid));
		assert.equal(fs.readFileSync(file, "utf8"), text);
	}
});

test("role migration rejects invalid fields even when a higher priority role would replace them", (t) => {
	const file = settingsFile(t);
	for (const [overrides, field] of [
		[{ scout: { enabled: "false" }, advisor: { enabled: true } }, "overrides.scout.enabled"],
		[{ advisor: { normal: {} }, planner: { normal: settings().normal } }, "overrides.advisor.normal"],
		[{ review: { deep: { ...settings().deep, thinking: "invalid" } }, reviewer: { deep: settings().deep } }, "overrides.review.deep"],
	] as const) {
		const raw = { ...settings(), overrides };
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), { message: `worker-settings.json 无效的 ${field}` });
		assert.equal(fs.readFileSync(file, "utf8"), text);
		assert.throws(() => parseSettings(raw), (error: any) => error.data.code === "invalid-config" && error.data.field === field);
	}
});

test("invalid settings remain untouched rather than persisting defaults", (t) => {
	const file = settingsFile(t);
	for (const text of ["{", "null", "[]", "42", '"text"', "{}", JSON.stringify({ normal: settings().normal })]) {
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig());
		assert.equal(fs.readFileSync(file, "utf8"), text);
	}
});

test("preset is required and explicit routes never infer a tier", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-route-tiers-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const base: WorkerTask = { mode: "planner", objective: "ordinary work", preset: "normal", sessionMode: "new" };
	for (const preset of [undefined, null, "", "auto", "max", "fast", "FAST", false, 0]) {
		const invalid = { ...base, preset } as WorkerTask;
		assert.match(validateTask(invalid, root).join(" "), /Invalid preset/);
		assert.throws(() => resolveRoute(invalid, settings(), context()), /Invalid preset/);
	}
	const config = settings();
	for (const preset of PRESETS) {
		for (const objective of ["find a symbol", "ordinary work", "cross-module concurrency"]) {
			const task = { ...base, preset, objective, relevantFiles: Array(8).fill("fixture.ts") };
			assert.deepEqual(validateTask(task, root), []);
			const route = resolveRoute(task, config, context());
			assert.equal(route.preset, preset);
			assert.equal(route.modelId, config[preset].model);
			assert.deepEqual(route.routeReason, [`任务显式指定 ${preset}`]);
		}
	}
});

test("background defaults are independent of enabled and legacy overrides migrate field by field", (t) => {
	const base = settings();
	assert.equal(backgroundAllowed(base, "executor"), false);
	assert.equal(backgroundAllowed(base, "planner"), true);
	assert.equal(backgroundAllowed(base, "reviewer"), true);
	assert.equal(backgroundAllowed({ overrides: { planner: { enabled: false } } }, "planner"), true);
	const file = settingsFile(t);
	const legacy = { ...base, overrides: {
		executor: { enabled: false, allowBackground: true },
		planner: { enabled: false }, advisor: { allowBackground: false }, scout: { allowBackground: true },
		reviewer: { allowBackground: true }, review: { allowBackground: false },
	} };
	fs.writeFileSync(file, JSON.stringify(legacy));
	const config = loadRoutingConfig().config;
	assert.deepEqual(config, parseSettings(legacy));
	assert.equal(backgroundAllowed(config, "executor"), true);
	assert.equal(backgroundAllowed(config, "planner"), false);
	assert.equal(backgroundAllowed(config, "reviewer"), true);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).overrides, {
		executor: legacy.overrides.executor, planner: { enabled: false, allowBackground: false }, reviewer: legacy.overrides.reviewer,
	});
	assert.deepEqual(loadRoutingConfig().config, config);
});

test("a mode switch applies to inherited and overridden presets without losing routes", (t) => {
	const file = settingsFile(t);
	const planner = { enabled: false, deep: { model: "fixture/fast", thinking: "low" as const } };
	const config = { ...settings(), overrides: { planner } };
	fs.writeFileSync(file, JSON.stringify(config));
	assert.deepEqual(loadRoutingConfig().config, config);
	assert.deepEqual(parseSettings(config), config);
	for (const preset of PRESETS) {
		const task: WorkerTask = { mode: "planner", objective: "plan", preset, sessionMode: "new" };
		assert.throws(() => resolveRoute(task, config, context()), /planner 已停用/);
	}
	planner.enabled = true;
	const task: WorkerTask = { mode: "planner", objective: "plan", preset: "deep", sessionMode: "new" };
	assert.equal(resolveRoute(task, parseSettings(config), context()).modelId, planner.deep.model);
});

test("mode overrides replace only the matching mode/preset route and fall back to the preset otherwise", (t) => {
	const file = settingsFile(t);
	const config: RoutingConfig = { ...settings(), overrides: { reviewer: { deep: { model: "fixture/fast", thinking: "low" } } } };
	const task = (mode: WorkerTask["mode"], preset: WorkerTask["preset"]): WorkerTask => ({ mode, objective: "work", preset, sessionMode: "new" });
	const overridden = resolveRoute(task("reviewer", "deep"), config, context());
	assert.equal(overridden.modelId, "fixture/fast");
	assert.equal(overridden.thinking, "low");
	assert.equal(overridden.preset, "deep");
	assert.deepEqual(overridden.routeReason, ["任务显式指定 deep", "reviewer 模式覆盖 deep 路由"]);
	for (const [mode, preset] of [["reviewer", "normal"], ["planner", "deep"]] as const) {
		const route = resolveRoute(task(mode, preset), config, context());
		assert.equal(route.modelId, config[preset].model);
		assert.deepEqual(route.routeReason, [`任务显式指定 ${preset}`]);
	}
	assert.throws(() => resolveRoute(task("reviewer", "deep"), { ...config, overrides: { reviewer: { deep: { model: "fixture/missing", thinking: "low" } } } }, context()), /overrides\.reviewer\.deep\.model 配置的模型不可用/);

	// Valid overrides load untouched; malformed ones are rejected rather than silently dropped.
	const text = JSON.stringify(config);
	fs.writeFileSync(file, text);
	assert.deepEqual(loadRoutingConfig().config, config);
	assert.equal(fs.readFileSync(file, "utf8"), text);
	for (const [overrides, field] of [
		[{ executor: { allowBackground: "false" } }, "overrides.executor.allowBackground"],
		[{ planner: { allowBackground: true }, advisor: { allowBackground: null } }, "overrides.advisor.allowBackground"],
		[{ planner: { enabled: "false" } }, "overrides.planner.enabled"],
		[{ reviewer: { enabled: false, deep: {} } }, "overrides.reviewer.deep"],
		[[], "overrides"], [{ audit: {} }, "overrides.audit"], [{ fix: {} }, "overrides.fix"], [{ test: {} }, "overrides.test"], [{ implement: {} }, "overrides.implement"], [{ reviewer: { max: { model: "fixture/fast", thinking: "low" } } }, "overrides.reviewer.max"],
		[{ reviewer: { deep: { model: "fixture/fast" } } }, "overrides.reviewer.deep"], [{ reviewer: { deep: { model: "nomodel", thinking: "low" } } }, "overrides.reviewer.deep"],
	] as const) {
		assert.throws(() => normalizeConfig({ ...settings(), overrides }), new RegExp(`无效的 ${field.replaceAll(".", "\\.")}$`));
		assert.throws(() => parseSettings({ ...settings(), overrides }), (error: any) => error.data.code === "invalid-config" && error.data.field === field);
	}
	assert.deepEqual(parseSettings(config), config);
});

test("max and xhigh thinking need model support, not an explicit-authorization flag", () => {
	const task: WorkerTask = { mode: "planner", objective: "work", preset: "deep", sessionMode: "new" };
	assert.equal(resolveRoute(task, settings("max"), context()).thinking, "max");
	assert.equal(resolveRoute(task, settings("xhigh"), context(false)).thinking, "xhigh");
	assert.throws(() => resolveRoute(task, settings("max"), context(false)), /fixture\/deep 不支持 thinking max/);
});

test("directory literals are rejected relative to task.cwd, including ./ and trailing slashes", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker-path-validation-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, "package", "backend"), { recursive: true });
	fs.mkdirSync(path.join(root, "package", "frontend"));
	fs.writeFileSync(path.join(root, "package", "backend", "existing.ts"), "");
	const base: WorkerTask = { mode: "executor", objective: "scoped", preset: "normal", sessionMode: "new", cwd: "package", allowedPaths: ["backend/**"] };
	for (const declaration of ["backend", "./backend", "backend/", "./backend/"]) {
		const errors = validateTask({ ...base, allowedPaths: [declaration] }, root);
		assert.equal(errors.length, 1, declaration);
		assert.match(errors[0], /allowedPaths.*backend\/\*\*.*task\.cwd/);
	}
	for (const declaration of ["frontend", "./frontend/"]) {
		const errors = validateTask({ ...base, forbiddenPaths: [declaration] }, root);
		assert.equal(errors.length, 1, declaration);
		assert.match(errors[0], /forbiddenPaths.*frontend\/\*\*.*task\.cwd/);
	}
	assert.match(validateTask({ ...base, allowedPaths: ["missing/"] }, root)[0], /missing\/\*\*/);
	assert.match(validateTask({ ...base, forbiddenPaths: ["./future/"] }, root)[0], /future\/\*\*/);
	assert.deepEqual(validateTask({ ...base, allowedPaths: ["backend/existing.ts", "backend/new.ts", "backend/**", "backend/*.ts", "missing", "missing/**"], forbiddenPaths: ["frontend/**", "new.ts"] }, root), []);
	// Resolution must use task.cwd rather than the main session's root.
	assert.deepEqual(validateTask({ ...base, allowedPaths: ["package"] }, root), []);
});
