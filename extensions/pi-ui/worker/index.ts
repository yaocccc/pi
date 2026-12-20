import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapability } from "../../worker/capabilities.ts";
import { present } from "../../worker/callbacks.ts";
import { notifyFrontendEvent } from "../../worker/frontend.ts";
import { WORKER_CAPABILITY, type WorkerCapability, type WorkerSessionView } from "../../worker/api.ts";
import { nativeWorkerRenderers } from "./native-ui.ts";
import { WorkerRenderRefresh } from "./presentation.ts";
import { registerExtensionRpc, registerRpcMethod, RpcUnavailableError } from "./bridge.ts";
import { emitStructuredEvent, registerFactUI, supportsStructuredUI } from "./support.ts";
import { eventNames, nativeEventNotice } from "./events.ts";

export default registerWorkerUI;

/** Optional adapter: the capability owns sessions; only this module owns rows/timers. */
export function registerWorkerUI(pi: ExtensionAPI) {
	registerExtensionRpc(pi);
	registerFactUI(pi, eventNames, nativeEventNotice);
	const adapters = new WeakMap<WorkerSessionView, ReturnType<typeof attach>>();
	const emptySession: WorkerSessionView = { awaitingHistory: false, closed: true, lookup: () => undefined, history: () => undefined, subscribe: () => () => {} };
	const service = () => getCapability<WorkerCapability>(pi, WORKER_CAPABILITY);
	// RPC has no native renderer. Follow only the original background card after
	// its tool call has returned; a continuation must not create another stream.
	pi.on?.("tool_execution_end", ({ toolName, toolCallId, result, isError }, ctx) => {
		if (toolName !== "worker" || isError || !ctx.hasUI || !supportsStructuredUI(ctx)) return;
		const { background, batchId, originToolCallId, finishedAt, revision } = result?.details ?? {};
		if (!background || !batchId || originToolCallId !== toolCallId || finishedAt != null) return;
		const session = service()?.getSession();
		if (!session || session.closed) return;
		let sent = revision;
		let timer: NodeJS.Timeout | undefined;
		const flush = () => {
			timer = undefined;
			const details = session.lookup(batchId);
			if (!details || session.closed || details.originToolCallId !== toolCallId) return unsubscribe();
			if (details.finishedAt != null) unsubscribe();
			if (details.revision === sent) return;
			sent = details.revision;
			present(() => emitStructuredEvent(ctx, "tool.snapshot", { toolCallId, toolName, details }));
		};
		const schedule = () => { timer ??= setTimeout(flush, 100); };
		const unsubscribe = session.subscribe((change) => {
			if (change.type === "closed") { clearTimeout(timer); unsubscribe(); }
			else if (change.type === "changed" || (change.type === "batch" && change.batchId === batchId)) schedule();
		});
		schedule(); // Catch up if the task advanced between execute() and tool_execution_end.
	});
	registerRpcMethod(pi, "worker.transcript", (params) => {
		const capability = service();
		if (!capability) throw new RpcUnavailableError("Worker capability unavailable");
		return capability.readTranscript(params);
	});
	function attach(session: WorkerSessionView) {
		const lookup = (id: string) => session.lookup(id);
		const history = (id: string) => session.history(id);
		const refresh = new WorkerRenderRefresh(lookup, undefined, history, session.awaitingHistory);
		const adapter = { lookup, history, refresh };
		adapters.set(session, adapter);
		// Dispose on the session-bound capability's closed event, after its final
		// cleanup snapshot. A UI session_shutdown hook would run too early when the
		// adapter loads before Worker; this ordering needs no frontend lifecycle hook.
		if (session.closed) refresh.dispose();
		else {
			let unsubscribe = () => {};
			unsubscribe = session.subscribe((change) => {
				if (change.type === "closed") { refresh.dispose(); unsubscribe(); }
				else if (change.type === "history") refresh.bindHistory();
				else if (change.type === "batch") refresh.refreshBatch(change.batchId);
				else refresh.changed();
			});
		}
		return adapter;
	}
	const renderers = nativeWorkerRenderers(() => {
		const session = service()?.getSession() ?? emptySession;
		return adapters.get(session) ?? attach(session);
	});
	pi.registerToolRenderer((name, next) => name === "worker" ? renderers : next());
	pi.registerCommand("worker_stop", {
		description: "停止后台 Worker 并等待清理完成",
		handler: async (_args, ctx) => {
			const stopped = await service()?.stopBackground();
			const message = stopped ? "后台 Worker 已停止。" : "没有正在运行的后台 Worker。";
			if (ctx.hasUI) ctx.ui.notify(message, "info");
			else pi.sendMessage({ customType: "text", content: message, display: true });
		},
	});
	pi.registerCommand("worker_settings", {
		description: "交互式配置 Worker",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				pi.sendMessage({ customType: "text", content: "/worker_settings 仅支持交互式 UI。", display: true });
				return;
			}
			await ctx.waitForIdle();
			try {
				const capability = service();
				if (!capability) throw new Error("Worker capability unavailable");
				const { configureWorkerSettings } = await import("./settings.ts");
				await configureWorkerSettings(ctx, capability);
			} catch (error) {
				notifyFrontendEvent(pi, ctx, { name: "worker.settings-error", data: { message: error instanceof Error ? error.message : String(error) } });
			}
		},
	});
}
