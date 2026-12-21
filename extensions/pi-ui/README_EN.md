# Pi UI Adapter and Capability Boundaries

[中文](README.md) · [Installation and module index](../README_EN.md)

Optional adapter for native tool rendering, questionnaires, settings menus, notifications, and refresh. Load index.ts for the whole package; for standalone copies, use pi-ui/<module>/ as documented by the capability README. Do not assume copying the whole pi-ui directory alone is sufficient: its aggregate entry still imports sibling capabilities/shared.

## Ownership and in-process interfaces

- Capabilities own execution, authoritative validation, configuration persistence, cancellation, request lifecycles, history, and structured state. They must not import pi-ui/pi-tui, call ctx.ui, or register renderers.
- UI consumes interfaces and adds presentation with `pi.registerToolRenderer`, without replacing tools or execute.
- Each module's capabilities.ts uses `registerCapability/getCapability` over the host event bus `pi:capability:discover:v1`, with no module-global registry. Discovery is on demand and load-order independent. These are in-process methods.
- Capability-owned frontend.ts files publish `pi:frontend-event:v1` facts as `{context,event}`, without checking frontend identity. Facts are detached, deeply read-only snapshots with an immutable ownership envelope; the live host context retains its identity and is not frozen. Observer failures must not affect business outcomes. UI owns wording/notifications; successful-save facts follow backend persistence.
- shared and pi-ui/shared provide maintenance templates/compatibility aggregation for discovery, events, session policy, and token helpers; copies ship with modules. Primary/Worker execution policy is explicit, not inferred from hasUI.

| Capability | Interface and ownership |
| --- | --- |
| `ask-question:v1` | [api.ts](../ask-question/api.ts): ask/pending; capability owns FIFO, cancellation, validation |
| `ask-question.interaction:v1` | Same API: UI implements supports/ask, receives questions/cancellation, returns untrusted answers |
| `worker:v1` | [api.ts](../worker/api.ts): session snapshots/history/subscriptions, settings/models/save, background stop, bounded recording reads |
| `codex-fast` | [api.ts](../codex-fast/api.ts): supported tiers/get/save; codex-fast:changed reports successful persistence |

Without an interaction adapter, questionnaires return unavailable and unanswered questions—not fabricated cancellation or consent. Questionnaire UI owns editor occupancy/closing; Worker supplies detached snapshots while UI owns refresh timers. On session close/replacement, unsubscribe and clear timers/pending requests; never deliver an old owner's result to a new page.

`/worker_settings`, `/worker_stop` and `/codex-fast` are UI commands, not capability entries. Other hosts may consume in-process services without imitating menus. Authoritative validation and private storage must remain in the backend. Worker settings shape validation, error types, and recording DTOs belong to api.ts. UI may precheck shape, but saveSettings still authoritatively verifies models/thinking and persists; UI must not import config.ts/settings.ts storage implementations.

## Interactions

- The TUI uses a custom questionnaire. In Pi’s RPC mode, standard `select` and `input` dialogs collect answers one question at a time. When review is requested, `confirm` shows a summary before submission.
- Worker and Codex settings use standard Pi menus. `ctx.ui.notify` displays human-readable messages that require no parsing.
- `sessionActivities` queries background activity in-process. `readTranscript` and `applyLevel` are likewise available only through in-process capabilities.

## Extension work and verification

Define a new capability's own interfaces/facts before adding its UI adapter; execution, authorization, and persistence stay in the backend. See the [extension overview](../README_EN.md#update-uninstall-and-maintain) for development/test commands. Boundary changes require checking native TUI, standard Pi RPC, and no-UI paths—not just rendering snapshots.
