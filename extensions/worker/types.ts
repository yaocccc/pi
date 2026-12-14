


export type WorkerMode = "scout" | "executor" | "review" | "advisor";
export type WorkerSessionMode = "new" | "fork";
export type WorkerPreset = "normal" | "deep";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface WorkerTask {
	mode: WorkerMode;
	title?: string;
	objective: string;
	preset: WorkerPreset;
	/** Explicit fork snapshots the parent's active branch at batch admission. */
	sessionMode: WorkerSessionMode;
	context?: string;
	relevantFiles?: string[];
	allowedPaths?: string[];
	forbiddenPaths?: string[];
	acceptanceCriteria?: string[];
	cwd?: string;
	/** Give this Worker the worker tool; still bounded by maxDepth. */
	allowDelegation?: boolean;
}

export interface WorkerToolInput {
	tasks?: WorkerTask[];
	batchId?: string;
	cancel?: true;
}

export interface PresetConfig {
	/** provider/id from the pi model registry. */
	model: string;
	thinking: Thinking;
	/** Exact alias for this model and Thinking pair. */
	ref?: string;
}

export type ModelAliases = Record<string, string | Pick<PresetConfig, "model" | "thinking">>;

/** Optional per-mode routes; a missing mode/preset pair falls back to the preset route. */
export type ModeOverride = Partial<Record<WorkerPreset, PresetConfig>> & { enabled?: boolean };
export type RouteOverrides = Partial<Record<WorkerMode, ModeOverride>>;

export type RoutingConfig = Record<WorkerPreset, PresetConfig> & {
	/** Version of the expanded settings RPC, not the on-disk format. */
	version: number;
	aliases?: ModelAliases;
	maxConcurrentWorkers: number;
	/** Maximum Worker nesting depth; the main session is depth 0. */
	maxDepth: number;
	defaultTimeoutMs: number;
	maxOutputBytes: number;
	overrides?: RouteOverrides;
};

export interface Route {
	requestedPreset: WorkerPreset;
	resolvedPreset: WorkerPreset;
	modelId: string;
	provider: string;
	thinking: Thinking;
	routeReason: string[];
}

export interface CommandResult {
	code: number;
	stdout: Buffer;
	stderr: Buffer;
}

export interface WorkspaceSnapshot {
	gitRoot: string;
	cwd: string;
	statusPaths: Set<string>;
	/** Git mode/type plus content identity (link text for symlinks); index includes stage. */
	files: Map<string, { worktree: string | null; index: string | null }>;
}

export type WorkerUiStatus = "queued" | "running" | "completed" | "blocked" | "failed";
export type WorkerUiActivityStatus = "running" | "completed" | "failed";
/** Stable protocol identifiers; phase/label remain display-only, including old history. */
export type WorkerPhaseCode = "queued" | "running" | "routing" | "snapshot_workspace" | "workspace_snapshotted"
	| "starting" | "waiting_slot" | "slot_acquired" | "validating" | "cleanup"
	| "cancelling" | "terminating_timeout" | "terminating_output"
	| "completed" | "blocked" | "failed" | "cancelled" | "timed_out";

export interface WorkerUsage {
	input: number;
	/** Cumulative model output, including thinking/tool calls but excluding tool results. */
	output: number;
	cacheRead: number;
	cacheWrite: number;
	contextTokens: number;
	turns: number;
	/** Full input of the latest completed model call; absent when the backend does not report it. */
	lastInput?: number;
}

export interface WorkerUiActivity {
	id: string;
	type: "phase" | "tool" | "thinking";
	phaseCode?: WorkerPhaseCode;
	status: WorkerUiActivityStatus;
	label: string;
	detail?: string;
	/** Historical argument + result token estimate, independent of the UI preview. */
	contextSizeEstimate?: number;
	at: number;
}

/** Opaque local log identifier, never an arbitrary path or resumable session. */
export interface WorkerTranscript {
	version: 1;
	id: string;
	incomplete?: boolean;
	error?: "size_limit" | "io_error" | "protocol_error";
}

interface WorkerMetrics {
	transcript?: WorkerTranscript;
	activities: WorkerUiActivity[];
	toolCalls: number;
	usage: WorkerUsage;
}

interface WorkerProgress extends WorkerMetrics {
	phase: string;
	phaseCode?: WorkerPhaseCode;
}

export interface ChildProgress extends WorkerProgress {
	actualModel?: string;
}

export interface WorkerUiTask extends WorkerProgress, Pick<WorkerTask, "mode" | "title" | "objective"> {
	index: number;
	status: WorkerUiStatus;
	requestedPreset: WorkerPreset;
	sessionMode?: WorkerSessionMode;
	resolvedPreset?: WorkerPreset;
	modelId?: string;
	thinking?: Thinking;
	attempt: number;
	startedAt?: number;
	finishedAt?: number;
	result?: Record<string, any>;
}

export interface WorkerUiDetails {
	kind: "worker-ui";
	batchId?: string;
	originToolCallId?: string;
	revision?: number;
	controlErrors?: Array<{ toolCallId: string; message: string }>;
	/** Capture time for static history; elapsed times must not keep advancing. */
	snapshotAt?: number;
	startedAt: number;
	finishedAt?: number;
	limit: number;
	total: number;
	completed: number;
	tasks: WorkerUiTask[];
	payload?: Record<string, any>;
}

export interface ChildResult extends WorkerMetrics {
	exitCode: number;
	stderr: string;
	assistantText: string;
	actualProvider?: string;
	actualModel?: string;
	stopReason?: string;
	errorMessage?: string;
	termination?: { stage: "process" | "spawn" | "slot"; code: string; source: string; parentPid: number; workerPid?: number; ownerId: string };
	aborted: boolean;
	timedOut: boolean;
	truncated: boolean;
}
