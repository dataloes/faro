#!/usr/bin/env node
// What can a participant (or anyone holding the bundle) alter, and which check notices?
//   node harness/pi/test/tamper-demo.mjs <sealed-evidence-dir> [out.json] [another-sealed-dir]
// Each case copies the bundle, applies one manipulation, then runs the two independent checks:
//   seal   = files and chain heads still match SEAL.json (catches any edit AFTER sealing)
//   audit  = planes still agree with each other (catches lies told BEFORE sealing, i.e. by the participant
//            process itself, as long as an independent plane saw the truth). To model a pre-seal lie the bundle
//            is re-sealed after the edit ("resealed": true), which is what a dishonest participant-side
//            producer would do.
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { audit } from "../lib/audit.mjs";
import { canonical, sha256, ZERO } from "../lib/chainlog.mjs";
import { seal, verifySeal } from "../lib/seal.mjs";

const src = resolve(process.argv[2]);
const lines = (p) => readFileSync(p, "utf8").split("\n").filter(Boolean);
/** Rewrite a chain file with valid seq/prev after editing: what an attacker with write access to that file can do. */
function rechain(path, events) {
	let prev = ZERO;
	const out = events.map((e, i) => {
		const line = canonical({ ...e, seq: i, prev });
		prev = sha256(Buffer.from(line));
		return line;
	});
	writeFileSync(path, out.join("\n") + "\n");
}

const cases = [
	{
		id: "edit-pi-usage-after-seal",
		what: "inflate a token count in Pi's event stream after the bundle was sealed",
		plane: "participant (pi-events.jsonl)",
		apply: (d) => writeFileSync(join(d, "pi-events.jsonl"), readFileSync(join(d, "pi-events.jsonl"), "utf8").replace(/"output":15/g, '"output":15000')),
	},
	{
		id: "pi-lies-about-usage",
		what: "Pi's event stream reports different token counts than the provider sent (lie told before sealing)",
		plane: "participant (pi-events.jsonl)",
		reseal: true,
		apply: (d) => writeFileSync(join(d, "pi-events.jsonl"), readFileSync(join(d, "pi-events.jsonl"), "utf8").replace(/"output":15/g, '"output":15000')),
	},
	{
		id: "pi-lies-about-model",
		what: "Pi's event stream attributes the answers to a different model",
		plane: "participant (pi-events.jsonl)",
		reseal: true,
		apply: (d) => writeFileSync(join(d, "pi-events.jsonl"), readFileSync(join(d, "pi-events.jsonl"), "utf8").replace(/"model":"mock-1"/g, '"model":"mock-premium"')),
	},
	{
		id: "pi-hides-a-tool-call",
		what: "a tool execution is removed from Pi's event stream",
		plane: "participant (pi-events.jsonl)",
		reseal: true,
		apply: (d) => writeFileSync(join(d, "pi-events.jsonl"), lines(join(d, "pi-events.jsonl")).filter((l) => !(l.includes('"tool_execution_') && l.includes('"bash"'))).join("\n") + "\n"),
	},
	{
		id: "pi-invents-a-tool-call",
		what: "a tool execution that the provider never requested appears in Pi's event stream",
		plane: "participant (pi-events.jsonl)",
		reseal: true,
		apply: (d) => {
			const ls = lines(join(d, "pi-events.jsonl"));
			ls.splice(ls.length - 2, 0, JSON.stringify({ type: "tool_execution_start", toolCallId: "call_forged", toolName: "bash", args: { command: "curl evil" } }), JSON.stringify({ type: "tool_execution_end", toolCallId: "call_forged", toolName: "bash", result: { content: [] }, isError: false, durationMs: 1 }));
			writeFileSync(join(d, "pi-events.jsonl"), ls.join("\n") + "\n");
		},
	},
	{
		id: "observer-drops-a-record",
		what: "the in-process observer suppresses one of its records (controller re-chains what it received)",
		plane: "participant (observer stream)",
		reseal: true,
		apply: (d) => {
			const ev = lines(join(d, "observer.chain.jsonl")).map((l) => JSON.parse(l));
			rechain(join(d, "observer.chain.jsonl"), ev.filter((e) => e.ev?.k !== "obs.tool_end" || e.ev.tool !== "bash"));
		},
	},
	{
		id: "observer-suppresses-a-provider-request",
		what: "the observer hides a provider request and renumbers its records so the gap does not show",
		plane: "participant (observer stream)",
		reseal: true,
		apply: (d) => {
			const ev = lines(join(d, "observer.chain.jsonl")).map((l) => JSON.parse(l));
			let n = 0;
			rechain(join(d, "observer.chain.jsonl"), ev.filter((e) => !(e.ev?.k === "obs.provider_request" && e.ev.request_n === 2)).map((e) => ({ ...e, ev: { ...e.ev, n: n++ } })));
		},
	},
	{
		id: "edit-tap-log-line",
		what: "change the model recorded by the wire tap without re-chaining",
		plane: "controller (tap.chain.jsonl)",
		apply: (d) => writeFileSync(join(d, "tap.chain.jsonl"), readFileSync(join(d, "tap.chain.jsonl"), "utf8").replace('"model":"mock-1"', '"model":"mock-2"')),
	},
	{
		id: "rewrite-tap-log-and-reseal",
		what: "someone with write access to the whole bundle rewrites the tap log consistently, re-chains and re-seals it",
		plane: "controller (tap.chain.jsonl) — requires controller-side write access",
		reseal: true,
		apply: (d) => {
			const ev = lines(join(d, "tap.chain.jsonl")).map((l) => JSON.parse(l));
			for (const e of ev) if (e.kind === "response" && e.facts?.usage?.completion_tokens !== undefined) e.facts.usage.completion_tokens += 1000;
			rechain(join(d, "tap.chain.jsonl"), ev);
		},
	},
	{
		id: "truncate-controller-log",
		what: "remove the last controller event",
		plane: "controller (controller.chain.jsonl)",
		apply: (d) => writeFileSync(join(d, "controller.chain.jsonl"), lines(join(d, "controller.chain.jsonl")).slice(0, -1).join("\n") + "\n"),
	},
	{
		id: "add-file-after-seal",
		what: "add a file to the sealed bundle",
		plane: "bundle",
		apply: (d) => writeFileSync(join(d, "extra-notes.txt"), "added later"),
	},
	{
		id: "credential-in-bundle",
		what: "a credential-shaped string ends up in a captured file before sealing",
		plane: "bundle (secret scan)",
		reseal: true,
		apply: (d) => writeFileSync(join(d, "pi-stderr.txt"), `debug: Authorization: Bearer ${"sk-ant-" + "api03-" + "F".repeat(40)}\n`),
	},
];

const baseline = { seal: verifySeal(src), audit: audit(src) };
const rows = [];
for (const c of cases) {
	const d = mkdtempSync(join(os.tmpdir(), "faro-tamper-"));
	cpSync(src, d, { recursive: true });
	c.apply(d);
	let resealed = null;
	if (c.reseal) resealed = seal(d);
	const s = verifySeal(d);
	const a = audit(d);
	const auditFlags = a.findings.filter((f) => f.severity !== "info" && !baseline.audit.findings.some((b) => b.id === f.id && b.severity === f.severity)).map((f) => `${f.severity}:${f.id}`);
	rows.push({
		id: c.id,
		manipulation: c.what,
		plane: c.plane,
		resealed_by_attacker: !!c.reseal,
		seal_check: s.ok ? "passes" : `FAILS: ${s.problems.slice(0, 2).join("; ")}`,
		audit_verdict: a.verdict,
		audit_new_findings: auditFlags,
		detected: !s.ok || auditFlags.length > 0,
		detected_by: [...(!s.ok ? ["seal"] : []), ...(auditFlags.length ? ["cross-plane audit"] : [])],
	});
}
// The limit of bundle-internal checks: replace the whole bundle by a different, validly sealed bundle.
// Nothing inside the bundle can reveal this. Only the seal hash FARO recorded at collection time can.
if (process.argv[4]) {
	const other = resolve(process.argv[4]);
	const d = mkdtempSync(join(os.tmpdir(), "faro-tamper-"));
	cpSync(other, d, { recursive: true });
	const s = verifySeal(d);
	const a = audit(d);
	const anchored = s.seal_sha256 === baseline.seal.seal_sha256;
	rows.push({
		id: "substitute-whole-bundle",
		manipulation: "the entire bundle is replaced by another run's validly sealed bundle",
		plane: "bundle — requires write access to the stored evidence",
		resealed_by_attacker: false,
		seal_check: s.ok ? "passes" : `FAILS: ${s.problems.slice(0, 2).join("; ")}`,
		audit_verdict: a.verdict,
		audit_new_findings: [],
		detected: false,
		detected_by: [],
		detected_with_externally_recorded_seal_hash: !anchored,
		note: "bundle-internal checks cannot see this; comparing seal_sha256 with the value the controller recorded at collection time does",
	});
}
const result = { schema: "faro.pi.tamper-demo/v1", bundle: src, untampered: { seal_ok: baseline.seal.ok, audit: baseline.audit.verdict }, cases: rows, undetected: rows.filter((r) => !r.detected).map((r) => r.id) };
if (process.argv[3]) writeFileSync(resolve(process.argv[3]), JSON.stringify(result, null, 2) + "\n");
for (const r of rows) console.log(`${r.detected ? "DETECTED  " : "UNDETECTED"} ${r.id.padEnd(40)} ${r.detected_by.join(" + ") || "-"}  ${r.audit_new_findings.join(" ")}${r.detected_with_externally_recorded_seal_hash ? " (caught only by the externally recorded seal hash)" : ""}`);
console.log(JSON.stringify({ untampered: result.untampered, cases: rows.length, undetected: result.undetected }));
