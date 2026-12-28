// Build the Codex run record from an evidence directory: a pure function of the files, so anyone holding the bundle can
// regenerate it. Same provenance vocabulary as harness/pi (observed | requested | estimated | unavailable | inapplicable)
// plus a `coverage` (full | partial | none) per metric. An unavailable value is null, never 0.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readChain } from "../../pi/lib/chainlog.mjs";
import { V } from "../../pi/lib/record.mjs";
import { parseExec, parseRollout } from "./native.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const uniq = (a) => [...new Set(a.filter((x) => x !== null && x !== undefined))];
/** value + provenance + coverage; null/undefined is "unavailable" with coverage none. */
const M = (v, src, coverage, note) => (v === null || v === undefined ? { ...V(null, "unavailable", src, note), coverage: "none" } : { ...V(v, "observed", src, note), coverage });
// Error kinds (rollout codex_error_info) that mean the model or its policy ended the turn. Everything else, and every failure without a structured kind, is infrastructure.
const MODEL_KINDS = new Set(["context_window_exceeded", "invalid_prompt", "cyber_policy", "bio_policy", "misalignment_policy_violation", "inference_hook_denied"]);
const SUM_KEYS = ["input", "cached_input", "cache_write_input", "output", "reasoning_output", "total"];
const TRANSPORT = /(\b(401|403|408|409|429|5\d\d)\b|unauthori|forbidden|not logged in|sign.?in|log.?in|credential|auth|expired|refresh|rate.?limit|usage limit|quota|too many requests|stream|disconnect|connection|network|timed? ?out|timeout|dns|tls|ssl|certificate|reset by peer|broken pipe|unavailable|overloaded|capacity|reconnect|retry|server error|internal error)/i;

export function loadCodexEvidence(dir) {
	const json = (f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null);
	const manifest = json("manifest.json");
	const promptSha = typeof manifest?.task?.prompt === "string" ? sha(manifest.task.prompt) : null;
	const ep = join(dir, "native", "codex-events.jsonl");
	const rd = join(dir, "native", "rollout");
	const rolloutFiles = existsSync(rd) ? readdirSync(rd).filter((f) => f.endsWith(".jsonl")).sort() : [];
	return {
		dir,
		manifest,
		launch: json("launch.json"),
		controller: readChain(join(dir, "controller.chain.jsonl")),
		execPresent: existsSync(ep),
		exec: existsSync(ep) ? parseExec(readFileSync(ep, "utf8")) : null,
		rolloutFiles,
		rollouts: rolloutFiles.map((f) => parseRollout(readFileSync(join(rd, f), "utf8"), { promptSha })),
	};
}

/**
 * completed | model_failed | infra_failed | partial. model_failed needs positive evidence (record.status_detail) that the model
 * answered and the turn ended natively without a transport, auth or quota signal; everything uncertain is infrastructure.
 */
export function classifyCodexState(record, collection) {
	if (!record) return "infra_failed";
	const s = record.status;
	if (s === "refused" || s === "failed_to_start") return "infra_failed";
	if (s === "interrupted" || s === "incomplete_evidence" || collection !== "complete") return "partial";
	if (s === "completed" || s === "completed_after_errors") return "completed";
	return record.status_detail?.failure_class === "model" ? "model_failed" : "infra_failed";
}

function sumRequests(requests) {
	const t = {};
	for (const k of SUM_KEYS) {
		const vals = requests.map((r) => r.usage?.[k] ?? null);
		t[k] = vals.length && vals.every((v) => v !== null) ? vals.reduce((a, b) => a + b, 0) : null; // one missing request makes the sum unknown, not smaller
	}
	return t;
}
/** Only what both sides reported is compared: nothing in common is "not compared" (null), never "equal". */
export function same(a, b, keys) {
	const both = a && b ? keys.filter((k) => a[k] !== null && b[k] !== null) : [];
	return both.length ? both.every((k) => a[k] === b[k]) : null;
}

export function buildCodexRunRecord(dir) {
	const ev = loadCodexEvidence(dir);
	const ctl = (k) => ev.controller.filter((e) => e.kind === k);
	const one = (k) => ctl(k)[0] ?? null;
	const start = one("run_start");
	const end = ctl("run_end").pop() ?? null;
	const exit = one("exit");
	const pf = one("preflight");
	const signin = one("signin");
	const m = ev.manifest;
	const P = m?.participant ?? {};
	const exec = ev.exec;
	// the parent thread's rollout(s); sub-agent threads have their own rollouts and are reported apart
	const R = exec?.thread_id ? ev.rollouts.filter((r) => r.session?.id === exec.thread_id) : ev.rollouts;
	const children = ev.rollouts.filter((r) => !R.includes(r));
	const rl = R[0] ?? null;
	const requests = R.flatMap((r) => r.requests);
	const turnsDone = R.flatMap((r) => r.turns);
	const childExit = exit?.child_exit ?? null;
	const reasons = [];
	const errorKinds = uniq(R.flatMap((r) => r.error_kinds));

	// ---- status and classification
	const modelReached = requests.length > 0 || (exec?.agent_messages ?? 0) > 0 || (exec?.reasoning_items ?? 0) > 0 || (exec?.tool_items ?? []).length > 0 || (exec?.turn_usage ?? []).length > 0;
	const failMsgs = [...(exec?.turn_failed ?? []), ...(exec?.errors ?? []).map((e) => e.message)];
	let status;
	let failureClass = null;
	const abnormalExit = childExit && (childExit.signal !== null || (childExit.code ?? 0) !== 0);
	if (!end) status = "incomplete_evidence";
	else if (end.status === "refused") status = "refused";
	else if (end.status === "failed_to_start") status = "failed_to_start";
	else if (end.status === "interrupted") status = "interrupted";
	else if ((exec?.turn_failed ?? []).length || abnormalExit || (!exec?.turn_completed && (exec?.errors ?? []).length)) status = "ended_in_error";
	else if (exec?.turn_completed) status = (exec.errors ?? []).length ? "completed_after_errors" : "completed";
	else status = "ended_without_terminal_event";
	if (status === "ended_in_error" || status === "ended_without_terminal_event") {
		const signalled = !!childExit?.signal;
		const transport = failMsgs.some((x) => TRANSPORT.test(x)) || (exec?.reconnect_notices ?? 0) > 0;
		const nativeFail = (exec?.turn_failed ?? []).length > 0;
		const modelSide = errorKinds.length > 0 && errorKinds.every((k) => MODEL_KINDS.has(k));
		if (status === "ended_in_error" && nativeFail && modelReached && modelSide && !transport && !signalled) {
			failureClass = "model";
			reasons.push(`the model answered, then Codex ended the turn with its own failure event of a model-side kind (${errorKinds.join(", ")}); no transport, auth or quota signal`);
		} else {
			failureClass = "infrastructure";
			if (signalled) reasons.push(`Codex was ended by signal ${childExit.signal} that the controller did not send`);
			if (!modelReached) reasons.push("no evidence that the model was reached");
			if (transport) reasons.push("an error message names a transport, auth or quota condition");
			if (!modelSide) reasons.push(errorKinds.length ? `error kind(s) ${errorKinds.join(", ")} are not on the model-side list` : "the rollout carries no structured error kind (codex_error_info) for this failure, so it cannot be called model-side");
			if (!nativeFail) reasons.push(status === "ended_without_terminal_event" ? "the event stream ended with neither turn.completed nor turn.failed" : "no native turn.failed event: the process ended abnormally");
			reasons.push("unclear causes are treated as infrastructure: a healthy participant is never blamed");
		}
	}

	// ---- identity
	const ctxModels = uniq(R.flatMap((r) => r.turn_contexts.map((c) => c.model)));
	const reqModels = uniq(requests.map((r) => r.model));
	const setModels = uniq(R.flatMap((r) => r.thread_settings.map((s) => s.model)));
	const seen = uniq([...ctxModels, ...reqModels, ...setModels]);
	const model = {
		requested: V(P.model ?? null, P.model ? "requested" : "unavailable", "manifest.participant.model", P.model ? undefined : "not declared: Codex used its own configured default; the observed ids below are the only identity"),
		rollout_turn_context: M(ctxModels.length ? ctxModels : null, "rollout:turn_context.model", "full", "the model Codex requested per turn"),
		token_usage_record: M(reqModels.length ? reqModels : null, "rollout:token_usage_record.model", "full", "the model attributed to each request's usage"),
		thread_settings: M(setModels.length ? setModels : null, "rollout:thread_settings_applied.thread_settings.model", "partial"),
		substitution_detected: P.model && seen.length ? seen.some((x) => x !== P.model) : null,
	};
	const ctxEff = uniq(R.flatMap((r) => r.turn_contexts.map((c) => c.effort)));
	const setEff = uniq(R.flatMap((r) => r.thread_settings.map((s) => s.reasoning_effort)));
	const cfgEff = uniq(R.flatMap((r) => r.config_efforts));
	const effort = {
		requested: V(P.effort ?? null, P.effort ? "requested" : "unavailable", "manifest.participant.effort"),
		rollout_turn_context: M(ctxEff.length ? ctxEff : null, "rollout:turn_context.effort", "full", "the effort Codex applied to the turn, as it recorded it"),
		thread_settings: M(setEff.length ? setEff : null, "rollout:thread_settings_applied.reasoning_effort", "partial"),
		configuration_updates: M(cfgEff.length ? cfgEff : null, "rollout:response_item.configuration_update.reasoning.effort", "partial"),
		sent_on_wire: V(null, "unavailable", "wire", "no wire tap by design: provider traffic is not intercepted"),
		matches_request: P.effort && ctxEff.length ? ctxEff.every((x) => x === P.effort) : null,
	};

	// ---- tokens: per request is the primary figure; cumulative fields are cross-checks only
	const sumReq = requests.length ? sumRequests(requests) : null;
	const lastCount = R.flatMap((r) => r.token_counts).pop() ?? null;
	const lastReq = requests[requests.length - 1] ?? null;
	const cumulative = lastReq?.thread_usage ?? lastCount?.total ?? null;
	const turnExec = exec?.turn_usage ?? [];
	const execSum = turnExec.length && turnExec.every(Boolean) ? Object.fromEntries(["input", "cached_input", "cache_write_input", "output", "reasoning_output"].map((k) => [k, turnExec.some((t) => t[k] === null) ? null : turnExec.reduce((a, t) => a + t[k], 0)])) : null;
	const KEYS5 = ["input", "cached_input", "output", "reasoning_output"];
	const incl = lastCount?.last_includes_reasoning ?? null;
	const totalsOk = sumReq && sumReq.total !== null && sumReq.input !== null && sumReq.output !== null ? sumReq.total === sumReq.input + sumReq.output : null;
	const collab = exec?.collab ?? { items: 0, receivers: [], unknown_receiver_items: 0 };
	const childIds = children.map((r) => r.session?.id).filter(Boolean);
	const missingChildren = collab.receivers.filter((id) => !childIds.includes(id));
	const subGap = collab.items > 0 && (missingChildren.length > 0 || collab.unknown_receiver_items > 0);
	const childReqs = children.flatMap((r) => r.requests);
	const childSum = childReqs.length ? sumRequests(childReqs) : null;
	const allSum = sumReq && (childSum ? Object.fromEntries(SUM_KEYS.map((k) => [k, sumReq[k] === null || childSum[k] === null ? null : sumReq[k] + childSum[k]])) : children.length ? null : sumReq);
	const t = {
		requests: M(requests.length ? requests.map((r, i) => ({ n: i + 1, response_id: r.response_id, turn_id: r.turn_id, model: r.model, ...r.usage })) : null, "rollout:token_usage_record.usage", "full", "one entry per model request; this is the per-request figure"),
		sum_of_requests: M(sumReq, "rollout:token_usage_record.usage (summed here)", "full", "the primary total; a request with a missing field makes that sum null"),
		per_turn_exec_json: M(turnExec.length ? turnExec : null, "exec-json:turn.completed.usage", "full", "per turn (one invocation is one turn); the stream carries no total_tokens"),
		session_cumulative_final: M(cumulative, "rollout:token_usage_record.thread_token_usage / token_count.total_token_usage (last)", "full", "cumulative for the whole session at its last request: a check value, never added to anything"),
		semantics: {
			input_includes_cached: M(totalsOk === null ? null : totalsOk, "derived: rollout total_tokens equals input_tokens + output_tokens", "partial", "true means cached_input is a subset of input (it is not added again)"),
			output_includes_reasoning: M(incl, "rollout:token_count.info.last_usage_includes_reasoning", "partial", "true means reasoning_output is a subset of output"),
		},
		input_uncached_derived: sumReq && sumReq.input !== null && sumReq.cached_input !== null ? V(sumReq.input - sumReq.cached_input, "estimated", "sum_of_requests", "input minus cached_input, valid only while input includes cached") : V(null, "unavailable", "rollout"),
		cross_checks: {
			requests_equal_turn_completed: sumReq && execSum && R.every((r) => r.turns.length > 0) && !collab.items ? same(sumReq, execSum, KEYS5) : null, // null with sub-agents: whether turn.completed includes them is not established
			requests_equal_session_total: sumReq && cumulative ? same(sumReq, cumulative, SUM_KEYS) : null,
		},
		subagents: { collab_items: collab.items, receiver_thread_ids: collab.receivers, collected_thread_ids: childIds, missing_thread_ids: missingChildren, items_with_unknown_receivers: collab.unknown_receiver_items, sum_of_requests: childSum, sum_all_collected_threads: allSum, note: collab.items ? "sum_of_requests above is the parent thread only; sub-agent threads are listed here" : "no sub-agent was used" },
		coverage: !requests.length ? "none" : rl?.partial || R.some((r) => r.turns.length === 0) || subGap ? "partial" : "full",
		definitions: "all counts are Codex's own; input includes cached_input; reasoning_output is a subset of output when output_includes_reasoning is true; no price is computed",
	};
	const tokens = {
		// harness/verify recomputes these five from a wire tap or observer, neither of which exists here: they stay unavailable
		input_uncached: V(null, "unavailable", "wire", "no wire plane in this adapter by design; Codex's own counts are under tokens.codex"),
		cache_read: V(null, "unavailable", "wire"),
		cache_write: V(null, "unavailable", "wire"),
		output_including_reasoning: V(null, "unavailable", "wire"),
		reasoning: V(null, "unavailable", "wire"),
		pi_reported: V(null, "inapplicable", "pi-event", "this participant is Codex, not Pi"),
		codex: t,
	};

	// ---- billing and funding (never a price)
	const meterOf = (k) => {
		const all = R.flatMap((r) => r.token_counts).map((c) => c[k]).filter(Boolean);
		return all.length ? { first: all[0], last: all[all.length - 1] } : null;
	};
	const planTypes = uniq(R.flatMap((r) => r.token_counts.map((c) => c.plan_type)));
	const billing = {
		route: V(P.route ?? null, "requested", "manifest.participant.route"),
		class_requested: V(m?.billing?.class ?? null, "requested", "manifest.billing.class"),
		funding_route: {
			signin_kind: M(signin?.shape?.auth_mode ?? null, "controller:auth.json shape (auth_mode field)", "partial", "the kind of sign-in present at launch; no per-request field says which pool paid"),
			model_provider: M(rl?.session?.model_provider ?? null, "rollout:session_meta.model_provider", "full"),
		},
		plan: {
			plan_type: M(planTypes.length ? (planTypes.length === 1 ? planTypes[0] : planTypes) : null, "rollout:token_count.rate_limits.plan_type", "partial"),
			has_credits: M(R.flatMap((r) => r.token_counts).map((c) => c.has_credits).filter((x) => x !== null).pop() ?? null, "rollout:token_count.rate_limits.credits.has_credits", "partial", "a flag only; no balance is read or recorded"),
			allowance_meter: M(meterOf("primary") || meterOf("secondary") ? { primary: meterOf("primary"), secondary: meterOf("secondary") } : null, "rollout:token_count.rate_limits.{primary,secondary}", "partial", "plan allowance used_percent readings (first and last); shared with any other use of the account; an allowance, NOT a cost"),
		},
		price_computed: false,
		cost: V(null, "unavailable", "provider", "Codex records no cost and none is computed here; subscription allowance is not a price"),
	};

	// ---- tools
	const durations = R[0]?.item_durations ?? new Map();
	const items = (exec?.tool_items ?? []).map((i) => ({ id: i.id, type: i.type, status: i.status, exit_code: i.exit_code, finished: i.completed, is_error: i.exit_code === null || i.exit_code === undefined ? (i.status === "failed" ? true : null) : i.exit_code !== 0, command_sha256: i.command_sha256 ?? null, command_bytes: i.command_bytes ?? null, duration_ms: durations.has(i.id) ? V(durations.get(i.id), "observed", "rollout:event_msg.item_completed") : V(null, "unavailable", "rollout", "no rollout record matched this item id") }));
	const byType = {};
	for (const i of items) byType[i.type] = (byType[i.type] ?? 0) + 1;
	const toolCalls = {};
	for (const r of R) for (const [k, c] of Object.entries(r.tool_calls)) toolCalls[k] = (toolCalls[k] ?? 0) + c;
	const tool_activity = {
		total_items: M(exec ? items.length : null, "exec-json:item.* (command_execution, file_change, mcp_tool_call, collab_tool_call, web_search)", "full"),
		by_type: byType,
		items,
		rollout_tool_calls: M(rl ? toolCalls : null, "rollout:response_item.*_call (by name)", "partial", "what the model asked for; may differ from executed items (declined, merged)"),
		rollout_item_durations_ms: M(durations.size ? [...durations.values()] : null, "rollout:event_msg.item_completed", "partial"),
	};

	// ---- retries and errors
	const retries = {
		reconnect_notices: M(exec ? exec.reconnect_notices : null, "exec-json:error events whose text says reconnecting/retrying", "partial", "from message text, which is not a stable contract: zero notices does not prove no retry happened"),
		agent_level_source: "no native retry event exists in Codex's JSONL: counts above are notices only",
	};
	const errors = { stream_errors: exec?.errors ?? [], turn_failed: (exec?.turn_failed ?? []).map((message) => ({ message })), rollout_event_error_types: rl?.event_error_types ?? {}, turns_aborted: R.flatMap((r) => r.aborted) };

	// ---- timing and resources
	const ru = exit?.child?.rusage ?? null;
	const timing = {
		wall_ms: exit?.wall_ms_controller != null ? V(exit.wall_ms_controller, "observed", "controller", "spawn to exit, monotonic clock") : V(null, "unavailable", "controller"),
		process_wall_ms: exit?.child?.wall_ms != null ? V(exit.child.wall_ms, "observed", "controller:wait4-wrapper") : V(null, "unavailable", "controller"),
		first_stdout_byte_ms: exit?.stdout_first_byte_ms != null ? V(exit.stdout_first_byte_ms, "observed", "controller") : V(null, "unavailable", "controller"),
		turns: M(turnsDone.length ? turnsDone : null, "rollout:event_msg.task_complete (duration_ms, time_to_first_token_ms)", "partial", "per turn only; Codex records no per-request duration"),
	};
	const resources = ru
		? { user_cpu_ms: V(ru.user_cpu_ms, "observed", "controller:wait4"), system_cpu_ms: V(ru.system_cpu_ms, "observed", "controller:wait4"), max_rss_kb: V(ru.max_rss_kb, "observed", "controller:wait4", "peak of the largest single process in the tree"), block_in: V(ru.block_in, "observed", "controller:wait4"), block_out: V(ru.block_out, "observed", "controller:wait4") }
		: { user_cpu_ms: V(null, "unavailable", "controller", exit?.rusage_note ?? "no exit record"), system_cpu_ms: V(null, "unavailable", "controller"), max_rss_kb: V(null, "unavailable", "controller") };
	if (exit?.controller_cpu_ms) resources.harness_overhead_cpu_ms = V(Math.round((exit.controller_cpu_ms.user + exit.controller_cpu_ms.system) * 100) / 100, "observed", "controller:process.cpuUsage", exit.controller_cpu_ms.note);

	// ---- artifacts: workdir before (launch.json) vs after (controller chain)
	const before = new Map((ev.launch?.workdir_before ?? []).map((f) => [f.path, f.sha256]));
	const after = ctl("workdir_after").pop()?.files ?? null;
	const afterMap = after ? new Map(after.map((f) => [f.path, f.sha256])) : null;
	const artifacts = afterMap
		? { created: [...afterMap.keys()].filter((p) => !before.has(p)), modified: [...afterMap.keys()].filter((p) => before.has(p) && before.get(p) !== afterMap.get(p)), removed: [...before.keys()].filter((p) => !afterMap.has(p)), files_after: afterMap.size }
		: { created: [], modified: [], removed: [], files_after: null, note: "no workdir_after record" };

	// ---- native integrity
	const rlAny = rl ?? ev.rollouts[0] ?? null;
	const idRollout = rlAny?.session?.id ?? null;
	const native_integrity = {
		thread_id: M(exec?.thread_id ?? null, "exec-json:thread.started.thread_id", "full"),
		rollout_files: ev.rolloutFiles,
		rollout_session_id: M(idRollout, "rollout:session_meta.id", "full"),
		thread_ids_match: exec?.thread_id && idRollout ? exec.thread_id === idRollout : null,
		prompt_in_rollout: M(rlAny ? rlAny.prompt_found : null, "rollout:response_item user message equals the manifest prompt (sha256 compared; no text kept)", "full", "false would mean Codex changed or added to the prompt, e.g. a <stdin> block"),
		exec_lines: exec ? { parsed: exec.lines, unparseable: exec.bad, unfinished_last_line: exec.partial, by_type: exec.by_type } : null,
		rollout_lines: rlAny ? { parsed: rlAny.lines, unparseable: rlAny.bad, unfinished_last_line: rlAny.partial } : null,
	};

	const sc = ctl("signal_sent");
	return {
		schema: "faro.codex.run-record/v1",
		run_id: m?.run_id ?? null,
		status,
		status_detail: { failure_class: failureClass, error_kinds: errorKinds, reasons },
		demonstration_class: status === "refused" || status === "failed_to_start" ? "not-run" : "live-hosted-provider",
		provenance_legend: { observed: "read from something that happened", requested: "asked for, not confirmed", estimated: "derived under a stated assumption", unavailable: "no source exposed it (never shown as 0)", inapplicable: "has no meaning here", coverage: "full = every request/turn of the run is covered by this source; partial = some or an unstable source; none = no source" },
		harness: start?.runtime?.harness ?? null,
		harness_version: {
			rollout_cli_version: M(rl?.session?.cli_version ?? null, "rollout:session_meta.cli_version", "full", "no separate --version probe is run: it would be a second invocation of the binary"),
			binary: ev.launch?.codex_binary ?? null,
		},
		runtime: start ? { node: start.runtime.node, python: start.runtime.python, os: start.runtime.os, hardware: start.runtime.hardware } : null,
		instrumentation: start?.instrumentation ?? null,
		evidence_planes: { controller: ev.controller.length > 0, wire_tap: false, observer_extension: false, pi_event_stream: false, codex_exec_json: ev.execPresent, codex_rollout: ev.rolloutFiles.length > 0, notify_hook: false, otel: false, process_accounting: !!ru },
		preflight: pf ? { ok: pf.ok, checks: pf.checks } : null,
		data_use: pf?.data_use ?? null, // declared classification and the route's training attribute (preflight facts)
		signin: signin?.shape ?? null,
		participant: {
			model,
			effort,
			config: { route: P.route ?? null, args_declared: V(ev.launch?.args_declared ?? null, "requested", "manifest.harness.args"), user_config_files: ev.launch?.codex_home_files ?? null },
			// absent from bundles made before it was recorded, so their records still reproduce
			...(ev.launch?.inventory && { inventory: Object.fromEntries(Object.entries(ev.launch.inventory).map(([k, v]) => [k, M(v, "controller:config.toml table names at launch (no values)", "partial")])) }),
		},
		billing,
		tokens,
		timing,
		resources,
		provider_calls: { http_attempts: null, source: null, note: "no wire plane: HTTP attempts are not observed by this adapter" },
		tool_activity,
		retries,
		errors,
		interruptions: { controller_signals: sc.map((s) => ({ signal: s.signal, reason: s.reason, t_rel_ms: s.t_rel_ms })), codex_term_signal: exit?.child_exit ? V(exit.child_exit.signal, exit.child_exit.signal ? "observed" : "inapplicable", "controller:wait4") : V(null, "unavailable", "controller") },
		exit: {
			child_exit: exit?.child_exit_known === false ? V(null, "unavailable", "controller", exit.rusage_note) : exit ? V(childExit, "observed", "controller:wait4") : V(null, end?.status === "refused" ? "inapplicable" : "unavailable", "controller"),
			stdout_bytes: exit?.stdout_bytes ?? null,
			stdout_trailing_partial_line: exit?.stdout_trailing_partial_line ?? null,
			native_events: exit?.native_events ?? null,
		},
		final_assistant_text: exec?.final_message ?? null,
		artifacts,
		native_integrity,
		native_evidence_note: "native/ holds Codex's own raw files byte for byte (event stream, rollout). They are raw: they carry the prompt, model text, commands and their output, and may hold secrets. They are private to this bundle.",
		limitations: [
			"no wire tap and no observer by design: the model id, effort and token counts are what Codex itself recorded, not independently confirmed on the wire",
			"harness/verify cannot recompute the Codex token counts (it only knows wire and observer sources); the five wire classes in tokens stay unavailable",
			...(subGap ? ["sub-agent threads were spawned (collab items) but not all of their rollouts were collected: tokens.codex coverage is partial and the totals miss their usage"] : []),
			...(ev.rolloutFiles.length ? [] : ["no rollout file was collected: model, effort, per-request tokens and timing are unavailable (an --ephemeral run writes none)"]),
			"subscription allowance is not a cost; no price is computed",
		],
	};
}
