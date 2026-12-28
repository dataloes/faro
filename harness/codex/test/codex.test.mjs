// node --test harness/codex/test/
// The real controller against a fake `codex` executable (test/fake-codex.mjs). No provider, no network, no model.
// Two canaries: an env var named *_TOKEN in the controller's environment, and the access token inside a fake auth.json.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, createReadStream, existsSync, lstatSync, watch, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifySeal } from "../../pi/lib/seal.mjs";
import { auditCodex } from "../lib/audit.mjs";
import { classifyCodexState, same } from "../lib/record.mjs";
import { parseExec, parseRollout } from "../lib/native.mjs";
import { runCodex, validateManifest } from "../lib/runner.mjs";
import { probeSignin } from "../lib/signin.mjs";

const HERE = import.meta.dirname;
const VERIFY = join(HERE, "../../verify/verify.mjs");
const CLI = join(HERE, "../bin/faro-codex.mjs");
const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-codex-"));
// run a copy, so the checkout may be read-only
const FAKE = join(tmp(), "fake-codex.mjs");
copyFileSync(join(HERE, "fake-codex.mjs"), FAKE);
chmodSync(FAKE, 0o755);
const rnd = (n = 40) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

// canaries are generated per run and never written anywhere by the tests
const CANARY_ENV = `CANARY${rnd(24)}`;
const CANARY_API = `CANARY${rnd(24)}`;
process.env.FAKE_CANARY_TOKEN = CANARY_ENV;
process.env.OPENAI_API_KEY = CANARY_API;
process.env.CODEX_API_KEY = CANARY_API;
const SIGNIN = { id_token: rnd(), access_token: rnd(), refresh_token: rnd(), account_id: rnd(12) };

function world({ auth = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: SIGNIN, last_refresh: "2026-12-16T00:00:00Z" } } = {}) {
	const codexHome = tmp();
	const home = tmp();
	if (auth) writeFileSync(join(codexHome, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
	return { codexHome, env: { ...process.env, HOME: home, CODEX_HOME: codexHome }, invoked: () => (existsSync(join(codexHome, "invoked.jsonl")) ? readFileSync(join(codexHome, "invoked.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
const manifest = (run_id, scenario, over = {}) => ({
	schema: "faro.codex.manifest/v1",
	run_id,
	participant: { route: "chatgpt-signin", model: "gpt-fake-1", effort: "high" },
	task: { prompt: `Do the thing. scenario=${scenario}` },
	billing: { class: "subscription", allowed_classes: ["subscription"] },
	data_use: { classification: "TRAINING_PERMITTED" },
	harness: { bin: FAKE, args: ["--skip-git-repo-check"] },
	...over,
});
const go = async (scenario, { over = {}, w = world() } = {}) => {
	const r = await runCodex(manifest(`t-${scenario}-${rnd(6)}`, scenario, over), { outRoot: tmp(), env: w.env });
	return { r, w, status: JSON.parse(readFileSync(join(r.out, "harness-run-status.json"), "utf8")), record: JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8")) };
};
const verify = (out) => {
	const p = spawnSync(process.execPath, [VERIFY, out], { encoding: "utf8" });
	return { exit: p.status, ...(p.stdout ? JSON.parse(p.stdout) : {}) };
};
const allText = (dir) => {
	const out = [];
	for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) out.push(readFileSync(join(e.parentPath ?? e.path, e.name)).toString("latin1"));
	return out.join("\n");
};
const STATUS_KEYS_PI = ["child_exit", "collection", "ended_at", "evidence_sealed", "run_id", "schema", "started_at", "state", "telemetry", "unknown"];
const STATUS_KEYS_RUN = ["outcome", "audit", "seal_sha256"];

test("completed run: status, argv, credentials, tokens, and the real verifier", async () => {
	const { r, w, status, record } = await go("completed");
	assert.equal(status.state, "completed");
	assert.equal(status.schema, "faro-pi-run-status/1");
	assert.equal(status.harness, "codex");
	assert.deepEqual(Object.keys(status).sort(), [...STATUS_KEYS_PI, ...STATUS_KEYS_RUN, "harness"].sort(), "the Pi key set, the outcome fields and harness");
	assert.deepEqual(status.child_exit, { code: 0, signal: null });
	assert.equal(status.collection, "complete");
	assert.equal(status.evidence_sealed, true);
	// the official CLI is launched once, with the prompt unchanged as the last argument and nothing the manifest did not declare
	const calls = w.invoked();
	assert.equal(calls.length, 1, "exactly one invocation of the binary (no --version probe, no second process)");
	const exec = calls[0];
	assert.deepEqual(exec.argv, ["exec", "--json", "--skip-git-repo-check", "-m", "gpt-fake-1", "-c", "model_reasoning_effort=high", "--", "Do the thing. scenario=completed"]);
	assert.equal(exec.stdin_bytes, 0, "stdin is /dev/null: Codex appends nothing to the prompt");
	// the child saw an allowlisted environment: no API key, no canary, no CODEX_API_KEY
	for (const bad of ["OPENAI_API_KEY", "CODEX_API_KEY", "FAKE_CANARY_TOKEN"]) assert.ok(!exec.env_names.includes(bad), `${bad} reached the child`);
	assert.equal(exec.sees_canary, false);
	assert.ok(exec.env_names.includes("CODEX_HOME") && exec.env_names.includes("HOME"));
	// no credential anywhere in the bundle or the status
	const text = allText(r.out);
	for (const secret of [CANARY_ENV, CANARY_API, ...Object.values(SIGNIN)]) assert.ok(!text.includes(secret), "a secret value is in the bundle");
	assert.ok(!existsSync(join(r.out, "auth.json")) && !existsSync(join(r.out, "native", "auth.json")));
	// tokens: per request is the primary figure; cumulative fields are never summed
	const t = record.tokens.codex;
	assert.equal(t.requests.v.length, 2);
	assert.deepEqual(t.sum_of_requests.v, { input: 3000, cached_input: 1000, cache_write_input: 0, output: 150, reasoning_output: 50, total: 3150 });
	assert.deepEqual(t.per_turn_exec_json.v[0], { input: 3000, cached_input: 1000, cache_write_input: 0, output: 150, reasoning_output: 50 });
	assert.deepEqual(t.session_cumulative_final.v, { input: 3000, cached_input: 1000, cache_write_input: 0, output: 150, reasoning_output: 50, total: 3150 });
	assert.equal(t.cross_checks.requests_equal_turn_completed, true);
	assert.equal(t.cross_checks.requests_equal_session_total, true);
	assert.equal(t.semantics.output_includes_reasoning.v, true);
	assert.equal(t.semantics.input_includes_cached.v, true);
	assert.equal(t.input_uncached_derived.v, 2000);
	assert.equal(t.coverage, "full");
	// Pi-compatible wire classes stay unavailable (no tap exists by design), never zero
	for (const k of ["input_uncached", "cache_read", "cache_write", "output_including_reasoning", "reasoning"]) assert.deepEqual([record.tokens[k].v, record.tokens[k].p], [null, "unavailable"]);
	// identity, effort, funding, timing, tools
	assert.equal(record.participant.model.requested.v, "gpt-fake-1");
	assert.deepEqual(record.participant.model.rollout_turn_context.v, ["gpt-fake-1"]);
	assert.deepEqual(record.participant.model.token_usage_record.v, ["gpt-fake-1"]);
	assert.equal(record.participant.model.substitution_detected, false);
	assert.deepEqual(record.participant.effort.rollout_turn_context.v, ["high"]);
	assert.equal(record.harness_version.rollout_cli_version.v, "0.178.0-fake");
	assert.equal(record.billing.funding_route.signin_kind.v, "chatgpt");
	assert.equal(record.billing.plan.plan_type.v, "plus");
	assert.equal(record.billing.plan.has_credits.v, false);
	assert.equal(record.billing.price_computed, false);
	assert.equal(record.timing.turns.v[0].duration_ms, 2300);
	assert.equal(record.tool_activity.by_type.command_execution, 1);
	assert.equal(record.tool_activity.rollout_tool_calls.v.shell, 1);
	assert.equal(record.tool_activity.items[0].duration_ms.v, 250);
	assert.equal(record.native_integrity.prompt_in_rollout.v, true);
	assert.equal(record.artifacts.created.includes("out.txt"), true);
	// process accounting exists with the same method as harness/pi
	assert.equal(typeof record.resources.max_rss_kb.v, "number");
	assert.equal(status.telemetry.record_status, "completed");
	assert.ok(status.unknown.includes("provider_http_attempts") && status.unknown.includes("agent_retries"));
	// seal and the real verifier
	assert.equal(verifySeal(r.out).ok, true);
	const v = verify(r.out);
	assert.equal(v.exit, 0, JSON.stringify(v.checks?.filter((c) => c.status !== "pass")));
	assert.equal(v.overall, "consistent");
	assert.equal(JSON.parse(readFileSync(join(r.out, "audit.json"), "utf8")).verdict, "consistent");
	// raw native evidence is preserved, private, and labelled
	assert.ok(existsSync(join(r.out, "native", "RAW-EVIDENCE.txt")));
	assert.equal(statSync(join(r.out, "native", "codex-events.jsonl")).mode & 0o077, 0, "raw files are not group/world readable");
	assert.ok(readdirSync(join(r.out, "native", "rollout")).some((f) => f.endsWith("fa01.jsonl")));
});

test("big stdout and stderr are drained to files: nothing lost, no deadlock", async () => {
	const { r, status, record } = await go("big");
	assert.equal(status.state, "completed");
	assert.equal(statSync(join(r.out, "native", "codex-events.jsonl")).size, record.exit.stdout_bytes);
	assert.equal(statSync(join(r.out, "native", "codex-stderr.txt")).size, 200000);
	assert.ok(record.exit.native_events > 3000);
});

test("ordinary config, sandbox and feature flags pass the route check; route-changing ones do not", async () => {
	const { forbiddenArgs } = await import("../lib/runner.mjs");
	const seat = ["-c", "skills.bundled.enabled=false", "-c", "sandbox_workspace_write.network_access=true", "-s", "workspace-write", "--disable", "apps", "--disable", "hooks", "--skip-git-repo-check"];
	assert.deepEqual(forbiddenArgs(seat), []);
	assert.deepEqual(forbiddenArgs(["-c", "model_providers.x.base_url=http://h", "--profile", "p", "-p", "q", "--config=openai_base_url=h"]).length, 4);
});

test("the status file is written last and stays outside the seal", async () => {
	const { r } = await go("completed");
	const seal = JSON.parse(readFileSync(join(r.out, "SEAL.json"), "utf8"));
	assert.ok(!seal.files.some((f) => f.path === "harness-run-status.json"));
	assert.ok(statSync(join(r.out, "harness-run-status.json")).mtimeMs >= statSync(join(r.out, "SEAL.json")).mtimeMs);
	assert.ok(!readdirSync(r.out).some((f) => f.endsWith(".tmp")));
});

test("model-negative: model ran, native failure without transport words -> model_failed; verifier still consistent", async () => {
	const { r, status, record } = await go("model-negative");
	assert.equal(status.state, "model_failed");
	assert.equal(record.status, "ended_in_error");
	assert.equal(record.status_detail.failure_class, "model");
	assert.deepEqual(record.status_detail.error_kinds, ["invalid_prompt"]);
	assert.deepEqual(status.child_exit, { code: 1, signal: null });
	assert.equal(verify(r.out).exit, 0);
});

test("transport failure after the model ran, and auth failure with no model contact -> infra_failed", async () => {
	for (const s of ["stream-fail", "no-model"]) { // no-model: the fake writes no rollout at all
		const { status, record } = await go(s);
		assert.equal(status.state, "infra_failed", s);
		assert.equal(record.status_detail.failure_class, "infrastructure", s);
	}
});

test("an unrecognised failure, or one with no structured kind, is infrastructure: the model is never blamed by default", async () => {
	for (const s of ["unknown-failure", "unstructured-failure"]) {
		const { status, record } = await go(s);
		assert.equal(status.state, "infra_failed", s);
		assert.equal(record.status_detail.failure_class, "infrastructure", s);
		assert.ok(record.status_detail.reasons.some((x) => /model-side list|structured error kind/.test(x)), s);
	}
});

test("crash by signal before any rollout exists -> infra_failed (a missing rollout after a crash is not a collection failure)", async () => {
	const { r, status } = await go("crash");
	assert.equal(status.state, "infra_failed");
	assert.equal(status.collection, "complete");
	assert.ok(!existsSync(join(r.out, "native", "rollout")));
	assert.equal(JSON.parse(readFileSync(join(r.out, "controller.chain.jsonl"), "utf8").split("\n").filter((l) => l.includes('"rollout_collect"'))[0]).missing_counts_against_collection, false);
	assert.equal(status.child_exit.signal, "SIGSEGV");
	assert.equal(verify(r.out).exit, 0);
});

test("never-ends with a caller wall limit: partial, unfinished last line kept, honest bundle", async () => {
	const { r, status, record } = await go("hang", { over: { limits: { wall_ms: 700, kill_grace_ms: 1500 } } });
	assert.equal(status.state, "partial");
	assert.equal(status.collection, "partial");
	assert.equal(record.status, "interrupted");
	const raw = readFileSync(join(r.out, "native", "codex-events.jsonl"), "utf8");
	assert.ok(raw.endsWith('{"type":"item.sta'), "the unfinished line stays byte for byte");
	assert.equal(record.exit.stdout_trailing_partial_line, true);
	assert.equal(verify(r.out).exit, 0);
});

test("SIGTERM to the adapter ends the run honestly: forwarded to Codex, bundle kept, partial", async () => {
	const w = world();
	const dir = tmp();
	const mf = join(dir, "m.json");
	writeFileSync(mf, JSON.stringify(manifest("cli-term", "hang")));
	const p = spawn(process.execPath, [CLI, "run", mf, "--out", join(dir, "out")], { env: w.env, stdio: ["ignore", "pipe", "pipe"] });
	let so = "";
	p.stdout.on("data", (d) => (so += d));
	const done = new Promise((res) => p.once("close", (code) => res(code)));
	// event-driven wait for the fake to signal that it is up (no sleep, no polling)
	await new Promise((res) => {
		const wt = watch(w.codexHome, () => existsSync(join(w.codexHome, "ready")) && (wt.close(), res()));
		if (existsSync(join(w.codexHome, "ready"))) (wt.close(), res());
	});
	p.kill("SIGTERM");
	const code = await done;
	const out = JSON.parse(so);
	assert.equal(out.state, "partial");
	assert.equal(out.status, "interrupted");
	assert.equal(code, 0, "sealed and consistent; the run itself is partial");
	assert.equal(JSON.parse(readFileSync(join(out.out, "harness-run-status.json"), "utf8")).child_exit.signal, "SIGTERM");
	assert.equal(verify(out.out).exit, 0);
});

test("no terminal event and a clean exit: unknown stays unknown, infra_failed with the reason", async () => {
	const { status, record } = await go("no-terminal");
	assert.equal(status.state, "infra_failed");
	assert.equal(record.status, "ended_without_terminal_event");
});

test("normal end but the rollout is missing: the collection is partial, so the state is partial, never silently complete", async () => {
	const { status, record } = await go("completed-no-rollout");
	assert.equal(status.state, "partial");
	assert.equal(status.collection, "partial");
	assert.equal(record.status, "completed");
	assert.equal(record.tokens.codex.coverage, "none");
	assert.equal(record.tokens.codex.sum_of_requests.v, null, "no rollout: unknown, not 0");
	assert.equal(record.participant.model.rollout_turn_context.v, null);
});

test("sub-agent threads: their rollouts are collected by id and reported apart; a missing one drops coverage", async () => {
	const ok = await go("collab");
	assert.equal(ok.status.state, "completed");
	const t = ok.record.tokens.codex;
	assert.equal(t.coverage, "full");
	assert.deepEqual(t.sum_of_requests.v.input, 3000, "parent thread only");
	assert.deepEqual(t.subagents.sum_of_requests.input, 500);
	assert.deepEqual(t.subagents.sum_all_collected_threads.input, 3500);
	assert.equal(t.cross_checks.requests_equal_turn_completed, null, "not compared when sub-agents exist");
	assert.equal(verify(ok.r.out).exit, 0);
	const gap = await go("collab-missing");
	assert.equal(gap.record.tokens.codex.coverage, "partial");
	assert.deepEqual(gap.record.tokens.codex.subagents.missing_thread_ids, ["019a0000-0000-7000-8000-00000000fa03"]);
	assert.equal(gap.status.state, "partial");
	assert.ok(gap.record.limitations.some((x) => /sub-agent/.test(x)));
});

test("an account-selecting wrapper without CODEX_HOME is refused: the sign-in and rollout looked at might not be Codex's", async () => {
	const dir = tmp();
	const wrapper = join(dir, "codex");
	writeFileSync(wrapper, "#!/bin/sh\n# agent-account wrapper stub\nexit 0\n", { mode: 0o755 });
	const w = world();
	const env = { ...w.env };
	delete env.CODEX_HOME;
	mkdirSync(join(env.HOME, ".codex"));
	writeFileSync(join(env.HOME, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: SIGNIN }));
	const r = await runCodex(manifest("t-disp", "completed", { harness: { bin: wrapper, args: [] } }), { outRoot: tmp(), env });
	assert.equal(r.status, "refused");
	assert.ok(r.refused.some((c) => c.id === "binary.home_known"));
	const r2 = await runCodex(manifest("t-disp2", "completed", { harness: { bin: wrapper, args: [] } }), { outRoot: tmp(), env: { ...env, CODEX_HOME: join(env.HOME, ".codex") } });
	assert.notEqual(r2.status, "refused");
});

test("retry notices are counted as notices; run still completes", async () => {
	const { status, record } = await go("retry");
	assert.equal(status.state, "completed");
	assert.equal(record.retries.reconnect_notices.v, 2);
	assert.equal(record.retries.reconnect_notices.coverage, "partial");
});

test("missing sign-in: refused, infra_failed, codex never started, bundle still verifies", async () => {
	const w = world({ auth: null });
	const { r, status, record } = await go("completed", { w });
	assert.equal(status.state, "infra_failed");
	assert.equal(status.child_exit, null);
	assert.equal(record.status, "refused");
	assert.equal(w.invoked().length, 0, "the binary was never started, not even for --version");
	assert.ok(record.preflight.checks.some((c) => c.id === "signin.permitted" && c.ok === false && /no .*auth\.json/i.test(c.detail)));
	assert.equal(verify(r.out).exit, 0);
});

test("an API-key sign-in is refused, never substituted", async () => {
	for (const auth of [{ auth_mode: "apikey", OPENAI_API_KEY: `sk-proj-${rnd(30)}` }, { auth_mode: "chatgpt", OPENAI_API_KEY: rnd(), tokens: SIGNIN }]) {
		const w = world({ auth });
		const { r, status, record } = await go("completed", { w });
		assert.equal(status.state, "infra_failed");
		assert.equal(record.status, "refused");
		assert.equal(w.invoked().length, 0);
		assert.ok(!allText(r.out).includes(auth.OPENAI_API_KEY));
	}
});

test("declared arguments that leave the sign-in route are refused", async () => {
	for (const args of [["--oss"], ["--cloud"], ["--remote", "ws://x"], ["-c", "model_provider=other"], ["-c", "openai_base_url=http://x"], ["--remote-auth-token-env", "X"]]) {
		const w = world();
		const { status, record } = await go("completed", { w, over: { harness: { bin: FAKE, args } } });
		assert.equal(record.status, "refused", args.join(" "));
		assert.equal(status.state, "infra_failed");
		assert.equal(w.invoked().length, 0);
	}
});

test("a metered billing class is refused: no paid route is ever introduced", async () => {
	const w = world();
	const { record } = await go("completed", { w, over: { billing: { class: "metered_api", allowed_classes: ["metered_api"] } } });
	assert.equal(record.status, "refused");
	assert.equal(w.invoked().length, 0);
});

test("a credential that reached the evidence unseals the bundle and the status says so", async () => {
	const { r, status } = await go("leak");
	assert.equal(status.evidence_sealed, false);
	const seal = JSON.parse(readFileSync(join(r.out, "SEAL.json"), "utf8"));
	assert.equal(seal.sealed, false);
	assert.ok(seal.secret_scan.findings.some((f) => /ambient-env-value/.test(f.kind)));
	assert.ok(!JSON.stringify(seal).includes(SIGNIN.access_token));
});

test("usage that contradicts across planes is an audit failure, not a silent pick", async () => {
	const { r, record } = await go("usage-mismatch");
	assert.equal(record.tokens.codex.cross_checks.requests_equal_turn_completed, false);
	const audit = JSON.parse(readFileSync(join(r.out, "audit.json"), "utf8"));
	assert.equal(audit.verdict, "inconsistent");
	assert.ok(audit.findings.some((f) => f.id === "usage.requests_vs_turn_completed" && f.severity === "fail"));
});

test("no default wall limit: the runner source carries none", () => {
	for (const f of ["lib/runner.mjs", "bin/faro-codex.mjs"]) assert.ok(!/120000|90000|60000|setTimeout\([^)]*\b(30|60|120)\b/.test(readFileSync(join(HERE, "..", f), "utf8")), f);
});

test("classifyCodexState table", () => {
	const rec = (status, failure_class = null) => ({ status, status_detail: { failure_class } });
	assert.equal(classifyCodexState(null, "complete"), "infra_failed");
	assert.equal(classifyCodexState(rec("refused"), "complete"), "infra_failed");
	assert.equal(classifyCodexState(rec("failed_to_start"), "complete"), "infra_failed");
	assert.equal(classifyCodexState(rec("interrupted"), "partial"), "partial");
	assert.equal(classifyCodexState(rec("completed"), "partial"), "partial");
	assert.equal(classifyCodexState(rec("completed"), "complete"), "completed");
	assert.equal(classifyCodexState(rec("ended_in_error", "model"), "complete"), "model_failed");
	assert.equal(classifyCodexState(rec("ended_in_error", "model"), "partial"), "partial");
	assert.equal(classifyCodexState(rec("ended_in_error", "infrastructure"), "complete"), "infra_failed");
	assert.equal(classifyCodexState(rec("ended_without_terminal_event", null), "complete"), "infra_failed");
});

test("parsers: partial line, unknown event types stay visible, cumulative fields are not totals", () => {
	const e = parseExec('{"type":"thread.started","thread_id":"t1"}\n{"type":"mystery"}\n{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":1,"output_tokens":2,"reasoning_output_tokens":1}}\n{"type":"item.comp');
	assert.equal(e.partial, true);
	assert.equal(e.thread_id, "t1");
	assert.equal(e.by_type.mystery, 1);
	assert.deepEqual(e.turn_usage[0], { input: 5, cached_input: 1, cache_write_input: null, output: 2, reasoning_output: 1 });
	const rl = parseRollout(`${JSON.stringify({ type: "token_usage_record", payload: { response_id: "r", model: "m", usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 }, thread_token_usage: { input_tokens: 400, total_tokens: 500 } } })}\n`, {});
	assert.equal(rl.requests[0].usage.input, 4);
	assert.equal(rl.requests[0].usage.cached_input, null, "absent field stays null, never 0");
});

test("sign-in probe returns booleans and kinds, never values", () => {
	const w = world();
	const p = probeSignin(w.env);
	assert.equal(p.permitted, true);
	assert.ok(!JSON.stringify(p.shape).includes(SIGNIN.access_token));
	assert.deepEqual(Object.keys(p.shape).sort(), ["api_key_in_file", "auth_mode", "has_refresh_token", "has_tokens", "home_source", "present"].sort());
	assert.equal(p.shape.has_refresh_token, true);
});

test("CLI: run prints a short summary and exits 0 on a sealed, consistent run; 3 on refusal", () => {
	const w = world();
	const dir = tmp();
	const mf = join(dir, "m.json");
	writeFileSync(mf, JSON.stringify(manifest("cli-ok", "completed")));
	const p = spawnSync(process.execPath, [CLI, "run", mf, "--out", join(dir, "out")], { env: w.env, encoding: "utf8" });
	assert.equal(p.status, 0, p.stderr);
	assert.equal(JSON.parse(p.stdout).state, "completed");
	for (const s of [CANARY_ENV, CANARY_API, SIGNIN.access_token]) assert.ok(!p.stdout.includes(s) && !p.stderr.includes(s));
	const w2 = world({ auth: null });
	writeFileSync(mf, JSON.stringify(manifest("cli-refused", "completed")));
	const q = spawnSync(process.execPath, [CLI, "run", mf, "--out", join(dir, "out")], { env: w2.env, encoding: "utf8" });
	assert.equal(q.status, 3);
	assert.match(q.stderr, /refused: .*signin\.permitted/);
});

// ---- timing definition (harness/README timing section): started_at/ended_at = the child's start to its close, nothing else
const bigTemplate = (n) => {
	const d = tmp();
	for (let i = 0; i < n; i++) writeFileSync(join(d, `f${i}.txt`), `file ${i}\n`);
	return d;
};

test("timing: started_at and ended_at are the child's start and close; launch overhead and collection are outside", async () => {
	// 2500 files make the work BEFORE the spawn (copy, listing) and AFTER the close (listing) measurable on any disk
	const { status, record } = await go("completed", { over: { task: { prompt: "Do the thing. scenario=completed", workdir_template: bigTemplate(2500) } } });
	const span = Date.parse(status.ended_at) - Date.parse(status.started_at);
	assert.ok(span >= 0 && Math.abs(span - status.telemetry.wall_ms) <= 50, `ended_at - started_at = ${span} ms but the spawn-to-close wall is ${status.telemetry.wall_ms} ms`);
	assert.equal(record.timing.wall_ms.v, status.telemetry.wall_ms);
});

test("timing: no child ran means both are null, never the controller's own start and end", async () => {
	const { status } = await go("completed", { w: world({ auth: null }) });
	assert.equal(status.state, "infra_failed");
	assert.equal(status.child_exit, null);
	assert.equal(status.started_at, null);
	assert.equal(status.ended_at, null);
	assert.deepEqual(Object.keys(status).sort(), [...STATUS_KEYS_PI, ...STATUS_KEYS_RUN, "harness"].sort());
});

// ---- the example manifest carries a working interactive launch, mapped onto `codex exec`
const ASTRA = JSON.parse(readFileSync(join(HERE, "../examples/astra-high.manifest.json"), "utf8"));
// The interactive launch as it really ran inside a container (the container is the wall), prompt left out
const INTERACTIVE =["codex", "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=high", "-s", "danger-full-access", "-c", "sandbox_workspace_write.network_access=true", "-a", "never", "-c", "skills.bundled.enabled=false", "-c", "skills.include_instructions=false", "-c", "project_doc_max_bytes=0", ...["apps", "plugins", "remote_plugin", "hooks", "browser_use", "browser_use_external", "browser_use_full_cdp_access", "computer_use", "tool_suggest", "image_generation", "goals", "skill_mcp_dependency_install"].flatMap((f) => ["--disable", f]), "--search"];
const options = (args) => {
	const o = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--search" || args[i] === "--skip-git-repo-check") o.push(args[i]);
		else o.push(`${args[i]} ${args[++i]}`);
	}
	return o.sort();
};

test("example manifest: the interactive Codex flags map onto exec one for one, nothing added but the git-check flag", () => {
	const exec = (argv) => {
		const rest = argv.slice(1);
		assert.deepEqual(rest.slice(0, 4), ["-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=high"], "model and effort come from participant.*, the adapter adds them");
		return rest.slice(4).flatMap((a, i, all) => (a === "-a" ? ["-c", 'approval_policy="never"'] : all[i - 1] === "-a" ? [] : a === "--search" ? ["-c", 'web_search="live"'] : [a]));
	};
	assert.deepEqual(options(ASTRA.harness.args), options([...exec(INTERACTIVE), "--skip-git-repo-check"]));
	assert.equal(ASTRA.participant.model, "gpt-6.3-astra");
	assert.equal(ASTRA.participant.effort, "high");
	assert.ok(!ASTRA.harness.args.includes("--ephemeral"), "no --ephemeral: the rollout is the only source of tokens and the plan meter");
	assert.deepEqual(forbiddenArgsOf(ASTRA.harness.args), [], "no flag leaves the ChatGPT sign-in route");
});
const forbiddenArgsOf = (args) => {
	const re = /(provider|base_url|api_key|bearer|proxy|credentials_store|login_method|auth)/i;
	return args.filter((a, i) => /^--(oss|local-provider|cloud|env|remote|profile)/.test(a) || (args[i - 1] === "-c" && re.test(a.split("=")[0])));
};

test("example manifest runs through the adapter: preflight passes and the fake codex is invoked once with the exact argv", async () => {
	const w = world();
	const m = { ...ASTRA, run_id: `astra-t-${rnd(6)}`, task: { prompt: "Do the thing. scenario=completed" }, harness: { ...ASTRA.harness, bin: FAKE } };
	const r = await runCodex(m, { outRoot: tmp(), env: w.env });
	assert.equal(r.state, "completed");
	const calls = w.invoked();
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].argv, ["exec", "--json", ...ASTRA.harness.args, "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=high", "--", "Do the thing. scenario=completed"]);
});

// ---- data use: the ChatGPT sign-in route is "unverified", so only TRAINING_PERMITTED may use it
test("data use: absent classification defaults to TRAINING_PROHIBITED and refuses this unverified route; codex never started", async () => {
	const w = world();
	const m = manifest(`t-du1-${rnd(6)}`, "completed");
	delete m.data_use;
	const r = await runCodex(m, { outRoot: tmp(), env: w.env });
	const status = JSON.parse(readFileSync(join(r.out, "harness-run-status.json"), "utf8"));
	const record = JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8"));
	assert.equal(status.state, "infra_failed");
	assert.equal(record.status, "refused");
	assert.equal(w.invoked().length, 0);
	assert.ok(record.preflight.checks.some((c) => c.id === "data_use.training" && c.ok === false && /TRAINING_PROHIBITED/.test(c.detail)));
	assert.deepEqual(Object.keys(status).sort(), [...STATUS_KEYS_PI, ...STATUS_KEYS_RUN, "harness"].sort());
	assert.deepEqual(status.telemetry.data_use,{ classification: "TRAINING_PROHIBITED", route_training: "unverified" });
	assert.deepEqual(record.data_use, status.telemetry.data_use);
	assert.equal(verify(r.out).exit, 0);
});

test("data use: TRAINING_PERMITTED runs and is recorded; an unknown value is refused", async () => {
	const { status, record } = await go("completed");
	assert.equal(status.state, "completed");
	assert.deepEqual(status.telemetry.data_use, { classification: "TRAINING_PERMITTED", route_training: "unverified" });
	assert.deepEqual(record.data_use, status.telemetry.data_use);
	assert.ok(validateManifest(manifest("du3", "completed", { data_use: { classification: "MAYBE" } })).some((e) => e.startsWith("data_use.classification")));
	assert.deepEqual(validateManifest(manifest("du4", "completed")), []);
});

// ---- custody: what the controller received, where the work lives, how a cut-off run is closed
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const audit = (out) => json(join(out, "audit.json"));
const sealOf = (out) => json(join(out, "SEAL.json"));
const anchors = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const cli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });

test("a participant that rewrites the event stream does not get a sealed run", async () => {
	const { r, status } = await go("rewrite");
	assert.equal(status.evidence_sealed, false);
	assert.equal(sealOf(r.out).sealed, false);
	assert.ok(sealOf(r.out).custody.problems.some((p) => p.includes("native/codex-events.jsonl")));
	assert.equal(status.audit, "inconsistent");
	assert.ok(audit(r.out).findings.some((f) => f.id === "receipts.native/codex-events.jsonl" && f.severity === "fail"));
});

test("a participant that replaces the controller chain with another valid one does not get a sealed run", async () => {
	const { r, status } = await go("rechain");
	assert.equal(status.evidence_sealed, false);
	assert.ok(sealOf(r.out).custody.problems.some((p) => p.includes("controller.chain.jsonl")));
});

test("outcome, audit, seal hash, anchor line, private modes", async () => {
	const outRoot = tmp();
	const r = await runCodex(manifest("t-anchor", "completed"), { outRoot, env: world().env });
	const status = json(join(r.out, "harness-run-status.json"));
	assert.deepEqual([status.outcome, status.audit, status.seal_sha256], ["completed", "consistent", r.seal_sha256]);
	assert.deepEqual(sealOf(r.out).terminal, { state: "completed", outcome: "completed", collection: "complete", child_exit: { code: 0, signal: null }, audit: "consistent" });
	assert.deepEqual(sealOf(r.out).custody.checked.sort(), ["codex-events.receipts.chain.jsonl", "controller.chain.jsonl"]);
	const lines = anchors(join(outRoot, "anchors.jsonl"));
	assert.equal(lines.length, 1);
	assert.deepEqual([lines[0].schema, lines[0].run_id, lines[0].seal_sha256], ["faro-anchor/1", "t-anchor", r.seal_sha256]);
	for (const e of readdirSync(r.out, { recursive: true, withFileTypes: true })) {
		if (e.isSymbolicLink()) continue;
		assert.equal(statSync(join(e.parentPath, e.name)).mode & 0o777, e.isDirectory() ? 0o700 : 0o600, e.name);
	}
	assert.equal(statSync(r.out).mode & 0o777, 0o700);
});

test("CLI: --anchor-log, verify with and without --anchor, record; no --out uses the evidence root", () => {
	const w = world();
	const dir = tmp();
	const mf = join(dir, "m.json");
	writeFileSync(mf, JSON.stringify(manifest("cli-anchor", "completed")));
	const env = { ...w.env, FARO_HOME: join(dir, "home") };
	const p = cli(["run", mf, "--anchor-log", join(dir, "elsewhere.jsonl")], env);
	assert.equal(p.status, 0, p.stderr);
	const r = JSON.parse(p.stdout);
	assert.equal(r.out, join(dir, "home", "evidence", "cli-anchor"));
	assert.equal(anchors(join(dir, "elsewhere.jsonl"))[0].seal_sha256, r.seal_sha256);
	assert.ok(!existsSync(join(dir, "home", "evidence", "anchors.jsonl")));
	const v = cli(["verify", r.out, "--anchor", r.seal_sha256], env);
	assert.equal(v.status, 0, v.stdout + v.stderr);
	assert.equal(JSON.parse(v.stdout).anchor_matches, true);
	assert.equal(cli(["verify", r.out], env).status, 0);
	assert.equal(cli(["verify", r.out, "--anchor", "0".repeat(64)], env).status, 1);
	assert.equal(JSON.parse(cli(["record", r.out], env).stdout).run_id, "cli-anchor");
	writeFileSync(join(r.out, "native", "codex-events.jsonl"), "{}\n");
	assert.equal(cli(["verify", r.out], env).status, 1);
});

test("default work folder is beside the bundle and copied in, links as links; a named one is used as given", async () => {
	const { r, status } = await go("links");
	const work = `${r.out}.work`;
	assert.ok(existsSync(join(work, "out.txt")), "the participant worked beside the bundle");
	assert.equal(json(join(r.out, "launch.json")).cwd, work);
	assert.equal(readlinkSync(join(r.out, "work", "latest.txt")), "out.txt");
	assert.equal(readlinkSync(join(r.out, "work", "away")), "/nonexistent/elsewhere");
	assert.equal(readFileSync(join(r.out, "work", "out.txt"), "utf8"), "artifact\n");
	assert.deepEqual(sealOf(r.out).links.map((l) => l.path).sort(), ["work/away", "work/latest.txt"]);
	assert.equal(status.evidence_sealed, true);
	assert.equal(status.audit, "consistent");
	assert.equal(verifySeal(r.out).ok, true);
	const named = join(tmp(), "w");
	const b = await go("completed", { over: { task: { prompt: "Do the thing. scenario=completed", workdir: named } } });
	assert.ok(existsSync(join(named, "out.txt")) && !existsSync(join(b.r.out, "work")));
	assert.ok(!existsSync(`${b.r.out}.work`));
	const outRoot = tmp();
	const inside = join(outRoot, "t-inside", "work");
	const c = await runCodex(manifest("t-inside", "completed", { task: { prompt: "Do the thing. scenario=completed", workdir: inside } }), { outRoot, env: world().env });
	assert.equal(c.sealed, true);
	assert.ok(sealOf(c.out).files.some((f) => f.path === "work/out.txt"));
});

test("2100 files are all listed and sealed", async () => {
	const { r, record } = await go("many");
	const after = readFileSync(join(r.out, "controller.chain.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === "workdir_after");
	assert.equal(after.files.length, 2100);
	assert.equal(record.artifacts.files_after, 2100);
	assert.equal(sealOf(r.out).files.filter((f) => f.path.startsWith("work/")).length, 2100);
	assert.equal(r.sealed, true);
});

test("limits that cannot be used and a continuation are invalid, not silently dropped", () => {
	for (const limits of [{ wall_ms: "60000" }, { kill_grace_ms: 0 }]) assert.ok(validateManifest(manifest("l", "completed", { limits })).some((e) => e.startsWith("limits.")));
	assert.ok(validateManifest(manifest("c", "completed", { continues: { run_id: "a-1" } })).includes("this adapter cannot continue a session; the earlier run is kept as it is"));
});

test("attached and config-table forms that leave the route are refused; an ordinary model option passes", async () => {
	const { forbiddenArgs } = await import("../lib/runner.mjs");
	for (const args of [["-cmodel_provider=x"], ["-c", "mcp_servers.x.command=sh"], ["--config=shell_environment_policy.inherit=all"], ["-pwork"], ["-c=openai_base_url=h"]]) assert.ok(forbiddenArgs(args).length, args.join(" "));
	assert.deepEqual(forbiddenArgs(["-c", "model_reasoning_summary=auto"]), []);
});

test("sealing puts no sign-in value into the environment, and still finds it", async () => {
	const real = process.env;
	const set = [];
	process.env = new Proxy(real, { set: (t, k, v) => (set.push(k), (t[k] = v), true) });
	try {
		const { r, status } = await go("leak");
		assert.equal(status.evidence_sealed, false);
		assert.ok(sealOf(r.out).secret_scan.findings.some((f) => f.kind.includes("codex-signin")));
	} finally {
		process.env = real;
	}
	assert.deepEqual(set.filter((k) => k.startsWith("FARO_CODEX_SIGNIN_TOKEN_")), []);
});

test("cross-checks compare only what both sides reported", () => {
	assert.equal(same({ input: null }, { input: 9 }, ["input"]), null);
	assert.equal(same({ input: 1 }, { input: 2 }, ["input"]), false);
	assert.equal(same({ input: 1 }, { input: 1 }, ["input"]), true);
	assert.equal(same({ input: 1, output: null }, { input: 1, output: 3 }, ["input", "output"]), true);
});

test("asked and applied effort differ, and a reachable refresh token, are warnings in the audit", async () => {
	const { r, status } = await go("effort-differs");
	const a = audit(r.out);
	assert.ok(a.findings.some((f) => f.id === "effort.differs" && f.severity === "warn"));
	assert.ok(a.findings.some((f) => f.id === "signin.refresh_token_reachable" && f.severity === "warn"));
	assert.equal(status.audit, "consistent");
	assert.deepEqual(auditCodex(r.out), a);
});

test("inventory: names of configured MCP servers and plugins, never values; unreadable says unavailable", async () => {
	const w = world();
	writeFileSync(join(w.codexHome, "config.toml"), 'model = "x"\n[mcp_servers.docs]\ncommand = "PRIVATE-COMMAND"\n[mcp_servers.docs.env]\nK = "PRIVATE-VALUE"\n[plugins."review@market"]\nenabled = true\n');
	const { r, record } = await go("completed", { w });
	assert.deepEqual(record.participant.inventory.mcp_servers.v, ["docs"]);
	assert.deepEqual(record.participant.inventory.plugins.v, ["review@market"]);
	assert.ok(!allText(r.out).includes("PRIVATE-"));
	const w2 = world();
	mkdirSync(join(w2.codexHome, "config.toml")); // present, and cannot be read as a file
	const b = await go("completed", { w: w2 });
	assert.equal(b.record.participant.inventory.mcp_servers.p, "unavailable");
	assert.equal(b.status.state, "completed");
});

test("a controller killed outright is finalised as partial, once", async () => {
	const w = world();
	const dir = tmp();
	const mf = join(dir, "m.json");
	writeFileSync(mf, JSON.stringify(manifest("cli-killed", "hang", { instrumentation: { rusage: false } })));
	const alive = join(w.codexHome, "alive");
	assert.equal(spawnSync("mkfifo", [alive]).status, 0);
	const gone = new Promise((res) => createReadStream(alive).on("end", res).resume());
	const p = spawn(process.execPath, [CLI, "run", mf, "--out", join(dir, "out")], { env: w.env, stdio: "ignore" });
	const closed = new Promise((res) => p.once("close", res));
	await new Promise((res) => {
		const wt = watch(w.codexHome, () => existsSync(join(w.codexHome, "ready")) && (wt.close(), res()));
		if (existsSync(join(w.codexHome, "ready"))) (wt.close(), res());
	});
	const out = join(dir, "out", "cli-killed");
	const pid = readFileSync(join(out, "controller.chain.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === "spawn").child.pid;
	const early = cli(["finalise", out, "--by", "tester"], w.env);
	assert.equal(early.status, 2);
	assert.match(early.stderr, /still running/);
	p.kill("SIGKILL");
	await closed;
	process.kill(pid, "SIGKILL"); // the participant this test started, by its recorded pid
	await gone;
	const f = cli(["finalise", out, "--by", "tester"], w.env);
	assert.equal(f.status, 0, f.stderr);
	const status = json(join(out, "harness-run-status.json"));
	assert.deepEqual([status.state, status.outcome, status.harness], ["partial", "interrupted", "codex"]);
	assert.equal(sealOf(out).sealed, true);
	assert.ok(existsSync(join(out, "work")), "the work folder is taken into the bundle");
	assert.equal(anchors(join(dir, "out", "anchors.jsonl")).length, 1);
	assert.equal(cli(["verify", out], w.env).status, 0);
	assert.equal(cli(["finalise", out, "--by", "tester"], w.env).status, 2);
});

test("finalise does not seal a run whose files hold a sign-in value", async () => {
	const { r } = await go("completed");
	const out = join(tmp(), "cut");
	mkdirSync(out);
	writeFileSync(join(out, "controller.chain.jsonl"), readFileSync(join(r.out, "controller.chain.jsonl")));
	writeFileSync(join(out, "launch.json"), "{}\n");
	writeFileSync(join(out, "note.txt"), SIGNIN.access_token);
	const f = cli(["finalise", out, "--by", "tester"], world().env);
	assert.equal(f.status, 4, f.stderr);
	assert.ok(!existsSync(join(out, "SEAL.json")));
	assert.ok(!f.stderr.includes(SIGNIN.access_token));
});
