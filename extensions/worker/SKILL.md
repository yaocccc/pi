---
name: worker-orchestration
description: Worker delegation, Normal/Deep routing, parallelism, scope, review and acceptance.
---

Only the main agent delegates. It may handle simple tasks itself. Bundle small checks with the same goal and permissions. Keep independent reviews and differing permissions separate. Parallelize independent tasks. Protect user changes.

## Routing

Honor user choices. `sessionMode` and `preset` are required per task.

- `new`: for self-contained tasks or sensitive/redundant history. Minimize context.
- `fork`: for relevant history (branch snapshot at enqueue). Avoid repetition.

Mix freely. Shared workspace, no extra authority.

Difficulty, not file count:
- `normal` (if unsure): search, mechanical edits, routine development, fixes, refactoring, tests and reviews.
- `deep`: unclear causes, concurrency/consistency, resource lifetimes, complex architecture or key reviews.

## Contract

`mode` (independent of `preset`):
- `planner`: consult for material uncertainty, major tradeoffs, unclear causes or failed fixes. May return research alone. Don't replan clear solutions.
- `executor`: implement, fix, run or add tests. Requires nonempty `allowedPaths` even for tests alone.
- `reviewer`: independently review, reproduce, verify and advise; never fix. For independent judgment or high-risk acceptance, not by default.

Planners/reviewers have all basic tools, including edit/write/bash. Prompts alone forbid direct/indirect workspace or Git changes, including test/build side effects. Run experiments, builds, tests and repros in external temp dirs; clean up.

For both `new` and `fork`, explicitly pass applicable user prohibitions, authorization boundaries and required acceptance criteria. Never rely on history.

`objective`: goal. `acceptanceCriteria`: checks and reporting. Optional `context`; `relevantFiles` grants no writes. Workers don't auto-load skills or project context files. Pass standards or paths.

`allowedPaths`/`forbiddenPaths`: exact files (even new) or `dir/**` relative to task.cwd. No bare directories or `dir/`; missing bare paths count as files. Executor: edit/write path checks; bash prompt-only.

Batch by `after` (1-based prerequisites). Drop it before dispatch, add `preset` and `sessionMode`, check cwd/paths.

## Batches

One open batch/session; repeat starts return `activeBatchId`. Send 1-12 parallel `tasks`; failures don't cancel peers.

Parallelize reads. Serialize reads vs writes, dependencies, shared interfaces and generated files. Locks cover cwd-relative allowedPaths and real symlink targets regardless of forbiddenPaths. Keep aliases in bounds; explicit alias prefixes work. Check bans on both paths.

`overrides.<mode>.allowBackground` (independent of `enabled`) defaults off for executor, on for planner/reviewer. One denial rejects the whole background start. Use sync instead and for dependencies. Collection/cancel unaffected.

`worker({tasks, background:true})` returns batchId immediately. Normal turn end preserves work. Hidden completion queues if busy, wakes if idle. On notice or need, `worker({batchId})` waits and collects once. Don't poll.

Active main-run abort cancels detached running/queued work. Idle abort emits no run event; users issue `/worker_stop` via pi-ui and wait for cleanup. Wait/cancel suppress pending wakes. `worker({batchId, cancel:true})` or interrupted wait cancels and awaits cleanup. Session exit/switch cleans up; no recovery. Fixed deadlines. Hold slots/locks through cleanup and checks. Locks don't bind main: never write in background Executor scope. Cancel and collect before scope/permission changes.

Missing facts, decisions or authority: Workers return `blocked` and release resources. Main uses `ask_question` as needed before a new contract. No auto-retry or inferred authority.

## Acceptance

Set review baseline, scope, requirements and standards. One reviewer for requirements and engineering; split only for high risk. Verify evidence, location, trigger, impact, attribution and limits. Only Executors may write projects; fix confirmed issues only.

Check evidence, blockers, overreach, unparsed output and `truncated`/`omitted`. Get missing key evidence; never dispatch partial plans or claim unproven success. blocked/failed aren't success. Review completion isn't approval.

`changed_files`: host Git delta, scope-limited for background tasks or possible write overlap. Empty doesn't prove no changes. Main checks full batch diff.

[README](README.md)
