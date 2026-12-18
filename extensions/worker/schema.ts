import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { MODES, PRESETS, SESSION_MODES } from "./api.ts";

export const TaskSchema = Type.Object({
	mode: StringEnum(MODES),
	title: Type.Optional(Type.String({ description: "Short UI label (10–30 chars), written yourself, not a truncated objective." })),
	objective: Type.String({ minLength: 1 }),
	preset: StringEnum(PRESETS),
	/** Explicit fork snapshots the parent's active branch at batch admission. */
	sessionMode: StringEnum(SESSION_MODES, { description: "fork snapshots the current branch at batch start; new starts fresh." }),
	context: Type.Optional(Type.String()),
	relevantFiles: Type.Optional(Type.Array(Type.String({ description: "Read-only hints; may be absolute or outside cwd." }))),
	allowedPaths: Type.Optional(Type.Array(Type.String({ description: "Required for executor. Relative to cwd: exact (or new) files or globs; directory contents as dir/**, not dir or dir/." }))),
	forbiddenPaths: Type.Optional(Type.Array(Type.String({ description: "Write exclusions; same syntax as allowedPaths." }))),
	acceptanceCriteria: Type.Optional(Type.Array(Type.String())),
	cwd: Type.Optional(Type.String({ description: "Existing subdirectory relative to main agent cwd; no absolute paths or escapes." })),
	/** Give this Worker the worker tool; still bounded by maxDepth. */
	allowDelegation: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const InputSchema = Type.Object({
	tasks: Type.Optional(Type.Array(TaskSchema, { minItems: 1, maxItems: 12 })),
	batchId: Type.Optional(Type.String({ minLength: 1 })),
	cancel: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
