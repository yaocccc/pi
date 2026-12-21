# Automatic Session Naming

[中文](README.md)

Names primary sessions in the background as soon as a user message is sent, without waiting for the assistant, subject to a cooldown; does not run in Workers. The capability owns naming, model calls, and session writes; UI only presents successful facts.

## Installation

Copy both complete directories and preserve their relative layout. Helpers are included; no shared directory, node_modules, build, or author configuration is needed. Pi supplies SDK dependencies.

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extension
mkdir -p "$DEST/autoname" "$DEST/ui/autoname"
cp -R "$SRC/autoname/." "$DEST/autoname/"
cp -R "$SRC/pi-ui/autoname/." "$DEST/ui/autoname/"
pi --no-extensions -e "$DEST/autoname/index.ts" -e "$DEST/ui/autoname/index.ts"
~~~

Alternatively register from your own entry, without separately loading the UI entry:
~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/autoname/index.ts";

export default function (pi: ExtensionAPI) {
  registerUI(pi);
}
~~~

The capability can name sessions without UI; notifications require its adapter. There is no dedicated tool, slash command, or remote method.

## Configuration and privacy

autoname.json in the current Pi agent directory accepts these fields. Missing or unreadable files use defaults without creating or rewriting the configuration:
~~~json
{"enabled":true,"notify":true,"cooldownSeconds":600,"model":"auto","reasoning":"minimal"}
~~~

- model="auto" uses the current session model; alternatively select a configured provider/model. Without a provider, resolution tries a unique model-name match. Supply your own credentials.
- reasoning accepts minimal/low/medium/high/xhigh/max.
- cooldownSeconds runs from the start of the latest naming attempt on the current branch, even if it failed. Messages during cooldown skip text extraction and new requests without extending the window. The next user message after expiry can trigger another attempt. Set to 0 to disable cooldown.
- The model decides whether to rename the session, aiming for a Chinese title of 10 characters or fewer. Manual names are preserved, and stale results are discarded after branch or turn changes.
- Naming reads current-branch context, calls a model, and may incur extra charges. notify=false only hides notices; use enabled=false to stop naming requests.
- Missing models/credentials or naming failures do not block normal conversation. The capability persists names and attempts without accessing terminals, toasts, or editors.

## Name notifications

With `notify` enabled and the [pi-ui](../pi-ui/README_EN.md) adapter loaded, Pi displays a standard notification after the session name is saved.

In-process hosts may subscribe to pi:frontend-event:v1, filtering {context,event} by event.name="autoname.renamed". Correlate ownership through context and unsubscribe on unload. Facts follow persistence; observer failures do not change naming outcomes. Without an adapter, retain standard session-name display. Do not read autoname.json from the frontend.

See [config.ts](config.ts), [helpers.ts](helpers.ts), and [index.ts](index.ts) for naming/configuration boundaries, and [pi-ui](../pi-ui/README_EN.md) for common UI rules.
