/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import { hash as digest, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent, ToolResultMessage } from "@earendil-works/pi-ai";

/** Only tool results larger than this participate. */
export const THRESHOLD_BYTES = 10 * 1024;
/** Default number of provider requests that carry the full result. */
export const FULL_SENDS = 2;

export function fullSendsFor(toolName: string): number {
	return toolName === "codemode" || toolName === "bash" ? 1 : FULL_SENDS;
}

/** Placeholder excerpt budget, split evenly between head and tail, whole lines only. */
export const PLACEHOLDER_EXCERPT_BYTES = 1024;

const CHARS_PER_TOKEN = 4;
const OBSERVATION_ID_PATTERN = /^obs_[a-f0-9]{24}$/u;
const READ_OBJECT_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_OBJECT_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/**
 * Receipts from the evidence-preserving reducer are already a reduction of a
 * long log. Packing them again would replace verified evidence with an excerpt.
 */
const RECEIPT_LINE = /(?:^|\n)sol_pi_evidence_receipt_v1(?:\n|$)/;

export interface Observation {
	readonly id: string;
	readonly contentHash: string;
	readonly filePath: string;
	readonly toolName: string;
	readonly text: string;
	readonly bytes: number;
	readonly lines: number;
	readonly tokens: number;
}

export function hash(value: string | Buffer): string {
	return digest("sha256", value, "hex");
}

export function estimateTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function countLines(text: string): number {
	if (text.length === 0) return 0;
	let lines = text.endsWith("\n") ? 0 : 1;
	for (let start = 0; start < text.length;) {
		const lf = text.indexOf("\n", start);
		if (lf === -1) break;
		lines += 1;
		// Skip long lines with indexOf. After a short run, scan a bounded
		// window directly instead of making one search per LF in dense logs.
		const end = lf - start < 8 ? Math.min(lf + 256, text.length) : lf + 1;
		for (start = lf + 1; start < end; start++) lines += Number(text.charCodeAt(start) === 10);
	}
	return lines;
}

export function isPureTextResult(message: AgentMessage): message is ToolResultMessage {
	if (message.role !== "toolResult" || message.isError || !message.content.length) return false;
	// Array.every skips holes left by an in-place deletion, hiding a changed block.
	for (const block of message.content) if (block?.type !== "text") return false;
	return true;
}

/**
 * Archived payloads live under SoL-Pi's session-derived runtime root.
 *
 * They are content addressed inside one session. A resume reuses the same
 * directory; a fork rebuilds its own object from the unmodified session history.
 */
export function observationPath(runtimeRoot: string, id: string): string {
	return join(runtimeRoot, "observation-pack", "objects", `${id}.txt`);
}

export function isObservationId(id: string): boolean {
	return OBSERVATION_ID_PATTERN.test(id);
}

export function observationText(message: ToolResultMessage): string | undefined {
	// Recall pages are already bounded; never recursively archive obs_recall itself.
	if (message.toolName === "obs_recall") return undefined;
	const blocks = message.content as TextContent[];
	const text = blocks.length === 1 && typeof blocks[0]?.text === "string"
		? blocks[0].text : blocks.map(block => block.text).join("\n");
	// UTF-8 uses at most three bytes per UTF-16 unit. Skip encoding short results.
	return text.length * 3 <= THRESHOLD_BYTES ? undefined : text;
}

export function createObservation(
	message: ToolResultMessage,
	runtimeRoot: string,
	text = observationText(message),
): Observation | undefined {
	if (!text) return undefined;
	// Only a complete LF-delimited receipt line excludes an otherwise large result.
	if (RECEIPT_LINE.test(text)) return undefined;
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes <= THRESHOLD_BYTES) return undefined;
	if (!runtimeRoot) throw new Error("SoL-Pi runtime directory is unavailable");

	const contentHash = hash(text);
	const id = `obs_${hash(`${message.toolName}\0${message.toolCallId}\0${contentHash}`).slice(0, 24)}`;
	return {
		id,
		contentHash,
		filePath: observationPath(runtimeRoot, id),
		toolName: message.toolName,
		text,
		bytes,
		lines: countLines(text),
		tokens: estimateTokens(text),
	};
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
	if (error.code !== "ENOENT") throw error;
}

async function openObject(path: string): Promise<FileHandle> {
	// Without O_NOFOLLOW, reject existing symlinks (including dangling ones) before open.
	if (!constants.O_NOFOLLOW && (await lstat(path).catch(ignoreMissing))?.isSymbolicLink()) {
		throw new Error("Stored observation is a symbolic link");
	}
	return open(path, READ_OBJECT_FLAGS);
}

// A close failure matters on success, but must not mask a read or write failure.
async function closeAfter(handle: FileHandle, action: () => Promise<void>): Promise<void> {
	try {
		await action();
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
	await handle.close();
}

async function verifyStored(observation: Observation): Promise<boolean> {
	const handle = await openObject(observation.filePath).catch(ignoreMissing);
	if (!handle) return false;
	await closeAfter(handle, async () => {
		const existing = await handle.stat();
		if (!existing.isFile()) {
			throw new Error(`Content-addressed observation is not a regular file for ${observation.id}`);
		}
		if (existing.size !== observation.bytes) {
			throw new Error(`Content-addressed observation size mismatch for ${observation.id}`);
		}
		if (hash(await handle.readFile()) !== observation.contentHash) {
			throw new Error(`Content-addressed observation hash mismatch for ${observation.id}`);
		}
	});
	return true;
}

async function removeTemp(temp: string): Promise<void> {
	try {
		await unlink(temp);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return;
		if (!code || !["EBUSY", "EPERM", "EACCES", "EINTR"].includes(code)) throw error;
		await unlink(temp).catch(ignoreMissing);
	}
}

export async function ensureStored(observation: Observation): Promise<void> {
	const directoryPath = dirname(observation.filePath);
	await mkdir(directoryPath, { recursive: true, mode: 0o700 });
	const directoryStats = await lstat(directoryPath);
	if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
		throw new Error(`Observation directory is not a regular directory for ${observation.id}`);
	}
	if (await verifyStored(observation)) return;

	const temp = join(directoryPath, `.${randomUUID()}.tmp`);
	const handle = await open(temp, CREATE_OBJECT_FLAGS, 0o600);
	try {
		await closeAfter(handle, () => handle.writeFile(observation.text, { encoding: "utf8" }));
		try {
			await link(temp, observation.filePath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				if (!await verifyStored(observation)) throw error;
			} else if (code && ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV"].includes(code)) {
				// No hard links: recheck first. Rename is atomic, but not no-replace.
				if (!await verifyStored(observation)) return await rename(temp, observation.filePath);
			} else {
				throw error;
			}
		}
	} catch (error) {
		await removeTemp(temp).catch(cleanupError => {
			throw new AggregateError([error, cleanupError], `${error}; temporary file cleanup failed: ${cleanupError}`);
		});
		throw error;
	}
	await removeTemp(temp);
}

function completeLineExcerpt(text: string, budgetBytes: number, fromEnd: boolean): string {
	// UTF-8 needs at least one byte per UTF-16 unit. Search only a budget-sized
	// window, even if one line spans the entire observation.
	const window = fromEnd ? text.slice(-budgetBytes) : text.slice(0, budgetBytes);
	const bytes = Buffer.byteLength(window);
	const complete = window.length === text.length || (fromEnd && text[text.length - window.length - 1] === "\n");
	if (bytes <= budgetBytes && complete) return window;
	const encoded = bytes === window.length ? window : Buffer.from(window);
	const lf = fromEnd ? encoded.indexOf("\n", Math.max(0, bytes - budgetBytes - 1))
		: encoded.lastIndexOf("\n", budgetBytes - 1);
	if (lf < 0) return "";
	// Decode only for the UTF-16 index. Slice the original to preserve lone surrogates.
	const boundary = typeof encoded === "string" ? lf + 1 : encoded.toString("utf8", 0, lf + 1).length;
	return fromEnd ? window.slice(boundary) : window.slice(0, boundary);
}

export function placeholderFor(observation: Observation): string {
	const sends = fullSendsFor(observation.toolName);
	const headBudget = Math.floor(PLACEHOLDER_EXCERPT_BYTES / 2);
	const tailBudget = PLACEHOLDER_EXCERPT_BYTES - headBudget;
	const head = completeLineExcerpt(observation.text, headBudget, false);
	const tail = completeLineExcerpt(observation.text, tailBudget, true);
	return [
		`[full for first ${sends} provider request${sends === 1 ? "" : "s"}; now packed]`,
		`id: ${observation.id}`,
		`tool: ${observation.toolName}`,
		`original_bytes: ${observation.bytes}`,
		`original_lines: ${observation.lines}`,
		`estimated_tokens: ${observation.tokens}`,
		`retrieve: obs_recall {"id":"${observation.id}","offset":0}; continue with next_offset`,
		`[first whole lines, <=${headBudget} bytes]`,
		head,
		`[middle omitted; last whole lines, <=${tailBudget} bytes]`,
		tail,
		`[end excerpts]`,
	].join("\n");
}

export interface RecallChunk {
	readonly text: string;
	readonly bytes: number;
	readonly lines: number;
	readonly nextOffset: number;
	readonly eof: boolean;
}

function trimUtf8End(buffer: Buffer, limit: number): number {
	let end = limit;
	while (end > 0 && end < buffer.length && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return end;
}

type Position = { offset: number; unit: number };
const nextPositions = new WeakMap<Observation, Position>();
const checkpoints = new WeakMap<Observation, Position[]>();
const SEEK_UNITS = 8192;

// Sequential pages need no index. For random seeks, measure each intervening
// window once, never splitting a surrogate pair or retaining encoded bytes.
function seekPosition(observation: Observation, offset: number): Position {
	const { text } = observation;
	if (observation.bytes === text.length) return { offset, unit: offset };
	const next = nextPositions.get(observation);
	if (next?.offset === offset) return next;
	let points = checkpoints.get(observation);
	if (!points) {
		points = [{ offset: 0, unit: 0 }];
		checkpoints.set(observation, points);
	}
	let last = points[points.length - 1];
	while (last.offset + SEEK_UNITS <= offset && last.unit + SEEK_UNITS < text.length) {
		let unit = last.unit + SEEK_UNITS;
		if (text.codePointAt(unit - 1)! > 0xffff) unit++;
		last = { offset: last.offset + Buffer.byteLength(text.slice(last.unit, unit)), unit };
		points.push(last);
	}
	let low = 0, high = points.length;
	while (low + 1 < high) {
		const mid = (low + high) >>> 1;
		if (points[mid].offset <= offset) low = mid;
		else high = mid;
	}
	return points[low];
}

export async function readRecallChunk(
	observation: Observation,
	offset: number,
	limits: { readonly maxBytes: number; readonly maxLines: number },
): Promise<RecallChunk> {
	const handle = await openObject(observation.filePath);
	try {
		const fileStats = await handle.stat();
		if (!fileStats.isFile()) throw new Error("Stored observation is not a regular file");
		if (fileStats.size !== observation.bytes) throw new Error("Stored observation size mismatch");
		if (offset > fileStats.size) throw new Error(`Offset ${offset} exceeds observation size ${fileStats.size}`);

		if (offset === fileStats.size) return { text: "", bytes: 0, lines: 0, nextOffset: offset, eof: true };

		const available = fileStats.size - offset;
		const buffer = Buffer.alloc(Math.min(available, limits.maxBytes + 4));
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, offset + filled);
			if (bytesRead === 0) throw new Error("Stored observation content mismatch");
			filled += bytesRead;
		}
		// Validate the actual read, including UTF-8 lookahead, before trusting
		// any bytes for line limits, decoding or the next offset.
		const { unit, offset: start } = seekPosition(observation, offset);
		// A random offset may fall inside a code point. Encode from the preceding
		// boundary, including one extra unit for a possible trailing surrogate pair.
		const skip = offset - start;
		const encoded = Buffer.from(observation.text.slice(unit, unit + skip + buffer.length + 1));
		const expected = encoded.subarray(skip, skip + buffer.length);
		if (!buffer.equals(expected)) {
			throw new Error("Stored observation content mismatch");
		}
		let end = Math.min(buffer.length, limits.maxBytes);
		let newlineCount = 0;

		for (let index = 0; index < end; index += 1) {
			if (buffer[index] === 0x0a && ++newlineCount === limits.maxLines) {
				end = index + 1;
				break;
			}
		}

		end = trimUtf8End(buffer, end);
		const chunk = buffer.subarray(0, end);
		const nextOffset = offset + chunk.length;
		const text = chunk.toString("utf8");
		if (end > 0 && nextOffset < fileStats.size) {
			const nextUnit = unit + (skip ? encoded.toString("utf8", 0, skip + end).length : text.length);
			nextPositions.set(observation, { offset: nextOffset, unit: nextUnit });
		}
		return {
			text,
			bytes: chunk.length,
			lines: countLines(text),
			nextOffset,
			eof: nextOffset >= fileStats.size,
		};
	} finally {
		await handle.close();
	}
}
