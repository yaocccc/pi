// Bundled support from pi-ui/shared/portable.ts; update via npm run sync:portable.
// Self-contained at runtime: consumers do not need the source template.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** RPC uses structured UI by default; historical wire names remain compatible. */
export const supportsStructuredUI = (ctx: ExtensionContext): boolean =>
	ctx.mode === "rpc";
