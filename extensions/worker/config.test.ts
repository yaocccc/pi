import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_OPTIONS, loadRoutingConfig, resolveRoute, serializeSettings, validateConfig, validateTask } from "./config.ts";
import { PRESETS, THINKING_LEVELS, parseSettings } from "./api.ts";
import type { RoutingConfig, WorkerTask } from "./types.ts";
import { context, settings, settingsFile } from "./test-helpers.ts";

const { version: _version, ...OPTIONS } = DEFAULT_OPTIONS;

test("two-tier config requires no max preset and drops legacy max without mutating input", () => {
	assert.deepEqual(PRESETS, ["normal", "deep"]);
	const original = { ...settings(), max: { model: "fixture/old", thinking: "max" } };
	const validated = validateConfig(original).config;
	assert.equal("max" in validated, false);
	assert.equal("max" in original, true);
	assert.deepEqual(validateConfig(settings()).config, settings());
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
		assert.deepEqual(validateConfig(raw), { config: original, warnings: [] });
		assert.deepEqual(raw, original);
		assert.equal(fs.readFileSync(file, "utf8"), text, "valid settings must not be rewritten");
		for (const preset of PRESETS) {
			const task: WorkerTask = { mode: "scout", objective: "fixture", preset, sessionMode: "new" };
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
	const task: WorkerTask = { mode: "scout", objective: "fixture", preset: "deep", sessionMode: "new" };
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
	for (const key of Object.keys(OPTIONS)) {
		const raw: Record<string, unknown> = { ...settings(), custom: { enabled: true } };
		delete raw[key];
		fs.writeFileSync(file, JSON.stringify(raw));
		const expected = validateConfig({ ...DEFAULT_OPTIONS, ...raw } as RoutingConfig).config;
		assert.deepEqual(loadRoutingConfig().config, expected, key);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(expected), key);
	}
});

test("only legacy file options coerce, clamp or fall back; depth always rejects invalid values", () => {
	for (const [field, value, expected] of [
		["maxConcurrentWorkers", "2.5", 2.5],
		["defaultTimeoutMs", Infinity, 3_600_000],
		["maxOutputBytes", -Infinity, 8_192],
		["maxOutputBytes", NaN, DEFAULT_OPTIONS.maxOutputBytes],
	] as const) {
		const raw = { ...settings(), [field]: value };
		assert.equal(validateConfig(raw).config[field], expected);
		assert.throws(() => parseSettings(raw), { data: { code: "invalid-number", field } });
	}
	assert.throws(() => validateConfig({ ...settings(), maxDepth: Infinity }), /maxDepth/);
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
		assert.deepEqual(validateConfig(raw).config, expected);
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
	const wanted = { ...settings(), overrides: { review: { deep: route } } };
	fs.writeFileSync(file, JSON.stringify({ ...settings(), normal: { ...settings().normal, backend: "pi" }, overrides: { review: { deep: { ...route, backend: "pi" } } } }));
	assert.deepEqual(loadRoutingConfig().config, wanted);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), serializeSettings(wanted));
	for (const [raw, field] of [
		[{ ...settings(), deep: { model: "gpt-test", thinking: "low", backend: "codex" } }, "deep"],
		[{ ...settings(), overrides: { advisor: { normal: { model: "opus", thinking: "high", backend: "claude" } } } }, "overrides.advisor.normal"],
	] as const) {
		const text = JSON.stringify(raw);
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), new RegExp(`${field.replaceAll(".", "\\.")}\\.backend.*仅支持 pi`));
		assert.equal(fs.readFileSync(file, "utf8"), text);
	}
	assert.throws(() => parseSettings({ ...settings(), normal: { ...settings().normal, backend: "pi" } }), (error: any) => error.data.field === "normal");
});

test("a legacy fast preset and its overrides are dropped on load; saves reject them", (t) => {
	const file = settingsFile(t);
	const fast = { model: "fixture/fast", thinking: "high" };
	const kept = { review: { deep: { model: "fixture/fast", thinking: "low" } } } as const;
	for (const [overrides, expected] of [
		[undefined, undefined], [{ scout: { fast } }, undefined],
		[{ scout: { fast }, review: { fast, ...kept.review } }, kept],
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
	assert.throws(() => parseSettings({ ...settings(), overrides: { scout: { fast } } }), (error: any) => error.data.field === "overrides.scout.fast");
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
		overrides: { review: { deep: "fixture/normal:high" }, scout: { normal: "fixture/fast:free:low" }, advisor: { enabled: false, normal: "odd" } },
	};
	const text = JSON.stringify(raw);
	fs.writeFileSync(file, text);
	const expected = {
		version: 2, aliases, ...OPTIONS,
		normal: { model: "fixture/fast", thinking: "low", ref: "fast" },
		deep: { model: "fixture/deep", thinking: "max", ref: "deep" },
		overrides: {
			review: { deep: { model: "fixture/normal", thinking: "high" } },
			// Only a final known level is Thinking; earlier colons stay in the model ID.
			scout: { normal: { model: "fixture/fast:free", thinking: "low" } },
			// Object aliases keep an ID ending in a Thinking name intact.
			advisor: { enabled: false, normal: { model: "fixture/normal:high", thinking: "medium", ref: "odd" } },
		},
	};
	assert.deepEqual(loadRoutingConfig().config, expected);
	assert.equal(fs.readFileSync(file, "utf8"), text, "a valid compact file must not be rewritten");
	assert.deepEqual(parseSettings(raw), expected);
	assert.deepEqual(parseSettings(expected), expected, "expanded RPC settings with refs round-trip");
	assert.deepEqual(parseSettings(serializeSettings(expected as RoutingConfig)), expected);
	const task = (mode: WorkerTask["mode"], preset: WorkerTask["preset"]): WorkerTask => ({ mode, objective: "work", preset, sessionMode: "new" });
	const config = loadRoutingConfig().config;
	assert.deepEqual([resolveRoute(task("executor", "normal"), config, context()).modelId, resolveRoute(task("executor", "normal"), config, context()).thinking], ["fixture/fast", "low"]);
	assert.equal(resolveRoute(task("executor", "deep"), config, context()).thinking, "max");
	assert.equal(resolveRoute(task("review", "deep"), config, context()).modelId, "fixture/normal");
	assert.throws(() => resolveRoute(task("advisor", "normal"), config, context()), /advisor 已停用/);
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
		[{ preset: { normal: "fast", deep: "deep" }, overrides: { advisor: { enabled: false, normal: "deep:medium" } } }, "overrides.advisor.normal"],
		[{ preset: { normal: "fast", deep: "deep" }, aliases: { ...base.aliases, unused: "fixture/other" } }, "aliases.unused"],
		[{ preset: { normal: "fast", deep: "deep" }, aliases: { ...base.aliases, unused: { model: "fixture/other" } } }, "aliases.unused"],
		[{ preset: { normal: { model: "fixture/fast", thinking: "high", ref: "fast:high" }, deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fast:HIGH", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "fixture/fast:free", deep: "deep" } }, "preset.normal"],
		[{ preset: { normal: "deep", deep: "deep" }, overrides: { review: { deep: "nope:low" } } }, "overrides.review.deep"],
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
		overrides: { review: { deep: "fixture/fast:free:low" }, advisor: { enabled: false } },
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


test("maxDepth defaults to 1, allows 1-3 and rejects other explicit values without rewriting", (t) => {
	const file = settingsFile(t);
	const { maxDepth: _omitted, ...legacy } = { ...settings() } as Record<string, unknown>;
	fs.writeFileSync(file, JSON.stringify(legacy));
	assert.equal(loadRoutingConfig().config.maxDepth, 1);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).maxDepth, 1);
	fs.writeFileSync(file, JSON.stringify({ ...settings(), maxDepth: 3 }));
	assert.equal(loadRoutingConfig().config.maxDepth, 3);
	for (const maxDepth of [0, -1, 1.5, 4, "2", null]) {
		const text = JSON.stringify({ ...settings(), maxDepth });
		fs.writeFileSync(file, text);
		assert.throws(() => loadRoutingConfig(), /maxDepth/);
		assert.equal(fs.readFileSync(file, "utf8"), text);
		assert.throws(() => parseSettings({ ...settings(), maxDepth }), (error: any) => error.data.field === "maxDepth");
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
	const base: WorkerTask = { mode: "scout", objective: "ordinary work", preset: "normal", sessionMode: "new" };
	for (const preset of [undefined, null, "", "auto", "max", "fast", "FAST", false, 0]) {
		const invalid = { ...base, preset } as WorkerTask;
		assert.match(validateTask(invalid, root).join(" "), /无效 preset/);
		assert.throws(() => resolveRoute(invalid, settings(), context()), /无效 preset/);
	}
	const config = settings();
	for (const preset of PRESETS) {
		for (const objective of ["find a symbol", "ordinary work", "cross-module concurrency"]) {
			const task = { ...base, preset, objective, relevantFiles: Array(8).fill("fixture.ts") };
			assert.deepEqual(validateTask(task, root), []);
			const route = resolveRoute(task, config, context());
			assert.equal(route.requestedPreset, preset);
			assert.equal(route.resolvedPreset, preset);
			assert.equal(route.modelId, config[preset].model);
			assert.deepEqual(route.routeReason, [`任务显式指定 ${preset}`]);
		}
	}
});

test("a mode switch applies to inherited and overridden presets without losing routes", (t) => {
	const file = settingsFile(t);
	const advisor = { enabled: false, deep: { model: "fixture/fast", thinking: "low" as const } };
	const config = { ...settings(), overrides: { advisor } };
	fs.writeFileSync(file, JSON.stringify(config));
	assert.deepEqual(loadRoutingConfig().config, config);
	assert.deepEqual(parseSettings(config), config);
	for (const preset of PRESETS) {
		const task: WorkerTask = { mode: "advisor", objective: "plan", preset, sessionMode: "new" };
		assert.throws(() => resolveRoute(task, config, context()), /advisor 已停用/);
	}
	advisor.enabled = true;
	const task: WorkerTask = { mode: "advisor", objective: "plan", preset: "deep", sessionMode: "new" };
	assert.equal(resolveRoute(task, parseSettings(config), context()).modelId, advisor.deep.model);
});

test("mode overrides replace only the matching mode/preset route and fall back to the preset otherwise", (t) => {
	const file = settingsFile(t);
	const config: RoutingConfig = { ...settings(), overrides: { review: { deep: { model: "fixture/fast", thinking: "low" } } } };
	const task = (mode: WorkerTask["mode"], preset: WorkerTask["preset"]): WorkerTask => ({ mode, objective: "work", preset, sessionMode: "new" });
	const overridden = resolveRoute(task("review", "deep"), config, context());
	assert.equal(overridden.modelId, "fixture/fast");
	assert.equal(overridden.thinking, "low");
	assert.equal(overridden.resolvedPreset, "deep");
	assert.deepEqual(overridden.routeReason, ["任务显式指定 deep", "review 模式覆盖 deep 路由"]);
	for (const [mode, preset] of [["review", "normal"], ["scout", "deep"]] as const) {
		const route = resolveRoute(task(mode, preset), config, context());
		assert.equal(route.modelId, config[preset].model);
		assert.deepEqual(route.routeReason, [`任务显式指定 ${preset}`]);
	}
	assert.throws(() => resolveRoute(task("review", "deep"), { ...config, overrides: { review: { deep: { model: "fixture/missing", thinking: "low" } } } }, context()), /overrides\.review\.deep\.model 配置的模型不可用/);

	// Valid overrides load untouched; malformed ones are rejected rather than silently dropped.
	const text = JSON.stringify(config);
	fs.writeFileSync(file, text);
	assert.deepEqual(loadRoutingConfig().config, config);
	assert.equal(fs.readFileSync(file, "utf8"), text);
	for (const [overrides, field] of [
		[{ advisor: { enabled: "false" } }, "overrides.advisor.enabled"],
		[{ review: { enabled: false, deep: {} } }, "overrides.review.deep"],
		[[], "overrides"], [{ audit: {} }, "overrides.audit"], [{ fix: {} }, "overrides.fix"], [{ test: {} }, "overrides.test"], [{ implement: {} }, "overrides.implement"], [{ review: { max: { model: "fixture/fast", thinking: "low" } } }, "overrides.review.max"],
		[{ review: { deep: { model: "fixture/fast" } } }, "overrides.review.deep"], [{ review: { deep: { model: "nomodel", thinking: "low" } } }, "overrides.review.deep"],
	] as const) {
		assert.throws(() => validateConfig({ ...settings(), overrides } as any), new RegExp(`无效的 ${field.replaceAll(".", "\\.")}$`));
		assert.throws(() => parseSettings({ ...settings(), overrides }), (error: any) => error.data.code === "invalid-config" && error.data.field === field);
	}
	assert.deepEqual(parseSettings(config), config);
});

test("max and xhigh thinking need model support, not an explicit-authorization flag", () => {
	const task: WorkerTask = { mode: "scout", objective: "work", preset: "deep", sessionMode: "new" };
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
