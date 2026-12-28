// Cross-plane audit of a Claude Code evidence bundle: stream vs transcript vs hook log vs controller. A finding is
// {id, severity: info|warn|fail, detail}. "fail" = two planes contradict each other, integrity is broken, or the run
// was not on the declared route. The checks a wire tap would allow (request bytes, wire-level token classes) do not
// exist for an official native loop: they are absent from this audit, not faked.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { verifyChain } from "../../pi/lib/chainlog.mjs";
import { checkReceipts } from "../../pi/lib/custody.mjs";
import { EVENTS_CHAIN, HOOKS, STREAM, loadEvidence } from "./claude-record.mjs";
import { hookFacts, sha256, streamFacts, transcriptFacts } from "./native.mjs";

export function auditClaude(dir) {
	const ev = loadEvidence(dir);
	const findings = [];
	const add = (id, severity, detail) => findings.push({ id, severity, detail });
	const k = (kind) => ev.ctl.filter((e) => e.kind === kind);
	const end = k("run_end").pop();
	const done = (extra = {}) => ({ schema: "faro.claude-code.audit/v1", run_id: ev.manifest?.run_id ?? null, verdict: findings.some((f) => f.severity === "fail") ? "inconsistent" : "consistent", findings, ...extra });

	for (const f of ["controller.chain.jsonl", EVENTS_CHAIN].filter((x) => existsSync(join(dir, x)))) {
		const v = verifyChain(join(dir, f));
		add(`chain.${f}`, v.ok ? "info" : "fail", v.ok ? `hash chain intact, ${v.n} events` : `hash chain broken: ${v.error}`);
	}
	// only a run made by this adapter version is held to the newer checks: an older bundle must regenerate exactly
	const current = !!k("run_start")[0]?.controller;
	if (current && existsSync(join(dir, EVENTS_CHAIN))) {
		const r = checkReceipts(dir, EVENTS_CHAIN);
		add(`receipts.${STREAM}`, r.ok ? "info" : "fail", r.ok ? `the stream on disk is the ${r.lines} line(s) the controller received` : r.problems.join("; "));
	}
	if (!end) add("run.incomplete", "fail", "controller log has no run_end: the controller was interrupted; evidence is partial");
	if (end?.status === "refused") {
		add("run.refused", "info", `refused before launch: ${(end.failed ?? []).join(", ")}`);
		const leaked = existsSync(join(dir, STREAM)) || existsSync(join(dir, "launch.json"));
		add("refused.no_launch", leaked ? "fail" : "info", leaked ? "a refused run nevertheless has launch artifacts" : "no process was started and no provider request was made");
		return done();
	}

	const sf = ev.stream ? streamFacts(ev.stream.lines) : null;
	// a continued session's transcript holds earlier runs too, so it is not compared with this run's stream
	const whole = !!ev.launch?.continues;
	if (whole && ev.transcript) add("transcript.scope", "info", "whole session, earlier runs included: not compared with this run's stream");
	const tf = ev.transcript ? transcriptFacts(ev.transcript.lines) : null;
	const hf = ev.hooks ? hookFacts(ev.hooks.lines) : null;
	if (!sf) add("stream.missing", "warn", "no claude-stream.jsonl: the native output plane is absent");
	if (sf && ev.stream.tail) add("stream.tail", "warn", "the stream ends with an unfinished line (kept byte for byte)");
	if (sf && !sf.result) add("stream.no_result", "warn", "no result event on the stream: the run did not report its own end");

	// A. one session everywhere
	if (sf) {
		const sids = new Map([["stream", sf.sessionIds], ["transcript", tf?.sessionIds], ["hooks", hf?.sessionIds]].filter(([, v]) => v && v.size));
		const all = new Set([...sids.values()].flatMap((s) => [...s]));
		const want = ev.launch?.session_id;
		if (all.size > 1) add("session.consistent", "fail", `planes name different sessions: ${[...sids].map(([n, s]) => `${n}=${s.size}`).join(", ")}`);
		else if (want && all.size === 1 && !all.has(want)) add("session.requested", "warn", "the session id Claude Code reported differs from the one the harness requested with --session-id");
		else add("session.consistent", "info", `${sids.size} plane(s) agree on one session id`);
	}

	// B. requests, tools and tokens across planes
	if (sf && tf && !whole) {
		const a = sf.requests.size;
		const b = tf.requests.size;
		add("requests.count", a === b ? "info" : "warn", `distinct API requests: stream=${a}, transcript=${b}${a === b ? "" : " (the transcript is written asynchronously; compare after a clean end)"}`);
		add("tools.count.transcript", sf.toolCalls.size === tf.toolCalls.size ? "info" : "warn", `tool calls: stream=${sf.toolCalls.size}, transcript=${tf.toolCalls.size}`);
		const same = JSON.stringify(sf.usage.total) === JSON.stringify(tf.usage.total);
		add("usage.stream_vs_transcript", same ? "info" : "warn", same ? "de-duplicated token totals equal on the stream and in the transcript" : `de-duplicated token totals differ: stream=${JSON.stringify(sf.usage.total)} transcript=${JSON.stringify(tf.usage.total)}`);
	}
	if (sf?.result?.usage) {
		const u = sf.result.usage;
		const mine = sf.usage.total;
		const same = mine.input_uncached === (u.input_tokens ?? null) && mine.cache_read === (u.cache_read_input_tokens ?? null) && mine.cache_write === (u.cache_creation_input_tokens ?? null) && mine.output_including_reasoning === (u.output_tokens ?? null);
		add("usage.stream_vs_result", same ? "info" : "warn", same ? "de-duplicated per-request totals equal the result event's invocation total" : `per-request totals differ from result.usage: summed=${JSON.stringify(mine)} result=${JSON.stringify({ input: u.input_tokens, cache_read: u.cache_read_input_tokens, cache_write: u.cache_creation_input_tokens, output: u.output_tokens })} (helper-model requests or subagents may be counted on one side only)`);
	}
	if (sf && hf && hf.records) {
		const pre = Object.values(hf.tools.pre).reduce((x, y) => x + y, 0);
		add("tools.count.hooks", pre === sf.toolCalls.size ? "info" : "warn", `tool calls: stream=${sf.toolCalls.size}, PreToolUse hooks=${pre}${pre === sf.toolCalls.size ? "" : " (hooks are asynchronous notifications and may miss the last events)"}`);
	}
	if (ev.launch?.hooks?.enabled && hf && hf.records === 0 && sf?.toolCalls.size) add("hooks.silent", "warn", "hooks were configured but none fired: the hook plane has no coverage (policy, safe mode or a rejected settings file)");

	// C. route and identity
	const src = sf?.init?.apiKeySource;
	if (src === undefined || src === null) add("funding.api_key_source", "warn", "no apiKeySource on the stream: the route could not be confirmed as sign-in only");
	else if (src !== "none") add("funding.api_key_source", "fail", `Claude Code reports apiKeySource='${src}': the run used an API key route, not the subscription sign-in`);
	else add("funding.api_key_source", "info", "apiKeySource is 'none': no API key was in use");
	const over = sf?.rateLimit.filter((r) => r.isUsingOverage === true).length ?? 0;
	if (over) add("funding.extra_usage", "fail", `Claude Code reported isUsingOverage=true on ${over} rate-limit event(s): the run drew on paid extra usage, not only the subscription allowance`);
	else if (sf?.rateLimit.some((r) => r.isUsingOverage === false)) add("funding.extra_usage", "info", "Claude Code reported isUsingOverage=false: no paid extra usage was in use");
	else if (sf) add("funding.extra_usage", "info", "Claude Code reported no extra-usage field: whether the account could overflow into paid usage is unknown");
	const reqModel = ev.manifest?.participant?.model;
	const seen = [...new Set([sf?.init?.model, ...[...(sf?.requests.values() ?? [])].map((r) => r.model)].filter(Boolean))];
	const other = current && reqModel && sf?.init?.model && !sf.init.model.startsWith(reqModel);
	if (sf) add("model.identity", other ? "warn" : "info", `requested '${reqModel}', observed ${seen.map((m) => `'${m}'`).join(", ") || "none"}${seen.length && !seen.includes(reqModel) ? " (an alias or a helper model; both are recorded, neither is assumed)" : ""}`);

	// D. the prompt reached the native record unchanged
	if (tf && !whole && tf.firstUserText !== null && ev.launch?.stdin?.prompt_sha256) {
		const sent = ev.launch.stdin.prompt_sha256;
		const exact = sha256(tf.firstUserText) === sent;
		const trimmed = sha256(tf.firstUserText.trimEnd()) === ev.launch.stdin.prompt_trimmed_sha256;
		add("prompt.unchanged", exact ? "info" : trimmed ? "info" : "warn", exact ? "the first user message in the transcript is byte-identical to the prompt sent" : trimmed ? "the transcript prompt equals the prompt sent apart from trailing whitespace" : "the first user message in the transcript differs from the prompt sent");
	}
	if (tf === null && ev.launch && !(ev.launch.declared_args ?? []).includes("--no-session-persistence")) add("transcript.missing", "warn", "no transcript was collected");
	const cred = k("credential_delivery")[0];
	if (cred) add("credential.delivery", cred.file_delivery === false ? "info" : "fail", `sign-in used in place; env names forwarded: [${(cred.env_names ?? []).join(", ")}]; credential files copied: none`);
	if (current && k("preflight")[0]?.signin?.stored_login?.has_refresh_token) add("signin.refresh_token_reachable", "warn", "the stored login holds a refresh token and the participant runs as the same user: it can read it");
	return done();
}
