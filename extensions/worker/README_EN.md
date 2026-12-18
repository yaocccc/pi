# Worker batches

[中文](README.md) · [Installation](../README_EN.md)

## Copy and register

Copy both complete directories; no shared directory, build step or helper generation is required. Pi 1.5.2 provides SDK dependencies; use Node 22.19+ and your own authentication/settings.
~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/worker" "$DEST/ui/worker"
cp -R "$SRC/worker/." "$DEST/worker/"
cp -R "$SRC/pi-ui/worker/." "$DEST/ui/worker/"
pi --no-extensions -e "$DEST/worker/index.ts" -e "$DEST/ui/worker/index.ts"
~~~
Alternatively load the capability and your own UI entry, not both UI registrations:
~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/worker/index.ts";
export default function (pi: ExtensionAPI) { registerUI(pi); }
~~~
UI is optional; execution/validation remains capability-owned. Unsupported interactions are unavailable, never implicit consent. Add `--mode rpc` for structured RPC UI; common discovery/transport rules are in [pi-ui](../pi-ui/README_EN.md).

## Dispatch contract

[SKILL.md](SKILL.md) defines dispatch policy. Before every child, `prompt.ts` resolves `agents/worker.md` plus `agents/{mode}.md` (`scout/executor/review/advisor`) relative to the actual module, not a fixed installation path under the agent directory; missing roles fail the task. Keep these files when copying. Configuration and history remain agent-directory-owned. Prompt edits affect subsequent tasks only; the task contract is separate.

There are four modes: `scout` investigates read-only, `review` reviews read-only, `advisor` is a read-only adviser that produces an implementation plan broken into dispatchable steps, or settles the root cause and trade-offs of a hard problem, without implementing it, and `executor` is the only write mode, carrying out the work: implementation, targeted fixes, and running or adding tests. The former `implement`, `fix` and `test` modes are merged into `executor`; a task or `overrides` entry using any of those names is rejected. To give the adviser a stronger model, configure routes under `overrides.advisor`.

Every task requires `objective`, `mode`, explicit `preset: normal|deep` and `sessionMode: new|fork`, selected by the dispatching model, not routinely by the user. Optional `title` is a short meaningful label; blank/missing titles display the full objective, without changing the execution goal.
~~~js
worker({ tasks: [{ mode: "scout", objective: "Trace the call chain in src/router.ts", preset: "normal", sessionMode: "new" }] })
worker({ batchId: "<returned batchId>" })
worker({ batchId: "<returned batchId>", cancel: true })
~~~
- Start accepts 1–12 `tasks`, never legacy `task`. Continue/cancel requires `batchId`; cancel must be true. Unknown/mixed fields fail before admission. Only one unfinished batch per session: another start returns blocked/`active_batch`/`activeBatchId`, without cancelling existing work. Put parallel tasks in one batch.
- Start/continue waits for the whole batch (no polling/list/status-only mode); continuation neither creates tasks nor reloads routing. A finished batch response holds only `batchId`, `status` (completed/partial) and compressed `result: {status,results:[…]}`; an unfinished (running/cancelling) one also has `finished`, `tasks[].taskId` and `next_action`. Results preserve input order; a failed/blocked task does not cancel siblings. Finished batches release their execution closure; historical results remain queryable (up to 64 batches per session).
- Cancel aborts queued/running work and waits for cleanup/lock release; finished cancellation is harmless. Aborting an active start/continue also cancels the batch; a pre-aborted start admits nothing, a pre-aborted continuation cancels existing work. Aborting after return has no effect; aborting a cancel call does not interrupt cleanup.
- Missing information/decision/authorization returns blocked. Children never communicate with users and get the worker tool only when their task contract sets `allowDelegation: true` and the depth limit is not reached (see “Nested delegation”); the main Agent resolves blockers and reviews evidence/full diffs before delivery. No automatic retries. Scope changes require cancel, cleanup and a new complete contract.

## Isolation, paths and lifecycle

Prefer `new` when a short contract and paths suffice; use `fork` for dependencies on earlier decisions or investigations. Bundle tiny checks with the same objective and permissions, preserving independent parallel work and independent reviews. This is dispatch guidance, not a rewrite of submitted tasks or permissions.

`new` uses `--no-session`. `fork` snapshots the parent's active branch at batch admission, including finalized context/compaction/branch summaries but not unrecorded streaming output or inactive siblings. Queued tasks use that same snapshot, including for in-memory parents; parent entries/leaf/file are not mutated. Inherited sensitive history goes to the selected model. Each child gets a fresh private temporary session (0600), deleted on completion/start failure/timeout/cancel; SIGKILL can leave sensitive files. History never expands authority: the child's contract, write guard, delegation depth limit, `--no-skills` and `--no-context-files` remain in force.

**Same-model cache hint (local experiment)**: For Pi’s built-in OpenAI Codex endpoint, admission captures the observed default parent cache key. A matching `fork` uses this routing hint from its first turn onward, changing only the request body’s `prompt_cache_key`. Child session IDs, headers and WebSocket continuation state remain independent. No override for `new`, model mismatches, disabled caching or custom keys. Roles and tools can still split the prefix; a shared key does not guarantee hits. Compare uncached input, writes, cost and quality on similar tasks. To roll back, explicitly set `FORK_CACHE_ENV` to `undefined` in the child environment in `process.ts`.

- Write modes require `allowedPaths`, relative to `task.cwd`: `file.ts` is exact (including new files), `dir/**` covers descendants; the same applies to `forbiddenPaths`. Existing bare directories/trailing slashes are rejected before any task starts; whitespace matters. `relevantFiles` are read hints, possibly outside cwd, not write grants.
- Children explicitly load a module-local entry, independently of global settings or autodiscovery: intermediate levels granted `allowDelegation` and below the depth limit load the full Worker (write guard + scheduler tool), while leaves load only `guard-entry.ts`, which installs the write guard and cache hook but never the scheduler; duplicate loading is deduplicated per host. Missing or invalid task policy blocks edit/write.

### Nested delegation

`maxDepth` in `worker-settings.json` (integer 1–3, default 1 when omitted) limits delegation levels. The main session is depth 0 and each delegation adds 1. The default 1 lets only the main Agent delegate; 2 allows main → child → grandchild, with the grandchild as leaf. Out-of-range values invalidate the configuration: the main session publishes `worker.settings-invalid {message}` on startup/reload, dispatch returns blocked, and children retain the write guard without delegation.

- Per-task grant: a Worker registers the worker tool only when its task sets `allowDelegation: true` and its depth is below `maxDepth`; setting the field on a task that would be a leaf blocks the batch.

- Children inherit authority: a grandchild's edit/write must satisfy every ancestor's path policy as well as its own, so it cannot widen its parent's scope; read-only Workers (scout/review/advisor) cannot dispatch executors; a child task's preset cannot exceed its dispatcher's (normal cannot dispatch deep, deep may dispatch normal/deep).
- Slots, path locks and batch limits belong to each scheduling process, not a global pool: nested totals can reach the product of per-level limits, and a parent Worker keeps its own slot and locks while waiting for its child batch.
- Nesting adds cost, latency and information loss; Workers should prefer doing the work directly and delegate only clearly bounded, independently verifiable subtasks.
- Edit/write must satisfy lexical and canonical allowed paths; forbidden paths match both. Explicit alias prefixes work, but symlinks inside globs cannot expand scope. Conflict locks normalize cwd/symlinks/allowed paths; exclusions do not shrink locks. Read-only work conflicts with writers because its read set is undeclared.
- Shared Git worktrees, edit/write guards and path locks are **not a filesystem/bash sandbox or cross-window lock**. Preserve existing changes. Host-derived `changed_files` uses declared scopes for overlapping writers; risks report how many out-of-scope paths were filtered (origin unknown; check `git status`). Main Agent reviews the complete diff.
- Workers compare the union of paths Git reports as changed before and after a task, checking dirty status, worktree content and mode, and index object IDs, modes and conflict stages. A failed path listing, worktree file read or index read blocks startup or prevents a successful result at final validation. If Git resolves different worktree roots before and after the task (for example, if the task directory becomes a nested repository), changes cannot be compared reliably, so final validation reports unavailable evidence rather than combining paths across roots.
- Scheduler and child-process slots both use `maxConcurrentWorkers` at batch admission. Settings changes affect later batches only. The child-process slot is released before final validation; the scheduler slot and path locks remain held through cleanup and validation. Independent tasks can bypass queued work without overtaking earlier conflicts. Direct child-process calls bypass the session scheduler; no global cap spans callers or separate nested processes.
- The task deadline includes Git checks and validation, but the task signal does not immediately abort final Git evidence collection. The entire check gets about 2 seconds of grace from its start if already cancelled or timed out, or from cancellation or timeout during validation. Session shutdown can interrupt it. Command cleanup and synchronous hashing can add time; 2 seconds is not a hard return deadline. Missing evidence triggers a `risks` warning (possibly omitted under output limits). An empty `changed_files` list does not prove nothing changed.
- Unix cleanup uses bounded process-group TERM/KILL, including descendants after leader exit and auxiliary Git commands; parallel checks settle all siblings, and nonzero Git exits invalidate evidence. Windows terminates direct children only. Session shutdown/replacement/tree navigation cleans live work rather than resuming it; another session's runtime is unaffected.

## Settings and progress

Use optional UI `/worker_settings` or in-process capability settings APIs. `worker-settings.json` lives in the configured agent directory. Supply both normal/deep model routes: there is no portable default model ID, keyword routing, auto preset or manual flag. Runtime defaults: delegation depth **1**, concurrency **3**, timeout **900000 ms**, output **65536 bytes**. Thinking is exactly `off/minimal/low/medium/high/xhigh/max`, subject to model support; changing a model does not silently change thinking or downgrade it. Legacy max routing migrates; obsolete automaticDelegationEnabled is removed.

The former `fast` preset is removed: a task with `preset: "fast"` is rejected. Loading an older configuration file deletes `fast` and `overrides.*.fast` and writes the file back, while the settings save API rejects a configuration that still carries `fast`.

In the native `/worker_settings` UI, choose “模式覆盖” → a mode → “停用” (disable) or “启用” (enable), then save. Alternatively set `overrides.<mode>.enabled` in `worker-settings.json` (boolean, defaults to `true`). For example, when advisor quota runs out, add `"enabled": false` to your existing `advisor` object to keep its models and Thinking settings. This applies to both presets. A new batch containing a disabled mode is rejected in full; already admitted batches are unaffected.

Optional `overrides` replace a route per `mode × preset`, for example a different model for `review + deep`; combinations without an override use that preset's route, with no field-level inheritance. Tool parameters are unchanged: tasks still supply only `mode` and `preset`.

The file is strict JSON; comments below are illustrative only and not allowed in the real file:

~~~jsonc
{
  // Optional aliases. Names use letters, digits, _ and -. Each fixes both model and Thinking.
  "aliases": {
    "opus": "anthropic/claude-opus-5-5:medium",
    "astra-medium": "openai-codex/gpt-6.3-astra:medium",
    "astra-high": "openai-codex/gpt-6.3-astra:high",
    "fable-medium": "anthropic/claude-fable-5-2:medium",
    "fable-high": "anthropic/claude-fable-5-2:high"
  },
  // Both global routes are required
  "preset": { "normal": "opus", "deep": "astra-high" },
  // Optional per mode × preset; enabled defaults to true
  "overrides": {
    "review": { "normal": "astra-medium", "deep": "astra-high" },
    "advisor": { "enabled": false, "normal": "fable-medium", "deep": "fable-high" }
  },
  // Maximum delegation depth, default 1; 2 means main → child → grandchild
  "maxDepth": 1,
  "maxConcurrentWorkers": 3,
  "defaultTimeoutMs": 900000,
  "maxOutputBytes": 65536
}
~~~

Each alias names a fixed model and Thinking level. Reference it by name only: use `fable-medium` or `fable-high`, never `fable:high`. An alias cannot reference another alias or omit Thinking. When editing an aliased route’s Thinking, the settings menu uses a unique matching alias for the new level; otherwise it saves the full route.

Direct routes and alias definitions accept `provider/model:thinking`. Only a final suffix of off/minimal/low/medium/high/xhigh/max denotes Thinking, so `provider/model:free:high` keeps `:free` in the model ID. The object form `{ "model": "provider/model:high", "thinking": "medium" }` uses the ID verbatim.

Legacy forms still load: `version: 2`, top-level `normal`/`deep`, and model/thinking objects. Defining a preset both at top level and under `preset` is an error. Settings saves write the structure above without `version`, keeping alias references.
Saving checks the structure of all overrides, but only checks enabled overrides for model availability and thinking support exactly like the two preset routes, reporting fields such as `overrides.review.deep`; malformed overrides are rejected, never ignored. The native TUI "模式覆盖" menu adds, edits and clears overrides.

Every route runs in a Pi child process (`pi --mode json --print`); model is a `provider/id` from the model registry. The former external CLI backends (codex/claude) are removed: loading an older configuration deletes `backend: "pi"` from each route and writes the file back; any other backend value is reported and the file preserved, so change it to a Pi model and delete the field manually. The settings save API rejects any `backend` field.

When the configuration file is missing, settings opens an unsaved draft with empty model IDs and `off` thinking. Select available models and compatible thinking for both routes before saving; cancelling creates no file. Execution still requires complete routes. Existing malformed configuration is reported and preserved, never reset as a first installation.

Summaries of execution exceptions are sanitized and length-limited just like successful results. Field limits produce `truncated: true` and `omitted` counts (`.bytes`/`.keys` indicate text-byte/object-key clipping). Explicit failures and high-severity findings take priority. Further byte compression retains a truncation notice; use the existing Worker transcript viewer for full output.

Model-facing task results omit empty-array fields. Completed `execution` keeps only non-empty `warnings`, otherwise it is omitted; blocked/failed keep the full `execution`. Executors always include `changed_files`. Read-only tasks list files only when Git observed changes. The host adds no `recommended_next_action` placeholder; failure guidance lives only in `failure.next_action`. UI details keep the full result (model, thinking, usage, file lists).

`worker:v1` (discovered via this module's `capabilities.ts`/`api.ts`) exposes `getSettings/getModels/saveSettings/getSession/readTranscript`. Detached session `lookup/history` snapshots and `subscribe` events (`changed/history/batch/closed`) belong only to that session; unsubscribe on close/replacement. Discover at use time; observers cannot block cleanup or own execution.

## Third-party UI

Discover extension-source `worker_settings` and `pi-ui-rpc` before sending them; missing commands/capabilities disable their entries. Do not send unknown slash commands (they may become model input). There are **no worker.start, worker.cancel, worker.settings.get or worker.settings.save RPC methods**. Worker is an Agent tool, not /worker; Pi abort is not a per-batch API.

Initial and progress `onUpdate` calls (`tool_execution_update.partialResult.details`) carry a lightweight `worker-ui` card. `objective` is always `""`; `task.result`, `payload` and `controlErrors` are absent. The card keeps titles, status (including finished tasks), phase, timing, model and preset metadata, usage and `transcript` references. Each task's `activities` is empty or contains only its last activity. Its `label` and `detail` are sanitized before taking the first line, capped at 384 UTF-8 bytes each. Example:
~~~json
{"kind":"worker-ui","batchId":"batch-1","originToolCallId":"call-1","revision":3,"snapshotAt":1730000001000,"startedAt":1730000000000,"limit":2,"total":1,"completed":0,"tasks":[{"index":0,"mode":"scout","title":"Project overview","objective":"","status":"running","requestedPreset":"normal","sessionMode":"fork","attempt":1,"phase":"Waiting for a slot","phaseCode":"waiting_slot","activities":[],"toolCalls":0,"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"contextTokens":0,"turns":0},"transcript":{"version":1,"id":"11111111-1111-4111-8111-111111111111"}}]}
~~~

`tool_execution_end.result.details`, historical `toolResult.details`, `worker-snapshot-v1` entries and session `lookup` retain their usual sanitized snapshots, including objectives, bounded activity history and available results and control errors. Do not clear existing details with live placeholders.

Use `kind=worker-ui`, batchId/originToolCallId/revision, never labels, to merge active-branch latest snapshots (`worker-snapshot-v1` custom entries carry them in data). Ignore stale revisions/abandoned branches. Task status is queued/running/completed/blocked/failed; use stable phaseCode (including cleanup, cancelling, timed_out), not translated phase text. `waiting_slot` means waiting for a child-process slot, not the scheduler queue; `slot_acquired` confirms the slot, not process startup. Unknown codes remain displayable; unknown details fall back to generic tools. Timestamps are epoch ms; freeze history at snapshotAt/finishedAt. Activities/usage are bounded summaries, not full transcripts. Original cards own progress/controlErrors; continue/cancel cards are empty, unknown-batch errors remain visible. Rendering failures cannot strand execution.

### Settings transaction

After discovery:
~~~json
{"id":"settings-open","type":"prompt","message":"/worker_settings"}
~~~

~~~json
{"type":"extension_ui_request","id":"settings-1","method":"input","title":"pi-goui:worker-settings:v1","placeholder":"{\"config\":{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxDepth\":1,\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536},\"original\":{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxDepth\":1,\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536},\"models\":[{\"id\":\"provider/model\",\"thinking\":[\"off\",\"low\",\"medium\",\"high\"]}]}"}
~~~

Parse placeholder: config is draft, original is committed baseline, models lists exact IDs/thinking choices; error is optional. Example model IDs are placeholders, not defaults. Return the **whole config JSON string**, not a wrapper. config may carry `overrides`: a response omitting that key keeps the existing overrides, a response including it is authoritative:
~~~json
{"type":"extension_ui_response","id":"settings-1","value":"{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxDepth\":1,\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536}"}
~~~

~~~json
{"type":"extension_ui_response","id":"settings-1","cancelled":true}
~~~

RPC config is expanded: version=2 and normal/deep are model/thinking objects; routes referencing an alias also carry `ref` (e.g. `"opus"`, `"astra-medium"`), and config may carry `aliases`. Round-tripping them keeps aliases on save; `ref` must match the expanded model/thinking. No other top-level fields are accepted beyond those shown and optional `overrides` and `aliases`. Integer ranges: concurrency 1–16, delegation depth 1–3, timeout 1000–3600000 ms, output 8192–1048576 bytes. Backend schema/model/thinking and atomic save remain authoritative; UI must not directly write settings. Invalid submissions reopen with a new id and error {code,field?,model?,thinking?,message?}; retain draft, replace request id. Codes: invalid-config/invalid-number/model-unavailable/thinking-unsupported/save-failed. Changed successful saves notify `pi-goui:event:v1:` + {"name":"worker.settings-saved","data":{}}; unchanged saves do not. Command failure may notify worker.settings-error {message}; ordinary prompt response is command acknowledgment, not config.

### Read-only transcript RPC

Only use the host task's opaque `transcript:{version:1,id:UUID}`, never model-provided paths. Optional incomplete/error flags are size_limit/io_error/protocol_error.
~~~json
{"id":"rpc-1","type":"prompt","message":"/pi-ui-rpc {\"id\":\"read-1\",\"method\":\"worker.transcript\",\"params\":{\"descriptor\":{\"version\":1,\"id\":\"11111111-1111-4111-8111-111111111111\"}}}"}
~~~

Outer rpc-1 acknowledges the command. A separate extension_ui_request/method notify carries `pi-ui:rpc:v1:` plus:
~~~json
{"id":"read-1","result":{"cursor":"22222222-2222-4222-8222-222222222222","reset":true,"records":[{"type":"worker_transcript_header","version":1,"id":"11111111-1111-4111-8111-111111111111","cwd":"/project","entries":[]},{"type":"message_end","message":{"role":"user","content":"Inspect the project","timestamp":1730000000000}},{"type":"worker_transcript_end","status":"completed","complete":true}],"more":false,"partial":false}}
~~~

Correlate inner read-1, not notification id. Next params are `{descriptor:{version:1,id:"…"},cursor:"RETURNED_CURSOR"}`. Backend validates UUID/version/paths and cursor; never invent offsets/cursors or reuse one across recordings. Reads are capped at 4 MiB; cursor state expires after five idle minutes and may reset after reload/eviction.
- reset:true discards prior replay state before applying ordered JSON-object records. Header carries version/id/cwd/entries; apply subsequent normal Pi events. New entries are empty; old inherited entries remain readable but hidden from this task's view.
- more:true means bytes already remain: continue promptly; more:false is not completion. Poll with bounded delay only while needed. partial:true means the backend retained an incomplete LF-delimited line, not an event. Stop on terminal record, viewer closure or owner backend/session change.
- Errors are {id,error:{code,message}}: unavailable/invalid-transcript/transcript-not-found/transcript-permission/transcript-read-failed/response-too-large. Preserve rendered messages and label gaps; fall back to task snapshots, **not local private-file reads**. Retry explicitly, not indefinitely. Closing/cancelling a viewer never cancels the worker.

## Recording privacy and retention

Logs are separate append-only UTF-8/LF event files, **not native sessions**: never pass them to --session, resume them or open with another writing Agent. Root is `path.join(path.dirname(agentDir()),"worker-transcripts")` (usually ~/.pi/worker-transcripts); agentDir uses PI_CODING_AGENT_DIR or SDK getAgentDir. UUID logs are exclusively created 0600 in a 0700 root; symlink roots/files/escapes are refused. Private permissions are not encryption.

Only task-produced user/assistant/tool messages (including full arguments/results/images/deltas and lifecycle/retry/compaction/custom events) are retained, not inherited fork history, system prompts or environment dumps. New headers have entries:[] in both modes. Missing SDK user events get one exact-task-prompt fallback before output/termination: intended input is not proof a failed spawn executed it. Unknown diagnostics are not another protocol; malformed JSON marks incomplete. Split UTF-8 and partial LF tails must not be treated as whole events.

Terminal status is completed/failed/cancelled/timed_out/incomplete; complete:true means recording finished, not task acceptance. Missing terminal record may mean running or interrupted, never success. Latest terminal marker/descriptor error wins after flush failure. Ordered bounded synchronous writes avoid an unbounded queue, fsync on normal finish; recording IO errors never fail/cancel the worker. Each log caps at **64 MiB** with terminal reserve; stopping reports size_limit rather than silently presenting full history.

Logs survive completion/cancel/session changes. Reader falls back to old agentDir()/worker-transcripts **only on ENOENT** of new root/file, never unsafe/unreadable/malformed data; once a cursor opened the new copy, deletion cannot replay an old same-ID copy. Legacy logs are neither moved/deleted nor counted in the new budget. Missing descriptors cannot be reconstructed; viewers tolerate removed files.

Retention is a **10 GiB soft budget** over regular UUID JSONL files: at/below budget keep all regardless of age/count; above it remove eligible completed/dead-owner logs oldest mtime first (UUID tie-break), rechecking identity/activity. Start/finish requests asynchronous bounded scans; persistent 0600 .retention.lock mtime throttles attempts for 24 hours, including failed scans. No daily expiry, periodic daemon or full-log scans (legacy tails at most 4 KiB). Expired lock takeover is best effort, not distributed coordination.

Exclusive UUID.active markers protect live hosts until execution finishes, even after recording caps. PID plus Linux boot/start identity guards PID reuse; other platforms conservatively retain reused live PIDs. Host finally releases/finishes leases on errors/cancel; dead owners can be reclaimed later, malformed/unverifiable markers retain space. Orphan inactive leases are cleaned; markers protect deletion, never block new tasks/viewers. SIGKILL may leave residue; cleanup only deletes logs when over budget, avoids symlinks/unknown names, and may remain over budget while active/uncertain data is protected.
