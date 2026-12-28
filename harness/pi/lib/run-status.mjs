// Terminal status contract: one small file per run, written last, atomically, next to the sealed bundle (not inside the seal).
// It answers "did the run end, how, and is the evidence in hand". It never says the task succeeded: the verifier's exit
// code 0 means sealed and consistent, nothing more. A value that could not be determined is named in `unknown`, never 0.
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callFailed } from "./wire.mjs";

export const STATUS_FILE = "harness-run-status.json";
export const STATUS_SCHEMA = "faro-pi-run-status/1";

/** Wall limit in ms, or null for none. Only a caller-supplied positive number ever limits a run. */
export function wallLimitMs(manifest) {
	const v = manifest?.limits?.wall_ms;
	return Number.isFinite(v) && v > 0 ? v : null;
}

/** A limit that is present but unusable must be said, or wallLimitMs quietly runs without it. */
export function validateLimits(manifest) {
	return ["wall_ms", "kill_grace_ms"]
		.filter((k) => manifest?.limits?.[k] !== undefined && !(Number.isFinite(manifest.limits[k]) && manifest.limits[k] > 0))
		.map((k) => `limits.${k}: positive number`);
}

/**
 * completed | model_failed | infra_failed | partial, from the regenerated run record and the collection outcome.
 * model_failed needs positive evidence that the model was reached and every provider call succeeded; a failed call, a
 * Pi-reported error stop, or no provider contact at all is infrastructure, so a healthy participant is never blamed.
 */
export function classifyState(record, collection) {
	if (!record) return "infra_failed";
	const s = record.status;
	if (s === "refused" || s === "failed_to_start") return "infra_failed";
	if (s === "interrupted" || s === "blocked_by_policy" || s === "incomplete_evidence" || collection !== "complete") return "partial";
	if (s === "no_provider_call") return "infra_failed"; // after the line above: a cut stream cannot show that no call was made
	if (s === "ended_in_error") {
		const calls = record.provider_calls?.calls ?? [];
		const infra = calls.length === 0 || callFailed(calls[calls.length - 1]) || (record.errors?.pi_messages ?? []).length > 0;
		return infra ? "infra_failed" : "model_failed";
	}
	return s === "completed" || s === "completed_after_errors" ? "completed" : "partial";
}

const OUTCOME_OF_STATUS = { refused: "refused", failed_to_start: "unavailable", no_provider_call: "unavailable", interrupted: "interrupted", ended_in_error: "failed" };
const OUTCOME_OF_STATE = { completed: "completed", partial: "partial", model_failed: "failed" };

/** What happened, in the F3 words. Without a record status nothing is known. */
export function outcomeOf(state, recordStatus) {
	if (!recordStatus) return "unknown";
	return OUTCOME_OF_STATUS[recordStatus] ?? OUTCOME_OF_STATE[state] ?? "unknown";
}

const observed = (v) => (v && v.p === "observed" ? v.v : null);

/** Only observed values enter `telemetry`; everything else is listed by name in `unknown`. */
export function buildTelemetry(record, exitFact) {
	const telemetry = {};
	const unknown = [];
	const put = (name, v) => (v === null || v === undefined ? unknown.push(name) : (telemetry[name] = v));
	if (!record) return { telemetry, unknown: ["wall_ms", "stdout_bytes", "cpu_ms", "max_rss_kb", "provider_http_attempts", "agent_retries"] };
	put("wall_ms", observed(record.timing?.wall_ms));
	put("stdout_bytes", exitFact?.stdout_bytes ?? null);
	const cpu = observed(record.resources?.user_cpu_ms);
	const system = observed(record.resources?.system_cpu_ms);
	put("cpu_ms", cpu === null || system === null ? null : cpu + system);
	put("max_rss_kb", observed(record.resources?.max_rss_kb));
	const wire = record.evidence_planes?.wire_tap || record.evidence_planes?.observer_extension;
	put("provider_http_attempts", wire ? record.provider_calls?.http_attempts : null);
	put("agent_retries", record.evidence_planes?.pi_event_stream ? (record.retries?.agent_level ?? []).length : null);
	if (record.data_use) telemetry.data_use = record.data_use; // declared, not observed: the experiment classification and the route attribute
	if (record.status) telemetry.record_status = record.status; // the run record's own word, for readers who want the detail
	return { telemetry, unknown };
}

export function buildRunStatus({ runId, record, collection, evidenceSealed, childExit, childExitKnown = true, exitFact, startedAt, endedAt, state, outcome, audit, sealSha256 }) {
	const { telemetry, unknown } = buildTelemetry(record, exitFact);
	if (!childExitKnown) unknown.push("child_exit");
	return {
		schema: STATUS_SCHEMA,
		run_id: runId,
		state: state ?? classifyState(record, collection),
		child_exit: childExit ?? null,
		collection,
		evidence_sealed: evidenceSealed === true,
		telemetry,
		unknown,
		started_at: startedAt,
		ended_at: endedAt,
		// left out entirely when not given; a null audit is a value and stays
		...(outcome !== undefined && { outcome }),
		...(audit !== undefined && { audit }),
		...(sealSha256 !== undefined && { seal_sha256: sealSha256 }),
	};
}

/** temp + rename: a reader sees the whole file or none of it. */
export function writeStatusAtomic(dir, status) {
	const tmp = join(dir, `.${STATUS_FILE}.tmp`);
	// removed first, then created exclusively: a link planted under this name is never written through
	rmSync(tmp, { recursive: true, force: true });
	writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { flag: "wx" });
	renameSync(tmp, join(dir, STATUS_FILE));
}
