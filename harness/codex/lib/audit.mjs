// Cross-plane audit of a Codex bundle: the controller's account (chain, exit, process accounting) against Codex's own two
// records (the exec JSON stream and the rollout). A finding is {id, severity: info|warn|fail, detail}; fail = two planes
// contradict each other or integrity is broken. Planes that were cut short are compared only where both are complete.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { verifyChain } from "../../pi/lib/chainlog.mjs";
import { checkReceipts } from "../../pi/lib/custody.mjs";
import { buildCodexRunRecord } from "./record.mjs";

export function auditCodex(dir) {
	const rec = buildCodexRunRecord(dir);
	const findings = [];
	const add = (id, severity, detail) => findings.push({ id, severity, detail });
	const v = verifyChain(join(dir, "controller.chain.jsonl"));
	add("chain.controller", v.ok ? "info" : "fail", v.ok ? `hash chain intact, ${v.n} events` : `hash chain broken: ${v.error}`);
	if (!existsSync(join(dir, "controller.chain.jsonl")) || rec.status === "incomplete_evidence") add("run.incomplete", "fail", "controller log has no run_end: the controller was interrupted; evidence is partial");
	const out = (verdict) => ({ schema: "faro.codex.audit/v1", run_id: rec.run_id, verdict, findings });
	if (rec.status === "refused") {
		const leaked = rec.evidence_planes.codex_exec_json || rec.evidence_planes.codex_rollout;
		add("refused.no_launch", leaked ? "fail" : "info", leaked ? "a refused run nevertheless has Codex artifacts" : "no process was started and no provider request was made");
		return out(findings.some((f) => f.severity === "fail") ? "inconsistent" : "consistent");
	}
	// bundles made before receipts have no such chain and are not judged by it
	const receipts = "codex-events.receipts.chain.jsonl";
	if (existsSync(join(dir, receipts))) {
		const r = checkReceipts(dir, receipts);
		add("receipts.native/codex-events.jsonl", r.ok ? "info" : "fail",r.ok ? `the event stream holds exactly the ${r.lines} line(s) the controller received` : r.problems.join("; "));
	}
	if (rec.participant.effort.matches_request === false) add("effort.differs", "warn", `asked for effort '${rec.participant.effort.requested.v}', the rollout records ${JSON.stringify(rec.participant.effort.rollout_turn_context.v)}`);
	if (rec.signin?.has_refresh_token) add("signin.refresh_token_reachable", "warn", "the stored sign-in holds a refresh token and the participant runs as the same user: it can read it");
	const ni = rec.native_integrity;
	if (ni.thread_ids_match !== null) add("thread.id", ni.thread_ids_match ? "info" : "fail", ni.thread_ids_match ? "the event stream and the rollout name the same thread" : "the event stream and the rollout name different threads");
	else add("thread.id", "info", "thread id could not be compared (a plane is missing)");
	if (ni.prompt_in_rollout.v === false) add("prompt.unchanged", "fail", "the manifest prompt is not among the rollout's user messages: Codex changed or added to it");
	else add("prompt.unchanged", "info", ni.prompt_in_rollout.v === true ? "the manifest prompt is a user message in the rollout, hash for hash" : "not checked: no rollout");
	const models = rec.participant.model;
	if (models.substitution_detected === true) add("model.substitution", "fail", "an observed model id differs from the requested one");
	else add("model.substitution", "info", models.substitution_detected === false ? "every observed model id equals the requested one" : "not checked: no requested or observed model id");
	const x = rec.tokens.codex.cross_checks;
	if (x.requests_equal_turn_completed === false) add("usage.requests_vs_turn_completed", "fail", "the sum of per-request usage in the rollout differs from turn.completed.usage in the event stream");
	else add("usage.requests_vs_turn_completed", "info", x.requests_equal_turn_completed ? "per-request sum equals the turn totals" : "not compared (a plane is incomplete)");
	if (x.requests_equal_session_total === false) add("usage.requests_vs_session_total", "fail", "the sum of per-request usage differs from the cumulative session total");
	else add("usage.requests_vs_session_total", "info", x.requests_equal_session_total ? "per-request sum equals the cumulative session total" : "not compared");
	const execTools = rec.tool_activity.total_items.v;
	add("tools.count", "info", `${execTools ?? "unknown"} tool item(s) in the event stream; rollout lists ${JSON.stringify(rec.tool_activity.rollout_tool_calls.v ?? null)}`);
	if (ni.exec_lines?.unparseable || ni.rollout_lines?.unparseable) add("native.unparseable", "warn", "some native lines were not JSON; they are kept in the raw files");
	return out(findings.some((f) => f.severity === "fail") ? "inconsistent" : "consistent");
}
