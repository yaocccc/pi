---
name: worker-orchestration
description: Worker delegation, Normal/Deep routing, parallel tasks, scope, review, rework and acceptance.
---

Only the main agent delegates. It may handle simple tasks itself. Bundle small checks with the same goal and permissions. Keep independent reviews and differing permissions separate. Parallelize independent tasks. Protect user changes.

## Routing

Choose per task; honor user choices. `sessionMode` and `preset` are required; no auto.

- `new`: prefer if self-contained or history is sensitive or redundant. Minimize context.
- `fork`: if history matters, use the branch snapshot at enqueue. Omit repeated context.

Mix freely. Both share the workspace; neither grants authority.

Difficulty, not file count:
- `normal` (if unsure): search, mechanical edits, routine development, fixes, refactoring, tests and reviews.
- `deep`: unclear causes, concurrency/consistency, resource lifetimes, complex architecture or key reviews.

## Contract

`mode` (independent of `preset`):
- `planner`: consult for material uncertainty, major tradeoffs, unclear causes or failed fixes. May return research alone. Don't replan clear solutions.
- `executor`: implement, fix, run or add tests. Requires nonempty `allowedPaths` even for tests alone.
- `reviewer`: independently review, reproduce, verify and advise; never fix. For independent judgment or high-risk acceptance, not by default.

Planners/reviewers have all basic tools (edit/write/bash included). Only prompts forbid direct/indirect workspace or Git changes, even command/script/build/test side effects. Use temp dirs outside the project for experiments, tests, builds and reproduction; clean up.

For both `new` and `fork`, explicitly pass applicable user prohibitions, authorization boundaries and required acceptance criteria. Never rely on history.

`objective`: goal. `acceptanceCriteria`: verification commands and report requirements. `context` optional; `relevantFiles` grants no writes. Workers don't auto-load skills or project context files. Give required standards or paths.

`allowedPaths`/`forbiddenPaths`: exact files (even new) or `dir/**` relative to task.cwd. No bare directories or `dir/`; missing bare paths count as files. Executor: edit/write path checks; bash prompt-only.

Batch by `after` (1-based prerequisites). Drop it before dispatch, add `preset` and `sessionMode`, check cwd/paths.

## Batches

One open batch per session; repeat starts return `activeBatchId`. One `tasks` array (1-12) for parallel work; failures don't cancel peers.

Parallelize reads. Serialize reads vs writes, dependencies, shared interfaces and generated files. Write locks use cwd, all allowedPaths and real symlink targets; forbiddenPaths never narrow locks. Keep internal aliases in bounds; explicit alias prefixes work. Check bans on original and real paths.

Wait for dependencies. Otherwise `worker({tasks, background:true})` immediately returns batchId and running; continue or end the turn. Hidden completion notices queue if busy, wake if idle. On notice or need, `worker({batchId})` awaits and collects the batch once. No polling. Wait/cancel suppresses notices.

Background tasks survive main interrupts after launch returns. `worker({batchId, cancel:true})` or interrupting a wait cancels and awaits cleanup. Session exit/switch cleans up; no later recovery. Fixed deadlines. Keep slots and locks through cleanup and checks. Locks don't bind main: never write in background Executor scope. Cancel and collect before changing scope or permissions.

Workers lacking required facts, decisions or authority return `blocked` and release resources. Main uses `ask_question` as needed, then issues a new contract. No auto-retry or inferred authority.

## Acceptance

Set review baseline, scope, requirements and standards sources. One reviewer checks requirements and engineering; split only for high risk. Verify evidence, location, trigger, impact, attribution and coverage limits. Delegate project writes only to Executors; fix only confirmed issues.

Check evidence, blockers, overreach, unparsed output and `truncated`/`omitted`. Get missing key evidence; never dispatch partial plans or claim unproven success. blocked/failed aren't success. Review completion isn't approval.

`changed_files`: host-observed Git delta, limited to declared write scope for background tasks or possible write overlap. Empty doesn't prove no changes. Main must check the full batch diff.

[README](README.md)
