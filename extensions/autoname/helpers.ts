import type { AssistantMessage, TextContent, UserMessage } from "@earendil-works/pi-ai";

export const AUTONAME_ENTRY_TYPE = "autoname";

export type ReasoningStrength = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type AutonameConfig = {
    enabled: boolean;
    notify: boolean;
    cooldownSeconds: number;
    model: string;
    reasoning: ReasoningStrength;
};

export const DEFAULT_CONFIG: AutonameConfig = {
    enabled: true,
    notify: true,
    cooldownSeconds: 600,
    model: "auto",
    reasoning: "minimal",
};

export type NamingDecision =
    | { action: "keep" }
    | { action: "rename"; name: string };

export type NamingMessage =
    | (UserMessage & { content: [TextContent] })
    | (AssistantMessage & { content: [TextContent] });

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

function blockText(content: readonly unknown[], trim: boolean): string {
    const parts: string[] = [];
    for (const block of content) {
        if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
        const text = trim ? block.text.trim() : block.text;
        if (!trim || text) parts.push(text);
    }
    return parts.join("\n");
}

/** Extract only user and assistant text from active-branch session entries. */
export function extractNamingMessages(entries: readonly unknown[], pending?: UserMessage): NamingMessage[] {
    const messages: NamingMessage[] = [];
    const append = (message: unknown) => {
        if (!isRecord(message) || (message.role !== "user" && message.role !== "assistant")) return;
        const { content } = message;
        const text = typeof content === "string" ? content.trim() : Array.isArray(content) ? blockText(content, true) : "";
        if (!text) return;
        const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
        if (message.role === "user") {
            messages.push({ role: "user", content: [{ type: "text", text }], timestamp });
        } else {
            messages.push({
                role: "assistant",
                content: [{ type: "text", text }],
                // These required transport fields are synthetic metadata; the request
                // still contains only extracted text blocks from the active branch.
                api: "pi-messages",
                provider: "autoname",
                model: "autoname",
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp,
            });
        }
    };
    for (const entry of entries) {
        if (!isRecord(entry) || entry.type !== "message") continue;
        const message = entry.message;
        if (message === pending) pending = undefined;
        append(message);
    }
    if (pending) append(pending);
    return messages;
}

const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

/** Parse only the two allowed, strict JSON naming decisions. */
export function parseNamingDecision(response: string): NamingDecision | undefined {
    const trimmed = response.trim();
    const candidate = trimmed.match(fence)?.[1] ?? trimmed;
    let value: unknown;
    try {
        value = JSON.parse(candidate);
    } catch {
        return undefined;
    }
    if (!isRecord(value)) return undefined;
    const keys = Object.keys(value);
    if (!keys.includes("action")) return undefined;
    if (value.action === "keep" && keys.length === 1) return { action: "keep" };
    if (value.action === "rename" && keys.length === 2 && keys.includes("name") && typeof value.name === "string") {
        return { action: "rename", name: value.name };
    }
    return undefined;
}

/** Keep display names single-line and readable. */
export function validateName(value: string): string | undefined {
    const name = value.replace(/\s+/g, " ").trim();
    if (!name || /[\u0000-\u001F\u007F]/.test(name)) return undefined;
    return name;
}

export type AutonameProvenance = {
    version: 1;
    kind: "set-name";
    name: string;
};

// Pi branch arrays are chronological; lazy parent walks start at the leaf.
type Branch = readonly unknown[] | IterableIterator<unknown>;

function* reverse(entries: readonly unknown[]) {
    for (let index = entries.length - 1; index >= 0; index--) yield entries[index];
}

function latestAutoname<T>(entries: Branch, read: (data: UnknownRecord) => T | undefined): T | undefined {
    for (const entry of "next" in entries ? entries : reverse(entries)) {
        if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== AUTONAME_ENTRY_TYPE) continue;
        if (!isRecord(entry.data) || entry.data.version !== 1) continue;
        const result = read(entry.data);
        if (result !== undefined) return result;
    }
}

export function latestAutonameProvenance(entries: readonly unknown[]): AutonameProvenance | undefined {
    return latestAutoname<AutonameProvenance>(entries, data => data.kind === "set-name" && typeof data.name === "string"
        ? { version: 1, kind: "set-name", name: data.name } : undefined);
}

export function isExtensionOwnedName(name: string | undefined, entries: readonly unknown[]): boolean {
    return name !== undefined && latestAutonameProvenance(entries)?.name === name;
}

export function latestAutonameAttemptAt(entries: Branch): number | undefined {
    return latestAutoname(entries, data => data.kind === "attempt" && typeof data.startedAt === "number"
        ? data.startedAt : undefined);
}

export function isAutonameCoolingDown(
    entries: Branch,
    cooldownSeconds: number,
    now = Date.now(),
): boolean {
    if (cooldownSeconds <= 0) return false;
    const startedAt = latestAutonameAttemptAt(entries);
    return startedAt !== undefined && now < startedAt + cooldownSeconds * 1_000;
}

export function responseText(content: readonly unknown[]): string {
    return blockText(content, false);
}
