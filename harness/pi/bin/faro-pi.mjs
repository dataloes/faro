#!/usr/bin/env node
// faro-pi — FARO research harness around Pi (see README.md in this directory).
//   Hosted credentials are per-run environment variables named by the route; --auth-file / FARO_PI_AUTH_FILE is read for its
//   shape only (provider -> type) and is never delivered to Pi. No run has a wall limit unless the manifest sets limits.wall_ms.
//   Every run ends with harness-run-status.json in its result directory. Exit 0 of `run`/`verify` means the evidence is sealed
//   and consistent, NOT that the task succeeded: read `state` in the status file for how the run ended.
//   faro-pi run <manifest.json> [--out DIR] [--pi-home DIR] [--mock-scenario FILE [--held-out]] [--provider-log FILE] [--auth-file FILE]
//                                          [--anchor-log FILE]; without --out the evidence root ($FARO_HOME/evidence or
//                                          ~/.local/share/faro/evidence); SIGTERM/SIGINT stops the participant and seals
//   faro-pi finalise <evidence-dir> --by NAME [--anchor-log FILE]   seal, as partial, a run whose controller died first
//   faro-pi verify <evidence-dir> [--anchor HEX]        re-check seal + chains, re-derive record and audit from raw evidence;
//                                          with --anchor (the seal hash kept outside at collection time; --seal-sha256 is the
//                                          same) also prove that this is the bundle that was collected, not a replacement
//   faro-pi compare <evidence-A> <evidence-B>   prompt/tool/decision equality between two runs (baseline vs instrumented);
//                                          exit 0 equal, 1 different, 3 unknown
//   faro-pi preflight <manifest.json> [--auth-file FILE]
//   faro-pi suite <suite.json> [--out DIR] [--only id,id]   run a list of cases, one simulated provider each
//   faro-pi walk --mock-scenario FILE [--held-out] [--out DIR] [--styles openai,anthropic] [--model ID] [--effort L] [--prompts FILE.json]
//                                          play one scenario across several runs against a long-lived mock per wire style
//   faro-pi bench <manifest.json> --mock-scenario FILE [--reps N] [--out DIR] [--label L]   overhead + equivalence vs baseline
//   faro-pi routes                         provider / billing matrix as JSON
//   faro-pi record <evidence-dir> [--summary]   print the regenerated run record, or one screen of it
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { audit } from "../lib/audit.mjs";
import { canonical } from "../lib/chainlog.mjs";
import { compareRuns } from "../lib/compare.mjs";
import { buildRunRecord } from "../lib/record.mjs";
import { finalise } from "../lib/finalise.mjs";
import { isRunning } from "../lib/process.mjs";
import { keepWork, loadRoutes, preflight, privatise, runManifest, validateManifest } from "../lib/runner.mjs";
import { verifySeal } from "../lib/seal.mjs";
import { runSuite, runWalk } from "../lib/suite.mjs";
import { runBench } from "../lib/bench.mjs";

function parseArgs(argv) {
	const pos = [];
	const opt = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const k = a.slice(2);
			if (["held-out", "json", "quiet", "summary"].includes(k)) opt[k] = true;
			else opt[k] = argv[++i];
		} else pos.push(a);
	}
	return { pos, opt };
}
const out = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);

/** One screen: what was asked, what ran, what it cost, and what does not add up. */
function summary(dir) {
	const r = buildRunRecord(dir);
	const status = join(dir, "harness-run-status.json");
	const state = existsSync(status) ? JSON.parse(readFileSync(status, "utf8")).state : "unknown";
	const said = (...tries) => [tries.find((t) => t?.v !== null && t?.v !== undefined)?.v ?? "unknown"].flat().join(", ");
	const { model, effort } = r.participant;
	const tokens = ["input_uncached", "cache_read", "cache_write", "output_including_reasoning", "reasoning"].map((k) => `${k} ${r.tokens[k].p === "observed" ? `${r.tokens[k].v}${r.tokens[k].complete === false ? " (partial)" : ""}` : "unknown"}`);
	const findings = audit(dir).findings.filter((f) => f.severity !== "info");
	return [
		`state: ${state} (${r.status})`,
		`model: asked ${model.requested.v}, ran ${said(model.sent_on_wire, model.provider_declared, model.pi_message_model)}`,
		`effort: asked ${effort.requested.v}, ran ${said(effort.pi_effective, effort.sent_on_wire)}`,
		`tokens: ${tokens.join(", ")}`,
		`billing: ${r.billing.class_requested.v ?? "unknown"} (observed: ${r.billing.class_observed.v ?? "unknown"})`,
		findings.length ? `findings:\n${findings.map((f) => `  ${f.severity} ${f.id}: ${f.detail}`).join("\n")}` : "findings: none",
		"",
	].join("\n");
}

const [cmd, ...rest] = process.argv.slice(2);
const { pos, opt } = parseArgs(rest);

try {
	if (cmd === "run") {
		const mf = resolve(pos[0]);
		const manifest = JSON.parse(readFileSync(mf, "utf8"));
		if (opt["run-id"]) manifest.run_id = opt["run-id"];
		const r = await runManifest(manifest, { outRoot: opt.out, piHome: opt["pi-home"], mockScenario: opt["mock-scenario"], heldOut: !!opt["held-out"], providerLog: opt["provider-log"], authFile: opt["auth-file"], manifestDir: dirname(mf), anchorLog: opt["anchor-log"], handleStop: true });
		out(r);
		// 0 = evidence sealed (whatever the participant did); 3 = refused before launch; 4 = bundle not sealed; 5 = planes contradict
		process.exit(!r.sealed ? 4 : r.status === "refused" ? 3 : r.audit !== "consistent" ? 5 : 0);
	} else if (cmd === "finalise") {
		const dir = resolve(pos[0]);
		// the work folder of a run that named none: finalise calls this only once it knows the run is over
		const record = (d) => {
			const work = join(dirname(d), `${basename(d)}.work`);
			if (existsSync(work)) keepWork(work, d);
			return buildRunRecord(d);
		};
		const r = finalise(dir, { buildRecord: record, audit, by: opt.by, isRunning, anchorLog: opt["anchor-log"] });
		privatise(dir);
		out(r);
		process.exit(r.sealed ? 0 : 4);
	} else if (cmd === "verify") {
		const dir = resolve(pos[0]);
		const sealRes = verifySeal(dir);
		const stored = { record: JSON.parse(readFileSync(resolve(dir, "run-record.json"), "utf8")), audit: JSON.parse(readFileSync(resolve(dir, "audit.json"), "utf8")) };
		const again = { record: buildRunRecord(dir), audit: audit(dir) };
		const recordReproduced = canonical(stored.record) === canonical(JSON.parse(JSON.stringify(again.record)));
		const auditReproduced = canonical(stored.audit) === canonical(JSON.parse(JSON.stringify(again.audit)));
		// External anchor: a seal stored inside the bundle proves internal consistency only. The hash FARO recorded
		// outside the participant's reach at collection time is what ties this directory to the run that happened.
		const given = opt.anchor ?? opt["seal-sha256"];
		const expected = typeof given === "string" ? given.trim().toLowerCase() : null;
		if (expected !== null && !/^[0-9a-f]{64}$/.test(expected)) throw new Error("--anchor must be 64 hex characters");
		const anchor = expected === null ? { provided: false, note: "no externally recorded seal hash given: a whole-bundle replacement by another validly sealed bundle would not be noticed" } : { provided: true, matches: sealRes.seal_sha256 === expected };
		const ok = sealRes.ok && recordReproduced && auditReproduced && again.audit.verdict === "consistent" && (expected === null || anchor.matches);
		out({ evidence: dir, seal_intact: sealRes.ok, seal_problems: sealRes.problems, seal_sha256: sealRes.seal_sha256, external_anchor: anchor, record_reproduced_from_raw_evidence: recordReproduced, audit_reproduced_from_raw_evidence: auditReproduced, status: again.record.status, audit_verdict: again.audit.verdict, non_info_findings: again.audit.findings.filter((f) => f.severity !== "info"), ok });
		process.exit(ok ? 0 : 1);
	} else if (cmd === "compare") {
		const r = compareRuns(resolve(pos[0]), resolve(pos[1]));
		out(r);
		process.exit(r.equivalent === null ? 3 : r.equivalent ? 0 : 1);
	} else if (cmd === "preflight") {
		const manifest = JSON.parse(readFileSync(resolve(pos[0]), "utf8"));
		const errs = validateManifest(manifest);
		if (errs.length) {
			out({ ok: false, manifest_errors: errs });
			process.exit(2);
		}
		const r = preflight(manifest, { authFile: opt["auth-file"] ?? process.env.FARO_PI_AUTH_FILE ?? null, manifestDir: dirname(resolve(pos[0])) });
		out(r);
		process.exit(r.ok ? 0 : 3);
	} else if (cmd === "suite") {
		const r = await runSuite(resolve(pos[0]), { outRoot: resolve(opt.out ?? "out/suite"), piHome: opt["pi-home"], only: opt.only ? opt.only.split(",") : null, authFile: opt["auth-file"] });
		out({ suite: r.suite, cases: r.cases, all_sealed: r.all_sealed, all_consistent: r.all_consistent, all_as_expected: r.all_as_expected });
		process.exit(r.all_sealed && r.all_consistent && r.all_as_expected ? 0 : 1);
	} else if (cmd === "walk") {
		const r = await runWalk({ scenario: opt["mock-scenario"] ?? pos[0], heldOut: !!opt["held-out"], outRoot: resolve(opt.out ?? "out/walk"), piHome: opt["pi-home"], ...(opt.styles ? { styles: opt.styles.split(",") } : {}), ...(opt.prompts ? { prompts: JSON.parse(readFileSync(resolve(opt.prompts), "utf8")) } : {}), ...(opt.model ? { model: opt.model } : {}), ...(opt.effort ? { effort: opt.effort } : {}), workdirTemplate: opt.workdir ?? resolve(import.meta.dirname, "../scenarios/workdir-basic") });
		out({ scenario: r.scenario, held_out: r.held_out, providers: r.providers, runs: r.runs, all_sealed: r.all_sealed, all_consistent: r.all_consistent, summary: resolve(opt.out ?? "out/walk", "walk-summary.json") });
		process.exit(r.all_sealed && r.all_consistent ? 0 : 1);
	} else if (cmd === "bench") {
		const r = await runBench(resolve(pos[0]), { outRoot: resolve(opt.out ?? "out/bench"), piHome: opt["pi-home"], mockScenario: opt["mock-scenario"], reps: Number(opt.reps ?? 10), label: opt.label ?? "bench", ...(opt.modes ? { modes: opt.modes.split(",") } : {}) });
		out(r);
	} else if (cmd === "routes") {
		out(loadRoutes());
	} else if (cmd === "record") {
		if (opt.summary) process.stdout.write(summary(resolve(pos[0])));
		else out(buildRunRecord(resolve(pos[0])));
	} else {
		process.stderr.write(`${readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l, i, all) => i > 0 && all.slice(1, i + 1).every((x) => x.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")}\n`);
		process.exit(2);
	}
} catch (e) {
	process.stderr.write(`faro-pi: ${e.message}\n`);
	process.exit(2);
}
