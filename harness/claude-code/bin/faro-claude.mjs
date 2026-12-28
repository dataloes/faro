#!/usr/bin/env node
// faro-claude: FARO research harness around the OFFICIAL Claude Code binary (see README.md in the parent directory).
//   Passive: one `claude -p` invocation, prompt unchanged, subscription sign-in used in place, nothing steered, no wall limit
//   unless the manifest sets limits.wall_ms. Every run ends with harness-run-status.json. Exit 0 of `run` means the evidence is
//   sealed and consistent, NOT that the task succeeded: read `state` in the status file.
//   faro-claude run <manifest.json> [--out DIR] [--claude-bin PATH] [--anchor-log FILE]   exit 0 sealed+consistent, 3 refused, 4 not sealed, 5 planes contradict
//   faro-claude finalise <evidence-dir> --by NAME [--anchor-log FILE]  seal a cut-off run as partial (exit 2 while it still runs)
//   faro-claude preflight <manifest.json> [--claude-bin PATH]          sign-in / route checks only; starts nothing
//   faro-claude verify <evidence-dir>                                  re-check seal + chains, re-derive record and audit from raw evidence
//   faro-claude record <evidence-dir>                                  print the regenerated run record
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonical } from "../../pi/lib/chainlog.mjs";
import { finalise } from "../../pi/lib/finalise.mjs";
import { isRunning } from "../../pi/lib/process.mjs";
import { verifySeal } from "../../pi/lib/seal.mjs";
import { auditClaude } from "../lib/claude-audit.mjs";
import { buildClaudeRecord } from "../lib/claude-record.mjs";
import { preflight, privatize, runManifest, validateManifest } from "../lib/runner.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const pos = [];
const opt = {};
for (let i = 0; i < rest.length; i++) (rest[i].startsWith("--") ? (opt[rest[i].slice(2)] = rest[++i]) : pos.push(rest[i]));
const out = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
try {
	if (cmd === "run") {
		const mf = resolve(pos[0]);
		const r = await runManifest(JSON.parse(readFileSync(mf, "utf8")), { outRoot: opt.out, claudeBin: opt["claude-bin"], manifestDir: dirname(mf), anchorLog: opt["anchor-log"] });
		out(r);
		process.exit(!r.sealed ? 4 : r.status === "refused" ? 3 : r.audit !== "consistent" ? 5 : 0);
	} else if (cmd === "finalise") {
		const dir = resolve(pos[0]);
		const r = finalise(dir, { buildRecord: buildClaudeRecord, audit: auditClaude, harness: "claude-code", by: opt.by, isRunning, anchorLog: opt["anchor-log"] });
		privatize(dir);
		out(r);
		process.exit(r.sealed ? 0 : 4);
	} else if (cmd === "preflight") {
		const m = JSON.parse(readFileSync(resolve(pos[0]), "utf8"));
		const errs = validateManifest(m);
		if (errs.length) (out({ ok: false, manifest_errors: errs }), process.exit(2));
		const r = preflight(m, { claudeBin: opt["claude-bin"] });
		out(r);
		process.exit(r.ok ? 0 : 3);
	} else if (cmd === "verify") {
		const dir = resolve(pos[0]);
		const s = verifySeal(dir);
		const same = (a, b) => canonical(a) === canonical(JSON.parse(JSON.stringify(b)));
		const rec = same(JSON.parse(readFileSync(resolve(dir, "run-record.json"), "utf8")), buildClaudeRecord(dir));
		const aud = same(JSON.parse(readFileSync(resolve(dir, "audit.json"), "utf8")), auditClaude(dir));
		const ok = s.ok && rec && aud;
		out({ evidence: dir, seal_intact: s.ok, seal_problems: s.problems, seal_sha256: s.seal_sha256, record_reproduced_from_raw_evidence: rec, audit_reproduced_from_raw_evidence: aud, ok });
		process.exit(ok ? 0 : 1);
	} else if (cmd === "record") out(buildClaudeRecord(resolve(pos[0])));
	else {
		process.stderr.write(`${readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 11).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")}\n`);
		process.exit(2);
	}
} catch (e) {
	process.stderr.write(`faro-claude: ${e.message}\n`);
	process.exit(2);
}
