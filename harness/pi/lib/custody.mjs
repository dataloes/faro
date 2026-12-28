// Custody of what the controller received: one chained receipt per line, checked later against the bytes on disk, and the
// chain heads the controller holds in memory, which a rewrite on disk cannot reach.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { verifyChain } from "./chainlog.mjs";

/** Receipt chain -> the stream it covers. Older Claude rows carry no `file`, and an emptied chain names none. */
export const RECEIPT_CHAINS = {
	"claude-events.chain.jsonl": "claude-stream.jsonl",
	"pi-events.receipts.chain.jsonl": "pi-events.jsonl",
	"codex-events.receipts.chain.jsonl": "native/codex-events.jsonl",
};

const HEAD = 256;

export class Receipts {
	constructor(chain, { file, src = "receipt", rel, annotate } = {}) {
		Object.assign(this, { chain, file, src, rel, annotate, lines: 0 });
		this.reset();
	}
	reset() {
		this.hash = createHash("sha256");
		this.bytes = 0;
		this.head = Buffer.alloc(0);
	}
	take(part) {
		this.hash.update(part);
		this.bytes += part.length;
		if (this.head.length < HEAD) this.head = Buffer.concat([this.head, part.subarray(0, HEAD - this.head.length)]);
	}
	push(buffer) {
		let start = 0;
		for (let end; (end = buffer.indexOf(0x0a, start)) !== -1; start = end + 1) {
			this.take(buffer.subarray(start, end));
			this.chain.append({ ...this.annotate?.(this.head), src: this.src, file: this.file, n: this.lines++, recv_rel_ms: this.rel ? this.rel() : null, bytes: this.bytes, sha256: this.hash.digest("hex") });
			this.reset();
		}
		this.take(buffer.subarray(start));
	}
	end() {
		const partial = this.bytes > 0;
		if (partial) this.chain.append({ src: this.src, file: this.file, partial_trailing_sha256: this.hash.digest("hex"), bytes: this.bytes });
		this.reset();
		return { lines: this.lines, partial };
	}
}

/** The bytes of a regular file that really is at dir/rel: no link anywhere on the way, so no reading outside the bundle. */
function readOwn(dir, rel) {
	const path = join(dir, rel);
	if (realpathSync(path) !== join(realpathSync(dir), rel)) throw new Error("is reached through a link");
	if (!statSync(path).isFile()) throw new Error("is not a regular file");
	return readFileSync(path);
}

/** The stream split at \n must be exactly the lines the chain has receipts for, in order. */
export function checkReceipts(dir, chainFile) {
	const v = verifyChain(join(dir, chainFile));
	if (!v.ok) return { ok: false, lines: 0, problems: [`${chainFile}: ${v.error}`] };
	const rows = readFileSync(join(dir, chainFile), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const file = RECEIPT_CHAINS[chainFile] ?? rows[0]?.file;
	const whole = rows.filter((r) => r.partial_trailing_sha256 === undefined);
	const cut = rows.find((r) => r.partial_trailing_sha256 !== undefined);
	const done = (problems) => ({ ok: problems.length === 0, lines: whole.length, problems });
	if (!file) return done(rows.length ? [`${chainFile}: receipts name no file`] : []);
	if (rows.some((r) => (r.file ?? file) !== file)) return done([`${chainFile}: receipts name another file than ${file}`]);
	let data = Buffer.alloc(0);
	try {
		data = readOwn(dir, file);
	} catch (e) {
		if (rows.length || e.code !== "ENOENT") return done([`${file}: ${e.code ?? e.message}`]);
	}
	let start = 0;
	for (let n = 0; n < whole.length; n++) {
		const end = data.indexOf(0x0a, start);
		if (end === -1) return done([`${file}: line ${n} is missing or unfinished`]);
		const line = data.subarray(start, end);
		if (line.length !== whole[n].bytes || createHash("sha256").update(line).digest("hex") !== whole[n].sha256) return done([`${file}: line ${n} differs from what was received`]);
		start = end + 1;
	}
	const rest = data.subarray(start);
	const same = cut ? rest.length === cut.bytes && createHash("sha256").update(rest).digest("hex") === cut.partial_trailing_sha256 : rest.length === 0;
	return done(same ? [] : [`${file}: bytes after line ${whole.length - 1} differ from what was received`]);
}

export function headsOf(chains) {
	return Object.fromEntries(Object.entries(chains).map(([path, c]) => [path, { events: c.seq, head: c.prev }]));
}
