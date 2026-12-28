# Codex Fast capability

[中文](README.md) · [Installation](../README_EN.md)

## Copy just this capability and its UI

Copy these **two complete directories**, keeping the relative layout below. No `shared/`, whole repository, top-level `pi-ui/index.ts`, or build step is required. Thin support code is already included.

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/codex-fast" "$DEST/ui/codex-fast"
cp -R "$SRC/codex-fast/." "$DEST/codex-fast/"
cp -R "$SRC/pi-ui/codex-fast/." "$DEST/ui/codex-fast/"
~~~

**Native Pi, explicit entry points:**

~~~sh
pi --no-extensions -e "$DEST/codex-fast/index.ts" -e "$DEST/ui/codex-fast/index.ts"
~~~

**Or register native UI yourself**, for example in `$DEST/my-ui.ts`:

~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/codex-fast/index.ts";
export default function (pi: ExtensionAPI) {
  registerUI(pi); // does not register/replace the capability
}
~~~

Load the capability and `my-ui.ts` instead of the UI entry above; do not load both registration paths or the whole-package adapter too. With automatic capability discovery, only add the UI registration. Without this UI, the capability still owns execution/validation; unsupported interactions must remain unavailable, never implicit consent.

With the [pi-ui](../pi-ui/README_EN.md) adapter loaded, use `/fast [normal | fast | ultrafast]` to set and save a level directly. `/fast` is equivalent to `/fast fast`.

Use `/codex-fast` or `/codex_settings` to open Pi’s standard selection menu. Selecting a level saves it; cancelling leaves the configuration unchanged.

Pi 1.5.2 supplies the SDK, `pi-tui` and `typebox`; you do not need this repository's `node_modules` for these two directories. Use your own authentication, models and capability settings; copying source is not configuration. Keep directory names/layout as shown, or adjust imports yourself.

## Configuration and interface

The capability owns validation, legacy `fast`/`ultrafast` boolean migration, atomic persistence and provider-request `service_tier` mapping. It defaults to normal and leaves unrelated providers unchanged. Supply your own authentication and models.

`codex-fast.json` lives in the current Pi agent directory, in the format `{"level":"fast"}`, supporting normal / fast / ultrafast. Only requests with provider=openai-codex, api=openai-codex-responses, and a non-array object payload are affected: normal leaves the payload unchanged (including any existing service_tier); fast uses priority; ultrafast uses ultrafast only when the model ID ends with `astra` (case-sensitive, e.g. gpt-6-astra), falling back to priority for other models. The display always reflects the configured level.

Discover the `codex-fast` service with `getCapability<CodexFastService>(pi, CODEX_FAST_CAPABILITY)`:

The configuration file is read only when the extension starts. Setting a level updates the current process immediately and saves the default for future starts, without changing other running processes' displays or requests. The last successful save determines the next startup default.

- `getConfig()` returns a detached snapshot of process-local state without rereading the file.
- `levels` is an immutable list of supported levels.
- `setLevel(unknown)` validates and atomically saves, returning detached state; invalid levels throw `invalid-level`, and persistence failures do not update committed memory.
- Successful writes publish `codex-fast:changed` with `{level}`.
- Optional `applyLevel` changes the current process level without persisting it or publishing a save event.

## In-process example

~~~ts
import { getCapability } from "/path/to/my-extensions/codex-fast/capabilities.ts";
import { CODEX_FAST_CAPABILITY, CODEX_FAST_CHANGED, type CodexFastService } from "/path/to/my-extensions/codex-fast/api.ts";
const service = getCapability<CodexFastService>(pi, CODEX_FAST_CAPABILITY); // "codex-fast"
if (service) {
  const choices = service.levels;
  const current = service.getConfig(); // {level}; process-local state
  const committed = service.setLevel("fast"); // validates and may throw
}
const unsubscribe = pi.events.on(CODEX_FAST_CHANGED, config => {
  // config is {level}; update your view, never write the file here.
});
~~~

These functions and events are local to the Pi process. Look up the service at use time to tolerate load order; absence means unavailable. Remove listeners when the adapter is disposed.
