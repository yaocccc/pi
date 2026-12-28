import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { CODEX_FAST_CAPABILITY, CODEX_FAST_CHANGED, type CodexFastService, type FastConfig } from '../../codex-fast/api.ts';
import { getCapability } from '../../codex-fast/capabilities.ts';
import { notifyNativeError, notifyNativeSaved, notifyNativeUnavailable, selectNativeLevel } from './native-ui.ts';

export default registerCodexFastUI;

/** Optional UI adapter. All validation and persistence belong to the capability. */
export function registerCodexFastUI(pi: ExtensionAPI): void {
    let activeContext: ExtensionContext | undefined;
    let revision = 0;
    let closed = false;
    const lookup = () => getCapability<CodexFastService>(pi, CODEX_FAST_CAPABILITY);
    pi.on('session_start', (_event, ctx) => {
        revision++;
        closed = false;
        activeContext = ctx;
    });
    pi.on('session_shutdown', () => {
        revision++;
        closed = true;
        activeContext = undefined;
    });
    pi.events.on(CODEX_FAST_CHANGED, (data: unknown) => {
        const ctx = activeContext;
        if (!ctx?.hasUI) return;
        const saved = data as FastConfig;
        notifyNativeSaved(ctx, saved.level);
    });
    async function setLevel(ctx: ExtensionContext, requested?: string) {
        if (closed) return;
        const requestRevision = ++revision;
        const sessionId = ctx.sessionManager.getSessionId();
        activeContext = ctx;
        const isCurrent = () => !closed && revision === requestRevision
            && ctx.sessionManager.getSessionId() === sessionId
            && activeContext?.sessionManager.getSessionId() === sessionId;
        if (requested === undefined && !ctx.hasUI) {
            notifyNativeUnavailable(ctx);
            return;
        }
        const service = lookup();
        if (!service) {
            ctx.ui.notify('Codex Fast capability unavailable', 'warning');
            return;
        }
        try {
            const selected = requested ?? await selectNativeLevel(ctx, service.getConfig().level, service.levels);
            if (!isCurrent() || selected === undefined) return;
            service.setLevel(selected); // The capability's committed event drives every UI.
        } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof Error && 'code' in error && error.code === 'invalid-level') {
                ctx.ui.notify(`用法：/fast [${service.levels.join(' | ')}]`, 'warning');
                return;
            }
            notifyNativeError(ctx, error);
        }
    }

    const settings: Parameters<ExtensionAPI['registerCommand']>[1] = {
        description: '设置 Codex 档位：normal / fast / ultrafast',
        handler: (_args, ctx) => setLevel(ctx),
    };
    pi.registerCommand('codex-fast', settings);
    pi.registerCommand('fast', {
        description: '快速设置 Codex 档位：normal / fast / ultrafast（默认 fast）',
        handler: (args, ctx) => setLevel(ctx, args.trim() || 'fast'),
    });
}
