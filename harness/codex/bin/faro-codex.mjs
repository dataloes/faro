#!/usr/bin/env node
// faro-codex: one passive run of the official Codex CLI. `run` prints a short JSON summary (no credential, no model text).
//   faro-codex run <manifest.json> [--out DIR] [--anchor-log FILE]   exit 0 sealed+consistent, 3 refused, 4 not sealed, 5 planes contradict
//   faro-codex verify <evidence-dir> [--anchor HEX]                  re-check seal + chains, re-derive record and audit from raw evidence
//   faro-codex record <evidence-dir>                                 print the regenerated run record
//   faro-codex finalise <evidence-dir> --by NAME [--anchor-log FILE] seal a run whose controller died, as partial
// Exit 2: usage, invalid manifest, or finalise refused (already sealed, still running).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonical } from "../../pi/lib/chainlog.mjs";
import { verifySeal } from "../../pi/lib/seal.mjs";
import { auditCodex } from "../lib/audit.mjs";
import { buildCodexRunRecord } from "../lib/record.mjs";
import { finaliseCodex, runCodex } from "../lib/runner.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const pos = [];
const opt = {};
for (let i = 0; i < rest.length; i++) (rest[i].startsWith("--") ? (opt[rest[i].slice(2)] = rest[++i]) : pos.push(rest[i]));
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const target = pos[0] && resolve(pos[0]);
try {
	if (cmd === "run" && target) {
		const r = await runCodex(JSON.parse(readFileSync(target, "utf8")), { outRoot: opt.out, anchorLog: opt["anchor-log"], manifestDir: dirname(target) });
		out({ run_id: r.run_id, state: r.state, status: r.status, sealed: r.sealed, audit: r.audit, seal_sha256: r.seal_sha256, out: r.out });
		if (r.refused) process.stderr.write(`refused: ${r.refused.map((c) => `${c.id} (${c.detail})`).join("; ")}\n`);
		process.exitCode = !r.sealed ? 4 : r.status === "refused" ? 3 : r.audit !== "consistent" ? 5 : 0;
	} else if (cmd === "verify" && target) {
		const s = verifySeal(target);
		// a missing or unreadable file is "not reproduced"
		const reproduced = (file, build) => {
			try {
				return canonical(JSON.parse(readFileSync(join(target, file), "utf8"))) === canonical(JSON.parse(JSON.stringify(build(target))));
			} catch {
				return false;
			}
		};
		const record = reproduced("run-record.json", buildCodexRunRecord);
		const audit = reproduced("audit.json", auditCodex);
		const anchored = opt.anchor === undefined ? null : opt.anchor === s.seal_sha256;
		const ok = s.ok && record && audit && anchored !== false;
		out({ evidence: target, seal_intact: s.ok, seal_problems: s.problems, seal_sha256: s.seal_sha256, anchor_matches: anchored, record_reproduced_from_raw_evidence: record, audit_reproduced_from_raw_evidence: audit, ok });
		process.exitCode = ok ? 0 : 1;
	} else if (cmd === "record" && target) out(buildCodexRunRecord(target));
	else if (cmd === "finalise" && target) {
		const r = finaliseCodex(target, { by: opt.by, anchorLog: opt["anchor-log"] });
		out(r);
		process.exitCode = r.sealed ? 0 : 4;
	} else {
		process.stderr.write("usage: faro-codex run <manifest.json> | verify <dir> | record <dir> | finalise <dir> --by NAME\n");
		process.exitCode = 2;
	}
} catch (e) {
	process.stderr.write(`error: ${e.message}\n`);
	process.exitCode = e.unsealed ? 4 : 2;
}
