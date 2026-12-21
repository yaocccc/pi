import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { notifyFrontendEvent as publish } from "../../shared/frontend.ts";
import { registerFrontendEvents } from "./frontend.ts";

for (const mode of ["tui", "rpc"]) {
	test(`${mode} presents each fact once as a readable notification, only with UI`, () => {
		const pi = { events: createEventBus() } as any;
		registerFrontendEvents(pi);
		registerFrontendEvents(pi);
		const notices: unknown[][] = [];
		const ctx = { mode, hasUI: true, ui: { notify: (...args: unknown[]) => notices.push(args) } } as any;
		const event = { name: "context.ready", data: { generationMs: 1200 } } as const;
		publish(pi, ctx, event);
		publish(pi, ctx, { name: "worker.settings-invalid", data: { message: "bad model" } });
		ctx.hasUI = false;
		publish(pi, ctx, event);
		assert.deepEqual(notices, [
			["上下文摘要已就绪，生成耗时 1.2s；将在下一个安全边界重新评估是否应用。", "info"],
			["Worker 配置无效：bad model", "error"],
		]);
	});
}
