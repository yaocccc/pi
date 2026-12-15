import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapability, registerCapability } from "./capabilities.ts";

export const FORK_CACHE_ENV = "PI_WORKER_FORK_CACHE";
export type ForkCacheHint = Readonly<{ modelId: string; key: string }>;
type CurrentHint = (ctx: ExtensionContext) => ForkCacheHint | undefined;

function takeHint(): ForkCacheHint | undefined {
	const raw = process.env[FORK_CACHE_ENV];
	delete process.env[FORK_CACHE_ENV]; // Never pass it through to tools or unrelated descendants.
	if (!raw) return;
	try {
		const { modelId, key } = JSON.parse(raw);
		if (typeof modelId === "string" && typeof key === "string" && key && Array.from(key).length <= 64) {
			return Object.freeze({ modelId, key });
		}
	} catch { /* An unusable hint must not block a Worker. */ }
}

function codexModel(ctx: ExtensionContext): string | undefined {
	const model = ctx.model;
	if (model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
		model.baseUrl === "https://chatgpt.com/backend-api") return `openai-codex/${model.id}`;
}

/** Share only the body routing hint, never Pi's session, headers or socket state. */
export function registerForkCache(pi: ExtensionAPI, child: boolean): CurrentHint {
	const capability = "worker.fork-cache:v1";
	const existing = getCapability<CurrentHint>(pi, capability);
	if (existing) return existing;
	const inherited = child ? takeHint() : undefined;
	let inheritedSession: string | undefined;
	let last: { sessionId: string; hint: ForkCacheHint } | undefined;
	pi.on("before_provider_request", ({ payload }, ctx) => {
		last = undefined;
		const modelId = codexModel(ctx);
		if (!modelId || !payload || typeof payload !== "object" || !("model" in payload) ||
			payload.model !== ctx.model?.id || !("prompt_cache_key" in payload)) return;
		const sessionId = ctx.sessionManager.getSessionId();
		// Pi clamps its default to 64 code points. Missing/disabled or customized keys are off limits.
		const native = Array.from(sessionId).slice(0, 64).join("");
		if (!native || payload.prompt_cache_key !== native) return;
		inheritedSession ??= sessionId;
		const useParent = inherited?.modelId === modelId && inheritedSession === sessionId;
		const hint = useParent ? inherited : Object.freeze({ modelId, key: native });
		last = { sessionId, hint };
		// Keep the same routing key on later turns rather than forcing another cold start.
		if (useParent) return { ...payload, prompt_cache_key: hint.key };
	});
	const current: CurrentHint = ctx => {
		if (last && last.hint.modelId === codexModel(ctx) && last.sessionId === ctx.sessionManager.getSessionId()) return last.hint;
	};
	registerCapability(pi, capability, current);
	return current;
}
