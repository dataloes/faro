// Hash-chained JSONL, byte-compatible with FARO's mp_chainlog.py (seq, prev = sha256 of the previous line's bytes,
// 64 zeros first, t = unix seconds). `serve.py --verify-log FILE` accepts logs written here.
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";

export const ZERO = "0".repeat(64);
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Deterministic JSON: object keys sorted recursively, no whitespace (same shape as json.dumps(sort_keys=True, separators=(",",":"))). */
export function canonical(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

export function verifyChain(path) {
	let data;
	try {
		data = readFileSync(path);
	} catch (e) {
		return { ok: false, n: 0, error: `cannot read: ${e.message}`, head: null };
	}
	if (data.length && data[data.length - 1] !== 0x0a) return { ok: false, n: 0, error: "last line is not newline-terminated (truncated)", head: null };
	let prev = ZERO;
	let n = 0;
	let start = 0;
	while (start < data.length) {
		const end = data.indexOf(0x0a, start);
		const line = data.subarray(start, end);
		let ev;
		try {
			ev = JSON.parse(line.toString("utf8"));
		} catch {
			return { ok: false, n, error: `line ${n} is not JSON`, head: prev };
		}
		if (ev.seq !== n) return { ok: false, n, error: `line ${n} has seq ${JSON.stringify(ev.seq)}`, head: prev };
		if (ev.prev !== prev) return { ok: false, n, error: `line ${n} breaks the chain`, head: prev };
		prev = sha256(line);
		n++;
		start = end + 1;
	}
	return { ok: true, n, error: "", head: prev };
}

export function readChain(path) {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export class ChainLog {
	constructor(path) {
		this.path = path;
		this.prev = ZERO;
		this.seq = 0;
		if (existsSync(path)) {
			const v = verifyChain(path);
			if (!v.ok) throw new Error(`existing log is not a valid chain: ${v.error}`);
			this.prev = v.head;
			this.seq = v.n;
		}
		this.fd = openSync(path, "a");
	}
	/** Synchronous append: the line is on its way to disk before the caller continues. */
	append(ev) {
		const line = Buffer.from(canonical({ ...ev, seq: this.seq, prev: this.prev, t: Math.round(Date.now()) / 1000 }));
		writeSync(this.fd, Buffer.concat([line, Buffer.from("\n")]));
		this.prev = sha256(line);
		this.seq++;
		return this.prev;
	}
	close() {
		if (this.fd !== undefined) closeSync(this.fd);
		this.fd = undefined;
	}
}
