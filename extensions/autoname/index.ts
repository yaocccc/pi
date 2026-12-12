import { isPrimarySession } from "./session-policy.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadAutonameConfig } from "./config.ts";
import { notifyFrontendEvent } from "./frontend.ts";
import { registerSessionActivity } from "./capabilities.ts";
import {
    AUTONAME_ENTRY_TYPE,
    extractNamingMessages,
    isAutonameCoolingDown,
    isExtensionOwnedName,
    parseNamingDecision,
    responseText,
    validateName,
} from "./helpers.ts";

type NamingModel = Parameters<ExtensionContext["modelRegistry"]["complete"]>[0];

type ProposedSessionName = {
    name: string;
    contextTokens: number;
    durationMs: number;
};

const buildNamingSystemPrompt = (currentName: string | undefined): string => [
    "根据对话判断是否需要改名。若改名，用简短中文概括主题，尽量不超过 10 个字；否则保持不变。",
    `当前会话名称：${currentName === undefined ? "null（尚未命名）" : JSON.stringify(currentName)}。`,
    '只返回 JSON：{"action":"keep"} 或 {"action":"rename","name":"新标题"}。',
].join("");

const configuredModel = (ctx: ExtensionContext, modelId: string): NamingModel | undefined => {
    if (modelId === "auto") return ctx.model;
    const slash = modelId.indexOf("/");
    if (slash <= 0 || slash === modelId.length - 1) return undefined;
    return ctx.modelRegistry.find(modelId.slice(0, slash), modelId.slice(slash + 1));
};

const logFailure = (message: string, error?: unknown): void => {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    console.warn(`[autoname] ${message}${detail}`);
};

const extractNamingContext = (branch: readonly unknown[], currentName: string | undefined, cooldownSeconds: number) => {
    const messages = extractNamingMessages(branch);
    if (!messages.some((message) => message.role === "user") || isAutonameCoolingDown(branch, cooldownSeconds)) return undefined;
    if (currentName !== undefined && !isExtensionOwnedName(currentName, branch)) return undefined;
    return { messages };
};

const requestSessionName = async (
    ctx: ExtensionContext,
    model: NamingModel,
    messages: ReturnType<typeof extractNamingMessages>,
    currentName: string | undefined,
    reasoning: string,
    signal?: AbortSignal,
): Promise<ProposedSessionName | undefined> => {
    const requestStartedAt = performance.now();
    const response = await ctx.modelRegistry.complete(model, {
        systemPrompt: buildNamingSystemPrompt(currentName),
        messages,
    }, {
        reasoningEffort: reasoning,
        cacheRetention: "none",
        signal,
    });
    if (response.stopReason === "aborted" || response.stopReason === "error") return;

    const decision = parseNamingDecision(responseText(response.content));
    if (!decision || decision.action === "keep") return;
    const nextName = validateName(decision.name);
    if (!nextName || nextName === currentName) return;

    const contextTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
    return {
        name: nextName,
        contextTokens,
        durationMs: Math.max(0, performance.now() - requestStartedAt),
    };
};

export default function autoname(pi: ExtensionAPI): void {
    let generation = 0;
    let activeSessionId: string | undefined;
    let running: AbortController | undefined;
    let activeRequests = 0;
    registerSessionActivity(pi, "Autoname", () => activeRequests > 0 ? "session naming is still running" : undefined);

    const invalidate = (): void => {
        generation++;
        running?.abort();
        running = undefined;
    };

    const isCurrent = (run: number, sessionId: string, controller: AbortController): boolean =>
        run === generation
        && activeSessionId === sessionId
        && running === controller
        && !controller.signal.aborted;

    const nameCurrentSession = async (ctx: ExtensionContext, branch: readonly unknown[]): Promise<void> => {
        invalidate();
        const controller = new AbortController();
        running = controller;
        const run = generation;
        const sessionId = ctx.sessionManager.getSessionId();
        activeSessionId = sessionId;

        activeRequests++;
        try {
            const config = await loadAutonameConfig();
            if (!isCurrent(run, sessionId, controller) || !config.enabled) return;

            const currentName = pi.getSessionName();
            const prepared = extractNamingContext(branch, currentName, config.cooldownSeconds);
            if (!prepared) return;

            const model = configuredModel(ctx, config.model);
            if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) return;

            pi.appendEntry(AUTONAME_ENTRY_TYPE, { version: 1, kind: "attempt", startedAt: Date.now() });
            const anchorId = ctx.sessionManager.getLeafId();
            const proposed = await requestSessionName(
                ctx,
                model,
                prepared.messages,
                currentName,
                config.reasoning,
                controller.signal,
            );
            if (!isCurrent(run, sessionId, controller) || !proposed) return;

            // Assistant output may extend the branch; never write after a branch switch or user rename.
            const onBranch = ctx.sessionManager.getBranch().some((entry) => entry.id === anchorId);
            if (!onBranch || pi.getSessionName() !== currentName) return;

            pi.setSessionName(proposed.name);
            pi.appendEntry(AUTONAME_ENTRY_TYPE, { version: 1, kind: "set-name", name: proposed.name });
            if (config.notify) {
                notifyFrontendEvent(pi, ctx, { name: "autoname.renamed", data: proposed });
            }
        } catch (error) {
            if (!controller.signal.aborted) logFailure("naming request failed", error);
        } finally {
            if (running === controller) running = undefined;
            activeRequests--;
        }
    };

    pi.on("session_start", (_event, ctx) => {
        invalidate();
        activeSessionId = ctx.sessionManager.getSessionId();
    });

    pi.on("message_end", (event, ctx) => {
        if (event.message.role !== "user" || !isPrimarySession()) return;
        // Pi persists the user message after extension handlers return; snapshot it now.
        const branch = ctx.sessionManager.getBranch();
        const persisted = branch.some((entry) => entry.type === "message" && entry.message === event.message);
        void nameCurrentSession(ctx, persisted ? branch : [...branch, { type: "message", message: event.message }]);
    });

    pi.on("session_shutdown", () => {
        invalidate();
        activeSessionId = undefined;
    });
}
