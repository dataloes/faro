// Build the provider-neutral run record from an evidence directory. Pure function of the files in the directory:
// anyone holding the bundle can regenerate it (`faro-pi verify` does, and compares).
//
// Every telemetry value is {v, p, src[, note]} where p is one of:
//   observed      read from something that happened (src says on which plane: wire-tap, controller, pi-event, observer, provider-log)
//   requested     what the manifest/operator asked for; not confirmed by observation
//   estimated     computed from observed values and an assumption (the assumption is in `note`)
//   unavailable   could exist, but no source exposed it in this run (never replaced by 0)
//   inapplicable  has no meaning for this route (e.g. price of a simulated call)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readChain } from "./chainlog.mjs";
import { callFailed, normalizeWireUsage, wireEffort, wireThinkingBudget } from "./wire.mjs";

export const V = (v, p, src, note) => ({ v, p, src, ...(note ? { note } : {}) });
const obs = (v, src, note) => (v === null || v === undefined ? V(null, "unavailable", src, note) : V(v, "observed", src, note));
const uniq = (a) => [...new Set(a.filter((x) => x !== null && x !== undefined))];

export function loadEvidence(dir) {
	const readJson = (f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null);
	const piEvents = [];
	let piEventsBad = 0;
	const pe = join(dir, "pi-events.jsonl");
	if (existsSync(pe)) {
		for (const line of readFileSync(pe, "utf8").split("\n")) {
			if (!line) continue;
			try {
				piEvents.push(JSON.parse(line));
			} catch {
				piEventsBad++;
			}
		}
	}
	let sessionFiles = [];
	const sd = join(dir, "session");
	if (existsSync(sd)) sessionFiles = readdirSync(sd, { recursive: true }).filter((f) => String(f).endsWith(".jsonl")).map(String);
	return {
		dir,
		manifest: readJson("manifest.json"),
		launch: readJson("launch.json"),
		controller: readChain(join(dir, "controller.chain.jsonl")),
		observer: readChain(join(dir, "observer.chain.jsonl")).map((e) => e.ev).filter(Boolean),
		observerPresent: existsSync(join(dir, "observer.chain.jsonl")),
		tap: readChain(join(dir, "tap.chain.jsonl")),
		tapPresent: existsSync(join(dir, "tap.chain.jsonl")),
		provider: (() => {
			const all = readChain(join(dir, "provider", "mock.chain.jsonl"));
			const from = readChain(join(dir, "controller.chain.jsonl")).find((e) => e.kind === "provider_log_window")?.first_seq ?? 0;
			return all.filter((e) => e.seq >= from);
		})(),
		providerPresent: existsSync(join(dir, "provider", "mock.chain.jsonl")),
		piEvents,
		piEventsPresent: existsSync(pe),
		piEventsBad,
		sessionFiles,
	};
}

/** One entry per HTTP attempt that reached the tap (or, without a tap, per provider request Pi reported). */
export function buildCalls(ev) {
	const calls = [];
	if (ev.tapPresent) {
		const byCall = new Map();
		for (const e of ev.tap) {
			if (e.call === undefined) continue;
			if (!byCall.has(e.call)) byCall.set(e.call, {});
			byCall.get(e.call)[e.kind] = e;
		}
		for (const [n, c] of [...byCall.entries()].sort((a, b) => a[0] - b[0])) {
			const rq = c.request;
			const rs = c.response;
			const blocked = c.policy_block;
			const usageRaw = rs?.facts?.usage ?? null;
			calls.push({
				n,
				src: "wire-tap",
				t_rel_ms: rq?.t_rel_ms ?? null,
				t_end_rel_ms: blocked ? blocked.t_rel_ms : (rs?.t_rel_ms ?? null),
				path: rq?.path ?? null,
				request_body_sha256: rq?.body_sha256 ?? null,
				request_bytes: rq?.body_bytes ?? null,
				credential: rq?.headers?.credentials ?? {},
				user_agent: rq?.headers?.values?.["user-agent"] ?? null,
				model_on_wire: rq?.summary?.model ?? null,
				effort_fields: rq?.summary?.effort_fields ?? null,
				effort_on_wire: wireEffort(rq?.summary?.effort_fields),
				thinking_budget_on_wire: wireThinkingBudget(rq?.summary?.effort_fields),
				stream: rq?.summary?.stream ?? null,
				tool_names_declared: rq?.summary?.tool_names ?? null,
				message_count: rq?.summary?.message_count ?? null,
				blocked_by_policy: blocked ? blocked.violations : null,
				status: blocked ? blocked.status_returned : (rs?.status ?? null),
				outcome: blocked ? "policy_block" : (rs?.outcome ?? "no_response_recorded"),
				response_headers: rs?.headers?.values ?? null,
				retry_after: rs?.headers?.values?.["retry-after"] ?? null,
				response_models: rs?.facts?.models ?? [],
				response_ids: rs?.facts?.ids ?? [],
				finish: rs?.facts?.finish ?? [],
				service_tiers: rs?.facts?.service_tiers ?? [],
				effort_echoed: rs?.facts?.effort_echoed ?? [],
				wire_tool_calls: rs?.facts?.tool_calls ?? [],
				malformed_frames: rs?.facts?.malformed_frames ?? null,
				frames: rs?.facts?.frames ?? null,
				error: blocked ? { type: "faro_policy_block", code: "faro_policy_block", message: "refused by the FARO tap: request differs from the manifest; not forwarded to the provider" } : (rs?.facts?.error ?? (rs?.error ? { type: "transport", code: null, message: rs.error } : null)),
				usage_raw: usageRaw,
				usage: normalizeWireUsage(usageRaw),
				local_timings: rs?.facts?.timings ?? null,
				timing_ms: rs?.timing_ms ?? null,
				response_body_sha256: rs?.body_sha256 ?? null,
				response_bytes: rs?.body_bytes ?? null,
			});
		}
		return calls;
	}
	if (!ev.observerPresent) {
		// Neither tap nor observer: all that exists is Pi's own account of each assistant message.
		return piAssistantMessages(ev).map((m, i) => ({
			n: i + 1, src: "pi-event", t_rel_ms: null, t_end_rel_ms: null, path: null, request_body_sha256: null, request_bytes: null, credential: {}, user_agent: null,
			model_on_wire: null, effort_fields: null, effort_on_wire: null, thinking_budget_on_wire: null, stream: null, tool_names_declared: null, message_count: null, blocked_by_policy: null,
			status: null, outcome: m.stopReason === "error" || m.stopReason === "aborted" ? "pi_reported_error" : "stream_observed", response_headers: null, retry_after: null,
			response_models: m.responseModel ? [m.responseModel] : [], response_ids: m.responseId ? [m.responseId] : [], finish: [m.stopReason], service_tiers: [], wire_tool_calls: [], malformed_frames: null, frames: null,
			error: m.errorMessage ? { type: "pi_reported", code: null, message: String(m.errorMessage).slice(0, 500) } : null,
			usage_raw: null, usage: null, pi_usage: m.usage ?? null, local_timings: null, timing_ms: null, response_body_sha256: null, response_bytes: null,
		}));
	}
	// observer-only: participant-plane view of the same facts
	const reqs = ev.observer.filter((e) => e.k === "obs.provider_request");
	for (const rq of reqs) {
		const n = rq.request_n;
		const resps = ev.observer.filter((e) => e.k === "obs.provider_response" && e.request_n === n);
		const sum = ev.observer.find((e) => e.k === "obs.provider_stream_summary" && e.request_n === n);
		const hdr = ev.observer.find((e) => e.k === "obs.provider_headers" && e.request_n === n);
		const last = resps[resps.length - 1];
		calls.push({
			n,
			src: "observer",
			t_rel_ms: null,
			path: null,
			request_body_sha256: rq.payload_sha256,
			request_bytes: rq.payload_bytes,
			credential: hdr?.headers?.credentials ?? {},
			user_agent: hdr?.headers?.values?.["user-agent"] ?? null,
			model_on_wire: rq.summary?.model ?? null,
			effort_fields: rq.summary?.effort_fields ?? null,
			effort_on_wire: wireEffort(rq.summary?.effort_fields),
			thinking_budget_on_wire: wireThinkingBudget(rq.summary?.effort_fields),
			stream: rq.summary?.stream ?? null,
			tool_names_declared: rq.summary?.tool_names ?? null,
			message_count: rq.summary?.message_count ?? null,
			blocked_by_policy: null,
			status: last?.status ?? null,
			http_attempts_seen_by_pi: resps.length,
			outcome: last ? (last.status >= 200 && last.status < 300 ? (sum ? "stream_observed" : "headers_only") : "http_error") : "no_response_recorded",
			response_headers: last?.headers?.values ?? null,
			retry_after: last?.headers?.values?.["retry-after"] ?? null,
			response_models: sum?.models_seen ?? [],
			response_ids: sum?.response_ids ?? [],
			finish: sum?.finish_reasons ?? [],
			service_tiers: sum?.service_tiers ?? [],
			wire_tool_calls: [],
			malformed_frames: null,
			frames: sum?.events ?? null,
			error: null,
			usage_raw: sum?.last_usage ?? null,
			usage: normalizeWireUsage(sum?.last_usage ?? null),
			local_timings: sum?.timings ?? null,
			timing_ms: sum && sum.t_first !== null ? { first_to_last_stream_event: Math.round((sum.t_last - sum.t_first) * 1000) / 1000 } : null,
			response_body_sha256: null,
			response_bytes: null,
		});
	}
	return calls;
}

export function piAssistantMessages(ev) {
	return ev.piEvents.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => e.message);
}

function sumClass(calls, key) {
	// Only calls that produced a response body can carry usage; for those, null means the provider did not report it.
	if (calls.length && calls[0].src === "pi-event") return V(null, "unavailable", "wire", "no wire-level source in this run (no tap, no observer); see tokens.pi_reported for Pi's own counters");
	const eligible = calls.filter((c) => c.status >= 200 && c.status < 300 && c.outcome !== "policy_block");
	// A stream that was cut, cancelled or corrupted never delivered its final usage. Input-side counts sent at the
	// start of a stream are real; output-side counts from such a stream are placeholders and are not counted.
	const outputSide = key === "output" || key === "reasoning";
	const usable = (c) => c.usage && c.usage[key] !== null && c.usage[key] !== undefined && !(outputSide && callFailed(c));
	const have = eligible.filter(usable);
	const missing = eligible.filter((c) => !usable(c)).map((c) => c.n);
	if (eligible.length === 0) return V(null, "unavailable", "wire", "no successful provider response in this run");
	if (have.length === 0) return V(null, "unavailable", calls[0]?.src ?? "wire", `no ${key} count was delivered by any of ${eligible.length} response(s)${eligible.some(callFailed) ? " (incomplete streams do not count for output-side classes)" : ""}`);
	const total = have.reduce((s, c) => s + c.usage[key], 0);
	return { v: total, p: "observed", src: calls[0].src, complete: missing.length === 0, ...(missing.length ? { calls_without_value: missing, note: "sum covers only the calls that delivered this class; the rest are unavailable, not zero" } : {}) };
}

export function buildRunRecord(dir) {
	const ev = loadEvidence(dir);
	const m = ev.manifest;
	const ctl = (k) => ev.controller.filter((e) => e.kind === k);
	const one = (k) => ctl(k)[0] ?? null;
	const start = one("run_start");
	const end = ctl("run_end").pop() ?? null;
	const exit = one("exit");
	const pf = one("preflight");
	const route = start?.route_definition ?? null;
	const calls = buildCalls(ev);
	const msgs = piAssistantMessages(ev);
	const sess = ev.observer.find((e) => e.k === "obs.session_start") ?? null;
	const obsReqs = ev.observer.filter((e) => e.k === "obs.provider_request");
	const P = m?.participant ?? {};

	// ---- status
	let status;
	const last = msgs[msgs.length - 1];
	if (!end) status = "incomplete_evidence";
	else if (end.status === "refused") status = "refused";
	else if (end.status === "failed_to_start") status = "failed_to_start";
	else if (end.status === "interrupted") status = "interrupted";
	else if (calls.some((c) => c.outcome === "policy_block")) status = "blocked_by_policy";
	else if (end.pi_term_signal || (end.pi_exit_code ?? 0) !== 0 || (last && (last.stopReason === "error" || last.stopReason === "aborted"))) status = "ended_in_error";
	else if (end.pi_exit_code === null && end.pi_term_signal === null && start?.instrumentation?.rusage !== false) status = "ended_without_exit_record";
	else if (calls.some(callFailed)) status = "completed_after_errors";
	else if (calls.length === 0) status = ev.tapPresent || ev.observerPresent || ev.piEventsPresent ? "no_provider_call" : "exited_unobserved";
	else status = "completed";

	// ---- identity
	const wireReqModels = uniq(calls.map((c) => c.model_on_wire));
	const wireRespModels = uniq(calls.flatMap((c) => c.response_models));
	const piMsgModels = uniq(msgs.map((x) => x.model));
	const piRespModels = uniq(msgs.map((x) => x.responseModel));
	const model = {
		requested: V(P.model ?? null, "requested", "manifest.participant.model"),
		pi_selected: obs(sess?.model?.id ?? null, "observer:session_start", sess ? undefined : "observer not loaded or produced no session_start"),
		pi_message_model: obs(piMsgModels.length ? piMsgModels : null, "pi-event:message_end.model"),
		sent_on_wire: obs(wireReqModels.length ? wireReqModels : null, calls[0]?.src ?? "wire"),
		provider_declared: obs(wireRespModels.length ? wireRespModels : piRespModels.length ? piRespModels : null, wireRespModels.length ? `${calls[0]?.src}:response.model` : "pi-event:message_end.responseModel", "the provider's own label for what answered; no wire field proves which weights served the request"),
	};
	model.substitution_detected = (wireReqModels.length > 0 && wireReqModels.some((x) => x !== P.model)) || (wireRespModels.length > 0 && wireRespModels.some((x) => x !== P.model));

	const noWire = calls.length > 0 && calls[0].src === "pi-event"; // Pi's own account only: nothing below the event stream was seen
	const wireEfforts = uniq(calls.map((c) => c.effort_on_wire));
	const piEff = uniq([sess?.thinking_level_effective, ...obsReqs.map((r) => r.thinking_level_effective)]);
	const wireBudgets = uniq(calls.map((c) => c.thinking_budget_on_wire));
	const map = m?.endpoint?.thinking_level_map ?? {};
	const expectedWire = P.effort === "off" ? null : (map[P.effort] ?? P.effort);
	const reasoningObserved = sumClass(calls, "reasoning");
	const effort = {
		requested: V(P.effort ?? null, "requested", "manifest.participant.effort"),
		pi_effective: obs(piEff.length ? piEff : null, "observer:thinking_level", "Pi clamps unsupported levels silently; this is the level after clamping"),
		sent_on_wire: noWire ? V(null, "unavailable", "wire", "no wire-level source in this run (no tap, no observer)") : calls.length ? V(wireEfforts.length ? wireEfforts : wireBudgets.length ? wireBudgets.map((b) => `thinking.budget_tokens=${b}`) : "absent", "observed", calls[0].src, wireEfforts.length ? undefined : wireBudgets.length ? "this API path carries effort as a thinking-token budget chosen by Pi for the level, not as a named level" : "no effort field was present in any request: the provider's default applies") : V(null, "unavailable", "wire", "no provider request was made"),
		provider_acknowledged: (() => {
			const echoed = uniq(calls.flatMap((c) => c.effort_echoed ?? []));
			return echoed.length ? V(echoed, "observed", `${calls[0].src}:response.reasoning.effort`, "the provider's own statement of the effort it applied") : V(null, "unavailable", "wire", "this API did not echo the applied effort (chat-completions and Anthropic-messages never do); reasoning-token counts are the only observable proxy");
		})(),
		reasoning_tokens_proxy: reasoningObserved,
	};
	effort.clamped_by_pi = piEff.length ? piEff.some((x) => x !== P.effort) : null;
	effort.wire_matches_request = !calls.length || noWire ? null : expectedWire === null ? wireEfforts.length === 0 && wireBudgets.length === 0 : wireEfforts.length === 0 && wireBudgets.length > 0 ? null : wireEfforts.length === 1 && wireEfforts[0] === expectedWire;

	// ---- tokens
	const tokens = {
		input_uncached: sumClass(calls, "input_uncached"),
		cache_read: sumClass(calls, "cache_read"),
		cache_write: sumClass(calls, "cache_write"),
		output_including_reasoning: sumClass(calls, "output"),
		reasoning: reasoningObserved,
		definitions: "input_uncached + cache_read + cache_write = all input tokens; reasoning is a subset of output_including_reasoning",
		pi_reported: msgs.length
			? V(
					msgs.reduce((a, x) => ({ input: a.input + (x.usage?.input ?? 0), cacheRead: a.cacheRead + (x.usage?.cacheRead ?? 0), cacheWrite: a.cacheWrite + (x.usage?.cacheWrite ?? 0), output: a.output + (x.usage?.output ?? 0), reasoning: a.reasoning + (x.usage?.reasoning ?? 0) }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }),
					"observed",
					"pi-event:message_end.usage",
					"Pi's normalized counters. Pi reports 0 both for 'zero tokens' and for 'provider sent no usage'; use the wire classes above to tell them apart.",
				)
			: V(null, "unavailable", "pi-event", "no assistant message"),
	};

	// ---- cost / billing
	const priced = sess?.model?.cost_table && Object.values(sess.model.cost_table).some((x) => typeof x === "number" && x > 0);
	const costed = msgs.some((x) => typeof x.usage?.cost?.total === "number");
	const piCost = msgs.reduce((s, x) => s + (x.usage?.cost?.total ?? 0), 0);
	const credClasses = uniq(calls.flatMap((c) => Object.values(c.credential ?? {}).map((x) => `${x.scheme}:${x.cls}`)));
	const rateHeaders = {};
	for (const c of calls) for (const [k, v] of Object.entries(c.response_headers ?? {})) if (/ratelimit|x-codex-|retry-after|service-tier|x-metering/.test(k)) rateHeaders[k] = v;
	const kind = route?.kind;
	const endpointFact = one("endpoint");
	const billing = {
		class_requested: V(pf?.billing_class_declared ?? route?.billing_class ?? null, "requested", "manifest.billing / route registry"),
		class_observed:
			end?.status === "refused"
				? V(null, "inapplicable", "controller", "the run was refused before launch; nothing was consumed")
				: kind === "mock" || kind === "local"
					? endpointFact?.is_loopback
						? V(kind === "mock" ? "simulated" : "local", "observed", "controller:endpoint", kind === "mock" ? `the endpoint Pi was pointed at is loopback (${endpointFact.origin})${endpointFact.started_by_controller ? ", a mock the controller started for this run" : ""}; no provider account exists` : `the endpoint Pi was pointed at is loopback (${endpointFact.origin})`)
						: V(null, "unavailable", "controller", "the endpoint is not loopback (or was not recorded): the route's class cannot be confirmed from here")
					: V(null, "unavailable", "wire", "no per-request wire field states which funding pool paid. An authenticating token is NOT evidence of subscription funding. Establishing the class needs the provider's own usage/billing export for the account."),
		funding_signals: {
			credential_class_on_wire: obs(credClasses.length ? credClasses : null, calls[0]?.src ?? "wire", credClasses.length ? "coarse class only; the value is never recorded" : "needs the wire tap: Pi's header hook does not expose the Authorization header"),
			pi_resolved_credential_kind: (() => {
				const kinds = uniq([sess?.pi_auth?.is_using_oauth, ...obsReqs.map((r) => r.pi_auth?.is_using_oauth)]);
				return kinds.length ? V(kinds.map((k) => (k ? "oauth-sign-in" : "not-oauth (api key, placeholder or ambient)")), "observed", "observer:modelRegistry.isUsingOAuth", "Pi's own statement at session start and before every request; participant-side, not independently confirmed without a tap") : V(null, "unavailable", "observer", "observer not loaded or Pi did not expose it");
			})(),
			endpoint: kind === "hosted" ? V(route?.upstream ?? null, "requested", "route registry", "Pi's built-in endpoint for this provider; no tap confirms it on hosted routes") : obs(endpointFact?.origin ?? null, "controller:endpoint"),
			rate_limit_and_quota_headers: Object.keys(rateHeaders).length ? V(rateHeaders, "observed", calls[0]?.src ?? "wire") : V(null, "unavailable", calls[0]?.src ?? "wire", "provider sent none of the recognized headers"),
			quota_errors: obs(calls.filter((c) => c.status === 429 || /quota|usage limit|credit/i.test(c.error?.message ?? "")).map((c) => ({ call: c.n, status: c.status, type: c.error?.type ?? null, code: c.error?.code ?? null, retry_after: c.retry_after })), calls[0]?.src ?? "wire"),
		},
		pi_cost_estimate_usd: kind === "hosted" ? (priced && costed ? V(Math.round(piCost * 1e6) / 1e6, "estimated", "pi-event:usage.cost", "Pi multiplies token counts by catalog list prices for every route, including subscription sign-ins. It is a list-price equivalent, not a charge.") : V(null, "unavailable", "pi-event", priced ? "no message carried a cost" : "no price table for this model")) : V(null, "inapplicable", "route", kind === "local" ? "local inference has no per-token price" : "simulated provider has no price"),
		actual_charge_usd: kind === "hosted" ? V(null, "unavailable", "provider", "not exposed to the client by any route in this registry") : V(null, "inapplicable", "route"),
		overage_risk: route?.overage_risk ?? null,
	};

	// ---- tools
	const toolStarts = ev.piEvents.filter((e) => e.type === "tool_execution_start");
	const toolEnds = new Map(ev.piEvents.filter((e) => e.type === "tool_execution_end").map((e) => [e.toolCallId, e]));
	const wireToolIds = new Map(calls.flatMap((c) => c.wire_tool_calls.map((t) => [t.id, { call: c.n, name: t.name }])));
	const obsTool = new Map(ev.observer.filter((e) => e.k === "obs.tool_end").map((e) => [e.tool_call_id, e]));
	const toolActivity = toolStarts.map((s) => {
		const e = toolEnds.get(s.toolCallId);
		const o = obsTool.get(s.toolCallId);
		return {
			tool_call_id: s.toolCallId,
			tool: s.toolName,
			requested_by_provider_call: wireToolIds.get(s.toolCallId)?.call ?? null,
			finished: !!e || !!o,
			finished_source: e ? "pi-event" : o ? "observer (the event stream ended before this completion was written)" : null,
			is_error: e ? e.isError : o ? o.is_error : null,
			duration_ms: e?.durationMs !== undefined ? V(e.durationMs, "observed", "pi-event:tool_execution_end.durationMs") : typeof o?.duration_ms === "number" ? V(o.duration_ms, "observed", "observer:tool_execution_end.durationMs") : V(null, "unavailable", "pi-event", e || o ? "tool did not run" : "no end event (interrupted?)"),
			args_sha256: ev.observer.find((o) => o.k === "obs.tool_start" && o.tool_call_id === s.toolCallId)?.args?.sha256 ?? null,
			result_sha256: obsTool.get(s.toolCallId)?.result?.sha256 ?? null,
			result_bytes: obsTool.get(s.toolCallId)?.result?.bytes ?? null,
		};
	});

	const toolTime = toolActivity.some((t) => t.duration_ms.p === "observed") ? V(toolActivity.reduce((s, t) => s + (t.duration_ms.v ?? 0), 0), "observed", toolActivity.some((t) => String(t.duration_ms.src).startsWith("observer")) ? "pi-event + observer" : "pi-event") : V(null, toolActivity.length ? "unavailable" : "inapplicable", "pi-event", toolActivity.length ? undefined : "no tool ran");
	// Marked only when partial, so records already sealed with every duration still reproduce.
	const untimed = toolActivity.filter((t) => t.duration_ms.p !== "observed").length;
	if (toolTime.p === "observed" && untimed) Object.assign(toolTime, { complete: false, calls_without_value: untimed });

	// ---- retries / errors / interruptions
	const retryStarts = ev.piEvents.filter((e) => e.type === "auto_retry_start");
	const retryEnds = ev.piEvents.filter((e) => e.type === "auto_retry_end");
	const errors = calls
		.filter(callFailed)
		.map((c) => ({ call: c.n, status: c.status, outcome: c.outcome, type: c.error?.type ?? null, code: c.error?.code ?? null, message: c.error?.message ?? null, retry_after: c.retry_after, malformed_frames: c.malformed_frames, blocked_by_policy: c.blocked_by_policy }));
	const piErrors = msgs.map((x, i) => ({ i, stopReason: x.stopReason, errorMessage: x.errorMessage ?? null })).filter((x) => x.stopReason === "error" || x.stopReason === "aborted");
	const settled = ev.piEvents.filter((e) => e.type === "agent_settled");
	const obsSettled = ev.observer.filter((e) => e.k === "obs.agent_settled");
	const interruptions = {
		controller_signals: ctl("signal_sent").map((s) => ({ signal: s.signal, reason: s.reason, t_rel_ms: s.t_rel_ms })),
		wire_client_aborts: calls.filter((c) => c.outcome === "client_abort").map((c) => c.n),
		pi_aborted_flag: settled.length ? V(settled.some((s) => s.aborted), "observed", "pi-event:agent_settled.aborted") : obsSettled.length ? V(obsSettled.some((s) => s.aborted), "observed", "observer:agent_settled.aborted", "Pi's JSON event stream stops at the signal; the extension still receives the shutdown events") : V(null, "unavailable", "pi-event", "no agent_settled event on any plane (process ended first)"),
		pi_term_signal: obs(exit?.pi?.term_signal ?? null, "controller:wait4", exit?.pi ? "null would mean a normal exit" : "no accounting record"),
		observer_saw_shutdown: ev.observerPresent ? ev.observer.some((e) => e.k === "obs.session_shutdown") : null,
	};
	if (exit?.pi && exit.pi.term_signal === null) interruptions.pi_term_signal = V(null, "inapplicable", "controller:wait4", `exited normally with code ${exit.pi.exit_code}`);

	// ---- timing & resources
	const ttfb = calls.map((c) => c.timing_ms?.first_body_byte).filter((x) => typeof x === "number");
	const timing = {
		wall_ms: obs(exit?.wall_ms_controller ?? null, "controller", "spawn to exit, monotonic clock"),
		process_wall_ms: obs(exit?.pi?.wall_ms ?? null, "controller:wait4-wrapper"),
		first_stdout_byte_ms: obs(exit?.stdout_first_byte_ms ?? null, "controller"),
		provider_time_ms: ttfb.length || calls.some((c) => c.timing_ms?.total) ? V(Math.round(calls.reduce((s, c) => s + (c.timing_ms?.total ?? 0), 0) * 1000) / 1000, "observed", "wire-tap", "sum of forward-to-last-byte over all HTTP attempts") : V(null, "unavailable", calls[0]?.src ?? "wire", "per-request wire timing needs the tap"),
		time_to_first_body_byte_ms: ttfb.length ? V(ttfb, "observed", "wire-tap") : V(null, "unavailable", "wire-tap"),
		tool_time_ms: toolTime,
		pi_reported_message_duration_ms: obs(msgs.some((x) => typeof x.durationMs === "number") ? msgs.map((x) => x.durationMs ?? null) : null, "pi-event:message_end.durationMs"),
	};
	const ru = exit?.pi?.rusage ?? null;
	const resources = ru
		? { user_cpu_ms: V(ru.user_cpu_ms, "observed", "controller:wait4"), system_cpu_ms: V(ru.system_cpu_ms, "observed", "controller:wait4"), max_rss_kb: V(ru.max_rss_kb, "observed", "controller:wait4", "peak of the largest single process in the tree"), block_in: V(ru.block_in, "observed", "controller:wait4"), block_out: V(ru.block_out, "observed", "controller:wait4"), voluntary_ctx_switches: V(ru.voluntary_ctx_switches, "observed", "controller:wait4"), involuntary_ctx_switches: V(ru.involuntary_ctx_switches, "observed", "controller:wait4"), scope: "Pi process and every descendant it reaped (tool subprocesses). Excludes the tap and the provider." }
		: { user_cpu_ms: V(null, "unavailable", "controller", exit?.rusage_note ?? "no exit record"), system_cpu_ms: V(null, "unavailable", "controller"), max_rss_kb: V(null, "unavailable", "controller") };
	if (exit?.controller_cpu_ms) resources.harness_overhead_cpu_ms = V(Math.round((exit.controller_cpu_ms.user + exit.controller_cpu_ms.system) * 100) / 100, "observed", "controller:process.cpuUsage", exit.controller_cpu_ms.note);
	const bytes = { request_bytes: noWire ? V(null, "unavailable", "wire", "no wire-level source in this run") : obs(calls.length ? calls.reduce((s, c) => s + (c.request_bytes ?? 0), 0) : null, calls[0]?.src ?? "wire"), response_bytes: ev.tapPresent ? V(calls.reduce((s, c) => s + (c.response_bytes ?? 0), 0), "observed", "wire-tap") : V(null, "unavailable", "wire-tap") };

	// ---- local model
	const lf = one("local_model_facts");
	const speeds = calls.map((c) => c.local_timings).filter(Boolean);
	const local = kind === "local" ? { ...(lf ? { runtime: lf.runtime, artifact: lf.artifact, hardware: lf.hardware, conditions_before: lf.measured_conditions } : { note: "local facts unavailable" }), conditions_after: one("local_model_facts_after")?.measured_conditions ?? null, measured_speed: speeds.length ? V(speeds.map((t) => ({ prompt_tokens: t.prompt_n ?? null, prompt_tokens_per_s: t.prompt_per_second ?? null, generated_tokens: t.predicted_n ?? null, generated_tokens_per_s: t.predicted_per_second ?? null, prompt_ms: t.prompt_ms ?? null, generation_ms: t.predicted_ms ?? null, cache_n: t.cache_n ?? null })), "observed", "wire:response.timings (server-measured)") : V(null, "unavailable", "wire", "server sent no timings object") } : V(null, "inapplicable", "route", "not a local model route");

	// ---- participant configuration actually in force
	const declaredTools = uniq(calls.flatMap((c) => c.tool_names_declared ?? []));
	const config = {
		route: P.route ?? null,
		pi_provider: route?.pi_provider ?? null,
		api: sess?.model?.api ? V(sess.model.api, "observed", "observer:session_start") : V(route?.api ?? null, route?.api ? "requested" : "unavailable", "route registry", "what the route is defined to use; not confirmed by observation in this run"),
		tools_requested: V(m?.task?.tools ?? ["read", "bash", "edit", "write"], "requested", "manifest.task.tools"),
		tools_active_in_pi: obs(sess?.active_tools ?? null, "observer:getActiveTools"),
		tools_declared_to_model: noWire ? V(null, "unavailable", "wire", "no wire-level source in this run") : obs(declaredTools.length ? declaredTools : calls.length ? [] : null, calls[0]?.src ?? "wire", "names in the request's tools array"),
		tool_definitions: obs(sess?.all_tools ?? null, "observer:getAllTools"),
		skills_requested: V(m?.task?.skills ?? [], "requested", "manifest.task.skills"),
		skills_loaded: obs(sess ? (sess.commands ?? []).filter((c) => c.source === "skill").map((c) => ({ name: c.name, path: c.path })) : null, "observer:getCommands"),
		extensions_loaded: obs(ev.launch?.observer ? [{ name: "faro-observer", sha256: ev.launch.observer.sha256 }] : ev.launch ? [] : null, "controller:launch", "the run is started with -ne; only extensions named on the command line load"),
		system_prompt: obs(sess?.system_prompt ? { sha256: sess.system_prompt.sha256, bytes: sess.system_prompt.bytes } : null, "observer:getSystemPrompt"),
		retry_settings: V(ev.launch?.settings_json?.retry ?? null, ev.launch ? "requested" : "unavailable", "launch.settings_json"),
		models_json: ev.launch?.models_json_sha256 ? V({ sha256: ev.launch.models_json_sha256, model_ids: Object.values(ev.launch.models_json?.providers ?? {}).flatMap((x) => (x.models ?? []).map((y) => y.id)) }, "observed", "controller:launch", "sha256 of the models.json the controller wrote into the run's agent directory (manifest.pi_models); the full content is in launch.json") : V(null, "inapplicable", "controller:launch", "the manifest carried no pi_models: Pi used its own model entry"),
		native_agent_loop: V(false, "requested", "route registry", "by design of every route in the registry, Pi's own loop drives the model through a completion API; a provider-hosted agent loop would be a different participant"),
	};

	return {
		schema: "faro.pi.run-record/v1",
		run_id: m?.run_id ?? null,
		status,
		demonstration_class: status === "refused" || status === "failed_to_start" ? "not-run" : kind === "mock" ? "simulated-provider" : kind === "local" ? "live-local-model" : kind === "hosted" ? "live-hosted-provider" : null,
		provenance_legend: { observed: "read from something that happened", requested: "asked for, not confirmed", estimated: "derived under a stated assumption", unavailable: "no source exposed it (never shown as 0)", inapplicable: "has no meaning on this route" },
		harness: start?.runtime?.harness ?? null,
		runtime: start ? { pi: start.runtime.pi, node: start.runtime.node, python: start.runtime.python, os: start.runtime.os, hardware: start.runtime.hardware } : null,
		instrumentation: start?.instrumentation ?? null,
		evidence_planes: {
			controller: ev.controller.length > 0,
			wire_tap: ev.tapPresent,
			observer_extension: ev.observerPresent,
			pi_event_stream: ev.piEventsPresent,
			pi_session_file: ev.sessionFiles.length > 0,
			provider_log: ev.providerPresent ? "simulated provider's own hash-chained log" : false,
		},
		preflight: pf ? { ok: pf.ok, checks: pf.checks } : null,
		data_use: pf?.data_use ?? null, // declared classification and the route's training attribute (preflight facts)
		participant: { model, effort, config },
		billing,
		tokens,
		timing,
		resources,
		bytes,
		provider_calls: { http_attempts: calls.length, source: calls[0]?.src ?? null, succeeded: calls.filter((c) => !callFailed(c)).length, calls },
		tool_activity: toolActivity,
		retries: {
			agent_level: retryStarts.map((r) => ({ attempt: r.attempt, max_attempts: r.maxAttempts, delay_ms: r.delayMs, error: r.errorMessage })),
			agent_level_outcomes: retryEnds.map((r) => ({ success: r.success, after_attempt: r.attempt, final_error: r.finalError ?? null })),
			agent_level_source: "pi-event:auto_retry_start/auto_retry_end",
			gave_up: retryEnds.some((r) => r.success === false),
			provider_level_max: ev.launch?.settings_json?.retry?.provider?.maxRetries ?? null,
			server_requested_delays: calls
				.map((c, i) => ({ c, next: calls[i + 1] }))
				.filter(({ c }) => c.retry_after !== null && c.retry_after !== undefined)
				.map(({ c, next }) => ({ after_call: c.n, retry_after_s: Number(c.retry_after), next_attempt_after_ms: next && typeof next.t_rel_ms === "number" && typeof c.t_end_rel_ms === "number" ? Math.round((next.t_rel_ms - c.t_end_rel_ms) * 1000) / 1000 : null, honored: next && typeof next.t_rel_ms === "number" && typeof c.t_end_rel_ms === "number" ? next.t_rel_ms - c.t_end_rel_ms >= Number(c.retry_after) * 1000 - 5 : null })),
		},
		errors: { provider: errors, pi_messages: piErrors },
		interruptions,
		exit: { pi_exit_code: !exit ? V(null, end?.status === "refused" ? "inapplicable" : "unavailable", "controller", end?.status === "refused" ? "no process was started" : "no exit record") : !exit.pi ? (start?.instrumentation?.rusage === false ? obs(exit.wrapper_exit_code ?? null, "controller:child exit") : V(null, "unavailable", "controller:wait4", "the accounting wrapper produced no record")) : exit.pi.term_signal ? V(null, "inapplicable", "controller:wait4", `terminated by ${exit.pi.term_signal}; there is no exit code`) : V(exit.pi.exit_code, "observed", "controller:wait4"), refusal: end?.status === "refused" ? { failed_checks: end.failed, details: pf?.checks.filter((c) => !c.ok) } : null },
		final_assistant_text_sha256: (() => {
			if (last?.content_redacted) return { sha256: last.content_text.sha256, bytes: last.content_text.bytes, note: "computed by the controller before the text was dropped" };
			const texts = (Array.isArray(last?.content) ? last.content : []).filter((b) => b.type === "text").map((b) => b.text).join("");
			return last ? { sha256: sha(texts), bytes: Buffer.byteLength(texts) } : null;
		})(),
		local_model: local,
		limitations: [
			...(ev.tapPresent ? [] : [ev.observerPresent ? "no wire tap: provider-call facts come from the participant process (observer extension) and are not independently confirmed" : "no wire tap and no observer: provider-call facts are limited to what Pi's own event stream states"]),
			...(ev.observerPresent ? [] : ["no observer extension: Pi-internal effective configuration (thinking level after clamping, active tools, system prompt hash) is unavailable"]),
			...(kind === "mock" ? ["provider is simulated: token counts, limits and errors are scripted, not produced by a model"] : []),
		],
	};
}

import { createHash } from "node:crypto";
function sha(s) {
	return createHash("sha256").update(s).digest("hex");
}
