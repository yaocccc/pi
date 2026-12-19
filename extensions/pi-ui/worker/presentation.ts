import type { WorkerUiDetails } from "../../worker/types.ts";

/** Native Pi tool-row refresh. Timers start only when a live row is rendered. */
// Compatibility exports; backend consumers import these UI-independent modules directly.
export { present } from "../../worker/callbacks.ts";
export { WORKER_SNAPSHOT_ENTRY, workerBranchSnapshots } from "../../worker/history.ts";

export const emptyWorkerComponent = () => ({ render: (_width: number): string[] => [], invalidate() {} });

export interface RenderRefreshContext {
	state: Record<string, unknown>;
	invalidate: () => void;
}

export interface RenderRefreshTimerApi {
	setInterval: (callback: () => void, delayMs: number) => unknown;
	clearInterval: (handle: unknown) => void;
	setTimeout: (callback: () => void, delayMs: number) => unknown;
	clearTimeout: (handle: unknown) => void;
}

const defaultTimers: RenderRefreshTimerApi = {
	setInterval: (callback, ms) => setInterval(callback, ms).unref(),
	clearInterval: (timer) => clearInterval(timer as NodeJS.Timeout),
	setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
	clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};
const ROW_STATE = "__workerLiveResult";
interface Row {
	owner: WorkerRenderRefresh;
	batchId: string;
	snapshot: WorkerUiDetails;
	invalidate: () => void;
}

/** Read-only snapshot used by compact task rows; never look up another session. */
export function getWorkerRenderSnapshot(state?: Record<string, unknown>): WorkerUiDetails | undefined {
	return (state?.[ROW_STATE] as Row | undefined)?.snapshot;
}

/**
 * Pi's ToolRenderContext.invalidate() rebuilds the tool row AND requests a TUI
 * render, including after execute has returned. There is no tool-row disposal
 * hook: resources therefore belong to the session, not to a returned component.
 * Only active rows have a clock. Completed live-session originals retain one
 * callback per batch for control errors; static history retains no callbacks.
 */
export class WorkerRenderRefresh {
	private rows = new Set<Row>();
	// Completed original rows need explicit redraws for later control errors, not a clock.
	private knownRows = new Map<string, Row>();
	private clock: unknown;
	private pending: unknown;
	private closed = false;
	private initialRows?: Set<Row>;
	constructor(private lookup: (batchId: string) => WorkerUiDetails | undefined, private timers = defaultTimers,
		private history: (batchId: string) => WorkerUiDetails | undefined = () => undefined,
		awaitingHistory = false) {
		if (awaitingHistory) this.initialRows = new Set();
	}

	/** Reload renders history before the first session_start supplies its branch. */
	bindHistory() {
		const rows = this.initialRows;
		if (this.closed || !rows) return;
		this.initialRows = undefined;
		for (const row of rows) {
			row.snapshot = this.lookup(row.batchId) ?? this.history(row.batchId) ?? row.snapshot;
			try { row.invalidate(); } catch { /* Detached startup row. */ }
		}
	}

	resolve(details: WorkerUiDetails, context?: RenderRefreshContext,
		source?: { live?: WorkerUiDetails; known?: WorkerUiDetails }): { details: WorkerUiDetails; snapshot: boolean } {
		if (!context || !details.batchId) return { details, snapshot: true };
		let row = context.state[ROW_STATE] as Row | undefined;
		// A row is permanently bound to its original session. Never adopt a new
		// runtime when an old component is invalidated after a session switch.
		if (row && (this.closed || row.owner !== this)) return { details: row.snapshot, snapshot: true };
		// Reuse the sanitized snapshot already fetched for continuation detection.
		const live = this.closed ? undefined : source ? source.live : this.lookup(details.batchId);
		const known = live ?? (source && !this.closed ? source.known : this.history(details.batchId));
		if (!row) {
			row = { owner: this, batchId: details.batchId, snapshot: known ?? details, invalidate: context.invalidate };
			context.state[ROW_STATE] = row;
		} else {
			row.snapshot = known ?? row.snapshot;
			row.invalidate = context.invalidate;
		}
		this.initialRows?.add(row);
		if (live) this.knownRows.set(details.batchId, row);
		if (live && !live.finishedAt) this.rows.add(row);
		else this.rows.delete(row);
		this.syncClock();
		return { details: row.snapshot, snapshot: !live };
	}

	refreshBatch(id: string) {
		const row = this.knownRows.get(id);
		if (this.closed || !row) return;
		if (this.rows.has(row)) return this.changed();
		const latest = this.lookup(id);
		if (!latest) return;
		row.snapshot = latest;
		try { row.invalidate(); } catch { this.knownRows.delete(id); }
	}

	changed() {
		if (this.closed || !this.rows.size || this.pending !== undefined) return;
		this.pending = this.timers.setTimeout(() => {
			this.pending = undefined;
			this.repaint();
		}, 50);
	}

	private repaint() {
		for (const row of [...this.rows]) {
			const live = this.lookup(row.batchId);
			if (live) row.snapshot = live;
			if (!live || live.finishedAt) this.rows.delete(row);
			try { row.invalidate(); } catch { this.rows.delete(row); }
		}
		this.syncClock();
	}

	private syncClock() {
		if (!this.closed && this.rows.size) {
			if (this.clock === undefined) this.clock = this.timers.setInterval(() => this.repaint(), 1_000);
		} else {
			if (this.clock !== undefined) this.timers.clearInterval(this.clock);
			if (this.pending !== undefined) this.timers.clearTimeout(this.pending);
			this.clock = this.pending = undefined;
		}
	}

	/** Freeze the last session snapshot before releasing every callback/timer. */
	dispose() {
		if (this.closed) return;
		this.closed = true;
		this.repaint();
		this.rows.clear();
		this.initialRows = undefined;
		this.knownRows.clear();
	}
}
