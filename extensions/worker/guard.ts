import * as fs from "node:fs";
import * as path from "node:path";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPathInside } from "./config.ts";
import { getCapability, registerCapability } from "./capabilities.ts";
import { canonicalizePotentialPath, matchesAny, matchesWriteRange, resolveWriteRange } from "./security.ts";

export const WORKER_MODE_ENV = "PI_WORKER_MODE";
export const WORKER_CWD_ENV = "PI_WORKER_CWD";
export const WORKER_ALLOWED_PATHS_ENV = "PI_WORKER_ALLOWED_PATHS";
export const WORKER_FORBIDDEN_PATHS_ENV = "PI_WORKER_FORBIDDEN_PATHS";

interface WorkerWritePolicy {
	cwd: string;
	allowedPaths: string[];
	forbiddenPaths: string[];
}

function parsePatterns(name: string): string[] {
	const value = JSON.parse(process.env[name] ?? "null");
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || path.isAbsolute(item) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(item))) {
		throw new Error(`${name} 格式无效`);
	}
	return value;
}

function loadWorkerWritePolicy(): WorkerWritePolicy {
	const configuredCwd = process.env[WORKER_CWD_ENV];
	if (!configuredCwd || !path.isAbsolute(configuredCwd) || !fs.statSync(configuredCwd).isDirectory()) throw new Error("缺少有效的 Worker cwd");
	const cwd = fs.realpathSync.native(configuredCwd);
	const allowedPaths = parsePatterns(WORKER_ALLOWED_PATHS_ENV);
	const forbiddenPaths = parsePatterns(WORKER_FORBIDDEN_PATHS_ENV);
	if (!allowedPaths.length) throw new Error("executor 缺少 allowedPaths");
	return { cwd, allowedPaths, forbiddenPaths };
}

export function validateWorkerWritePath(policy: WorkerWritePolicy, requestedPath: string): string | undefined {
	try {
		const { cwd, forbiddenPaths, allowedPaths } = policy;
		if (!requestedPath.trim() || requestedPath.includes("\0")) return "path 无效";
		// Pi expands @, ~ and Unicode spaces before I/O. Don't authorize a different spelling.
		if (/^@|^~(?:[\\/]|$)|[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(requestedPath) || (path.sep === "/" && requestedPath.includes("\\"))) return "path 含歧义字符";
		const candidate = path.resolve(cwd, requestedPath);
		if (!isPathInside(cwd, candidate)) return `path 越出 Worker cwd: ${requestedPath}`;
		const target = canonicalizePotentialPath(candidate);
		if (!target) return `无法解析 path: ${requestedPath}`;
		if (!isPathInside(cwd, target)) return `path 通过符号链接越出 Worker cwd: ${requestedPath}`;
		const relative = path.relative(cwd, candidate).replaceAll("\\", "/") || ".";
		const matchesCanonical = (patterns: string[]) => patterns.some(pattern => {
			const range = resolveWriteRange(cwd, pattern, "guard");
			if (!range) throw new Error(`无法解析写入范围: ${pattern}`);
			return matchesWriteRange(range, target, "guard");
		});
		if (matchesAny(relative, forbiddenPaths) || matchesCanonical(forbiddenPaths)) return `edit/write path 命中 forbiddenPaths: ${relative}`;
		if (!matchesAny(relative, allowedPaths) || !matchesCanonical(allowedPaths)) return `edit/write path 超出 allowedPaths: ${relative}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function registerWorkerWriteGuard(pi: ExtensionAPI): void {
	if (process.env[WORKER_MODE_ENV] !== "executor") return;
	const capability = "worker.write-guard:v1";
	if (getCapability<boolean>(pi, capability)) return;
	let validate: (requestedPath: string) => string | undefined;
	try {
		const policy = loadWorkerWritePolicy();
		validate = requestedPath => validateWorkerWritePath(policy, requestedPath);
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
