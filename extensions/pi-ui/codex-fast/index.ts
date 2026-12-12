import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { CODEX_FAST_CAPABILITY, CODEX_FAST_CHANGED, type CodexFastService, type FastConfig } from '../../codex-fast/api.ts';
import { registerExtensionRpc, registerRpcMethod, RpcUnavailableError } from './bridge.ts';
import { getCapability } from '../../codex-fast/capabilities.ts';
import { emitStructuredEvent, supportsStructuredUI } from './support.ts';
import { notifyNativeError, notifyNativeSaved, notifyNativeUnavailable, selectNativeLevel } from './native-ui.ts';

export default registerCodexFastUI;

/** Optional UI adapter. All validation and persistence belong to the capability. */
export function registerCodexFastUI(pi: ExtensionAPI): void {
    registerExtensionRpc(pi);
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
        if (supportsStructuredUI(ctx)) emitStructuredEvent(ctx, 'codex.settings-saved', { level: saved.level });
        else notifyNativeSaved(ctx, saved.level);
    });
    function registerLevel(method: 'get' | 'apply' | 'set', run: (service: CodexFastService, params: unknown) => FastConfig) {
        registerRpcMethod(pi, `codex-fast.${method}`, (params, ctx) => {
            if (method === 'set') revision++; // An explicit remote save supersedes an outstanding menu.
            if (method !== 'apply') activeContext = ctx;
            const service = lookup();
            if (!service) throw new RpcUnavailableError('Codex Fast capability unavailable');
            return { ...run(service, params), levels: [...service.levels] };
        });
    }
    const levelOf = (params: unknown) => params && typeof params === 'object' ? (params as { level?: unknown }).level : undefined;
    registerLevel('get', service => service.getConfig());
    registerLevel('apply', (service, params) => {
        if (!service.applyLevel) throw new RpcUnavailableError('Non-persistent mode restore unavailable');
        return service.applyLevel(levelOf(params));
    });
    registerLevel('set', (service, params) => service.setLevel(levelOf(params)));
    const settings: Parameters<ExtensionAPI['registerCommand']>[1] = {
        description: '设置 Codex 档位：normal / fast / ultrafast',
        handler: async (_args, ctx) => {
            if (closed) return;
            const requestRevision = ++revision;
            const sessionId = ctx.sessionManager.getSessionId();
            activeContext = ctx;
            const isCurrent = () => !closed && revision === requestRevision
                && ctx.sessionManager.getSessionId() === sessionId
                && activeContext?.sessionManager.getSessionId() === sessionId;
            const goUI = supportsStructuredUI(ctx);
            if (!ctx.hasUI) {
                if (!goUI) notifyNativeUnavailable(ctx);
                return;
            }
            const service = lookup();
            if (!service) {
                ctx.ui.notify('Codex Fast capability unavailable', 'warning');
                return;
            }
            let selected: string | undefined;
            try {
                const current = service.getConfig();
                selected = goUI
                    ? await ctx.ui.input('pi-goui:codex-fast:v1', JSON.stringify(current))
                    : await selectNativeLevel(ctx, current.level, service.levels);
                if (!isCurrent() || selected === undefined) return;
                service.setLevel(selected); // The capability's committed event drives every UI.
            } catch (error) {
                if (!isCurrent()) return;
                if (goUI) emitStructuredEvent(ctx, 'codex.settings-error', error instanceof Error && 'code' in error && error.code === 'invalid-level'
                    ? { code: error.code, message: String(selected) }
                    : { message: error instanceof Error ? error.message : String(error) });
                else notifyNativeError(ctx, error);
            }
        },
    };
    pi.registerCommand('codex-fast', settings);
    pi.registerCommand('codex_settings', settings);
}
