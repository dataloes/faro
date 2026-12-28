// Seal a run whose controller ended before it could, as partial. No chain is appended to and no existing file changed.
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { verifyChain } from "./chainlog.mjs";
import { buildRunStatus, STATUS_FILE, writeStatusAtomic } from "./run-status.mjs";
import { appendAnchor, seal } from "./seal.mjs";

const there = (p) => lstatSync(p, { throwIfNoEntry: false }) !== undefined; // a dangling link counts: never write through it
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const attempt = (fn) => {
	try {
		return fn();
	} catch {
		return null;
	}
};

export function finalise(dir, { buildRecord, audit, harness, by, isRunning, anchorLog } = {}) {
	if (there(join(dir, "SEAL.json"))) throw new Error("already sealed");
	const chainPath = join(dir, "controller.chain.jsonl");
	if (!there(chainPath)) throw new Error("not a run folder: no controller.chain.jsonl");
	if (!by) throw new Error("finalise needs the name of who does it");
	// read line by line: the last line may be torn
	const events = readFileSync(chainPath, "utf8").split("\n").map((l) => attempt(() => JSON.parse(l))).filter(Boolean);
	const start = events.find((e) => e.kind === "run_start");
	const running = [start?.controller, events.find((e) => e.kind === "spawn")?.child].filter((mark) => mark && isRunning(mark)).map((mark) => mark.pid);
	if (running.length) throw Object.assign(new Error(`the run is still running: pid ${running.join(", ")}`), { running });

	const chain = verifyChain(chainPath);
	const runId = start?.run_id ?? attempt(() => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).run_id) ?? null;
	const record = attempt(() => buildRecord(dir));
	if (record && !there(join(dir, "run-record.json"))) writeFileSync(join(dir, "run-record.json"), json(record), { flag: "wx" });
	const audited = attempt(() => audit(dir));
	if (audited && !there(join(dir, "audit.json"))) writeFileSync(join(dir, "audit.json"), json(audited), { flag: "wx" });
	const verdict = ["consistent", "inconsistent"].includes(audited?.verdict) ? audited.verdict : null;

	const note = join(dir, "finalise.json");
	rmSync(note, { force: true }); // left by an earlier finalise that did not reach the seal
	writeFileSync(note, json({ schema: "faro-finalise/1", run_id: runId, finalised_at: new Date().toISOString(), finalised_by: by, reason: "the controller ended before sealing the run", controller_chain: { ok: chain.ok, events: chain.n, head: chain.head } }), { flag: "wx" });
	const s = seal(dir, { terminal: { state: "partial", outcome: "interrupted", collection: "partial", child_exit: null, audit: verdict } });

	rmSync(join(dir, `.${STATUS_FILE}.tmp`), { force: true });
	const status = buildRunStatus({ runId, record, collection: "partial", evidenceSealed: s.sealed, childExit: null, childExitKnown: false, startedAt: null, endedAt: null, state: "partial" });
	writeStatusAtomic(dir, { ...status, ...(harness ? { harness } : {}), outcome: "interrupted", audit: verdict, seal_sha256: s.seal_sha256 });
	appendAnchor(anchorLog ?? join(dirname(resolve(dir)), "anchors.jsonl"), { run_id: runId, seal_sha256: s.seal_sha256, controller_head: chain.head });
	return { sealed: s.sealed, seal_sha256: s.seal_sha256, state: "partial" };
}
