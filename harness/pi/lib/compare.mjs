// Compare two runs of the same manifest (typically uninstrumented baseline vs instrumented) on what the MODEL saw
// and what the AGENT did. Ground truth is the provider-side log when present (it is outside both Pi and the harness),
// otherwise the tap log.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readChain } from "./chainlog.mjs";

function diffPaths(a, b, path = "", out = [], limit = 40) {
	if (out.length >= limit) return out;
	if (a === b) return out;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object" || Array.isArray(a) !== Array.isArray(b)) {
		out.push({ path: path || "$", a: preview(a), b: preview(b) });
		return out;
	}
	const keys = Array.isArray(a) ? Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i) : [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
	for (const k of keys) diffPaths(a[k], b[k], `${path}${Array.isArray(a) ? `[${k}]` : `.${k}`}`, out, limit);
	return out;
}
function preview(v) {
	if (v === undefined) return "<absent>";
	const s = typeof v === "string" ? v : JSON.stringify(v);
	if (s.length <= 160) return s;
	return `${s.slice(0, 70)} … ${s.slice(-70)} (${s.length} chars)`;
}
/** For two long strings, show only the window around the first difference. */
function firstStringDiff(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return null;
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return { at: i, a: a.slice(Math.max(0, i - 40), i + 80), b: b.slice(Math.max(0, i - 40), i + 80) };
}
function get(obj, path) {
	let cur = obj;
	for (const m of path.matchAll(/\.([^.[\]]+)|\[(\d+)\]/g)) cur = cur?.[m[1] ?? Number(m[2])];
	return cur;
}

function providerRequests(dir) {
	const p = join(dir, "provider", "mock.chain.jsonl");
	if (existsSync(p)) {
		const ev = readChain(p);
		const resp = new Map(ev.filter((e) => e.kind === "response").map((e) => [e.call, e]));
		const cancel = new Set(ev.filter((e) => e.kind === "cancel").map((e) => e.call));
		return { source: "provider-log", calls: ev.filter((e) => e.kind === "request" && e.call !== null).map((e) => ({ sha: e.body_sha256, body: e.body ?? null, headers: e.headers, path: e.path, response: resp.get(e.call) ? { status: resp.get(e.call).status, outcome: resp.get(e.call).outcome, text: resp.get(e.call).text ?? null, tool_calls: resp.get(e.call).tool_calls ?? null } : cancel.has(e.call) ? { outcome: "cancel" } : null })) };
	}
	const t = join(dir, "tap.chain.jsonl");
	if (existsSync(t)) {
		const ev = readChain(t);
		return { source: "wire-tap", calls: ev.filter((e) => e.kind === "request").map((e) => ({ sha: e.body_sha256, body: existsSync(join(dir, "blobs", e.body_sha256)) ? JSON.parse(readFileSync(join(dir, "blobs", e.body_sha256), "utf8")) : null, headers: e.headers.values, path: e.path, response: null })) };
	}
	return { source: null, calls: [] };
}
// null = not seen on both sides: neither equal nor different.
const eq = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : JSON.stringify(a) === JSON.stringify(b));
const all = (xs) => (xs.includes(false) ? false : !xs.length || xs.includes(null) ? null : true);
const readJson = (dir, f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null);

export function compareRuns(dirA, dirB) {
	const A = providerRequests(dirA);
	const B = providerRequests(dirB);
	const recA = readJson(dirA, "run-record.json");
	const recB = readJson(dirB, "run-record.json");
	const n = Math.max(A.calls.length, B.calls.length);
	const calls = [];
	for (let i = 0; i < n; i++) {
		const a = A.calls[i];
		const b = B.calls[i];
		if (!a || !b) {
			calls.push({ call: i + 1, present: { a: !!a, b: !!b }, request_identical: false });
			continue;
		}
		const same = eq(a.sha, b.sha);
		const entry = { call: i + 1, request_identical: same, request_sha256: same ? a.sha : { a: a.sha, b: b.sha }, path_identical: eq(a.path, b.path), headers_identical: eq(a.headers, b.headers), provider_response_identical: eq(a.response, b.response) };
		if (entry.headers_identical === false) entry.header_differences = diffPaths(a.headers, b.headers);
		if (same === false && a.body && b.body) {
			entry.differences = diffPaths(a.body, b.body).map((d) => {
				const va = get(a.body, d.path);
				const vb = get(b.body, d.path);
				return typeof va === "string" && typeof vb === "string" ? { path: d.path, first_difference: firstStringDiff(va, vb) } : d;
			});
		}
		calls.push(entry);
	}
	const wa = readChain(join(dirA, "controller.chain.jsonl")).find((e) => e.kind === "workdir_after")?.files ?? null;
	const wb = readChain(join(dirB, "controller.chain.jsonl")).find((e) => e.kind === "workdir_after")?.files ?? null;
	// A plane either side lacks is unknown; a call only one side made is a difference.
	const seen = A.source !== null && B.source !== null;
	const every = (key) => (seen ? all(calls.map((c) => (key in c ? c[key] : false))) : null);
	const allReq = every("request_identical");
	const allPath = every("path_identical");
	const allHdr = every("headers_identical");
	const allResp = every("provider_response_identical");
	const tools = (r) => (r?.tool_activity ?? []).map((t) => ({ tool: t.tool, id: t.tool_call_id, is_error: t.is_error, result_sha256: t.result_sha256 }));
	const hasEvents = (d) => existsSync(join(d, "pi-events.jsonl"));
	const toolsCmp = recA && recB && hasEvents(dirA) && hasEvents(dirB) ? JSON.stringify(tools(recA).map(({ result_sha256, ...x }) => x)) === JSON.stringify(tools(recB).map(({ result_sha256, ...x }) => x)) : null;
	const work = wa && wb ? JSON.stringify(wa) === JSON.stringify(wb) : null;
	const finalText = recA?.final_assistant_text_sha256 && recB?.final_assistant_text_sha256 ? recA.final_assistant_text_sha256.sha256 === recB.final_assistant_text_sha256.sha256 : null;
	const planes = { request_bodies: allReq, request_paths: allPath, request_headers: allHdr, provider_responses: allResp, tool_sequence: toolsCmp, workdir: work, final_assistant_text: finalText };
	const names = Object.keys(planes);
	return {
		schema: "faro.pi.compare/v1",
		a: { dir: dirA, run_id: recA?.run_id, instrumentation: recA?.instrumentation, status: recA?.status },
		b: { dir: dirB, run_id: recB?.run_id, instrumentation: recB?.instrumentation, status: recB?.status },
		ground_truth: { a: A.source, b: B.source },
		provider_calls: { a: A.calls.length, b: B.calls.length },
		every_request_body_byte_identical: allReq,
		every_request_header_identical: allHdr,
		every_provider_response_identical: allResp,
		tool_sequence_identical: toolsCmp,
		workdir_after_identical: work,
		final_assistant_text_identical: finalText,
		status_identical: recA && recB ? recA.status === recB.status : null,
		what_request_identity_covers: "A request body contains the system prompt, the tool declarations, every prior message and every tool result. Byte-identical bodies for every call therefore mean the model saw identical prompts, capabilities and tool results in both runs.",
		equivalent: all(Object.values(planes)),
		compared: names.filter((k) => planes[k] !== null),
		not_compared: names.filter((k) => planes[k] === null),
		calls,
	};
}
