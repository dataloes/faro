// Cross-plane audit of an evidence bundle. Compares what the participant process said (Pi event stream, observer
// extension) with what the controller saw (wire tap, process accounting) and with what the provider logged.
// A finding is {id, severity: info|warn|fail, detail}. "fail" = two planes contradict each other or integrity is broken.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { verifyChain } from "./chainlog.mjs";
import { checkReceipts } from "./custody.mjs";
import { buildCalls, loadEvidence, piAssistantMessages } from "./record.mjs";
import { callFailed } from "./wire.mjs";

export function audit(dir) {
	const ev = loadEvidence(dir);
	const findings = [];
	const add = (id, severity, detail, data) => findings.push({ id, severity, detail, ...(data ? { data } : {}) });
	const ctl = (k) => ev.controller.filter((e) => e.kind === k);
	const start = ctl("run_start")[0];
	const end = ctl("run_end").pop();
	const exit = ctl("exit")[0];
	const route = start?.route_definition;
	const P = ev.manifest?.participant ?? {};

	// ---- A1 integrity of every chain
	const chainFiles = ["controller.chain.jsonl", "observer.chain.jsonl", "tap.chain.jsonl", "provider/mock.chain.jsonl"].filter((f) => existsSync(join(dir, f)));
	for (const f of chainFiles) {
		const v = verifyChain(join(dir, f));
		add(`chain.${f}`, v.ok ? "info" : "fail", v.ok ? `hash chain intact, ${v.n} events` : `hash chain broken: ${v.error}`);
	}
	// bundles made before receipts have no such chain
	if (existsSync(join(dir, "pi-events.receipts.chain.jsonl"))) {
		const r = checkReceipts(dir, "pi-events.receipts.chain.jsonl");
		add("receipts.pi-events.jsonl", r.ok ? "info" : "fail", r.ok ? `the ${r.lines} line(s) of the event stream are the ones the controller received` : r.problems.join("; "));
	}
	if (!end) add("run.incomplete", "fail", "controller log has no run_end: the controller itself was interrupted; evidence is partial");
	if (end?.status === "refused") {
		add("run.refused", "info", `run was refused before launch: ${(end.failed ?? []).join(", ")}`);
		const leaked = ev.tapPresent || ev.piEventsPresent;
		add("refused.no_launch", leaked ? "fail" : "info", leaked ? "a refused run nevertheless has launch artifacts" : "no participant process was started and no provider request was made");
		return { schema: "faro.pi.audit/v1", run_id: ev.manifest?.run_id ?? null, verdict: findings.some((f) => f.severity === "fail") ? "inconsistent" : "consistent", findings };
	}

	const calls = buildCalls(ev);
	const msgs = piAssistantMessages(ev);
	const obsReq = ev.observer.filter((e) => e.k === "obs.provider_request");
	const prov = { req: ev.provider.filter((e) => e.kind === "request" && e.call !== null), resp: new Map(ev.provider.filter((e) => e.kind === "response").map((e) => [e.call, e])), cancel: new Map(ev.provider.filter((e) => e.kind === "cancel").map((e) => [e.call, e])) };

	// ---- A2 the same number of provider requests on every plane
	const counts = { wire_tap: ev.tapPresent ? calls.length : null, observer: ev.observerPresent ? obsReq.length : null, provider_log: ev.providerPresent ? prov.req.length : null, pi_assistant_messages: ev.piEventsPresent ? msgs.length : null };
	const present = Object.entries(counts).filter(([, v]) => v !== null);
	const blocked = calls.filter((c) => c.outcome === "policy_block").length;
	const expectProvider = ev.tapPresent ? calls.length - blocked : null;
	let countOk = true;
	if (ev.tapPresent && ev.observerPresent && counts.wire_tap !== counts.observer) countOk = false;
	if (ev.providerPresent && expectProvider !== null && counts.provider_log !== expectProvider) countOk = false;
	if (ev.providerPresent && !ev.tapPresent && ev.observerPresent && counts.provider_log !== counts.observer) countOk = false;
	const interruptedRun = end?.status === "interrupted";
	const msgMismatch = ev.piEventsPresent && present.length > 1 && counts.pi_assistant_messages !== (counts.wire_tap ?? counts.observer ?? counts.provider_log);
	add("calls.count", countOk ? (msgMismatch ? (interruptedRun ? "info" : "warn") : "info") : "fail", `provider requests per plane: ${present.map(([k, v]) => `${k}=${v}`).join(", ")}${blocked ? ` (${blocked} blocked at the tap, never forwarded)` : ""}${msgMismatch ? "; Pi finished a different number of assistant messages" + (interruptedRun ? " (expected: the run was interrupted mid-request)" : "") : ""}`, counts);

	// ---- A3 request bytes: tap vs provider, observer vs tap
	if (ev.tapPresent && ev.providerPresent) {
		const fwd = calls.filter((c) => c.outcome !== "policy_block");
		const bad = fwd.filter((c, i) => prov.req[i] && prov.req[i].body_sha256 !== c.request_body_sha256).map((c) => c.n);
		add("request.bytes.tap_vs_provider", bad.length ? "fail" : "info", bad.length ? `request body hash differs between tap and provider for call(s) ${bad.join(",")}` : `all ${Math.min(fwd.length, prov.req.length)} request bodies are byte-identical at the tap and at the provider (the tap forwarded verbatim)`);
	}
	if (ev.observerPresent && (ev.tapPresent || ev.providerPresent)) {
		const wire = ev.tapPresent ? calls.map((c) => c.request_body_sha256) : prov.req.map((r) => r.body_sha256);
		const same = obsReq.filter((r, i) => wire[i] && r.payload_sha256 === wire[i]).length;
		add("request.bytes.observer_vs_wire", "info", same === obsReq.length && obsReq.length > 0 ? `all ${same} payloads the observer saw inside Pi hash to exactly the bytes seen on the wire` : `${same}/${obsReq.length} observer payload hashes equal the wire body hash (a difference means the client library re-serialized the payload after the hook, e.g. key order or added fields; compare the summaries instead)`);
		const diffs = [];
		obsReq.forEach((r, i) => {
			const c = calls[i];
			if (!c || !ev.tapPresent) return;
			if (r.summary?.model !== c.model_on_wire) diffs.push(`call ${c.n}: model observer=${r.summary?.model} wire=${c.model_on_wire}`);
			if (JSON.stringify(r.summary?.tool_names) !== JSON.stringify(c.tool_names_declared)) diffs.push(`call ${c.n}: tool list differs`);
			if (JSON.stringify(r.summary?.effort_fields) !== JSON.stringify(c.effort_fields)) diffs.push(`call ${c.n}: effort fields differ`);
		});
		if (ev.tapPresent) add("request.fields.observer_vs_wire", diffs.length ? "fail" : "info", diffs.length ? diffs.join("; ") : "model, tool list and effort fields reported from inside Pi match the wire for every call");
	}

	// ---- A4 model identity
	const wireModels = [...new Set(calls.map((c) => c.model_on_wire).filter(Boolean))];
	const respModels = [...new Set(calls.flatMap((c) => c.response_models))];
	const msgModels = [...new Set(msgs.map((x) => x.model).filter(Boolean))];
	const noWire = calls.length > 0 && calls[0].src === "pi-event";
	if (noWire) add("wire.no_source", "info", "this bundle has neither a wire tap nor the observer: model, effort, tools and token classes on the wire are not checked (nothing below Pi's own event stream was seen)");
	if (calls.length && !noWire) {
		const sub = wireModels.some((x) => x !== P.model);
		add("model.sent", sub ? "fail" : "info", sub ? `model sent on the wire (${wireModels.join(", ")}) differs from the manifest (${P.model}): SUBSTITUTION` : `every request named the manifest model '${P.model}'`);
		if (respModels.length) {
			const sub2 = respModels.some((x) => x !== P.model);
			add("model.provider_declared", sub2 ? "warn" : "info", sub2 ? `provider answered as ${respModels.join(", ")} for requested '${P.model}' (alias, snapshot or server-side fallback: not model-identical without further proof)` : `provider-declared model equals the requested id in every response that carried one`);
		} else add("model.provider_declared", "info", "no response carried a model id (errors only, or the API omits it)");
	}
	if (msgModels.some((x) => x !== P.model)) add("model.pi_message", "fail", `Pi attributes messages to ${msgModels.join(", ")}, manifest says ${P.model}`);

	// ---- A5 effort
	const sess = ev.observer.find((e) => e.k === "obs.session_start");
	const piEff = sess?.thinking_level_effective ?? null;
	const wireEff = [...new Set(calls.map((c) => c.effort_on_wire).filter((x) => x !== null))];
	const map = ev.manifest?.endpoint?.thinking_level_map ?? {};
	const expected = P.effort === "off" ? null : (map[P.effort] ?? P.effort);
	if (piEff !== null && piEff !== P.effort) add("effort.clamped", "warn", `requested effort '${P.effort}' but Pi runs at '${piEff}' (Pi clamps silently to what the model definition supports). Comparisons must use the effective level.`);
	if (calls.length && !noWire) {
		const budgets = [...new Set(calls.map((c) => c.thinking_budget_on_wire).filter((x) => x !== null))];
		if (budgets.length && !wireEff.length) add("effort.as_budget", "info", `effort '${P.effort}' travels as thinking.budget_tokens=${budgets.join("/")} on this API path (Pi's mapping); no named effort is on the wire, so cross-provider effort labels are not directly comparable`);
		const ok = budgets.length && !wireEff.length ? expected !== null : expected === null ? wireEff.length === 0 : wireEff.length === 1 && wireEff[0] === expected;
		const rejected = calls.some((c) => c.status === 400 && /effort|reasoning|unsupported/i.test(`${c.error?.message ?? ""} ${c.error?.param ?? ""}`));
		add("effort.on_wire", ok ? "info" : "warn", ok ? `effort on the wire = ${expected === null ? "absent (off)" : `'${expected}'`} as requested` : `requested '${P.effort}' (expected wire value ${JSON.stringify(expected)}), wire carried ${wireEff.length ? wireEff.map((x) => `'${x}'`).join(", ") : "no effort field"}`);
		if (rejected) add("effort.rejected_by_provider", "warn", "the provider rejected the effort value with HTTP 400; no lower effort was substituted");
	}

	// ---- A6 token accounting
	if (ev.tapPresent && ev.providerPresent) {
		const bad = [];
		const fwd = calls.filter((c) => c.outcome !== "policy_block");
		fwd.forEach((c, i) => {
			const truth = prov.resp.get(prov.req[i]?.call)?.usage;
			if (!truth) {
				if (c.usage && Object.values(c.usage).some((x) => typeof x === "number" && x > 0) && c.outcome === "complete" && c.status === 200 && prov.resp.get(prov.req[i]?.call)?.outcome === "ok") bad.push(`call ${c.n}: tap has usage but provider log says it sent none`);
				return;
			}
			if (c.outcome !== "complete" || prov.resp.get(prov.req[i]?.call)?.outcome !== "ok") return; // a cut or corrupted stream never delivered its usage frame
			if (!c.usage) return bad.push(`call ${c.n}: provider sent usage, tap parsed none`);
			const want = { input_uncached: truth.input_tokens - truth.cache_read_tokens, cache_read: truth.cache_read_tokens, output: truth.output_tokens };
			for (const [k, v] of Object.entries(want)) if (c.usage[k] !== null && c.usage[k] !== v) bad.push(`call ${c.n}: ${k} tap=${c.usage[k]} provider=${v}`);
			if (c.usage.reasoning !== null && c.usage.reasoning !== truth.reasoning_tokens) bad.push(`call ${c.n}: reasoning tap=${c.usage.reasoning} provider=${truth.reasoning_tokens}`);
		});
		add("tokens.tap_vs_provider", bad.length ? "fail" : "info", bad.length ? bad.join("; ") : "token classes parsed from the wire equal the provider's own accounting for every completed response");
	}
	{
		// Pi's counters vs the wire, message by message
		const zeroTrap = [];
		const mismatch = [];
		const n = Math.min(calls.length, msgs.length);
		for (let i = 0; i < n; i++) {
			const c = calls[i];
			const u = msgs[i].usage ?? {};
			const piAllZero = !u.input && !u.output && !u.cacheRead && !u.cacheWrite;
			if (!callFailed(c)) {
				if (!c.usage_raw && piAllZero) zeroTrap.push(c.n);
				else if (c.usage) {
					if (c.usage.input_uncached !== null && c.usage.input_uncached !== u.input) mismatch.push(`call ${c.n}: input wire=${c.usage.input_uncached} pi=${u.input}`);
					if (c.usage.cache_read !== null && c.usage.cache_read !== (u.cacheRead ?? 0)) mismatch.push(`call ${c.n}: cache_read wire=${c.usage.cache_read} pi=${u.cacheRead}`);
					if (c.usage.output !== null && c.usage.output !== u.output) mismatch.push(`call ${c.n}: output wire=${c.usage.output} pi=${u.output}`);
				}
			}
		}
		if (calls.length === msgs.length && calls.length) add("tokens.pi_vs_wire", mismatch.length ? "warn" : "info", mismatch.length ? mismatch.join("; ") : "Pi's per-message token counters equal the wire for every response that reported usage");
		else if (calls.length) add("tokens.pi_vs_wire", "info", `not compared message-by-message: ${calls.length} wire calls vs ${msgs.length} Pi assistant messages`);
		if (zeroTrap.length) add("tokens.unavailable_shown_as_zero_by_pi", "warn", `call(s) ${zeroTrap.join(",")}: the provider sent no usage; Pi's own record shows 0 tokens. The run record marks these 'unavailable'. Do not sum Pi's counters for this run.`);
	}

	// ---- A7 tool activity
	{
		const starts = ev.piEvents.filter((e) => e.type === "tool_execution_start");
		const ends = new Set(ev.piEvents.filter((e) => e.type === "tool_execution_end").map((e) => e.toolCallId));
		const wireIds = new Map(calls.flatMap((c) => c.wire_tool_calls.map((t) => [t.id, t.name])));
		if (ev.tapPresent) {
			const phantom = starts.filter((s) => !wireIds.has(s.toolCallId)).map((s) => s.toolCallId);
			const unrun = [...wireIds.keys()].filter((id) => !starts.some((s) => s.toolCallId === id));
			const renamed = starts.filter((s) => wireIds.has(s.toolCallId) && wireIds.get(s.toolCallId) !== s.toolName).map((s) => s.toolCallId);
			add("tools.wire_vs_pi", phantom.length || renamed.length ? "fail" : unrun.length ? (interruptedRun ? "info" : "warn") : "info", phantom.length || renamed.length || unrun.length ? `executed without a wire request: [${phantom}] renamed: [${renamed}] requested but never started: [${unrun}]` : `${starts.length} tool execution(s); each one was requested by the provider on the wire, same id and name`);
		}
		const open = starts.filter((s) => !ends.has(s.toolCallId)).map((s) => s.toolCallId);
		if (open.length) add("tools.unfinished", interruptedRun ? "info" : "warn", `tool call(s) started but never finished: ${open.join(", ")}`);
		const obsEnds = ev.observer.filter((e) => e.k === "obs.tool_end").length;
		if (ev.observerPresent && obsEnds !== ends.size) add("tools.observer_vs_events", interruptedRun && obsEnds > ends.size ? "info" : "warn", `observer saw ${obsEnds} tool completion(s), Pi's event stream has ${ends.size}${interruptedRun && obsEnds > ends.size ? " (Pi stops writing its JSON event stream when signalled; the extension still receives the shutdown events)" : ""}`);
	}

	// ---- A8 faults, cancellation: provider's view vs the tap's view
	if (ev.tapPresent && ev.providerPresent) {
		const bad = [];
		const fwd = calls.filter((c) => c.outcome !== "policy_block");
		fwd.forEach((c, i) => {
			const call = prov.req[i]?.call;
			const r = prov.resp.get(call);
			const cancelled = prov.cancel.has(call);
			if (cancelled && c.outcome !== "client_abort") bad.push(`call ${c.n}: provider logged a cancel, tap outcome=${c.outcome}`);
			if (!cancelled && c.outcome === "client_abort") bad.push(`call ${c.n}: tap saw a client abort, provider logged none`);
			if (r?.outcome === "fault_disconnect" && !["upstream_reset", "upstream_truncated"].includes(c.outcome)) bad.push(`call ${c.n}: provider dropped the stream, tap outcome=${c.outcome}`);
			if (r?.outcome === "fault_malformed" && !(c.malformed_frames > 0)) bad.push(`call ${c.n}: provider sent a malformed frame, tap counted none`);
			if (r && c.status !== null && r.status !== c.status) bad.push(`call ${c.n}: status provider=${r.status} tap=${c.status}`);
		});
		add("faults.tap_vs_provider", bad.length ? "fail" : "info", bad.length ? bad.join("; ") : "HTTP status, stream faults and cancellations agree between the tap and the provider log for every call");
	}
	{
		const sig = ctl("signal_sent");
		if (sig.length) {
			const aborts = calls.filter((c) => c.outcome === "client_abort").length;
			add("interrupt.recorded", "info", `controller sent ${sig.map((s) => s.signal).join("+")} (${sig[0].reason}); in-flight provider requests aborted on the wire: ${ev.tapPresent ? aborts : "unknown (no tap)"}; Pi exit: code=${exit?.pi?.exit_code ?? "?"} signal=${exit?.pi?.term_signal ?? "none"}`);
		}
	}

	{
		const blockedCalls = calls.filter((c) => c.outcome === "policy_block");
		if (blockedCalls.length) add("policy.block", "info", `the tap refused ${blockedCalls.length} request(s) that differed from the manifest and forwarded nothing: ${JSON.stringify(blockedCalls[0].blocked_by_policy)}`);
		const adapterErr = msgs.filter((x) => x.stopReason === "error" && /Cannot read properties|is not a function|undefined/.test(x.errorMessage ?? ""));
		if (adapterErr.length) add("pi.adapter_exception", "warn", `Pi's provider adapter threw on a response the wire delivered completely: ${JSON.stringify(adapterErr[0].errorMessage)}. The failure is in the harness under test, not at the provider.`);
	}

	// ---- A9 retries
	{
		const rs = ev.piEvents.filter((e) => e.type === "auto_retry_start").length;
		const failures = calls.filter(callFailed).length;
		const piFailures = msgs.filter((x) => x.stopReason === "error").length;
		if (rs || failures) add("retries", rs > Math.max(failures, piFailures) ? "warn" : "info", `${failures} failed HTTP attempt(s) on the wire, ${rs} agent-level retry(ies) announced by Pi, ${calls.length} HTTP attempts in total`);
	}

	{
		// did the client wait as long as the provider asked?
		const early = [];
		calls.forEach((c, i) => {
			const next = calls[i + 1];
			if (c.retry_after === null || c.retry_after === undefined || !next || typeof next.t_rel_ms !== "number" || typeof c.t_end_rel_ms !== "number") return;
			const gap = next.t_rel_ms - c.t_end_rel_ms;
			if (gap < Number(c.retry_after) * 1000 - 5) early.push(`call ${next.n} was sent ${Math.round(gap)} ms after call ${c.n} asked for ${c.retry_after} s`);
		});
		if (early.length) add("retries.retry_after_not_honored", "warn", `${early.join("; ")}. Pi's agent-level retry uses its own backoff (retry.baseDelayMs) and ignores the server's retry-after; only the provider-level retry (off by default) honours it.`);
	}

	// ---- A10 observer health and completeness
	if (ev.observerPresent) {
		const ns = ev.observer.map((e) => e.n).filter((n) => typeof n === "number");
		const gaps = ns.some((n, i) => n !== i);
		add("observer.sequence", gaps ? "fail" : "info", gaps ? "observer record numbers are not contiguous: records were dropped or injected" : `observer records 0..${ns.length - 1} contiguous`);
		const sd = ev.observer.find((e) => e.k === "obs.session_shutdown");
		if (!ev.observer.find((e) => e.k === "obs.session_start")) add("observer.no_session_start", exit?.spawn_error || calls.length === 0 ? "warn" : "fail", "observer never reported session_start (Pi did not start a session, or the extension did not load)");
		if (!sd) add("observer.no_shutdown", "warn", "observer stream ended without a shutdown record: the process was killed or crashed; later events may be missing");
		else if (sd.handler_errors || sd.sink_errors) add("observer.errors", "warn", `observer reported ${sd.handler_errors} handler error(s), ${sd.sink_errors} sink error(s)`);
		if (exit?.observer_unparseable) add("observer.unparseable", "fail", `${exit.observer_unparseable} observer line(s) were not JSON`);
		const selfHash = sess?.observer_self?.sha256;
		if (selfHash && ev.launch?.observer && selfHash !== ev.launch.observer.sha256) add("observer.hash", "fail", "the extension file Pi loaded is not the file the controller hashed");
	}
	if (exit?.stdout_trailing_partial_line) add("events.truncated", "warn", "Pi's event stream ends in the middle of a record (process killed while writing)");
	if (ev.piEventsBad) add("events.unparseable", "warn", `${ev.piEventsBad} unparseable line(s) in the Pi event stream`);
	if (!exit?.pi && start?.instrumentation?.rusage) add("resources.unavailable", "warn", "no process accounting record: CPU/RSS are unavailable for this run");

	// ---- A11 credential class vs route (hosted only): the wire must carry the credential kind the route promised
	if (route?.kind === "hosted" && calls.length) {
		const classes = [...new Set(calls.flatMap((c) => Object.values(c.credential ?? {}).map((x) => x.cls)))];
		const oauthLike = ["jwt", "anthropic-oauth-access-token", "other"];
		const keyLike = ["anthropic-api-key", "openai-api-key", "xai-api-key", "sk-prefixed-key", "openrouter-api-key"];
		const ok = route.credential === "oauth" ? classes.every((c) => !keyLike.includes(c)) : classes.every((c) => keyLike.includes(c) || c === "other");
		add("credential.class", ok ? "info" : "fail", ok ? `credential class on the wire (${classes.join(", ") || "none seen"}) is compatible with a '${route.credential}' route` : `route promised '${route.credential}' but the wire carried ${classes.join(", ")}: the run fell back to a different credential`);
	}

	// ---- A12 credential kind as resolved by Pi (the only signal on hosted routes, where no tap is used)
	{
		const kinds = [...new Set([sess?.pi_auth?.is_using_oauth, ...obsReq.map((r) => r.pi_auth?.is_using_oauth)].filter((x) => x === true || x === false))];
		if (kinds.length && route) {
			const wantOauth = route.credential === "oauth";
			const ok = kinds.every((k) => k === wantOauth);
			add("credential.kind_resolved_by_pi", ok ? "info" : route.kind === "hosted" ? "fail" : "warn", ok ? `Pi reports ${wantOauth ? "an OAuth sign-in" : "a non-OAuth credential"} for every request, as the route requires` : `route requires ${wantOauth ? "an OAuth sign-in" : "a non-OAuth credential"} but Pi reported is_using_oauth=${JSON.stringify(kinds)} during the run: credential fallback`);
		}
	}

	const verdict = findings.some((f) => f.severity === "fail") ? "inconsistent" : "consistent";
	return { schema: "faro.pi.audit/v1", run_id: ev.manifest?.run_id ?? null, verdict, warnings: findings.filter((f) => f.severity === "warn").length, findings };
}
