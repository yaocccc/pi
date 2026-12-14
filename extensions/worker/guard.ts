import * as fs from "node:fs";
import * as path from "node:path";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPathInside } from "./config.ts";
import { getCapability, registerCapability } from "./capabilities.ts";
import { canonicalizePotentialPath, matchesAny } from "./security.ts";
import type { WorkerMode } from "./types";

export const WORKER_MODE_ENV = "PI_WORKER_MODE";
export const WORKER_CWD_ENV = "PI_WORKER_CWD";
export const WORKER_ALLOWED_PATHS_ENV = "PI_WORKER_ALLOWED_PATHS";
export const WORKER_FORBIDDEN_PATHS_ENV = "PI_WORKER_FORBIDDEN_PATHS";
export const WORKER_DELEGATION_ENV = "PI_WORKER_ALLOW_DELEGATION";
export const WORKER_PRESET_ENV = "PI_WORKER_PRESET";
const ANCESTOR_POLICIES_ENV = "PI_WORKER_ANCESTOR_POLICIES";

const WRITE_MODE: WorkerMode = "executor";
const MODES = new Set<WorkerMode>(["scout", WRITE_MODE, "review", "advisor"]);

interface WorkerWritePolicy {
	mode: WorkerMode;
	cwd: string;
	allowedPaths: string[];
	forbiddenPaths: string[];
}

function parsePatterns(name: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || path.isAbsolute(item) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(item))) {
		throw new Error(`${name} 格式无效`);
	}
	return value;
}

function parsePolicy(value: Partial<WorkerWritePolicy>): WorkerWritePolicy {
	const { mode, cwd: configuredCwd } = value;
	if (!mode || !MODES.has(mode)) throw new Error("缺少有效的 Worker mode");
	if (!configuredCwd || !path.isAbsolute(configuredCwd) || !fs.statSync(configuredCwd).isDirectory()) throw new Error("缺少有效的 Worker cwd");
	const cwd = fs.realpathSync(configuredCwd);
	const allowedPaths = parsePatterns(WORKER_ALLOWED_PATHS_ENV, value.allowedPaths);
	const forbiddenPaths = parsePatterns(WORKER_FORBIDDEN_PATHS_ENV, value.forbiddenPaths);
	if (mode === WRITE_MODE && allowedPaths.length === 0) throw new Error(`${mode} 缺少 allowedPaths`);
	return { mode, cwd, allowedPaths, forbiddenPaths };
}

export function loadWorkerWritePolicy(): WorkerWritePolicy {
	return parsePolicy({
		mode: process.env[WORKER_MODE_ENV] as WorkerMode | undefined,
		cwd: process.env[WORKER_CWD_ENV],
		allowedPaths: JSON.parse(process.env[WORKER_ALLOWED_PATHS_ENV] ?? "null"),
		forbiddenPaths: JSON.parse(process.env[WORKER_FORBIDDEN_PATHS_ENV] ?? "null"),
	});
}

function policyChain(): WorkerWritePolicy[] {
	const depth = Number(process.env.PI_WORKER_DEPTH || 0);
	if (!Number.isSafeInteger(depth) || depth < 0) throw new Error("PI_WORKER_DEPTH 无效");
	if (depth === 0) return [];
	const ancestors = JSON.parse(process.env[ANCESTOR_POLICIES_ENV] ?? "[]");
	if (!Array.isArray(ancestors) || ancestors.length !== depth - 1) throw new Error("Worker 祖先策略与深度不符");
	const policies = [...ancestors.map(parsePolicy), loadWorkerWritePolicy()];
	for (let i = 1; i < policies.length; i++) {
		if (!isPathInside(policies[i - 1].cwd, policies[i].cwd)) throw new Error("Worker cwd 越出父级范围");
	}
	return policies;
}

export function ancestorPolicyEnv(): NodeJS.ProcessEnv {
	const policies = policyChain();
	return { [ANCESTOR_POLICIES_ENV]: policies.length ? JSON.stringify(policies) : undefined };
}

export function validateNestedMode(mode: WorkerMode): string | undefined {
	try {
		const policies = policyChain();
		if (mode === WRITE_MODE && policies.some(policy => policy.mode !== WRITE_MODE)) return "只读 Worker 禁止派发 executor";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function guardedRelativePath(baseCwd: string, requestedPath: string): string {
	if (!requestedPath.trim()) throw new Error("path 不能为空");
	const candidate = path.resolve(baseCwd, requestedPath);
	if (!isPathInside(baseCwd, candidate)) throw new Error(`path 越出 Worker cwd: ${requestedPath}`);

	const realTarget = canonicalizePotentialPath(candidate);
	if (!realTarget) throw new Error(`无法解析 path: ${requestedPath}`);
	if (!isPathInside(baseCwd, realTarget)) throw new Error(`path 通过符号链接越出 Worker cwd: ${requestedPath}`);

	return path.relative(baseCwd, candidate).replaceAll("\\", "/") || ".";
}

/** Match in the same canonical coordinates used by scheduler boundaries.
 * Explicit alias prefixes are allowed; links below a glob cannot expand its scope.
 */
function matchesCanonicalPatterns(cwd: string, candidate: string, patterns: string[]): boolean {
	return patterns.some((pattern) => {
		const segments = pattern.replaceAll("\\", "/").split("/");
		const wildcard = segments.findIndex((segment) => /[*?]/.test(segment));
		const root = canonicalizePotentialPath(path.resolve(cwd, ...segments.slice(0, wildcard < 0 ? undefined : wildcard)));
		if (!root) throw new Error(`无法解析写入范围: ${pattern}`);
		if (wildcard < 0) return root === candidate;
		if (!isPathInside(root, candidate)) return false;
		return matchesAny(path.relative(root, candidate), [segments.slice(wildcard).join("/")]);
	});
}

export function validateWorkerWritePath(policy: WorkerWritePolicy, requestedPath: string): string | undefined {
	if (policy.mode !== WRITE_MODE) return `${policy.mode} 模式禁止调用 edit/write`;
	try {
		const relativePath = guardedRelativePath(policy.cwd, requestedPath);
		const target = canonicalizePotentialPath(path.resolve(policy.cwd, relativePath));
		if (!target) throw new Error(`无法解析 path: ${requestedPath}`);
		if (matchesAny(relativePath, policy.forbiddenPaths) || matchesCanonicalPatterns(policy.cwd, target, policy.forbiddenPaths)) return `edit/write path 命中 forbiddenPaths: ${relativePath}`;
		if (!matchesAny(relativePath, policy.allowedPaths) || !matchesCanonicalPatterns(policy.cwd, target, policy.allowedPaths)) return `edit/write path 超出 allowedPaths: ${relativePath}`;
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function registerWorkerWriteGuard(pi: ExtensionAPI): void {
	// Explicit child entry and an auto-discovered full Worker share one host guard.
	const capability = "worker.write-guard:v1";
	if (getCapability<boolean>(pi, capability)) return;
	let validate: (requestedPath: string) => string | undefined;
	try {
		const ancestors = policyChain();
		const policy = ancestors.pop() ?? loadWorkerWritePolicy();
		validate = requestedPath => {
			const reason = validateWorkerWritePath(policy, requestedPath);
			if (reason || !ancestors.length) return reason;
			// Resolve once against the writing Worker's cwd, not each ancestor's cwd.
			const absolute = path.resolve(policy.cwd, requestedPath);
			for (const ancestor of ancestors) {
				const denied = validateWorkerWritePath(ancestor, absolute);
				if (denied) return denied;
			}
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		validate = () => reason;
	}
	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("write", event) && !isToolCallEventType("edit", event)) return undefined;
		const reason = validate(event.input.path);
		return reason ? { block: true as const, reason } : undefined;
	});
	registerCapability(pi, capability, true);
}
