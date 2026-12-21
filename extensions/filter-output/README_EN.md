# Sensitive Tool-Result Filtering

[中文](README.md)

Masks selected sensitive text in tool results (including failures) and hides whole successful read results for designated sensitive files. It does not change execution, user input, or files on disk, and is not a complete data-loss prevention system.

## Installation

Copy both complete directories and preserve their relative layout. Helpers are included; no shared directory, node_modules, build, or author configuration is needed. Pi supplies SDK dependencies.

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extension
mkdir -p "$DEST/filter-output" "$DEST/ui/filter-output"
cp -R "$SRC/filter-output/." "$DEST/filter-output/"
cp -R "$SRC/pi-ui/filter-output/." "$DEST/ui/filter-output/"
pi --no-extensions -e "$DEST/filter-output/index.ts" -e "$DEST/ui/filter-output/index.ts"
~~~

Alternatively register from your own entry, without separately loading the UI entry:
~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/filter-output/index.ts";

export default function (pi: ExtensionAPI) {
  registerUI(pi);
}
~~~

Filtering is UI-independent; only notices require the adapter. There is no configuration file, dedicated tool, slash command, or remote method.

## Scope and limitations

- read paths support both `/` and `\` separators. Matches for .env/.env.*, .dev.vars*, secret(s).json/yaml/yml/toml, or credentials-prefixed filenames replace the entire content with a safe placeholder and publish filter.redacted; original line structure is not retained. Reading .env.example skips whole-file hiding but still applies text masking; not every path ending in example is exempt from whole-file hiding.
- All tool results—including failures, ordinary read, bash, and other tools—apply heuristics to text blocks for selected key prefixes, token/password assignments, database credentials, private keys, and similar patterns. Non-text blocks are preserved; changed text produces a replacement result but no dedicated fact.
- Prefix rules include `sk-proj-`, `sk-svcacct-`, and `github_pat_`. In ordinary JSON, double-quoted `api_key` (also `apiKey` and `api-key`), `secret`, `token`, `password`, `passwd`, and `pwd` string fields are also masked by length (at least 20 characters for API keys, 8 for the others). Field names, quotes, and separators are preserved.
- MongoDB (including +srv), PostgreSQL, MySQL, and Redis password matching stays within the same line’s `user:password@host` section. It does not search paths, queries, or fragments for an `@`. Percent-encode whitespace and delimiters such as `/`, `?`, `#`, and `@` in credentials.
- Every complete 64-digit hexadecimal value in tool results (bare or prefixed with 0x/0X, case-insensitive) is replaced with [WEB3_PRIVATE_KEY_REDACTED], regardless of field name. Since shape alone cannot distinguish private keys, this policy intentionally also masks public transaction/block hashes, topics, bytes32, and SHA-256 digests. Only user-sent messages pass through unchanged: this extension registers only tool_result and never processes or rewrites user messages. Values echoed back by a tool are still masked as tool output.
- Unknown formats, images, and non-text data are not guaranteed coverage, and ordinary text may be misclassified. Raw data may remain on disk, in archives, or in other logs. This does not replace authorization, access control, credential rotation, or manual review.

[index.ts](index.ts) is authoritative. Frontends must not rerun masking or try to restore text.

## Filter notifications

[pi-ui](../pi-ui/README_EN.md) uses a standard Pi notification when a file result is hidden. In-process extensions can observe `filter.redacted` on `pi:frontend-event:v1`. Treat `data.path` as potentially private; the event carries neither file contents nor a recovery handle.

See [pi-ui](../pi-ui/README_EN.md) for common boundaries. This event only reports a hidden sensitive-file result, not proof that all results are completely redacted.
