#!/usr/bin/env node
// Second, code-independent verifier for a FARO result directory of any adapter (Pi, Claude Code, Codex): hash chains,
// SEAL.json, run-record.json. It imports nothing from the harness: canonical JSON, chain walking, seal recomputation,
// receipts and token sums are written again here, so a bug in the recorder cannot hide in both.
//
//   node verify.mjs <result-dir> [--anchor <sha256>]
//
// stdout: one JSON object {schema, checks:[{name,status,detail}], overall}. Exit 0 = consistent, 1 = inconsistent,
// 2 = unusable input (nothing on stdout). "Consistent" means the planes of the bundle agree with each other and with
// the seal. It does not say the task succeeded, and without --anchor it says nothing about who holds the bundle.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ZERO = "0".repeat(64);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const HEX64 = /^[0-9a-f]{64}$/i;

// ---------------------------------------------------------------- arguments
function usage(msg) {
	process.stderr.write(`${msg}\nusage: verify.mjs <result-dir> [--anchor <sha256>]\n`);
	process.exit(2);
}
const argv = process.argv.slice(2);
let dirArg = null;
let anchor = null;
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--anchor") {
		anchor = argv[++i];
		if (!anchor || !HEX64.test(anchor)) usage("--anchor needs a 64-hex-digit sha256");
		anchor = anchor.toLowerCase();
	} else if (argv[i].startsWith("--") || dirArg) usage(`unexpected argument: ${argv[i]}`);
	else dirArg = argv[i];
}
if (!dirArg) usage("missing <result-dir>");
const dir = resolve(dirArg);
if (!existsSync(dir) || !statSync(dir).isDirectory()) usage(`not a directory: ${dirArg}`);
if (!["SEAL.json", "manifest.json", "controller.chain.jsonl"].some((f) => existsSync(join(dir, f)))) usage("not a FARO result directory: no SEAL.json, manifest.json or controller.chain.jsonl");

// ---------------------------------------------------------------- primitives
function canonical(v) {
	if (v === null || v === undefined) return "null";
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v); // string, finite number, boolean (non-finite numbers become null, as JSON.stringify does)
}

/** Walk the chain bytes line by line. head = sha256 of the last line's bytes (ZERO when empty), whether or not it is valid. */
function walkChain(buf) {
	const records = [];
	const errors = [];
	let expectPrev = ZERO;
	let head = ZERO;
	let start = 0;
	let i = 0;
	while (start < buf.length) {
		const end = buf.indexOf(0x0a, start);
		if (end < 0) {
			errors.push("last line is not newline-terminated (truncated)");
			break;
		}
		const line = buf.subarray(start, end);
		let rec = null;
		try {
			rec = JSON.parse(line.toString("utf8"));
		} catch {
			errors.push(`line ${i} is not JSON`);
		}
		if (rec !== null && typeof rec === "object") {
			if (rec.seq !== i) errors.push(`line ${i} has seq ${JSON.stringify(rec.seq)} (record deleted, reordered or inserted)`);
			if (rec.prev !== expectPrev) errors.push(`line ${i} does not link to the line before it`);
			records.push(rec);
		}
		expectPrev = head = sha(line);
		start = end + 1;
		i++;
	}
	return { n: i, head, records, errors };
}

function allFiles() {
	const out = new Map();
	const links = new Map(); // listed with their target, never followed
	const odd = [];
	const walk = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			const rel = relative(dir, p);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) {
				if (rel !== "SEAL.json") {
					const b = readFileSync(p);
					out.set(rel, { bytes: b.length, sha256: sha(b) });
				}
			} else if (e.isSymbolicLink()) {
				if (rel !== "SEAL.json") links.set(rel, readlinkSync(p));
			} else odd.push(rel);
		}
	};
	walk(dir);
	return { files: out, links, odd };
}

const readJson = (rel) => {
	const p = join(dir, rel);
	return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};
const parseLines = (parts) => parts.filter(Boolean).flatMap((l) => {
	try {
		const v = JSON.parse(l);
		return v && typeof v === "object" ? [v] : [];
	} catch {
		return [];
	}
});
const readJsonLines = (rel) => (existsSync(join(dir, rel)) ? parseLines(readFileSync(join(dir, rel), "utf8").split("\n")) : []);
/** Only the finished lines: what follows the last newline was never a whole record. */
const readWholeLines = (rel) => (existsSync(join(dir, rel)) ? parseLines(readFileSync(join(dir, rel), "utf8").split("\n").slice(0, -1)) : []);
const tryJson = (rel) => {
	try {
		return readJson(rel);
	} catch {
		return null;
	}
};

// ---------------------------------------------------------------- load
const { files, links, odd } = allFiles();
const chainPaths = [...files.keys()].filter((p) => p.endsWith(".chain.jsonl"));
if (!chainPaths.includes("controller.chain.jsonl")) chainPaths.unshift("controller.chain.jsonl");
const chains = new Map(chainPaths.map((p) => [p, existsSync(join(dir, p)) ? walkChain(readFileSync(join(dir, p))) : null]));
const ctl = chains.get("controller.chain.jsonl")?.records ?? [];
const ctlKind = (k) => ctl.filter((e) => e.kind === k);
const runStart = ctlKind("run_start")[0] ?? null;
const runEnd = ctlKind("run_end").pop() ?? null;

let seal = null;
let sealErr = null;
try {
	seal = readJson("SEAL.json");
} catch (e) {
	sealErr = `SEAL.json is not valid JSON: ${e.message}`;
}
let sealHash = null; // recomputed, never the claimed value
if (seal && typeof seal === "object") {
	const { seal_sha256, ...body } = seal;
	sealHash = sha(canonical(body));
}

const declared = tryJson("manifest.json");
const schema = String(declared?.schema ?? tryJson("run-record.json")?.schema ?? "");
const adapter = schema.startsWith("faro.claude-code.") ? "claude" : schema.startsWith("faro.codex.") ? "codex" : "pi";
const finalised = files.has("finalise.json") ? (tryJson("finalise.json") ?? {}) : null;
// runs made since the controller marks its own process carry the newer guarantees
const current = !!runStart?.controller;
let anchored = false;
let adapterAudit = null;

// ---------------------------------------------------------------- checks
const checks = [];
function check(name, fn) {
	let r;
	try {
		r = fn();
	} catch (e) {
		r = { status: "fail", detail: `check could not run: ${e.message}` };
	}
	checks.push({ name, status: r.status, detail: r.detail });
}
const verdict = (problems, ok) => ({ status: problems.length ? "fail" : "pass", detail: problems.length ? problems.join("; ") : ok });
const cap = (arr, n = 6) => (arr.length > n ? [...arr.slice(0, n), `... ${arr.length - n} more`] : arr);

// 1. hash links and sequence numbers, one check per chain log
for (const [p, c] of chains) {
	check(`chain:${p}`, () => {
		if (!c) return { status: "fail", detail: "chain log is missing" };
		return verdict(cap(c.errors), `${c.n} records, every link and sequence number intact, head ${c.head.slice(0, 12)}...`);
	});
}

// 2. terminal head of each chain equals the head the seal recorded
check("heads", () => {
	if (!seal) return { status: "not_checked", detail: "no usable SEAL.json to compare chain heads with" };
	const sc = seal.chains ?? {};
	const problems = [];
	for (const [p, c] of chains) {
		if (!c) continue;
		const s = sc[p];
		if (!s) problems.push(`${p}: chain exists but the seal does not list it`);
		else if (s.head !== c.head || s.events !== c.n) problems.push(`${p}: terminal head or length differs from the seal (records cut, added or rewritten)`);
	}
	for (const p of Object.keys(sc)) if (!chains.get(p)) problems.push(`${p}: listed in the seal but absent`);
	return verdict(problems, `${chains.size} chain heads equal the heads recorded in the seal`);
});

// 3. the seal itself, and every file byte it names
check("seal", () => {
	if (sealErr) return { status: "fail", detail: sealErr };
	if (!seal) return { status: "fail", detail: "SEAL.json missing: the bundle was never sealed (partial evidence)" };
	const problems = [];
	if (seal.schema !== "faro.pi.seal/v1") problems.push(`unknown seal schema ${JSON.stringify(seal.schema)}`);
	if (sealHash !== seal.seal_sha256) problems.push("SEAL.json does not hash to its own seal_sha256");
	if (seal.sealed !== true) problems.push("seal says the bundle is not sealed (its secret scan found something)");
	const listed = new Map((Array.isArray(seal.files) ? seal.files : []).map((f) => [f.path, f]));
	for (const [p, f] of listed) {
		const cur = files.get(p);
		if (!cur) problems.push(`missing file: ${p}`);
		else if (cur.sha256 !== f.sha256 || cur.bytes !== f.bytes) problems.push(`modified file: ${p}`);
	}
	for (const p of files.keys()) if (p !== "harness-run-status.json" && !listed.has(p)) problems.push(`file added after sealing: ${p}`);
	let linkNote = "";
	if (Array.isArray(seal.links)) {
		const unlisted = new Map(links);
		for (const l of seal.links) {
			if (!unlisted.has(l.path)) problems.push(`missing link: ${l.path}`);
			else if (unlisted.get(l.path) !== l.target) problems.push(`link retargeted: ${l.path}`);
			unlisted.delete(l.path);
		}
		for (const p of unlisted.keys()) problems.push(`link added after sealing: ${p}`);
		linkNote = ` and ${seal.links.length} listed link(s) their targets`;
	} else if (links.size) linkNote = `; ${links.size} link(s) not covered: this bundle was sealed before links were listed`;
	for (const p of odd) problems.push(`not a file, folder or link: ${p}`);
	return verdict(cap(problems, 10), `seal hash recomputed; all ${listed.size} files match their sealed bytes and hashes${linkNote}`);
});

// 4. things the controller chain pinned that live outside the chains
check("binding", () => {
	if (!runStart) return { status: "fail", detail: "controller chain has no run_start record to bind the files to" };
	const problems = [];
	const notes = [];
	let manifest = null;
	try {
		manifest = readJson("manifest.json");
	} catch {
		problems.push("manifest.json is not valid JSON");
	}
	let unbound = false;
	if (manifest) {
		const stored = runStart.stored_manifest_sha256;
		if (stored && files.get("manifest.json").sha256 !== stored) problems.push("manifest.json does not hash to the stored_manifest_sha256 the controller recorded when writing it");
		if (manifest.task?.prompt?.redacted === true) {
			unbound = !stored;
			notes.push(stored ? "private-data mode: the stored file is bound by stored_manifest_sha256" : "manifest not bound: private-data mode stores the prompt as a hash and this bundle has no stored_manifest_sha256");
		} else if (sha(canonical(manifest)) !== runStart.manifest_sha256) problems.push("manifest.json does not hash to the manifest_sha256 the controller recorded at start");
		if (manifest.run_id !== runStart.run_id) problems.push("manifest run_id differs from the controller's run_id");
	}
	const launch = ctlKind("launch")[0];
	if (launch && files.has("launch.json") && files.get("launch.json").sha256 !== launch.launch_sha256) problems.push("launch.json does not hash to the launch_sha256 the controller recorded");
	const copied = ctlKind("provider_log_copied")[0];
	if (copied && files.has("provider/mock.chain.jsonl") && files.get("provider/mock.chain.jsonl").sha256 !== copied.sha256) problems.push("provider log copy does not hash to the sha256 the controller recorded when copying it");
	const exit = ctlKind("exit")[0];
	const obs = chains.get("observer.chain.jsonl");
	if (exit && obs && typeof exit.observer_records === "number" && exit.observer_records !== obs.n) problems.push(`controller counted ${exit.observer_records} observer records, the observer log has ${obs.n}`);
	let rec = null;
	try {
		rec = readJson("run-record.json");
	} catch {}
	if (rec && rec.run_id !== runStart.run_id) problems.push("run-record run_id differs from the controller's run_id");
	const note = notes.length ? ` (${notes.join("; ")})` : "";
	if (unbound && !problems.length) return { status: "not_checked", detail: `launch, provider copy, observer count and run id agree with the controller chain${note}` };
	return verdict(problems, `manifest, launch, provider copy, observer count and run id agree with the controller chain${note}`);
});

// 4b. each stream on disk is, line for line, what the controller received
const RECEIPTS = { "claude-events.chain.jsonl": "claude-stream.jsonl", "pi-events.receipts.chain.jsonl": "pi-events.jsonl", "codex-events.receipts.chain.jsonl": "native/codex-events.jsonl" };
check("receipts", () => {
	const present = Object.entries(RECEIPTS).filter(([c]) => chains.get(c));
	if (!present.length) return { status: "not_checked", detail: "no receipt chain: nothing here shows that the stream is what the controller received" };
	const problems = [];
	const ok = [];
	for (const [chainFile, file] of present) {
		const c = chains.get(chainFile);
		if (c.errors.length) problems.push(`${chainFile}: ${c.errors[0]}`);
		// rows written before receipts named their file mean the stream the chain is for
		if (c.records.some((r) => r.file !== undefined && r.file !== file)) problems.push(`${chainFile}: receipts name another file than ${file}`);
		const whole = c.records.filter((r) => r.partial_trailing_sha256 === undefined);
		const cut = c.records.find((r) => r.partial_trailing_sha256 !== undefined);
		if (!files.has(file) && c.records.length) {
			problems.push(`${file}: received but not in the bundle`);
			continue;
		}
		const data = files.has(file) ? readFileSync(join(dir, file)) : Buffer.alloc(0);
		let start = 0;
		let bad = null;
		for (let n = 0; n < whole.length && !bad; n++) {
			const end = data.indexOf(0x0a, start);
			if (end < 0) bad = `${file}: line ${n} is missing or unfinished`;
			else if (end - start !== whole[n].bytes || sha(data.subarray(start, end)) !== whole[n].sha256) bad = `${file}: line ${n} differs from what was received`;
			start = end + 1;
		}
		const rest = data.subarray(start);
		if (!bad && !(cut ? rest.length === cut.bytes && sha(rest) === cut.partial_trailing_sha256 : rest.length === 0)) bad = `${file}: bytes after line ${whole.length - 1} differ from what was received`;
		if (bad) problems.push(bad);
		else ok.push(`${whole.length} line(s) of ${file}${cut ? " and its unfinished last line" : ""}`);
	}
	return verdict(problems, `${ok.join(", ")} are what the controller received`);
});

// 5. token totals recomputed from the raw events
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
function classes(u) {
	const none = { input_uncached: null, cache_read: null, cache_write: null, output: null, reasoning: null };
	if (!u || typeof u !== "object") return none;
	if (num(u.prompt_tokens) !== null || num(u.completion_tokens) !== null) {
		// chat completions: prompt_tokens includes cached tokens
		const cached = num(u.prompt_tokens_details?.cached_tokens);
		const write = num(u.prompt_tokens_details?.cache_write_tokens ?? u.prompt_tokens_details?.cache_creation_tokens);
		const p = num(u.prompt_tokens);
		return { input_uncached: p === null ? null : p - (cached ?? 0) - (write ?? 0), cache_read: cached, cache_write: write, output: num(u.completion_tokens), reasoning: num(u.completion_tokens_details?.reasoning_tokens) };
	}
	if (num(u.cache_read_input_tokens) !== null || num(u.cache_creation_input_tokens) !== null || (num(u.input_tokens) !== null && u.input_tokens_details === undefined && u.output_tokens_details === undefined && u.total_tokens === undefined)) {
		// anthropic: input_tokens excludes cache reads and writes
		return { input_uncached: num(u.input_tokens), cache_read: num(u.cache_read_input_tokens), cache_write: num(u.cache_creation_input_tokens), output: num(u.output_tokens), reasoning: num(u.output_tokens_details?.thinking_tokens) };
	}
	if (num(u.input_tokens) !== null || num(u.output_tokens) !== null) {
		// responses API: input_tokens includes cached tokens
		const cached = num(u.input_tokens_details?.cached_tokens);
		const write = num(u.input_tokens_details?.cache_write_tokens);
		const i = num(u.input_tokens);
		return { input_uncached: i === null ? null : i - (cached ?? 0) - (write ?? 0), cache_read: cached, cache_write: write, output: num(u.output_tokens), reasoning: num(u.output_tokens_details?.reasoning_tokens) };
	}
	return none;
}

/** One entry per provider HTTP attempt, from the most independent plane present: wire tap, else the observer. */
function wireCalls() {
	const tap = chains.get("tap.chain.jsonl");
	if (tap) {
		const by = new Map();
		for (const e of tap.records) {
			if (e.call === undefined) continue;
			if (!by.has(e.call)) by.set(e.call, {});
			by.get(e.call)[e.kind] = e;
		}
		return { src: "wire-tap", calls: [...by.entries()].sort((a, b) => a[0] - b[0]).map(([n, c]) => ({ n, status: c.policy_block ? c.policy_block.status_returned : (c.response?.status ?? null), outcome: c.policy_block ? "policy_block" : (c.response?.outcome ?? "no_response_recorded"), malformed: c.response?.facts?.malformed_frames ?? null, raw: c.response?.facts?.usage ?? null })) };
	}
	const obs = chains.get("observer.chain.jsonl");
	if (obs) {
		const ev = obs.records.map((r) => r.ev).filter(Boolean);
		const calls = ev.filter((e) => e.k === "obs.provider_request").map((rq) => {
			const resp = ev.filter((e) => e.k === "obs.provider_response" && e.request_n === rq.request_n).pop();
			const sum = ev.find((e) => e.k === "obs.provider_stream_summary" && e.request_n === rq.request_n);
			return { n: rq.request_n, status: resp?.status ?? null, outcome: resp ? (resp.status >= 200 && resp.status < 300 ? (sum ? "stream_observed" : "headers_only") : "http_error") : "no_response_recorded", malformed: null, raw: sum?.last_usage ?? null };
		});
		return { src: "observer", calls };
	}
	return { src: "none", calls: [] };
}

const nonNull = (o) => (o && Object.values(o).some((v) => v !== null) ? o : null);
/** Claude Code logs one response once per content block: per message id the largest value of each class, then the sum. */
function claudeTotal(entries) {
	const byId = new Map();
	for (const e of entries) {
		if (e.type !== "assistant" || !e.message?.id) continue;
		const cur = byId.get(e.message.id) ?? {};
		for (const [k, v] of Object.entries(claudeClasses(e.message.usage))) cur[k] = v === null ? (cur[k] ?? null) : Math.max(cur[k] ?? 0, v);
		byId.set(e.message.id, cur);
	}
	const list = [...byId.values()];
	return nonNull(Object.fromEntries(Object.keys(claudeClasses(null)).map((k) => [k, list.some((x) => x[k] !== null) ? list.reduce((s, x) => s + (x[k] ?? 0), 0) : null])));
}
function claudeClasses(u) {
	return { input_uncached: num(u?.input_tokens), cache_read: num(u?.cache_read_input_tokens), cache_write: num(u?.cache_creation_input_tokens), output_including_reasoning: num(u?.output_tokens) };
}
/** [what, value the record states, value the raw files give] for the figures a Claude Code record sums itself. */
function claudeFigures(rec) {
	const stream = readWholeLines("claude-stream.jsonl");
	const result = stream.filter((e) => e.type === "result").pop();
	const transcript = [...files.keys()].find((p) => p.startsWith("claude-transcript/") && p.endsWith(".jsonl"));
	const c = rec.tokens?.claude_reported;
	return [
		["stream_deduped", c?.stream_deduped?.v, claudeTotal(stream)],
		["result_usage", c?.result_usage?.v, result ? nonNull(claudeClasses(result.usage)) : null],
		["transcript_deduped", c?.transcript_deduped?.v, transcript ? claudeTotal(readWholeLines(transcript)) : null],
	];
}
const codexCounts = (u, total) => ({ input: num(u?.input_tokens), cached_input: num(u?.cached_input_tokens), cache_write_input: num(u?.cache_write_input_tokens), output: num(u?.output_tokens), reasoning_output: num(u?.reasoning_output_tokens), ...(total && { total: num(u?.total_tokens) }) });
/** The same for Codex: the parent thread's token usage records, and the turn totals of its event stream. */
function codexFigures(rec) {
	const exec = readWholeLines("native/codex-events.jsonl");
	const thread = exec.find((e) => e.type === "thread.started")?.thread_id;
	const rollouts = [...files.keys()].filter((p) => p.startsWith("native/rollout/") && p.endsWith(".jsonl")).sort().map((p) => readWholeLines(p));
	const idOf = (r) => {
		const meta = r.filter((e) => e.type === "session_meta").pop()?.payload;
		return meta?.id ?? meta?.session_id ?? null;
	};
	const requests = rollouts.filter((r) => !thread || idOf(r) === thread).flat().filter((e) => e.type === "token_usage_record").map((e) => codexCounts(e.payload?.usage, true));
	const sum = requests.length ? Object.fromEntries(Object.keys(codexCounts(null, true)).map((k) => [k, requests.every((r) => r[k] !== null) ? requests.reduce((s, r) => s + r[k], 0) : null])) : null;
	const turns = exec.filter((e) => e.type === "turn.completed").map((e) => (e.usage && typeof e.usage === "object" ? codexCounts(e.usage, false) : null));
	const t = rec.tokens?.codex;
	const stated = t?.requests?.v?.map((r) => Object.fromEntries(Object.keys(codexCounts(null, true)).map((k) => [k, r[k] ?? null]))) ?? null;
	return [
		["sum_of_requests", t?.sum_of_requests?.v, sum],
		["requests", stated, requests.length ? requests : null],
		["per_turn_exec_json", t?.per_turn_exec_json?.v, turns.length ? turns : null],
	];
}
const SOURCES = { claude: ["claude-stream.jsonl", "claude-transcript/"], codex: ["native/codex-events.jsonl", "native/rollout/"] };

check("usage", () => {
	let rec;
	try {
		rec = readJson("run-record.json");
	} catch (e) {
		return { status: "fail", detail: `run-record.json is not valid JSON: ${e.message}` };
	}
	if (!rec) return { status: "not_checked", detail: "no run-record.json to compare the raw events with" };
	if (SOURCES[adapter] && ![...files.keys()].some((p) => SOURCES[adapter].some((s) => p.startsWith(s)))) return { status: "not_checked", detail: `no usage source in this bundle (${SOURCES[adapter].join(", ")}): the record's figures are not recomputed` };
	const problems = [];
	let found = 0; // figures a raw source actually gave
	const { src, calls } = wireCalls();
	const failedCall = (c) => (c.status ?? 200) >= 400 || !["complete", "stream_observed"].includes(c.outcome) || (c.malformed ?? 0) > 0;
	const eligible = calls.filter((c) => c.status >= 200 && c.status < 300 && c.outcome !== "policy_block");
	const classMap = [["input_uncached", "input_uncached"], ["cache_read", "cache_read"], ["cache_write", "cache_write"], ["output", "output_including_reasoning"], ["reasoning", "reasoning"]];
	const lines = [];
	for (const [key, recKey] of classMap) {
		const outputSide = key === "output" || key === "reasoning";
		// a cut or corrupted stream never delivered its final usage: its output-side counts are placeholders, not tokens
		const have = eligible.filter((c) => classes(c.raw)[key] !== null && !(outputSide && failedCall(c)));
		const total = have.length ? have.reduce((s, c) => s + classes(c.raw)[key], 0) : null;
		if (total !== null) found++;
		const got = rec.tokens?.[recKey];
		if (!got || (got.v ?? null) !== total) problems.push(`${recKey}: record says ${JSON.stringify(got?.v ?? null)}, raw events give ${JSON.stringify(total)}`);
		else if (total !== null && got.complete !== (have.length === eligible.length)) problems.push(`${recKey}: record's completeness flag disagrees with the raw events`);
		lines.push(`${recKey}=${total}`);
	}
	if (src !== "none") {
		const rc = rec.provider_calls;
		if (rc?.http_attempts !== calls.length) problems.push(`record counts ${rc?.http_attempts} provider attempts, raw events show ${calls.length}`);
		else calls.forEach((c, i) => canonical(rc.calls?.[i]?.usage_raw ?? null) !== canonical(c.raw ?? null) && problems.push(`call ${c.n}: record's raw usage differs from the raw event`));
	}
	// the participant's own counters, summed from its event stream
	const msgs = readJsonLines("pi-events.jsonl").filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => e.message.usage ?? {});
	const piWant = msgs.length ? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 } : null;
	for (const u of msgs) for (const k of Object.keys(piWant)) piWant[k] += u[k] ?? 0;
	// a missing event stream is reported by completeness; do not also report its counters as a usage mismatch
	const piSkipped = !files.has("pi-events.jsonl") && rec.tokens?.pi_reported?.v != null;
	if (!piSkipped && canonical(rec.tokens?.pi_reported?.v ?? null) !== canonical(piWant)) problems.push("pi_reported totals differ from the Pi event stream");
	const native = adapter === "claude" ? claudeFigures(rec) : adapter === "codex" ? codexFigures(rec) : [];
	for (const [what, stated, want] of native) {
		if (want !== null) found++;
		if (canonical(stated ?? null) !== canonical(want)) problems.push(`${what}: record says ${canonical(stated ?? null).slice(0, 200)}, raw files give ${canonical(want).slice(0, 200)}`);
	}
	if (!problems.length && !found && !msgs.length) return { status: "not_checked", detail: "no usage source gave a token count: nothing to compare the record with" };
	if (!problems.length && native.length) return { status: "pass", detail: `token figures recomputed from the raw files equal the record (${native.filter(([, , w]) => w !== null).map(([n]) => n).join(", ")}); no wire source exists for this adapter` };
	return verdict(cap(problems), `token totals recomputed from ${calls.length} ${src} call(s) and ${msgs.length} Pi message(s) equal the record (${lines.join(", ")})${piSkipped ? "; pi_reported not recomputed: pi-events.jsonl absent" : ""}`);
});

// 5b. what the record says was asked and how it ended, against the manifest and the controller chain
const SUCCESS = { pi: ["completed", "completed_after_errors", "no_provider_call", "exited_unobserved"], claude: ["exited"], codex: ["completed", "completed_after_errors"] };
/** Why the chain and the streams cannot call this run a success, or null. */
function notASuccess() {
	const signal = runEnd[`${adapter}_term_signal`] ?? ctlKind("exit")[0]?.child_exit?.signal ?? null;
	const code = runEnd[`${adapter}_exit_code`];
	if (signal) return { exitFact: true, why: `the controller saw the process end by ${signal}`, means: "ended_in_error" };
	if (code === null && runStart?.instrumentation?.rusage !== false) return { exitFact: true, why: "the controller has no exit record of the process", means: "ended_without_exit_record" };
	if ((code ?? 0) !== 0) return { why: `the process exit code was ${code}` };
	if (adapter === "claude") {
		const result = readWholeLines("claude-stream.jsonl").filter((e) => e.type === "result").pop();
		if (!result) return { why: "the stream has no result event" };
		if (result.is_error === true) return { why: "the stream's result event reports an error" };
	} else if (adapter === "codex") {
		const types = readWholeLines("native/codex-events.jsonl").map((e) => e.type);
		if (!types.includes("turn.completed") || types.includes("turn.failed")) return { why: "the event stream has no completed turn, or a failed one" };
	} else {
		const last = readJsonLines("pi-events.jsonl").filter((e) => e.type === "message_end" && e.message?.role === "assistant").pop();
		if (["error", "aborted"].includes(last?.message.stopReason)) return { why: `the last assistant message stopped with ${last.message.stopReason}` };
	}
	return null;
}
check("record", () => {
	const rec = readJson("run-record.json");
	if (!rec) return { status: "not_checked", detail: "no run-record.json" };
	if (!declared || !runStart) return { status: "not_checked", detail: "no manifest.json or run_start to compare the record with" };
	const P = declared.participant ?? {};
	const asked = adapter === "claude" ? { model: rec.participant?.requested_model, effort: rec.participant?.requested_effort } : { model: rec.participant?.model?.requested, effort: rec.participant?.effort?.requested };
	const problems = [];
	for (const k of ["model", "effort"]) if ((asked[k]?.v ?? null) !== (P[k] ?? null)) problems.push(`asked ${k}: record says ${JSON.stringify(asked[k]?.v ?? null)}, manifest says ${JSON.stringify(P[k] ?? null)}`);
	const pre = ctlKind("preflight")[0];
	const use = rec.data_use ?? null;
	if (canonical(use) !== canonical(pre?.data_use ?? null)) problems.push("data use differs from what the controller's preflight recorded");
	else if (use && declared.data_use?.classification && use.classification !== declared.data_use.classification) problems.push("data use classification differs from the manifest");
	const st = rec.status;
	const stops = ["refused", "failed_to_start", "interrupted"];
	let explained = null;
	if (!runEnd) st === "incomplete_evidence" || problems.push(`status '${st}', but the controller chain has no run_end`);
	else if (stops.includes(runEnd.status)) st === runEnd.status || problems.push(`status '${st}', but the controller ended the run as '${runEnd.status}'`);
	else if (stops.includes(st)) problems.push(`status '${st}', but the controller ended the run as '${runEnd.status}'`);
	else if (SUCCESS[adapter].includes(st)) {
		const n = notASuccess();
		// records from before the current custody did not classify a signal or a missing exit record: that is old wording, not an edit
		if (n?.exitFact && !current) explained = `the stored record says '${st}' but ${n.why}. This bundle is from before that was classified: today's rule reads it as '${n.means}'. The record cannot be confirmed`;
		else if (n) problems.push(`status '${st}', but ${n.why}`);
	} else if (st === "ended_in_error" && !notASuccess()) problems.push(`status '${st}', but the exit record and the stream show no error`);
	if (explained && !problems.length) return { status: "not_checked", detail: explained };
	return verdict(problems, `asked model and effort, data use and terminal status '${st}' agree with the manifest and the controller chain`);
});

// 5c. the status file is outside the seal: it must repeat what the seal recorded
check("status", () => {
	const t = seal?.terminal ?? null;
	const sealed = t ? `the seal records state '${t.state}' (outcome '${t.outcome}')` : "the seal records no terminal state";
	const st = readJson("harness-run-status.json");
	if (!st) return { status: "not_checked", detail: `no harness-run-status.json; ${sealed}` };
	if (!seal) return { status: "not_checked", detail: "no SEAL.json to compare the status file with" };
	const problems = [];
	if (runStart && st.run_id !== runStart.run_id) problems.push("run_id differs from the controller's");
	if (st.evidence_sealed !== (seal.sealed === true)) problems.push("evidence_sealed differs from the seal");
	if (st.seal_sha256 !== undefined && st.seal_sha256 !== sealHash) problems.push("seal_sha256 differs from the recomputed seal hash");
	if (t) for (const k of ["state", "outcome", "collection", "child_exit", "audit"]) if (canonical(st[k] ?? null) !== canonical(t[k] ?? null)) problems.push(`${k}: status file says ${JSON.stringify(st[k] ?? null)}, seal says ${JSON.stringify(t[k] ?? null)}`);
	if (!t && !problems.length) return { status: "not_checked", detail: `${sealed} (sealed before it did): state '${st.state}' is unconfirmed` };
	return verdict(problems, `the status file repeats what the seal recorded: ${sealed}`);
});

// 5d. the adapter's own cross-plane audit: reported, not repeated
check("audit", () => {
	const a = readJson("audit.json");
	if (!a) return { status: "not_checked", detail: "no audit.json" };
	const failed = (Array.isArray(a.findings) ? a.findings : []).filter((f) => f.severity === "fail").map((f) => f.id);
	adapterAudit = { verdict: a.verdict ?? null, failed };
	const problems = [];
	if (a.verdict !== "consistent" || failed.length) problems.push(`the adapter's own audit says ${a.verdict}${failed.length ? `: ${failed.join(", ")}` : ""}`);
	if (seal?.terminal?.audit && seal.terminal.audit !== a.verdict) problems.push(`audit.json says ${a.verdict}, the seal recorded ${seal.terminal.audit}`);
	if (problems.length && finalised) problems.push("the run was finalised after an interruption, so a missing run_end is expected; it still is not a consistent run");
	return verdict(problems, "the adapter's audit says consistent (its cross-plane comparisons are not repeated here)");
});

// 6. every declared artifact present; partial runs flagged
check("completeness", () => {
	const problems = [];
	const need = (p, why) => files.has(p) || problems.push(`missing ${p}${why ? ` (${why})` : ""}`);
	for (const p of ["SEAL.json", "manifest.json", "run-record.json", "audit.json"]) {
		if (p === "SEAL.json" ? !existsSync(join(dir, p)) : !files.has(p)) problems.push(`missing ${p}`);
	}
	need("controller.chain.jsonl");
	if (!runStart) problems.push("partial run: controller chain has no run_start");
	if (!runEnd) problems.push("partial run: controller chain has no run_end (the controller was interrupted; evidence is incomplete)");
	if (ctlKind("launch").length) need("launch.json", "the controller launched a participant");
	if (ctlKind("tap_start").length) {
		need("tap.chain.jsonl", "the controller started the wire tap");
		const tap = chains.get("tap.chain.jsonl");
		if (tap && tap.records[tap.records.length - 1]?.kind !== "tap_stop") problems.push("partial run: tap log does not end with tap_stop (cut short)");
	}
	if ((ctlKind("exit")[0]?.stdout_events ?? 0) > 0) need("pi-events.jsonl", "the controller counted Pi events on stdout");
	if ((ctlKind("exit")[0]?.observer_records ?? 0) > 0) need("observer.chain.jsonl", "the controller counted observer records");
	if (ctlKind("provider_log_copied").length || ctlKind("provider_log_window").length) need("provider/mock.chain.jsonl", "the controller recorded the provider log");
	const stream = SOURCES[adapter]?.[0];
	if (stream && (ctlKind("exit")[0]?.stdout_bytes ?? 0) > 0) need(stream, "the controller counted output on stdout");
	if (adapter === "codex") for (const f of ctlKind("rollout_collect")[0]?.found ?? []) need(`native/rollout/${f}`, "the controller collected it");
	if (finalised) problems.unshift(`partial run: sealed after an interruption by ${finalised.finalised_by ?? "an unnamed person"}`);
	for (const p of Object.keys(seal?.chains ?? {})) need(p, "chain named in the seal");
	for (const f of Array.isArray(seal?.files) ? seal.files : []) need(f.path, "file named in the seal");
	let status = null;
	try {
		status = readJson("run-record.json")?.status ?? null;
	} catch {}
	if (status === "incomplete_evidence") problems.push("partial run: run-record status is incomplete_evidence");
	return verdict([...new Set(cap(problems, 10))], `all declared artifacts present; run ended '${runEnd?.status}', record status '${status}' (evidence completeness only, not task success)`);
});

// 7. external anchor: only the seal hash covers the whole bundle
check("anchor", () => {
	if (!anchor) return { status: "not_checked", detail: "not anchored: no --anchor given, so nothing here proves these are the files that were originally produced" };
	anchored = anchor === sealHash;
	if (anchored) return { status: "pass", detail: "the supplied anchor equals the recomputed seal_sha256" };
	const head = [...chains].find(([, c]) => c?.n && c.head === anchor);
	if (head) return { status: "not_checked", detail: `covers only ${head[0]}: the supplied anchor is that chain's head, so the rest of the bundle is not anchored` };
	return { status: "fail", detail: "the supplied anchor equals neither the recomputed seal hash nor any chain head: the bundle is not the one that was anchored" };
});

const overall = checks.some((c) => c.status === "fail") ? "inconsistent" : "consistent";
process.stdout.write(`${JSON.stringify({ schema: "faro-verify/1", checks, overall, anchored, adapter_audit: adapterAudit })}\n`);
process.exit(overall === "consistent" ? 0 : 1);
