import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { supportedThinking } from "../../worker/config.ts";
import { THINKING_LEVELS } from "../../worker/api.ts";
import { saveWorkerSettings } from "../../worker/settings.ts";
import { context, settings, settingsFile } from "../../worker/test-helpers.ts";
import { configureWorkerSettings } from "./settings-ui.ts";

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
				assert.ok(options.every((option) => !option.includes("自动委派")));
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
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), result);
});

test("settings UI adds a mode override only after an explicit edit and can clear it", async (t) => {
	const file = settingsFile(t);
	const current = settings();
	const ctx = (choices: Array<string | undefined>, notices: string[] = []) => {
		const pending = [...choices];
		return { pending, notices, modelRegistry: context().modelRegistry, ui: {
			select: async (title: string, options: string[]) => {
				assert.ok(pending.length, `unexpected menu ${title}`);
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
	const browse = ctx(["模式覆盖 · 无", "review · 继承预设", "Deep · 继承预设", "返回", "返回", "返回", "取消"]);
	assert.equal(await run(browse, current), undefined);
	assert.equal(browse.pending.length, 0);

	// The new override starts from the preset route; "清除覆盖" is offered only for existing ones.
	const add = ctx(["模式覆盖 · 无", "review · 继承预设", "Deep · 继承预设", "模型 · fixture/deep", "fixture/fast", "Thinking · high", "low", "返回", "Deep · fixture/fast · low", "返回", "返回", "review · 1 条覆盖", undefined, "返回", "模式覆盖 · 1 条", "返回", "保存并退出"]);
	const saved = await run(add, current);
	assert.equal(add.pending.length, 0);
	assert.deepEqual(saved?.overrides, { review: { deep: { model: "fixture/fast", thinking: "low" } } });
	assert.deepEqual(saved?.deep, current.deep);
	assert.equal("overrides" in current, false, "settings UI must not mutate input");
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);

	// Clearing the last override removes the empty containers instead of persisting them.
	const clear = ctx(["模式覆盖 · 1 条", "review · 1 条覆盖", "Deep · fixture/fast · low", "清除覆盖", "返回", "返回", "保存并退出"]);
	const cleared = await run(clear, saved);
	assert.equal(clear.pending.length, 0);
	assert.deepEqual(cleared, current);

	// Capability errors name the mode and preset of the offending override.
	const failing = ctx(["保存并退出", "取消"]);
	await run(failing, saved, () => { throw Object.assign(new Error("x"), { data: { code: "model-unavailable", field: "overrides.review.deep", model: "fixture/gone" } }); });
	assert.deepEqual(failing.notices, ["review · Deep 模型当前不可用：fixture/gone"]);
});

test("settings UI switches a route to an external CLI with a typed model and that CLI's thinking levels", async (t) => {
	const file = settingsFile(t);
	const current = settings();
	const notices: string[] = [];
	const ctx = (choices: string[], inputs: string[], levels: string[]) => ({ choices, modelRegistry: context().modelRegistry, ui: {
		select: async (title: string, options: string[]) => {
			const choice = choices.shift();
			if (title === "Deep Thinking") assert.deepEqual(options.map((option) => option.slice(2)), levels);
			const selected = options.find((option) => option.includes(choice ?? "\0"));
			assert.ok(selected, `missing option ${choice} in ${title}: ${options.join(", ")}`);
			return selected;
		},
		input: async (title: string) => { assert.match(title, /claude CLI 的模型名/); return inputs.shift(); },
		notify: (message: string) => notices.push(message),
	} }) as any;
	const run = (ui: any, config: any) => configureWorkerSettings(ui, config, (value) => saveWorkerSettings(ui, value, file), () => ui.modelRegistry.getAvailable().map((model: any) => ({ id: `${model.provider}/${model.id}`, thinking: supportedThinking(model) })));

	// The pi model name means nothing to another CLI, so the switch clears it; saving before choosing one is refused.
	const ui = ctx(["Deep · fixture/deep · high", "后端 · pi", "claude", "返回", "保存并退出", "Deep · claude · 未配置 · high", "模型 · 未配置", "Thinking · high", "max", "返回", "保存并退出"], [" opus "], ["low", "medium", "high", "xhigh", "max"]);
	const saved = await run(ui, current);
	assert.equal(ui.choices.length, 0);
	assert.deepEqual(saved?.deep, { backend: "claude", model: "opus", thinking: "max" });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);
	assert.match(notices[0], /已切换到 claude CLI.*不校验 allowedPaths.*fork 任务按 new 执行/);
	assert.equal(notices[1], "Deep 路由无效：请检查后端、模型和 Thinking");
	assert.deepEqual(current.deep, { model: "fixture/deep", thinking: "high" }, "settings UI must not mutate input");

	// Back on pi the key is dropped, restoring the original on-disk shape.
	const back = ctx(["Deep · claude · opus · max", "后端 · claude", "pi", "模型 · 未配置", "fixture/deep", "Thinking · max", "high", "返回", "保存并退出"], [], [...THINKING_LEVELS]);
	assert.deepEqual(await run(back, saved), current);
});
