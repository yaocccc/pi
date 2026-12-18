# Pi Coding Agent Configuration

[中文](README.md)

Personal [Pi Coding Agent](https://pi.dev) configuration and optional extensions—not a general-purpose distribution. Reusable components do not require replacing your `~/.pi/agent` or copying the author's models, credentials, or root configuration.

## Getting started

- **UI frontend**: this repository no longer ships a frontend; the UI is now the independently maintained [Mogu](https://github.com/yaocccc/mogu). See its repository for installation, usage, and verification.
- **Optional capabilities**: follow the [extension guide](extensions/README_EN.md) for the whole package, or a module README to copy its capability/UI directory pair. Do not register code that Pi already discovers automatically.
- **Keep your own settings**: do not copy this repository's settings, models, or authentication configuration. Extensions have local machine privileges; review their source before running them.

Native Pi's `/reload` reloads extensions; when using an RPC frontend, extension changes require restarting the backend.

With [persistent-reasoning](extensions/persistent-reasoning/README_EN.md) loaded, `max` on GPT-6.3 Astra (`gpt-6.3-astra`) via `openai` or `openai-codex` uses Persistent Reasoning (up to 24 hours) instead of fixed effort. `openai` uses the official hosted protocol; `openai-codex` uses client-side injection and needs a valid Codex model cache, otherwise it keeps native `max`.

## Documentation

| Need | Guide |
| --- | --- |
| Install, select, or maintain extensions | [Extension overview and module index](extensions/README_EN.md) |
| Use questionnaires, Worker, Codex Fast, or SoL-Pi | Each module README linked from the overview owns its configuration, protocol, and safety limits |
| Build a third-party UI | [Capability boundaries and RPC bridge](extensions/pi-ui/README_EN.md), plus module protocols |
| Regress the whole repository | [Complete extension tests](extensions/README_EN.md#update-uninstall-and-maintain); start with isolated environments and fake backends |
| Use or modify the UI frontend | [Mogu](https://github.com/yaocccc/mogu) (separate project) |
| Understand Agent working rules | [Engineering rules](AGENTS.md), [Worker orchestration skill](extensions/worker/SKILL.md) |

Root `settings.json`, `keybindings.json`, and module configurations are personal examples; consult the relevant guide and source for defaults and supported options. Tool names are not slash commands; never send an undiscovered command as a model prompt.

## Data and safety

- Keep credentials, model keys, sessions, and memories in ignored local files. Prefer environment-variable references for custom model secrets; see [Pi model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md).
- `.gitignore` does not protect tracked files. Before publishing, inspect `git status --short --ignored` and `git diff --cached`. Remove exposed content and rotate leaked secrets.
- Worker path checks are not a shell/filesystem sandbox. The parent Agent must inspect actual diffs, existing changes, and verification evidence rather than trust summaries alone.
- Autonaming and online compaction send context to models and may incur extra charges. Confirm recipients before enabling them.
- Output filtering is heuristic. Worker recordings and SoL-Pi archives may contain raw sensitive data; they are not necessarily redacted or encrypted. Their module guides own retention and cleanup rules.
