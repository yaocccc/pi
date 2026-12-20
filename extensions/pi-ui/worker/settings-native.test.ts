import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { DEFAULT_OPTIONS, supportedThinking } from "../../worker/config.ts";
import { THINKING_LEVELS, parseSettings } from "../../worker/api.ts";
import { saveWorkerSettings } from "../../worker/settings.ts";
import { context, settings, settingsFile } from "../../worker/test-helpers.ts";
import { configureWorkerSettings } from "./settings-ui.ts";

/** On disk: no version, nested preset, routes as alias refs or provider/model:thinking strings. */
const assertDisk = (file: string, expected: unknown) => {
	const disk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal("version" in disk, false);
	assert.ok(disk.preset);
	assert.deepEqual(parseSettings(disk), expected);
};

test("settings UI keeps thinking on model changes and requires an explicit compatible choice", async (t) => {
	const file = settingsFile(t);
	const current = settings();
	current.normal.thinking = "medium";
	const original = JSON.stringify(current);
	fs.writeFileSync(file, original);
	const choices = ["Normal ·", "Thinking · medium", undefined, "模型 ·", "fixture/plain", "返回", "保存并退出", "Normal ·", "Thinking · medium", "off", "返回", "保存并退出"];
	const notifications: string[] = [];
	let step = 0, thinkingMenus = 0;
	const ctx = {
		modelRegistry: { getAvailable: () => [...context().modelRegistry.getAvailable(), { provider: "fixture", id: "plain", reasoning: false }] },
		ui: {
			select: async (title: string, options: string[]) => {
				assert.ok(step < choices.length, "unexpected settings loop");
				assert.ok(options.every((option) => !option.includes("自动委派") && !option.includes("派发层级") && !option.startsWith("后端")));
				if (title === "Normal Thinking") {
					const levels = options.map((option) => option.slice(2));
					assert.deepEqual(levels, thinkingMenus++ === 0 ? [...THINKING_LEVELS] : ["off"]);
				}
				if (step === 7) {
					assert.equal(fs.readFileSync(file, "utf8"), original, "incompatible settings were not saved");
					assert.ok(notifications.some((notice) => notice.includes("不支持 medium")));
				}
				const choice = choices[step++];
				if (choice === undefined) return undefined;
				const selected = options.find((option) => option.includes(choice));
				assert.ok(selected, `missing option ${choice}: ${options.join(", ")}`);
				return selected;
			},
			notify: (message: string) => notifications.push(message),
		},
	} as any;
	const result = await configureWorkerSettings(ctx, current, (value) => saveWorkerSettings(ctx, value, file), () => ctx.modelRegistry.getAvailable().map((model: any) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })));
	assert.equal(step, choices.length);
	assert.equal(thinkingMenus, 2);
	assert.ok(notifications.some((notice) => notice.includes("已保留原值")));
	assert.equal(JSON.stringify(current), original, "settings UI must not mutate input");
	assert.deepEqual(result?.normal, { model: "fixture/plain", thinking: "off" });
	assertDisk(file, result);
});

test("settings UI adds a mode override only after an explicit edit and can clear it", async (t) => {
	const file = settingsFile(t);
	const current = settings();
	const ctx = (choices: Array<string | undefined>, notices: string[] = []) => {
		const pending = [...choices];
		return { pending, notices, modelRegistry: context().modelRegistry, ui: {
			select: async (title: string, options: string[]) => {
				assert.ok(pending.length, `unexpected menu ${title}`);
				if (title === "模式覆盖") assert.deepEqual(options.map((label) => label.split(" · ")[0]), ["planner", "executor", "reviewer", "返回"]);
				const choice = pending.shift();
				if (choice === undefined) return undefined;
				const selected = options.find((option) => option.includes(choice));
				assert.ok(selected, `missing option ${choice} in ${title}: ${options.join(", ")}`);
				return selected;
			},
			notify: (message: string) => notices.push(message),
			confirm: async () => assert.fail("an unchanged draft must not ask to discard"),
		} } as any;
	};
	const run = (ui: any, config: any, save = (value: unknown) => saveWorkerSettings(ui, value, file)) => configureWorkerSettings(ui, config, save, () => ui.modelRegistry.getAvailable().map((model: any) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })));

	// Opening an inherited route and leaving creates nothing, so the draft stays clean.
	const browse = ctx(["模式覆盖 · 无", "reviewer · 继承预设", "Deep · 继承预设", "返回", "返回", "返回", "取消"]);
	assert.equal(await run(browse, current), undefined);
	assert.equal(browse.pending.length, 0);

	// The new override starts from the preset route; "清除覆盖" is offered only for existing ones.
	const add = ctx(["模式覆盖 · 无", "reviewer · 继承预设", "Deep · 继承预设", "模型 · fixture/deep", "fixture/fast", "Thinking · high", "low", "返回", "Deep · fixture/fast · low", "返回", "返回", "reviewer · 1 条覆盖", undefined, "返回", "模式覆盖 · 1 条", "返回", "保存并退出"]);
	const saved = await run(add, current);
	assert.equal(add.pending.length, 0);
	assert.deepEqual(saved?.overrides, { reviewer: { deep: { model: "fixture/fast", thinking: "low" } } });
	assert.deepEqual(saved?.deep, current.deep);
	assert.equal("overrides" in current, false, "settings UI must not mutate input");
	assertDisk(file, saved);

	const disable = ctx(["模式覆盖 · 1 条", "reviewer · 1 条覆盖", "停用 reviewer", "返回", "reviewer · 已停用", "返回", "返回", "保存并退出"]);
	const disabled = await run(disable, saved);
	assert.deepEqual(disabled?.overrides?.reviewer, { deep: saved?.overrides?.reviewer?.deep, enabled: false });
	assertDisk(file, disabled);
	const background = ctx(["模式覆盖", "executor · 继承预设 · 禁止后台", "允许后台运行", "返回", "reviewer · 已停用", "禁止后台运行", "返回", "返回", "保存并退出"]);
	const toggled = await run(background, disabled);
	assert.deepEqual(toggled?.overrides, {
		executor: { allowBackground: true },
		reviewer: { ...disabled?.overrides?.reviewer, allowBackground: false },
	});
	assertDisk(file, toggled);
	const reset = ctx(["后台覆盖：executor、reviewer", "executor", "禁止后台运行", "返回", "reviewer", "允许后台运行", "返回", "返回", "保存并退出"]);
	assert.deepEqual(await run(reset, toggled), disabled);
	const resetLast = ctx(["后台覆盖：executor", "executor", "禁止后台运行", "返回", "返回", "保存并退出"]);
	assert.deepEqual(await run(resetLast, { ...current, overrides: { executor: { allowBackground: true } } }), current);

	const enable = ctx(["已停用：reviewer", "reviewer · 已停用", "启用 reviewer", "返回", "返回", "保存并退出"]);
	assert.deepEqual(await run(enable, disabled), saved);
	const clearDisabled = ctx(["已停用：reviewer", "reviewer · 已停用", "Deep · fixture/fast", "清除覆盖", "返回", "返回", "保存并退出"]);
	const switchOnly = await run(clearDisabled, disabled);
	assert.deepEqual(switchOnly?.overrides, { reviewer: { enabled: false } });
	const restore = ctx(["模式覆盖 · 已停用：reviewer", "reviewer · 已停用", "启用 reviewer", "返回", "返回", "保存并退出"]);
	assert.deepEqual(await run(restore, switchOnly), current);

	// Clearing the last override removes the empty containers instead of persisting them.
	const clear = ctx(["模式覆盖 · 1 条", "reviewer · 1 条覆盖", "Deep · fixture/fast · low", "清除覆盖", "返回", "返回", "保存并退出"]);
	const cleared = await run(clear, saved);
	assert.equal(clear.pending.length, 0);
	assert.deepEqual(cleared, current);

	// Capability errors name the mode and preset of the offending override.
	const failing = ctx(["保存并退出", "取消"]);
	await run(failing, saved, () => { throw Object.assign(new Error("x"), { data: { code: "model-unavailable", field: "overrides.reviewer.deep", model: "fixture/gone" } }); });
	assert.deepEqual(failing.notices, ["reviewer · Deep 模型当前不可用：fixture/gone"]);
});

test("settings UI switches fixed aliases for Thinking edits and drops refs after model changes", async (t) => {
	const file = settingsFile(t);
	const { version: _version, ...options } = DEFAULT_OPTIONS;
	const current = parseSettings({ ...options, aliases: { n: "fixture/normal:high", "n-medium": "fixture/normal:medium", f: "fixture/fast:low" }, preset: { normal: "n", deep: "f" }, overrides: { reviewer: { deep: "fixture/deep:high" } } });
	assert.deepEqual(current.normal, { model: "fixture/normal", thinking: "high", ref: "n" });
	const run = async (config: typeof current, choices: string[]) => {
		const pending = [...choices];
		const ctx = { modelRegistry: context().modelRegistry, ui: {
			select: async (title: string, items: string[]) => {
				const choice = pending.shift();
				assert.ok(choice, `unexpected menu ${title}`);
				const selected = items.find((item) => item.includes(choice));
				assert.ok(selected, `missing option ${choice} in ${title}: ${items.join(", ")}`);
				return selected;
			}, notify() {},
		} } as any;
		const result = await configureWorkerSettings(ctx, config, (value) => saveWorkerSettings(ctx, value, file), () => ctx.modelRegistry.getAvailable().map((model: any) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })));
		assert.equal(pending.length, 0);
		return result!;
	};
	const saved = await run(current, ["Normal · n = fixture/normal", "Thinking ·", "medium", "返回", "Deep · f = fixture/fast", "模型 ·", "fixture/normal", "返回", "保存并退出"]);
	assert.deepEqual(saved.normal, { model: "fixture/normal", thinking: "medium", ref: "n-medium" });
	assert.deepEqual(saved.deep, { model: "fixture/normal", thinking: "low" });
	assert.deepEqual(saved.overrides, { reviewer: { deep: { model: "fixture/deep", thinking: "high" } } });
	assert.equal(current.normal.ref, "n", "settings UI must not mutate input");
	assertDisk(file, saved);
	const disk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.deepEqual(disk.aliases, current.aliases);
	assert.deepEqual(disk.preset, { normal: "n-medium", deep: "fixture/normal:low" });
	assert.deepEqual(disk.overrides, { reviewer: { deep: "fixture/deep:high" } });
	const restored = await run(saved, ["Normal · n-medium", "Thinking ·", "○ high", "返回", "保存并退出"]);
	assert.deepEqual(restored.normal, current.normal);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).preset.normal, "n");
	// Two aliases match: don't arbitrarily choose one.
	const duplicate = { ...current, aliases: { ...current.aliases, another: "fixture/normal:medium" } };
	const explicit = await run(duplicate, ["Normal · n =", "Thinking ·", "medium", "返回", "保存并退出"]);
	assert.equal(explicit.normal.ref, undefined);
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).preset.normal, "fixture/normal:medium");
});
