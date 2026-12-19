import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerForkCache } from "./fork-cache.ts";
import { registerWorkerWriteGuard } from "./guard.ts";

/** Explicit child-only entry: all children share the cache hook; only Executor gets a write guard, never a scheduler. */
export default function workerGuard(pi: ExtensionAPI): void {
	registerWorkerWriteGuard(pi);
	registerForkCache(pi, true);
}
