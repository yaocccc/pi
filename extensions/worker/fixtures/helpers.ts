import { setTimeout as delay } from "node:timers/promises";
import type { WorkerRuntime, Batch } from "../runtime.ts";
import { emptyWorkerUsage } from "../data.ts";
import type { WorkerTask } from "../types.ts";

export const task = (path: string): WorkerTask => ({ mode: "executor", preset: "normal", sessionMode: "fork", objective: path, allowedPaths: [path] });
export function start(runtime: WorkerRuntime, tasks: WorkerTask[], execute: Required<Batch>["execute"], limit = 2, timeoutMs = 2_000): Batch {
	return runtime.start({
		limit, timeoutMs, maxOutputBytes: 65536, execute,
		ui: { kind: "worker-ui", startedAt: Date.now(), limit, total: tasks.length, completed: 0, tasks: tasks.map((t, index) => ({ index, mode: t.mode, title: t.title, objective: t.objective, status: "queued", requestedPreset: t.preset, sessionMode: t.sessionMode, attempt: 0, phase: "等待执行", activities: [], toolCalls: 0, usage: emptyWorkerUsage() })) },
	}, tasks, process.cwd());
}
export async function until(check: () => boolean, ms = 2_000) {
	const end = Date.now() + ms;
	while (!check()) { if (Date.now() > end) throw new Error("condition timed out"); await delay(5); }
}
/** A finished batch reply: status completed/partial, without the running-only envelope fields. */
export const isFinishedPayload = (payload: any): boolean =>
	["completed", "partial"].includes(payload?.status) && !["finished", "tasks", "next_action"].some((key) => key in payload);
