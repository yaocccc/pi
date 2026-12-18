# Persistent Reasoning

[中文](README.md) · [Extension guide](../README_EN.md)

With this extension enabled, **`max` on GPT-6.3 Astra** (`gpt-6.3-astra` via `openai` or `openai-codex`) means [Persistent Reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning), not fixed reasoning effort. The model can finish early, but may use more time and quota than ordinary `max`. Other models, providers and levels are unchanged.

## Enable or revert

Included in the full package. For standalone use, copy this directory to `~/.pi/agent/extensions/persistent-reasoning/`. No `pi-ui` required. Do not load it twice. To try it once:

```sh
pi --no-extensions -e /path/to/repository/extensions/persistent-reasoning/index.ts --model openai/gpt-6.3-astra --thinking max
```

Pi's selector, shortcuts, settings, Workers and third-party UI/RPC still use `max`. No extra command or switch. **Existing Astra `max` settings also activate this behavior**, including Workers that load the extension. Worker timeouts are unchanged; forks do not inherit the parent's timing items.

To restore ordinary `max`, disable this extension in `pi config` or remove its standalone entry. Run `/reload` in native Pi or restart the RPC backend. Start a fresh task if possible. Select `xhigh` to avoid persistent mode temporarily.

## Requests and continuation

- Only foreground Responses requests are rewritten. The extension keeps Pi's providers, removes fixed `reasoning.effort` (including Pi's effort updates in history), sets `reasoning.experimental.persistent.deadline: "24h"` and adds the hosted `clock`. SoL-Pi background summaries bypass this rewrite. Cache warming stops in this mode.
- Requests use `store: false` and include encrypted reasoning. Local assistant messages preserve output ordering for replay. Tool continuations and reconnects reuse Pi's tool results and active branch. After rolling compaction the extension restores timing and encrypted reasoning from the unfinished task, not summarized tool calls. Session files may grow; treat them as sensitive.
- The server sets a **per-turn limit** of 24 hours, including time waiting for tools. This is not a new window per request. The extension never renews it automatically, runs Pi after exit, or silently falls back on expiry or backend rejection.

This Responses API feature is in **beta**. Offline Pi 1.10.0 checks covered simulated SSE tool continuation for both providers and Codex WebSocket replay on reconnect. Compaction changes the input prefix, so the server may discard replayed encrypted reasoning (`prefix_mismatch`). Codex availability and server-side cutoff preservation after compaction are unconfirmed with live credentials. Check the returned `reasoning_deadline.deadline` for the actual cutoff.
