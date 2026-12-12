import { StringDecoder } from "node:string_decoder";

/** Incremental UTF-8 framing for a Worker's NDJSON stdout. Never split or
 * measure the entire unfinished line again when another pipe chunk arrives. */
export class WorkerEventLines {
	private decoder = new StringDecoder("utf8");
	private tail = "";
	private tailBytes = 0;

	constructor(private maxBytes: number) {}

	write(chunk: Buffer, onLine: (line: string) => void): boolean {
		const text = this.decoder.write(chunk);
		const last = text.includes("\n") ? text.lastIndexOf("\n") : -1;
		const suffix = text.slice(last + 1);
		const previous = this.tail;
		// Check the unfinished suffix before delivering any line from this chunk.
		this.tailBytes = (last < 0 ? this.tailBytes : 0) + Buffer.byteLength(suffix);
		if (this.tailBytes > this.maxBytes) {
			this.tail = "";
			this.tailBytes = 0;
			return false;
		}
		this.tail = last < 0 ? previous + suffix : suffix;
		for (let start = 0; start <= last;) {
			const end = text.indexOf("\n", start);
			const line = start ? text.slice(start, end) : previous + text.slice(0, end);
			start = end + 1;
			if (!line.trim()) continue;
			if (Buffer.byteLength(line) > this.maxBytes) return false;
			onLine(line);
		}
		return true;
	}

	end(onLine: (line: string) => void): void {
		const last = this.tail + this.decoder.end();
		this.tail = "";
		this.tailBytes = 0;
		if (last.trim()) onLine(last);
	}
}
