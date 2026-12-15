import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerForkCache } from "./fork-cache.ts";
import { registerWorkerWriteGuard } from "./guard.ts";

/** Explicit child-only entry: installs the guard and cache hook, never the scheduler. */
export default function workerGuard(pi: ExtensionAPI): void {
	registerWorkerWriteGuard(pi);
	registerForkCache(pi, true);
}
