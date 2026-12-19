import { randomUUID } from "node:crypto";
import type { WorkerTask, WorkerUiDetails } from "./types.ts";

export interface RuntimeTask {
	index: number;
	batch: Batch;
	task: WorkerTask;
	cwd: string;
	state: "queued" | "running" | "finished";
	controller: AbortController;
	overlappedWriter: boolean;
	timedOut?: boolean;
	deadline?: number;
	timer?: NodeJS.Timeout;
	result?: Record<string, any>;
}
export interface Batch {
	id: string;
	timeoutMs: number;
	maxOutputBytes: number;
	ui: WorkerUiDetails;
	tasks: RuntimeTask[];
	finished: boolean;
	delivery?: "claimed" | "collected";
	execute?: (task: RuntimeTask) => Promise<Record<string, any>>;
}
type Change = "progress" | "snapshot";

/** Session-owned queue: slots and path locks span all batches until task cleanup. */
export class WorkerRuntime {
	readonly batches = new Map<string, Batch>();
	private queue: RuntimeTask[] = [];
	private active = new Set<RuntimeTask>();
	private listeners = new Set<() => void>();
	private closed = false;
	private scheduling = false;
	constructor(private conflicts: (left: RuntimeTask, right: RuntimeTask) => boolean, private onChange: (batch: Batch, change: Change) => void = () => {}) {}

	/** Running includes the task's final cleanup, after cancellation was requested. */
	get activeBatch(): Batch | undefined { return this.active.values().next().value?.batch ?? this.queue[0]?.batch; }

	changed(batch: Batch, change: Change) {
		batch.ui.revision = (batch.ui.revision ?? 0) + 1;
		// Presentation errors must never strand task promises or path locks.
		try { this.onChange(batch, change); } catch { /* UI may already be disposed */ }
		if (batch.finished) for (const listener of [...this.listeners]) listener();
	}
	start(input: Required<Pick<Batch, "ui" | "timeoutMs" | "maxOutputBytes" | "execute">>, tasks: WorkerTask[], cwd: string): Batch {
		if (this.closed) throw new Error("Worker 会话已关闭");
		if (this.batches.size >= 64) throw new Error("This session has reached the limit of 64 Worker batches. Continue in a new session.");
		const batch: Batch = { ...input, id: randomUUID(), tasks: [], finished: false };
		batch.ui.batchId = batch.id;
		for (const ui of batch.ui.tasks) ui.phaseCode = "queued";
		batch.tasks = tasks.map((task, index) => ({ index, batch, task, cwd, state: "queued", controller: new AbortController(), overlappedWriter: false }));
		this.batches.set(batch.id, batch);
		this.queue.push(...batch.tasks);
		this.changed(batch, "snapshot");
		this.schedule();
		return batch;
	}
	get(id: string): Batch {
		const batch = this.batches.get(id);
		if (!batch) throw new Error("未知或已过期的 Worker batchId（批次仅属于当前会话）");
		return batch;
	}
	private schedule() {
		if (this.scheduling || this.closed || !this.queue.length) return;
		this.scheduling = true;
		try {
			let limit = Infinity;
			for (const { batch } of [...this.active, ...this.queue]) limit = Math.max(1, Math.min(limit, batch.ui.limit));
			while (this.active.size < limit) {
				const index = this.queue.findIndex((task, i) => {
					for (const running of this.active) if (this.conflicts(task, running)) return false;
					// A later task must not overtake an earlier conflicting waiter.
					for (let j = 0; j < i; j++) if (this.conflicts(task, this.queue[j])) return false;
					return true;
				});
				if (index < 0) break;
				const [task] = this.queue.splice(index, 1);
				for (const other of this.active) {
					if (task.task.mode === "executor" && other.task.mode === "executor") task.overlappedWriter = other.overlappedWriter = true;
				}
				task.state = "running";
				const ui = task.batch.ui.tasks[task.index];
				ui.status = "running";
				ui.phase = "执行中";
				ui.phaseCode = "running";
				ui.startedAt = Date.now();
				this.active.add(task);
				task.deadline = ui.startedAt + task.batch.timeoutMs;
				const timeout = () => { task.timedOut = true; this.cancelTask(task, "Worker 任务超时", "task_timeout"); };
				task.timer = setTimeout(timeout, task.batch.timeoutMs);
				task.timer.unref();
				this.changed(task.batch, "snapshot");
				void Promise.resolve().then(() => task.batch.execute!(task)).then((result) => {
					task.result = result;
				}, (error) => {
					task.result = this.failure(error instanceof Error ? error.message : String(error));
				}).finally(() => {
					// The event loop may resolve execute before dispatching an overdue timer.
					if (!task.controller.signal.aborted && task.deadline !== undefined && Date.now() >= task.deadline) timeout();
					clearTimeout(task.timer);
					this.finish(task);
					this.active.delete(task);
					this.changed(task.batch, "snapshot");
					this.schedule();
				});
			}
		} finally { this.scheduling = false; }
	}
	private failure(reason: string) {
		return { status: "failed", summary: [reason], changed_files: [], validation: [], acceptance: [], findings: [], risks: [], out_of_scope: [], recommended_next_action: [] };
	}
	private finish(task: RuntimeTask) {
		const { batch, controller: { signal } } = task;
		// Cancellation wins over a late successful result from a cooperative runner.
		if (signal.aborted) {
			const reason = String(signal.reason?.message ?? "Worker 已取消");
			task.result = { ...task.result, status: "failed", summary: [reason],
				failure: { category: task.timedOut ? "timeout" : "cancelled", reason, retryable: false, next_action: "The main agent should investigate. Do not retry automatically." },
				execution: { ...task.result?.execution, cancelled: !task.timedOut, timed_out: !!task.timedOut, termination_source: signal.reason?.source },
			};
		}
		task.state = "finished";
		const ui = batch.ui.tasks[task.index];
		ui.result = task.result;
		ui.status = task.result?.status === "completed" ? "completed" : task.result?.status === "blocked" ? "blocked" : "failed";
		ui.finishedAt = Date.now();
		ui.phase = ui.status === "completed" ? "已完成" : ui.status === "blocked" ? "已阻塞" : "执行失败";
		ui.phaseCode = task.result?.execution?.timed_out ? "timed_out" : task.result?.execution?.cancelled ? "cancelled" : ui.status;
		batch.ui.completed++;
		batch.finished = batch.ui.completed === batch.tasks.length;
		if (batch.finished) {
			batch.ui.finishedAt = ui.finishedAt;
			// Keep historical results without retaining the fork snapshot and invocation context.
			delete batch.execute;
		}
	}
	private cancelTask(task: RuntimeTask, reason: string, source: string) {
		if (task.state === "finished" || task.controller.signal.aborted) return;
		clearTimeout(task.timer);
		task.controller.abort(Object.assign(new Error(reason), { source }));
		if (task.state === "queued") {
			const index = this.queue.indexOf(task);
			if (index !== -1) this.queue.splice(index, 1);
			task.result = this.failure(reason);
			this.finish(task);
		}
	}
	cancel(batchId: string, reason = "Worker 批次已取消", source = "batch_cancel") {
		const batch = this.get(batchId);
		if (batch.finished) return;
		const completed = batch.ui.completed;
		for (const task of batch.tasks) this.cancelTask(task, reason, source);
		// Queued tasks finish now; running tasks publish only after cleanup.
		if (batch.ui.completed !== completed) this.changed(batch, "snapshot");
		this.schedule();
	}
	/** No polling deadline. An active invocation's abort cancels its batch and waits for cleanup. */
	wait(batchId: string, signal?: AbortSignal): Promise<void> {
		const batch = this.get(batchId);
		const abort = () => this.cancel(batch.id, "Worker 调用已取消", "invocation_abort");
		return this.waitUntil(() => batch.finished, signal, abort);
	}
	private waitUntil(done: () => boolean, signal?: AbortSignal, abort: () => void = () => {}) {
		return new Promise<void>((resolve) => {
			const check = () => {
				if (!done()) return;
				this.listeners.delete(check);
				signal?.removeEventListener("abort", abort);
				resolve();
			};
			this.listeners.add(check);
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
			check();
		});
	}
	async dispose(): Promise<void> {
		this.closed = true;
		for (const batch of this.batches.values()) this.cancel(batch.id, "Worker 会话已关闭", "session_shutdown");
		if (this.active.size) await this.waitUntil(() => !this.active.size);
	}
}
