// Run record for an official-Claude-Code run: a pure function of the evidence directory (anyone holding the bundle can
// regenerate it: `faro-claude verify`). Same provenance vocabulary as harness/pi (observed | requested | unavailable |
// inapplicable) plus `coverage` (full | partial | none) per metric. An unknown value is `unavailable` and null, never 0.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readChain } from "../../pi/lib/chainlog.mjs";
import { V } from "../../pi/lib/record.mjs";
import { CLASSES, hookFacts, parseJsonl, streamFacts, transcriptFacts, usageClasses } from "./native.mjs";

export const RECORD_SCHEMA = "faro.claude-code.run-record/v1";
export const STREAM = "claude-stream.jsonl";
export const EVENTS_CHAIN = "claude-events.chain.jsonl";
export const HOOKS = "claude-hooks.jsonl";
export const STDERR = "claude-stderr.txt";
const NEGATIVE_SUBTYPES = ["error_max_turns", "error_max_structured_output_retries", "error_max_budget_usd"];

const M = (v, p, src, coverage, note) => ({ ...V(v, p, src, note), coverage });
const obs = (v, src, coverage = "full", note) => (v === null || v === undefined ? M(null, "unavailable", src, "none", note) : M(v, "observed", src, coverage, note));
const eq = (a, b) => (a === null || b === null ? null : JSON.stringify(a) === JSON.stringify(b));
const r3 = (x) => Math.round(x * 1000) / 1000;

export function loadEvidence(dir) {
	const json = (f) => {
		try {
			return existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null;
		} catch {
			return null;
		}
	};
	const jsonl = (f) => (existsSync(join(dir, f)) ? parseJsonl(readFileSync(join(dir, f), "utf8")) : null);
	const tdir = join(dir, "claude-transcript");
	const tfile = existsSync(tdir) ? readdirSync(tdir).find((f) => f.endsWith(".jsonl")) : null;
	return {
		dir,
		manifest: json("manifest.json"),
		launch: json("launch.json"),
		ctl: readChain(join(dir, "controller.chain.jsonl")),
		recv: readChain(join(dir, EVENTS_CHAIN)),
		stream: jsonl(STREAM),
		transcript: tfile ? parseJsonl(readFileSync(join(tdir, tfile), "utf8")) : null,
		hooks: jsonl(HOOKS),
		stderrBytes: existsSync(join(dir, STDERR)) ? readFileSync(join(dir, STDERR)).length : null,
	};
}

const diffTrees = (before = [], after = []) => {
	const b = new Map(before.map((f) => [f.path, f.sha256]));
	const a = new Map(after.map((f) => [f.path, f]));
	return {
		added: after.filter((f) => !b.has(f.path)).map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
		changed: after.filter((f) => b.has(f.path) && b.get(f.path) !== f.sha256).map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
		removed: [...b.keys()].filter((p) => !a.has(p)),
	};
};

export function buildClaudeRecord(dir) {
	const ev = loadEvidence(dir);
	const k = (kind) => ev.ctl.filter((e) => e.kind === kind);
	const start = k("run_start")[0];
	const end = k("run_end").pop();
	const exit = k("exit")[0];
	const spawn = k("spawn")[0];
	const pre = k("preflight")[0];
	const P = ev.manifest?.participant ?? {};
	const sf = ev.stream ? streamFacts(ev.stream.lines) : null;
	const tf = ev.transcript ? transcriptFacts(ev.transcript.lines) : null;
	const hf = ev.hooks ? hookFacts(ev.hooks.lines) : null;
	// only a run made by this adapter version carries the newer facts: an older bundle must regenerate exactly
	const current = !!start?.controller;
	const whole = ev.launch?.continues ? "whole session, earlier runs included" : null;
	const result = sf?.result ?? null;
	const resultSeen = !!result;
	const cov = (full) => (resultSeen && full ? "full" : "partial"); // a stream without its result event is a partial observation

	// ---- status (the run's own word) and the outcome flags the state classifier needs
	const claudeExit = end?.claude_exit_code ?? null;
	const modelRan = !!sf && [...sf.requests.values()].some((r) => r.model && r.model !== "<synthetic>");
	const apiFailure = !!result && (result.api_error_status != null || result.terminal_reason === "api_error" || result.subtype === "error_during_execution" || (result.is_error === true && !NEGATIVE_SUBTYPES.includes(result.subtype) && result.stop_reason !== "refusal"));
	const negative = !!result && modelRan && !apiFailure && (NEGATIVE_SUBTYPES.includes(result.subtype) || result.stop_reason === "refusal");
	let status;
	if (!end) status = "incomplete_evidence";
	else if (["refused", "failed_to_start", "interrupted"].includes(end.status)) status = end.status;
	else if (exit?.stdout_trailing_partial_line || (!result && claudeExit === 0)) status = "incomplete_evidence";
	else if (!result || result.is_error === true || claudeExit !== 0) status = "ended_in_error";
	else status = "exited";

	// ---- timing: receipt time of each stream line at the controller (arrival, not model latency)
	const t0 = spawn?.t_rel_ms ?? 0;
	const at = new Map(ev.recv.filter((e) => e.src === "claude-stream" && typeof e.n === "number" && typeof e.recv_rel_ms === "number").map((e) => [e.n, e.recv_rel_ms]));
	const rel = (n) => (at.has(n) ? r3(at.get(n) - t0) : null);
	const cls = new Map((sf?.usage.list ?? []).map((x) => [x.id, x.classes]));
	const requests = sf ? [...sf.requests.values()].map((r) => ({ message_id: r.id, model: r.model, t_first_rel_ms: rel(r.first_n), t_last_rel_ms: rel(r.last_n), events: r.entries.length, stop_reason: r.stop_reason, tool_uses: r.tool_uses, sidechain: r.sidechain, usage: cls.get(r.id) ?? null })) : null;
	const ru = exit?.participant?.rusage ?? null;
	const ruSrc = "process accounting wrapper (wait4 rusage of claude and every reaped descendant)";
	const wall = exit?.participant?.wall_ms ?? exit?.wall_ms_controller ?? null;

	// ---- tokens
	const classesObj = (t) => (t && CLASSES.some((c) => t[c] !== null) ? t : null);
	const streamTotal = sf ? classesObj(sf.usage.total) : null;
	const transTotal = tf ? classesObj(tf.usage.total) : null;
	const resultTotal = result ? classesObj(usageClasses(result.usage)) : null;
	const allHaveUsage = !!sf && sf.usage.list.length > 0 && sf.usage.list.every((x) => CLASSES.every((c) => x.classes[c] !== null)) && sf.synthetic === 0;
	const modelUsage = result?.modelUsage && typeof result.modelUsage === "object" ? Object.fromEntries(Object.entries(result.modelUsage).map(([m, u]) => [m, { input_uncached: u?.inputTokens ?? null, cache_read: u?.cacheReadInputTokens ?? null, cache_write: u?.cacheCreationInputTokens ?? null, output_including_reasoning: u?.outputTokens ?? null }])) : null;
	const wireNone = (c) => M(null, "unavailable", "wire tap / observer", "none", `${c}: the official binary's provider traffic is not tapped or intercepted; native counts are under tokens.claude_reported`);
	const tokens = {
		input_uncached: wireNone("input_uncached"),
		cache_read: wireNone("cache_read"),
		cache_write: wireNone("cache_write"),
		output_including_reasoning: wireNone("output_including_reasoning"),
		reasoning: wireNone("reasoning"),
		claude_reported: {
			semantics: {
				input_uncached: "usage.input_tokens: input tokens that were neither read from nor written to the prompt cache, per API request",
				cache_read: "usage.cache_read_input_tokens, per API request",
				cache_write: "usage.cache_creation_input_tokens, per API request",
				output_including_reasoning: "usage.output_tokens, per API request; includes thinking tokens, which have no separate counter in usage",
				stream_deduped: "sum over distinct assistant message.id of the largest per-class value seen on the stream (one response is logged once per content block with a growing output counter)",
				result_usage: "usage of the final result event: Claude Code's own total for the whole invocation, not a per-request or per-turn value",
				model_usage: "result.modelUsage: the same total split per model id (may include helper models)",
				transcript_deduped: "same de-duplication applied to the session transcript JSONL",
			},
			requests: obs(sf ? sf.requests.size : null, "claude-stream distinct assistant message.id", cov(true)),
			stream_deduped: obs(streamTotal, "claude-stream assistant events, de-duplicated by message.id", sf ? (resultSeen && allHaveUsage ? "full" : "partial") : "none"),
			result_usage: obs(resultTotal, "claude-stream result.usage (invocation total)", "full"),
			model_usage: obs(modelUsage, "claude-stream result.modelUsage", "full"),
			transcript_deduped: obs(transTotal, "session transcript assistant entries, de-duplicated by message.id", tf ? "full" : "none", whole ?? undefined),
			duplicates: obs(sf ? { duplicate_events: sf.usage.duplicate_events, ids_with_disagreeing_copies: sf.usage.variants } : null, "claude-stream", cov(true)),
			reconciliation: obs(sf ? { stream_equals_result: eq(streamTotal, resultTotal), stream_equals_transcript: whole ? null : eq(streamTotal, transTotal) } : null, "computed from the three sources above", cov(true), "a mismatch is reported, never resolved: no source is assumed right"),
			reasoning: M(null, "unavailable", "claude-stream usage", "none", "no separate thinking-token counter is exposed"),
		},
	};

	// ---- tools
	const calls = sf ? [...sf.toolCalls.entries()] : null;
	const byName = calls ? calls.reduce((a, [, c]) => ({ ...a, [c.name ?? "unknown"]: (a[c.name ?? "unknown"] ?? 0) + 1 }), {}) : null;
	const matched = calls ? calls.filter(([id]) => sf.toolResults.has(id)) : null;
	const tools = {
		calls: obs(calls ? calls.length : null, "claude-stream assistant tool_use blocks", cov(true)),
		by_name: obs(byName, "claude-stream assistant tool_use blocks", cov(true)),
		results_ok: obs(matched ? matched.filter(([id]) => !sf.toolResults.get(id).is_error).length : null, "claude-stream user tool_result blocks", cov(true)),
		results_error: obs(matched ? matched.filter(([id]) => sf.toolResults.get(id).is_error).length : null, "claude-stream user tool_result blocks", cov(true)),
		calls_without_result: obs(calls ? calls.length - matched.length : null, "claude-stream", cov(true), "a call whose result never arrived (cut run, or a result Claude Code did not emit)"),
		transcript_calls: obs(tf ? tf.toolCalls.size : null, "session transcript", tf ? "full" : "none", whole ?? undefined),
		hook_pre_tool_calls: obs(hf ? Object.values(hf.tools.pre).reduce((a, b) => a + b, 0) : null, "hook log PreToolUse", hf && hf.records ? "partial" : "none", "async notification hooks may miss the last events of a run"),
	};

	// ---- retries and errors
	const retries = {
		api_retry_events: obs(sf ? sf.retries.length : null, "claude-stream system/api_retry", cov(true), "Claude Code's own retries; the harness adds none"),
		items: obs(sf ? sf.retries.slice(0, 50) : null, "claude-stream system/api_retry", cov(true)),
	};
	const errors = {
		result_is_error: obs(result ? result.is_error === true : null, "claude-stream result.is_error", "full"),
		api_error_status: obs(result ? (result.api_error_status ?? null) : null, "claude-stream result.api_error_status", "full"),
		synthetic_assistant_messages: obs(sf ? sf.synthetic : null, "claude-stream assistant events with error or model <synthetic>", cov(true)),
		messages: obs(Array.isArray(result?.errors) ? result.errors.slice(0, 5).map((s) => String(s).slice(0, 300)) : null, "claude-stream result.errors", "full"),
		stderr_bytes: obs(ev.stderrBytes, "claude process stderr file", "full"),
	};

	const completion = {
		result_subtype: obs(result?.subtype ?? null, "claude-stream result.subtype"),
		is_error: obs(result ? result.is_error === true : null, "claude-stream result.is_error"),
		stop_reason: obs(result?.stop_reason ?? null, "claude-stream result.stop_reason"),
		terminal_reason: obs(result?.terminal_reason ?? null, "claude-stream result.terminal_reason"),
		num_turns: obs(result?.num_turns ?? null, "claude-stream result.num_turns", "full", "Claude Code's own turn count"),
		permission_denials: obs(Array.isArray(result?.permission_denials) ? result.permission_denials.length : null, "claude-stream result.permission_denials"),
		native_duration_ms: obs(result?.duration_ms ?? null, "claude-stream result.duration_ms", "full", "Claude Code's own clock"),
		native_duration_api_ms: obs(result?.duration_api_ms ?? null, "claude-stream result.duration_api_ms", "full", "Claude Code's own clock"),
		claude_exit_code: obs(claudeExit, "process accounting wrapper"),
	};

	// ---- funding: what is observable about the route; a subscription allowance is not a cost
	const signin = pre?.signin ?? null;
	const apiKeySource = sf?.init?.apiKeySource ?? null;
	const lastRate = sf?.rateLimit.length ? sf.rateLimit[sf.rateLimit.length - 1] : null;
	const funding = {
		declared_class: V("subscription", "requested", "manifest.billing / adapter policy"),
		sign_in: obs(signin, "preflight: presence and shape only (no value was kept)", "full"),
		api_key_source: obs(apiKeySource, "claude-stream system/init apiKeySource", "full", '"none" means no API key was used (a claude.ai sign-in, bearer token or cloud provider); it does not name the plan'),
		route_violation: obs(apiKeySource === null ? null : apiKeySource !== "none", "claude-stream system/init apiKeySource", "full", "true means an API key route was in use: the run was not on the subscription sign-in"),
		subscription_type: obs(signin?.subscription_type ?? null, "stored sign-in shape (plan name only)", "full", "unknown when the sign-in was delivered as an environment token"),
		rate_limit_events: obs(sf ? sf.rateLimit.slice(-20) : null, "claude-stream rate_limit_event (whitelisted fields)", cov(true)),
		extra_usage_in_use: obs(lastRate && typeof lastRate.isUsingOverage === "boolean" ? lastRate.isUsingOverage : null, "claude-stream rate_limit_event isUsingOverage", "partial", "unknown unless Claude Code reports it"),
		client_cost_estimate_usd: obs(result?.total_cost_usd ?? null, "claude-stream result.total_cost_usd", "full", "Claude Code's own client-side estimate. NOT a charge and NOT used: a subscription allowance is not money, and this harness computes no price"),
		price: M(null, "inapplicable", "none", "none", "no price is computed by this harness"),
	};

	const eff = hf?.effort ?? [];
	const participant = {
		requested_model: V(P.model ?? null, "requested", "manifest"),
		observed_model: obs(sf?.init?.model ?? null, "claude-stream system/init model"),
		models_in_messages: obs(sf ? [...new Set([...sf.requests.values()].map((r) => r.model).filter(Boolean))] : null, "claude-stream assistant message.model", cov(true)),
		model_usage_models: obs(modelUsage ? Object.keys(modelUsage) : null, "claude-stream result.modelUsage keys"),
		claude_code_version: obs(sf?.init?.claude_code_version ?? null, "claude-stream system/init claude_code_version"),
		binary: obs(ev.launch?.binary ? { sha256: ev.launch.binary.sha256, bytes: ev.launch.binary.bytes } : null, "controller hash of the resolved executable"),
		requested_effort: V(P.effort ?? null, "requested", "manifest (passed as --effort unless 'default')"),
		observed_effort: eff.length ? M(eff.length === 1 ? eff[0] : eff, "observed", "hook payload effort.level", "partial", "the effort setting in force when a tool or stop hook ran; if the model does not support the level, the level that ran") : M(null, "unavailable", "hook payload effort.level", "none", "no hook reported an effort level (hooks disabled, none fired, or no tool/stop event)"),
		session_id: obs(sf?.init?.session_id ?? null, "claude-stream system/init session_id"),
	};
	if (current) {
		const init = sf?.init;
		const src = "claude-stream system/init";
		const md = (f) => obs(f ?? null, "controller read of CLAUDE.md before launch");
		participant.inventory = {
			tools: obs(init?.tools ?? null, src),
			mcp_servers: obs(init?.mcp_servers ?? null, src),
			slash_commands: obs(init?.slash_commands ?? null, src),
			agents: obs(init?.agents ?? null, src),
			skills: obs(init?.skills ?? null, src),
			plugins: obs(init?.plugins ?? null, src),
			output_style: obs(init?.output_style ?? null, src),
			permission_mode: obs(init?.permissionMode ?? null, src),
			user_claude_md: md(ev.launch?.claude_md?.user),
			work_claude_md: md(ev.launch?.claude_md?.work),
		};
		// an alias resolves to an id that starts with what was asked
		participant.substitution_detected = P.model && init?.model ? !init.model.startsWith(P.model) : null;
	}

	const timing = {
		wall_ms: obs(wall, wall === exit?.wall_ms_controller ? "controller monotonic clock" : ruSrc),
		first_stdout_ms: obs(exit?.stdout_first_byte_ms ?? null, "controller monotonic clock"),
		requests: obs(requests, "controller receipt time of each stream line (arrival of a finished content block, not model latency)", cov(true), "t_*_rel_ms are relative to spawn; one entry per distinct assistant message.id (= one API request)"),
	};
	const resources = {
		user_cpu_ms: obs(ru?.user_cpu_ms ?? null, ruSrc),
		system_cpu_ms: obs(ru?.system_cpu_ms ?? null, ruSrc),
		max_rss_kb: obs(ru?.max_rss_kb ?? null, ruSrc, "full", "peak resident set of the largest reaped process, not a sum"),
		controller_cpu_ms: obs(exit?.controller_cpu_ms ? exit.controller_cpu_ms.user + exit.controller_cpu_ms.system : null, "controller process.cpuUsage", "full", "capture overhead, not part of claude's own accounting"),
	};
	const wk = diffTrees(ev.launch?.workdir_before, k("workdir_after")[0]?.files);
	const artifacts = ev.ctl.length && k("workdir_after").length ? { added: obs(wk.added, "controller listing of the working directory"), changed: obs(wk.changed, "controller listing of the working directory"), removed: obs(wk.removed, "controller listing of the working directory") } : { added: obs(null, "working directory"), changed: obs(null, "working directory"), removed: obs(null, "working directory") };

	const rec = {
		schema: RECORD_SCHEMA,
		run_id: ev.manifest?.run_id ?? start?.run_id ?? null,
		harness: "claude-code",
		status,
		data_use: pre?.data_use ?? null, // declared classification and the route's training attribute (preflight facts)
		outcome: { model_ran: modelRan, api_failure: apiFailure, negative_result: negative },
		participant,
		funding,
		timing,
		resources,
		tokens,
		tools,
		retries,
		errors,
		completion,
		artifacts,
		evidence_planes: {
			claude_stream: !!ev.stream,
			stream_events: sf ? Object.values(sf.counts).reduce((a, b) => a + b, 0) : 0,
			stream_event_types: sf?.counts ?? {},
			transcript: !!ev.transcript,
			...(whole && { transcript_scope: whole }),
			hooks: { enabled: ev.launch?.hooks?.enabled === true, records: hf?.records ?? 0, events: hf?.events ?? {} },
			otel_raw_api_bodies: ev.launch?.capture?.raw_api_bodies === true,
			wire_tap: false,
			observer: false,
			process_accounting: !!ru,
			raw: true,
		},
		declared: { claude_args: ev.launch?.declared_args ?? null, claude_settings: ev.launch?.declared_settings ?? null },
	};
	const unknown = [];
	const walk = (o, path) => {
		if (!o || typeof o !== "object") return;
		if (o.p === "unavailable" && "v" in o) return void unknown.push(path.join("."));
		for (const [key, v] of Object.entries(o)) if (key !== "semantics") walk(v, [...path, key]);
	};
	walk({ participant, funding, timing, resources, tokens, tools, retries, errors, completion, artifacts }, []);
	rec.unknown_metrics = unknown.sort();
	return rec;
}
