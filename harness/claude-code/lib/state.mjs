// State classification for the terminal status file. Pi's classifier judges by provider HTTP calls, which an official
// native loop does not expose to us, so this one works from the native result event. Same four states, same rule:
// model_failed only on positive evidence that the model ran and a completed negative result was observed; anything
// doubtful is infrastructure or partial, never blamed on a healthy participant. Unknown stays unknown.
import { buildRunStatus } from "../../pi/lib/run-status.mjs";

export function classifyClaudeState(record, collection) {
	if (!record) return "infra_failed";
	const s = record.status;
	if (s === "refused" || s === "failed_to_start") return "infra_failed";
	if (s === "interrupted" || s === "incomplete_evidence" || collection !== "complete") return "partial";
	if (s === "ended_in_error") {
		const o = record.outcome ?? {};
		if (o.negative_result) return "model_failed";
		if (o.api_failure || !o.model_ran) return "infra_failed";
		return "partial"; // the model ran, the end is unexplained (a crash after the first answer)
	}
	return "completed";
}

const val = (m) => (m && m.p === "observed" ? m.v : null);

/** Pi's exact key set plus "harness". Only observed values enter telemetry; the rest is named in `unknown`. */
export function buildClaudeStatus({ runId, record, collection, evidenceSealed, childExit, childExitKnown, exitFact, startedAt, endedAt, extraUnknown = [] }) {
	const t = {};
	const unknown = [];
	const put = (name, v) => (v === null || v === undefined ? unknown.push(name) : (t[name] = v));
	put("wall_ms", val(record?.timing?.wall_ms));
	put("stdout_bytes", exitFact?.stdout_bytes ?? null);
	const user = val(record?.resources?.user_cpu_ms);
	const system = val(record?.resources?.system_cpu_ms);
	put("cpu_ms", user === null || system === null ? null : user + system);
	put("max_rss_kb", val(record?.resources?.max_rss_kb));
	unknown.push("provider_http_attempts"); // no wire tap on a native loop: never guessed
	put("agent_retries", val(record?.retries?.api_retry_events));
	if (record?.data_use) t.data_use = record.data_use; // declared, not observed
	if (record?.status) t.record_status = record.status;
	const base = buildRunStatus({ runId, record: null, collection, evidenceSealed, childExit, childExitKnown, exitFact, startedAt, endedAt, state: classifyClaudeState(record, collection) });
	return { ...base, telemetry: t, unknown: [...new Set([...unknown, ...extraUnknown, ...(childExitKnown === false ? ["child_exit"] : [])])], harness: "claude-code" };
}
