// Maintainer-only: checked-in support makes each capability/UI pair copyable.
// Consumers copy directories as-is; no generation, install hook or shared/ needed.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const modules = ["ask-question", "worker", "codex-fast", "autoname", "filter-output", "sol-pi"];
// Each template builds on the preceding sections. Stop at a named boundary
// only for modules that don't need the rest; never match TypeScript syntax.
const stopCapabilitiesBefore = {
  "ask-question": "activity queries",
  "filter-output": "activity queries",
  "codex-fast": "activity providers",
};
const stopUIBefore = { "ask-question": "structured events", "codex-fast": "fact subscriptions" };
const copies = [];
for (const name of modules) {
  copies.push(["shared/capabilities.ts", `${name}/capabilities.ts`, [], stopCapabilitiesBefore[name]]);
  const imports = stopUIBefore[name] ? [] : [["../../shared/capabilities.ts", `../../${name}/capabilities.ts`]];
  copies.push(["pi-ui/shared/portable.ts", `pi-ui/${name}/support.ts`, imports, stopUIBefore[name]]);
}
for (const name of ["worker", "codex-fast"]) copies.push(["pi-ui/rpc.ts", `pi-ui/${name}/bridge.ts`, [["../shared/capabilities.ts", `../../${name}/capabilities.ts`]]]);
copies.push(["shared/session-policy.ts", "autoname/session-policy.ts"]);
for (const name of ["autoname", "filter-output", "sol-pi", "worker"]) copies.push(["shared/frontend.ts", `${name}/frontend.ts`]);
copies.push(["shared/token-estimate.ts", "worker/token-estimate.ts"]);
copies.push(["pi-ui/shared/frame.ts", "pi-ui/ask-question/frame.ts"]);
copies.push(["pi-ui/shared/tool-tokens.ts", "pi-ui/worker/tool-tokens.ts", [["../../shared/token-estimate.ts", "../../worker/token-estimate.ts"]]]);

let stale = false;
for (const [source, target, replacements = [], stopBefore] of copies) {
  let content = await readFile(new URL(source, root), "utf8");
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  if (stopBefore) {
    const sections = content.split(`${eol}// Portable: ${stopBefore}${eol}`);
    if (sections.length !== 2) throw new Error(`Expected one "${stopBefore}" boundary in ${source}`);
    content = sections[0];
  }
  for (const [from, to] of replacements) {
    if (!content.includes(from)) throw new Error(`Missing import to rewrite in ${source}: ${from}`);
    content = content.replaceAll(from, to);
  }
  content = [
    `// Bundled support from ${source}; update via npm run sync:portable.`,
    "// Self-contained at runtime: consumers do not need the source template.",
    content,
  ].join(eol);
  const destination = new URL(target, root);
  if (process.argv.includes("--check")) {
    const existing = await readFile(destination, "utf8").catch(() => "");
    if (existing !== content) { console.error(`Stale bundled support: ${target}`); stale = true; }
  } else {
    await mkdir(dirname(fileURLToPath(destination)), { recursive: true });
    await writeFile(destination, content);
  }
}
if (stale) process.exitCode = 1;
else console.log(`${process.argv.includes("--check") ? "Checked" : "Updated"} ${copies.length} bundled support files`);
