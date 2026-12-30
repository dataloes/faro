// node --test harness/claude-code/test/
// Offline: a fake `claude` (test/fixtures/fake-claude.mjs) plays the participant. No real claude, no network, no provider, no paid use.
// HOME and CLAUDE_CONFIG_DIR always point at a temp directory; the real ~/.claude is never touched.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ChainLog } from "../../pi/lib/chainlog.mjs";
import { verifySeal } from "../../pi/lib/seal.mjs";
import { auditClaude } from "../lib/claude-audit.mjs";
import { buildClaudeStatus } from "../lib/state.mjs";
import { runManifest, validateManifest } from "../lib/runner.mjs";
import { buildClaudeRecord } from "../lib/claude-record.mjs";

const HERE = import.meta.dirname;
const FAKE = join(HERE, "fixtures/fake-claude.mjs");
const VERIFY = join(HERE, "../../verify/verify.mjs");
const BIN = join(HERE, "../bin/faro-claude.mjs");
const PI_STATUS_KEYS = ["child_exit", "collection", "ended_at", "audit", "evidence_sealed", "outcome", "run_id", "schema", "seal_sha256", "started_at", "state", "telemetry", "unknown"];
const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-cc-"));
const rand = () => randomBytes(12).toString("hex");

function world({ signin = "env", extraEnv = {} } = {}) {
	const home = tmp();
	const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, LANG: "C.UTF-8", ...extraEnv };
	if (signin === "env") env.CLAUDE_CODE_OAUTH_TOKEN = `fake-subscription-${rand()}`;
	return { home, env };
}
function storedLogin(home, body) {
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude/.credentials.json"), JSON.stringify(body));
}
const manifest = (run_id, prompt, over = {}) => ({
	schema: "faro.claude-code.manifest/v1",
	run_id,
	participant: { model: "fake-model-1", effort: "high" },
	task: { prompt },
	billing: { allowed_classes: ["subscription"] },
	data_use: { classification: "TRAINING_PERMITTED" },
	...over,
});
// Tests must never fall through to a real `claude` on PATH: the fake is always passed explicitly.
const go = (m, w, o = {}) => runManifest(m, { outRoot: tmp(), claudeBin: FAKE, env: w.env, ...o });
const read = (r, f) => JSON.parse(readFileSync(join(r.out, f), "utf8"));
const verify = (r) => spawnSync(process.execPath, [VERIFY, r.out], { encoding: "utf8" });
const allFileText = (dir) => {
	const out = [];
	for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) out.push(readFileSync(join(e.parentPath, e.name), "latin1"));
	return out.join("\n");
};

test("manifest validation: declared shape, one invocation, no steering flags", () => {
	const ok = manifest("a1", "p");
	assert.deepEqual(validateManifest(ok), []);
	assert.ok(validateManifest({ ...ok, schema: "x" }).length);
	assert.ok(validateManifest({ ...ok, run_id: "bad id" }).length);
	assert.ok(validateManifest({ ...ok, task: {} }).length);
	assert.ok(validateManifest({ ...ok, billing: { allowed_classes: ["metered_api"] } }).length, "an API class is never allowed");
	for (const bad of [["--system-prompt", "x"], ["--append-system-prompt=x"], ["--resume", "abc"], ["--fallback-model", "x"], ["--model", "other"], ["--bare"], ["--settings", "{}"], ["-p"], ["--debug"], ["--no-session-persistence"]]) {
		assert.ok(validateManifest({ ...ok, claude: { args: bad } }).length, `refused: ${bad.join(" ")}`);
	}
	assert.deepEqual(validateManifest({ ...ok, claude: { args: ["--permission-mode", "auto", "--safe-mode"], settings: { disableAllHooks: true } } }), []);
	assert.ok(validateManifest({ ...ok, claude: { settings: { hooks: {} } } }).length, "declared settings may not carry hooks");
	assert.deepEqual(validateManifest(JSON.parse(readFileSync(join(HERE, "../examples/smoke-manifest.json"), "utf8"))), []);
});

test("no default wall limit anywhere in the code", () => {
	for (const f of ["lib/runner.mjs", "bin/faro-claude.mjs"]) assert.ok(!/120000|90000|60000/.test(readFileSync(join(HERE, "..", f), "utf8")), `${f} carries a default wall number`);
});

test("completed run: native planes, de-duplicated usage, Pi status key set + harness, verifier accepts", async () => {
	const w = world();
	const r = await go(manifest("ok1", "MODE:ok say OK"), w);
	assert.equal(r.state, "completed");
	assert.equal(r.status, "exited");
	assert.equal(r.sealed, true);
	assert.equal(r.audit, "consistent", JSON.stringify(r.findings));
	const st = read(r, "harness-run-status.json");
	assert.deepEqual(Object.keys(st).sort(), [...PI_STATUS_KEYS, "harness"].sort());
	assert.equal(st.schema, "faro-pi-run-status/1");
	assert.equal(st.harness, "claude-code");
	assert.deepEqual(st.child_exit, { code: 0, signal: null });
	assert.equal(st.collection, "complete");
	assert.equal(st.evidence_sealed, true);
	assert.ok(st.telemetry.wall_ms > 0 && st.telemetry.max_rss_kb > 0 && st.telemetry.stdout_bytes > 0);
	assert.ok(st.unknown.includes("provider_http_attempts"));
	for (const u of st.unknown) assert.match(u, /^[a-z_]{1,64}$/);
	assert.ok(!readdirSync(r.out).includes(".harness-run-status.json.tmp"));
	// status is outside the seal and newer than it: written last
	assert.ok(statSync(join(r.out, "harness-run-status.json")).mtimeMs >= statSync(join(r.out, "SEAL.json")).mtimeMs);
	assert.ok(!read(r, "SEAL.json").files.some((f) => f.path === "harness-run-status.json"));

	const rec = read(r, "run-record.json");
	// the verifier recomputes wire-plane classes from a tap/observer, which an official-binary run does not have: null, never faked
	for (const k of ["input_uncached", "cache_read", "cache_write", "output_including_reasoning", "reasoning"]) assert.equal(rec.tokens[k].v, null, k);
	assert.equal(rec.tokens.pi_reported, undefined);
	const c = rec.tokens.claude_reported;
	assert.equal(c.requests.v, 2, "two message ids, three assistant events");
	assert.deepEqual(c.stream_deduped.v, { input_uncached: 22, cache_read: 200, cache_write: 100, output_including_reasoning: 37 });
	assert.deepEqual(c.result_usage.v, { input_uncached: 22, cache_read: 200, cache_write: 100, output_including_reasoning: 37 });
	assert.equal(c.reconciliation.v.stream_equals_result, true);
	assert.equal(c.reconciliation.v.stream_equals_transcript, true);
	assert.equal(c.stream_deduped.coverage, "full");
	assert.deepEqual(rec.tokens.claude_reported.duplicates.v, { duplicate_events: 1, ids_with_disagreeing_copies: 1 });
	assert.equal(rec.tools.calls.v, 1);
	assert.deepEqual(rec.tools.by_name.v, { Read: 1 });
	assert.equal(rec.tools.results_error.v, 0);
	assert.equal(rec.participant.requested_model.v, "fake-model-1");
	assert.equal(rec.participant.observed_model.v, "fake-model-1");
	assert.equal(rec.participant.claude_code_version.v, "9.9.9");
	assert.equal(rec.participant.requested_effort.p, "requested");
	assert.equal(rec.participant.observed_effort.v, "high");
	assert.equal(rec.participant.observed_effort.src, "hook payload effort.level");
	assert.equal(rec.funding.api_key_source.v, "none");
	assert.equal(rec.funding.price.p, "inapplicable");
	assert.equal(rec.completion.result_subtype.v, "success");
	assert.ok(rec.timing.requests.v.length === 2 && rec.timing.requests.v[0].t_first_rel_ms >= 0);
	assert.ok(rec.resources.max_rss_kb.v > 0 && rec.resources.user_cpu_ms.p === "observed");
	assert.deepEqual(rec.artifacts.added.v.map((f) => f.path), ["answer.txt"]);
	assert.equal(rec.evidence_planes.claude_stream, true);
	assert.equal(rec.evidence_planes.transcript, true);
	assert.ok(rec.evidence_planes.hooks.records >= 5);
	assert.equal(rec.evidence_planes.wire_tap, false);
	// raw evidence is kept and marked raw
	const note = read(r, "RAW-EVIDENCE.json");
	assert.equal(note.redacted, false);
	assert.ok(note.files.includes("claude-stream.jsonl") && note.files.includes("claude-transcript/"));
	assert.ok(existsSync(join(r.out, "claude-transcript", `${read(r, "launch.json").session_id}.jsonl`)));
	// launch: official flags, prompt on stdin unchanged, no steering flag, credential names only
	const l = read(r, "launch.json");
	for (const f of ["-p", "--verbose", "--session-id", "--model", "--effort", "--settings"]) assert.ok(l.argv.includes(f), f);
	assert.ok(!l.argv.some((a) => /system-prompt|--bare|api-key/i.test(a)));
	assert.equal(l.stdin.prompt_sha256.length, 64);
	assert.ok(!JSON.stringify(l).includes("fake-subscription-"), "no credential value in launch.json");
	const v = verify(r);
	assert.equal(v.status, 0, v.stdout);
	assert.equal(JSON.parse(v.stdout).overall, "consistent");
	assert.equal(verifySeal(r.out).ok, true);
	// the regenerated record equals the stored one
	assert.deepEqual(JSON.parse(JSON.stringify(buildClaudeRecord(r.out))), rec);
});

test("settings: hooks are notification-only, async, silent; manifest settings merged once", async () => {
	const w = world();
	const r = await go(manifest("hk1", "MODE:ok", { claude: { settings: { autoMemoryEnabled: false } } }), w);
	const s = read(r, "claude-run-settings.json");
	assert.equal(s.autoMemoryEnabled, false);
	for (const [ev, groups] of Object.entries(s.hooks)) {
		assert.ok(!("matcher" in groups[0]), ev);
		for (const h of groups[0].hooks) {
			assert.equal(h.async, true);
			assert.equal(h.type, "command");
			assert.ok(!/FARO_|TOKEN|KEY/.test(h.command));
		}
	}
	const lines = readFileSync(join(r.out, "claude-hooks.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x).payload.hook_event_name);
	assert.ok(lines.includes("PreToolUse") && lines.includes("Stop"));
	// declared disableAllHooks: no hooks are registered, hook plane has no coverage
	const r2 = await go(manifest("hk2", "MODE:ok", { claude: { settings: { disableAllHooks: true } } }), w);
	const rec = read(r2, "run-record.json");
	assert.equal(rec.evidence_planes.hooks.enabled, false);
	assert.equal(rec.participant.observed_effort.p, "unavailable");
	assert.equal(r2.state, "completed");
});

test("model-negative result is model_failed; verifier still accepts the bundle", async () => {
	const r = await go(manifest("neg1", "MODE:negative"), world());
	assert.equal(r.state, "model_failed");
	assert.equal(r.status, "ended_in_error");
	assert.deepEqual(read(r, "harness-run-status.json").child_exit, { code: 1, signal: null });
	assert.equal(verify(r).status, 0);
});

test("API failure, crash before the model, crash after, cut stream, no result: infrastructure and partial kept apart", async () => {
	const api = await go(manifest("api1", "MODE:apierr"), world());
	assert.equal(api.state, "infra_failed");
	assert.equal(read(api, "run-record.json").retries.api_retry_events.v, 2);
	assert.equal(read(api, "harness-run-status.json").telemetry.agent_retries, 2);
	const crash = await go(manifest("cr1", "MODE:crash"), world());
	assert.equal(crash.state, "infra_failed");
	assert.match(readFileSync(join(crash.out, "claude-stderr.txt"), "utf8"), /boom/);
	const late = await go(manifest("cr2", "MODE:crashlate"), world());
	assert.equal(late.state, "partial", "the model ran, the end is unknown: never blamed on the model");
	const cut = await go(manifest("cut1", "MODE:partial"), world());
	assert.equal(cut.state, "partial");
	const st = read(cut, "harness-run-status.json");
	assert.equal(st.collection, "partial");
	assert.ok(readFileSync(join(cut.out, "claude-stream.jsonl"), "utf8").endsWith('{"type":"result","subty'), "unfinished last line is kept, byte for byte");
	assert.equal(verify(cut).status, 1, "verifier flags incomplete evidence");
	const nores = await go(manifest("nr1", "MODE:noresult"), world());
	assert.equal(nores.state, "partial");
});

test("wall limit only when the manifest sets one; a hung run is cut, kept and marked partial", async () => {
	const r = await go(manifest("hang1", "MODE:hang", { limits: { wall_ms: 1500, kill_grace_ms: 1000 } }), world());
	assert.equal(r.state, "partial");
	assert.equal(r.status, "interrupted");
	const st = read(r, "harness-run-status.json");
	assert.equal(st.child_exit.signal, "SIGTERM");
	assert.ok(readFileSync(join(r.out, "controller.chain.jsonl"), "utf8").includes("limits.wall_ms=1500"));
	assert.ok(st.telemetry.wall_ms >= 1000); // the limit counts from launch: a slow machine spends part of it starting the accounting wrapper
});

test("sign-in: missing refuses (infra_failed) and starts nothing; stored login is used in place, never read into a record", async () => {
	const none = world({ signin: "none" });
	const r = await go(manifest("si1", "MODE:ok"), none);
	assert.equal(r.status, "refused");
	assert.equal(r.state, "infra_failed");
	assert.ok(!existsSync(join(r.out, "claude-stream.jsonl")) && !existsSync(join(r.out, "launch.json")));
	const ctl = readFileSync(join(r.out, "controller.chain.jsonl"), "utf8");
	assert.match(ctl, /no_permitted_sign_in|signin\.present/);
	assert.equal(verify(r).status, 0);
	const rst = read(r, "harness-run-status.json");
	assert.deepEqual(Object.keys(rst).sort(), [...PI_STATUS_KEYS, "harness"].sort());
	assert.equal(rst.child_exit, null);
	assert.equal(rst.collection, "complete");
	assert.match(r.refusal.find((c) => c.id === "signin.present").detail, /no_permitted_sign_in/);
	// an API-key-shaped value in the sign-in variable is refused, not forwarded (generated at run time: no key-shaped fixture is committed)
	const apiShaped = world({ signin: "none", extraEnv: { CLAUDE_CODE_OAUTH_TOKEN: ["sk", "ant", "api03", rand()].join("-") } });
	const as = await go(manifest("si4", "MODE:ok"), apiShaped);
	assert.equal(as.status, "refused");
	assert.ok(!allFileText(as.out).includes(apiShaped.env.CLAUDE_CODE_OAUTH_TOKEN));
	// a binary that is not there is refused too, with nothing started
	const nb = await go(manifest("si0", "MODE:ok"), world(), { claudeBin: "/nonexistent/claude" });
	assert.equal(nb.state, "infra_failed");
	assert.equal(nb.status, "refused");
	// stored login without the subscription shape (not the claudeAiOauth shape) is refused
	const bad = world({ signin: "none" });
	storedLogin(bad.home, { someOtherLogin: true });
	assert.equal((await go(manifest("si2", "MODE:ok"), bad)).status, "refused");
	// stored subscription login: used where it is. Its token values appear nowhere.
	const canary = `canary-${rand()}`;
	const good = world({ signin: "none" });
	storedLogin(good.home, { claudeAiOauth: { accessToken: canary, refreshToken: `${canary}-r`, expiresAt: 1, scopes: ["user:inference"], subscriptionType: "max" } });
	const g = await go(manifest("si3", "MODE:ok"), good);
	assert.equal(g.state, "completed");
	assert.ok(!allFileText(g.out).includes(canary), "credential value leaked into the bundle");
	const rec = read(g, "run-record.json");
	assert.equal(rec.funding.sign_in.v.path, "stored_login_file");
	assert.equal(rec.funding.sign_in.v.subscription_type, "max");
	assert.ok(!existsSync(join(g.out, ".claude")) && !readdirSync(g.out, { recursive: true }).some((f) => String(f).includes("credentials")), "no credential file in the bundle");
});

test("secret canary in the controller environment reaches no file and not the child; API variables are withheld by name", async () => {
	const name = "FARO_TEST_CANARY_TOKEN";
	const canary = `canary-${rand()}`;
	process.env[name] = canary; // the sealer's ambient scan reads process.env
	try {
		const w = world({ extraEnv: { [name]: canary, ANTHROPIC_API_KEY: `apikey-${rand()}`, ANTHROPIC_BASE_URL: "http://example.invalid", CLAUDE_CODE_USE_BEDROCK: "1" } });
		const r = await go(manifest("can1", "MODE:probe"), w);
		assert.equal(r.state, "completed");
		assert.equal(r.sealed, true);
		assert.ok(!allFileText(r.out).includes(canary));
		assert.ok(!allFileText(r.out).includes(w.env.ANTHROPIC_API_KEY));
		assert.ok(!allFileText(r.out).includes(w.env.CLAUDE_CODE_OAUTH_TOKEN));
		const init = JSON.parse(readFileSync(join(r.out, "claude-stream.jsonl"), "utf8").split("\n")[0]);
		assert.ok(!init.fake_env_names.includes(name) && !init.fake_env_names.includes("ANTHROPIC_API_KEY") && !init.fake_env_names.includes("CLAUDE_CODE_USE_BEDROCK"));
		assert.ok(init.fake_env_names.includes("CLAUDE_CODE_OAUTH_TOKEN") && init.fake_env_names.includes("HOME"));
		assert.ok(!init.fake_env_names.some((n) => /^FARO_/.test(n)), "no controller variable is visible to the participant's tools");
		const ctl = readFileSync(join(r.out, "controller.chain.jsonl"), "utf8");
		assert.ok(ctl.includes("ANTHROPIC_API_KEY") && ctl.includes("env_withheld"), "withheld names are recorded");
		assert.ok(ctl.includes("CLAUDE_CODE_OAUTH_TOKEN"));
	} finally {
		delete process.env[name];
	}
});

test("a run that reports an API key as its source is flagged inconsistent, never silently subscription", async () => {
	const r = await go(manifest("key1", "MODE:apikey"), world());
	assert.equal(r.audit, "inconsistent");
	assert.ok(r.findings.some((f) => f.includes("funding.api_key_source")));
	assert.equal(read(r, "run-record.json").funding.api_key_source.v, "ANTHROPIC_API_KEY");
});

test("tampering with the raw stream after sealing is caught by the verifier", async () => {
	const r = await go(manifest("tam1", "MODE:ok"), world());
	const p = join(r.out, "claude-stream.jsonl");
	writeFileSync(p, readFileSync(p, "utf8").replace('"OK"', '"NO"'));
	assert.equal(verify(r).status, 1);
});

test("CLI: run exits 0 on a sealed consistent bundle; refused exits 3", () => {
	const w = world();
	const mf = join(tmp(), "m.json");
	writeFileSync(mf, JSON.stringify(manifest("cli1", "MODE:ok")));
	const out = tmp();
	const c = spawnSync(process.execPath, [BIN, "run", mf, "--out", out, "--claude-bin", FAKE], { env: w.env, encoding: "utf8" });
	assert.equal(c.status, 0, c.stderr + c.stdout);
	assert.equal(JSON.parse(c.stdout).state, "completed");
	const none = world({ signin: "none" });
	writeFileSync(mf, JSON.stringify(manifest("cli2", "MODE:ok")));
	assert.equal(spawnSync(process.execPath, [BIN, "run", mf, "--out", out, "--claude-bin", FAKE], { env: none.env, encoding: "utf8" }).status, 3);
});

test("declared args and capture options pass through verbatim; manifest.claude.binary is used without --claude-bin", async () => {
	const w = world();
	const r = await go(manifest("opt1", "MODE:ok", { claude: { binary: FAKE, args: ["--permission-mode", "auto"], capture: { partial_messages: true, raw_api_bodies: true } } }), w, { claudeBin: undefined });
	assert.equal(r.state, "completed");
	const l = read(r, "launch.json");
	assert.ok(l.argv.includes("--include-partial-messages"));
	assert.deepEqual(l.argv.slice(-2), ["--permission-mode", "auto"], "declared flags come last, untouched");
	assert.ok(l.env_names.includes("CLAUDE_CODE_ENABLE_TELEMETRY") && l.env_names.includes("OTEL_LOG_RAW_API_BODIES"));
	assert.equal(read(r, "run-record.json").evidence_planes.otel_raw_api_bodies, true);
	assert.deepEqual(read(r, "run-record.json").declared.claude_args, ["--permission-mode", "auto"]);
});

test("large output is streamed to files and drained: every line and stderr byte arrives, chain has one receipt per line", async () => {
	const r = await go(manifest("big1", "MODE:big"), world());
	assert.equal(r.state, "completed");
	assert.ok(statSync(join(r.out, "claude-stream.jsonl")).size > 3_000_000);
	assert.equal(statSync(join(r.out, "claude-stderr.txt")).size, 200000);
	const n = readFileSync(join(r.out, "claude-events.chain.jsonl"), "utf8").trim().split("\n").length;
	assert.ok(n >= 3000, String(n));
	assert.equal(verify(r).status, 0);
});

test("transcript is found by session id when the computed project folder misses (hooks off)", async () => {
	const r = await go(manifest("odd1", "MODE:oddpath", { claude: { settings: { disableAllHooks: true } } }), world());
	assert.equal(r.state, "completed");
	assert.equal(read(r, "run-record.json").evidence_planes.transcript, true);
	assert.ok(readFileSync(join(r.out, "controller.chain.jsonl"), "utf8").includes('"source":"searched"'));
});

test("a run that reports paid extra usage is flagged inconsistent; only whitelisted rate-limit fields are kept", async () => {
	const r = await go(manifest("ovr1", "MODE:overage"), world());
	assert.equal(r.audit, "inconsistent");
	assert.ok(r.findings.includes("fail:funding.extra_usage"));
	const rec = read(r, "run-record.json");
	assert.equal(rec.funding.extra_usage_in_use.v, true);
	assert.ok(!JSON.stringify(rec).includes("must-not-be-copied"));
});

// ---- timing definition (harness/README timing section): started_at/ended_at = the child's start to its close, nothing else
test("timing: started_at and ended_at are the child's start and close; launch overhead and collection are outside", async () => {
	const tpl = tmp();
	for (let i = 0; i < 2500; i++) writeFileSync(join(tpl, `f${i}.txt`), `file ${i}\n`); // measurable work before the spawn (copy, listing) and after the close (listing)
	const r = await go(manifest("tm1", "MODE:ok say OK", { task: { prompt: "MODE:ok say OK", workdir_template: tpl } }), world());
	const st = read(r, "harness-run-status.json");
	const span = Date.parse(st.ended_at) - Date.parse(st.started_at);
	assert.ok(span >= 0 && Math.abs(span - st.telemetry.wall_ms) <= 50, `ended_at - started_at = ${span} ms but the spawn-to-close wall is ${st.telemetry.wall_ms} ms`);
});

test("timing: no child ran means both are null, never the controller's own start and end", async () => {
	const r = await go(manifest("tm2", "MODE:ok"), world({ signin: "none" }));
	const st = read(r, "harness-run-status.json");
	assert.equal(st.child_exit, null);
	assert.equal(st.started_at, null);
	assert.equal(st.ended_at, null);
	assert.deepEqual(Object.keys(st).sort(), [...PI_STATUS_KEYS, "harness"].sort());
});

// ---- the example manifest switches the optional built-ins off
test("example manifest: its flags and settings map straight onto claude.args / claude.settings and the run completes", async () => {
	const T = JSON.parse(readFileSync(join(HERE, "../examples/fable-high.manifest.json"), "utf8"));
	assert.deepEqual(T.claude.args, ["--permission-mode", "auto", "--setting-sources", "project,local", "--disable-slash-commands", "--strict-mcp-config", "--safe-mode"]);
	assert.deepEqual(T.claude.settings, { autoMemoryEnabled: false, disableAllHooks: true, disableClaudeAiConnectors: true, enabledPlugins: { "cc-plugin-agents-md@builtin": false, "cc-plugin-plugin-authoring@builtin": false } });
	assert.deepEqual([T.participant.model, T.participant.effort], ["claude-fable-5-2", "high"]);
	assert.deepEqual(T.billing.allowed_classes, ["subscription"]);
	assert.deepEqual(T.data_use, { classification: "TRAINING_PERMITTED" });
	const m = { ...T, run_id: "example-t1", task: { prompt: "MODE:ok say OK" } };
	assert.deepEqual(validateManifest(m), []);
	const r = await go(m, world());
	assert.equal(r.state, "completed");
	const argv = read(r, "launch.json").argv;
	for (const [flag, value] of [["--model", "claude-fable-5-2"], ["--effort", "high"], ["--permission-mode", "auto"], ["--setting-sources", "project,local"]]) assert.equal(argv[argv.indexOf(flag) + 1], value, flag);
	for (const flag of ["--disable-slash-commands", "--strict-mcp-config", "--safe-mode"]) assert.ok(argv.includes(flag), flag);
	assert.deepEqual(read(r, "launch.json").declared_args, T.claude.args);
});

// ---- data use: the Claude subscription route is "unverified", so only TRAINING_PERMITTED may use it
test("data use: absent classification defaults to TRAINING_PROHIBITED and refuses this unverified route; nothing starts", async () => {
	const m = manifest("du1", "MODE:ok");
	delete m.data_use;
	const r = await go(m, world());
	assert.equal(r.status, "refused");
	assert.equal(r.state, "infra_failed");
	assert.ok(r.refusal.some((c) => c.id === "data_use.training" && /TRAINING_PROHIBITED/.test(c.detail)));
	assert.ok(!existsSync(join(r.out, "claude-stream.jsonl")) && !existsSync(join(r.out, "launch.json")));
	const st = read(r, "harness-run-status.json");
	assert.deepEqual(Object.keys(st).sort(), [...PI_STATUS_KEYS, "harness"].sort());
	assert.deepEqual(st.telemetry.data_use, { classification: "TRAINING_PROHIBITED", route_training: "unverified" });
	assert.deepEqual(read(r, "run-record.json").data_use, st.telemetry.data_use);
	assert.equal(verify(r).status, 0);
});

test("data use: TRAINING_PERMITTED runs and is recorded; an unknown value is refused", async () => {
	const r = await go(manifest("du2", "MODE:ok say OK"), world());
	assert.equal(r.state, "completed");
	assert.deepEqual(read(r, "harness-run-status.json").telemetry.data_use, { classification: "TRAINING_PERMITTED", route_training: "unverified" });
	assert.deepEqual(read(r, "run-record.json").data_use, { classification: "TRAINING_PERMITTED", route_training: "unverified" });
	assert.ok(validateManifest(manifest("du3", "p", { data_use: { classification: "MAYBE" } })).some((e) => e.startsWith("data_use.classification")));
	assert.deepEqual(validateManifest(manifest("du4", "p")), []);
});

// ---- custody, stop, recovery, loaded context, continuing
const ctlText = (dir) => readFileSync(join(dir, "controller.chain.jsonl"), "utf8");
const anchors = (file) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("the participant rewriting the stream is not sealed and the audit is inconsistent", async () => {
	const r = await go(manifest("rw1", "MODE:rewrite"), world());
	assert.match(readFileSync(join(r.out, "claude-stream.jsonl"), "utf8"), /"output_tokens":1\b/, "the fake did rewrite it");
	assert.equal(r.sealed, false);
	assert.equal(r.audit, "inconsistent");
	assert.ok(r.findings.includes("fail:receipts.claude-stream.jsonl"));
	const st = read(r, "harness-run-status.json");
	assert.equal(st.evidence_sealed, false);
	assert.equal(st.audit, "inconsistent");
});

test("default work folder is outside the bundle and copied in, links as links; status, anchor and modes", async () => {
	const outRoot = tmp();
	const r = await go(manifest("wf1", "MODE:links"), world(), { outRoot });
	assert.equal(read(r, "launch.json").cwd, join(outRoot, "wf1.work"));
	assert.equal(readlinkSync(join(r.out, "work/latest.txt")), "answer.txt");
	assert.equal(readFileSync(join(r.out, "work/answer.txt"), "utf8"), "OK\n");
	assert.equal(r.sealed, true);
	assert.equal(r.audit, "consistent", JSON.stringify(r.findings));
	const seal = read(r, "SEAL.json");
	assert.deepEqual(seal.links, [{ path: "work/latest.txt", target: "answer.txt" }]);
	assert.ok(seal.files.some((f) => f.path === "work/answer.txt"));
	assert.deepEqual(seal.custody.checked.sort(), ["claude-events.chain.jsonl", "controller.chain.jsonl"]);
	assert.deepEqual(seal.terminal, { state: "completed", outcome: "completed", collection: "complete", child_exit: { code: 0, signal: null }, audit: "consistent" });
	const st = read(r, "harness-run-status.json");
	assert.deepEqual([st.outcome, st.audit, st.seal_sha256], ["completed", "consistent", seal.seal_sha256]);
	const a = anchors(join(outRoot, "anchors.jsonl"));
	assert.equal(a.length, 1);
	assert.deepEqual([a[0].run_id, a[0].seal_sha256], ["wf1", seal.seal_sha256]);
	for (const e of readdirSync(r.out, { recursive: true, withFileTypes: true })) {
		if (e.isSymbolicLink()) continue;
		assert.equal(lstatSync(join(e.parentPath, e.name)).mode & 0o777, e.isDirectory() ? 0o700 : 0o600, e.name);
	}
	assert.equal(lstatSync(r.out).mode & 0o777, 0o700);
	const elsewhere = join(tmp(), "a.jsonl");
	await go(manifest("wf2", "MODE:ok"), world(), { anchorLog: elsewhere });
	assert.equal(anchors(elsewhere).length, 1);
});

test("an explicit work folder is used where it is, inside the bundle too, and not copied", async () => {
	const outRoot = tmp();
	const workdir = join(outRoot, "ex1", "work");
	const r = await go(manifest("ex1", "MODE:links", { task: { prompt: "MODE:links", workdir } }), world(), { outRoot });
	assert.equal(read(r, "launch.json").cwd, workdir);
	assert.ok(!existsSync(join(outRoot, "ex1.work")));
	assert.equal(r.sealed, true);
	assert.ok(read(r, "SEAL.json").files.some((f) => f.path === "work/answer.txt"));
});

test("2,100 files are all listed", async () => {
	const r = await go(manifest("many1", "MODE:many"), world());
	const after = ctlText(r.out).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.kind === "workdir_after");
	assert.equal(after.files.length, 2101);
	assert.equal(read(r, "run-record.json").artifacts.added.v.length, 2101);
	assert.equal(r.sealed, true);
});

test("no --out: the evidence root of the run's user", async () => {
	const w = world();
	const r = await go(manifest("root1", "MODE:ok"), w, { outRoot: undefined });
	assert.equal(r.out, join(w.home, ".local/share/faro/evidence/root1"));
});

test("a stored sign-in value that the participant copied out stops the seal; a refresh token is warned about", async () => {
	const w = world({ signin: "none" });
	const canary = `canary-${rand()}`;
	storedLogin(w.home, { claudeAiOauth: { accessToken: `${canary}-a`, refreshToken: `${canary}-r` } });
	const r = await go(manifest("tok1", "MODE:copytoken"), w);
	assert.equal(r.sealed, false);
	assert.ok(r.findings.includes("warn:signin.refresh_token_reachable"));
	assert.ok(!readFileSync(join(r.out, "SEAL.json"), "utf8").includes(canary));
});

// the fake writes $HOME/ready once it is up
const ready = (home) =>
	new Promise((res) => {
		const there = () => existsSync(join(home, "ready"));
		const w = watch(home, () => there() && (w.close(), res()));
		if (there()) (w.close(), res());
	});
function startCli(run_id, opts = {}) {
	const w = world();
	const out = tmp();
	const mf = join(tmp(), "m.json");
	writeFileSync(mf, JSON.stringify(manifest(run_id, "MODE:hang")));
	const p = spawn(process.execPath, [BIN, "run", mf, "--out", out, "--claude-bin", FAKE], { env: w.env, stdio: ["ignore", "pipe", "pipe"], ...opts });
	let stdout = "";
	p.stdout.on("data", (d) => (stdout += d));
	const closed = new Promise((res) => p.once("close", (code) => res({ code, stdout })));
	return { w, p, closed, dir: join(out, run_id) };
}

test("SIGTERM to the adapter: forwarded, sealed, partial and interrupted", async () => {
	const c = startCli("term1");
	await ready(c.w.home);
	c.p.kill("SIGTERM");
	const { code, stdout } = await c.closed;
	const r = JSON.parse(stdout);
	assert.equal(code, 0, stdout);
	assert.deepEqual([r.state, r.status, r.outcome, r.sealed], ["partial", "interrupted", "interrupted", true]);
	assert.equal(read(r, "harness-run-status.json").child_exit.signal, "SIGTERM");
});

test("a killed controller: finalise seals the run as partial, once", async () => {
	const c = startCli("kill1", { detached: true });
	await ready(c.w.home);
	process.kill(-c.p.pid, "SIGKILL"); // the group this test started: controller, wrapper and fake together
	await c.closed;
	const fin = () => spawnSync(process.execPath, [BIN, "finalise", c.dir, "--by", "tester"], { env: c.w.env, encoding: "utf8" });
	const first = fin();
	assert.equal(first.status, 0, first.stderr + first.stdout);
	const st = read({ out: c.dir }, "harness-run-status.json");
	assert.deepEqual([st.state, st.outcome, st.harness, st.collection], ["partial", "interrupted", "claude-code", "partial"]);
	assert.equal(verifySeal(c.dir).ok, true);
	assert.equal(lstatSync(join(c.dir, "SEAL.json")).mode & 0o777, 0o600);
	assert.equal(fin().status, 2);
});

test("limits, user settings, declared settings and attached short flags", async () => {
	assert.ok(validateManifest(manifest("l1", "p", { limits: { wall_ms: "60000" } })).length);
	for (const settings of [{ env: { ANTHROPIC_BASE_URL: "x" } }, { env: { ANTHROPIC_API_KEY: "x" } }, { env: { CLAUDE_CODE_USE_BEDROCK: "1" } }, { apiKeyHelper: "x" }]) {
		assert.ok(validateManifest(manifest("s1", "p", { claude: { settings } })).length, JSON.stringify(settings));
	}
	for (const flag of ["-pwork", "-rabc", "-cfoo", "-dapi"]) assert.ok(validateManifest(manifest("f1", "p", { claude: { args: [flag] } })).length, flag);
	assert.deepEqual(validateManifest(manifest("f2", "p", { claude: { args: ["--dangerously-skip-permissions", "--disallowedTools=WebSearch"] } })), []);
	const broken = world();
	mkdirSync(join(broken.home, ".claude"));
	writeFileSync(join(broken.home, ".claude/settings.json"), "{ nope");
	const r = await go(manifest("set1", "MODE:ok"), broken);
	assert.equal(r.status, "refused");
	assert.ok(r.refusal.some((c) => c.id === "settings.no_route_override" && /cannot be read/.test(c.detail)));
	writeFileSync(join(broken.home, ".claude/settings.json"), "{}");
	chmodSync(join(broken.home, ".claude/settings.json"), 0o000);
	assert.equal((await go(manifest("set2", "MODE:ok"), broken)).status, process.getuid() === 0 ? "exited" : "refused");
});

test("what was loaded is recorded; a field init lacks is unavailable", async () => {
	const w = world();
	mkdirSync(join(w.home, ".claude"));
	writeFileSync(join(w.home, ".claude/CLAUDE.md"), "be brief\n");
	const r = await go(manifest("inv1", "MODE:ok"), w);
	const i = read(r, "run-record.json").participant.inventory;
	assert.deepEqual(i.tools.v, ["Read", "Write"]);
	assert.deepEqual(i.mcp_servers.v, [{ name: "srv", status: "connected" }]);
	for (const k of ["slash_commands", "agents", "skills", "plugins", "permission_mode"]) assert.equal(i[k].p, "observed", k);
	assert.equal(i.output_style.p, "unavailable");
	assert.equal(i.user_claude_md.v.present, true);
	assert.match(i.user_claude_md.v.sha256, /^[0-9a-f]{64}$/);
	assert.deepEqual(i.work_claude_md.v, { present: false, sha256: null });
});

test("another model than asked is a warning and a substitution; an alias is not", async () => {
	const other = await go(manifest("m1", "MODE:othermodel"), world());
	assert.ok(other.findings.includes("warn:model.identity"));
	assert.equal(read(other, "run-record.json").participant.substitution_detected, true);
	const alias = await go(manifest("m2", "MODE:alias"), world());
	assert.ok(!alias.findings.includes("warn:model.identity"), JSON.stringify(alias.findings));
	assert.equal(read(alias, "run-record.json").participant.substitution_detected, false);
});

test("continuing: --resume in the same work folder, a new bundle, the earlier one untouched", async () => {
	const w = world();
	const outRoot = tmp();
	const first = await go(manifest("a-1", "MODE:ok say OK"), w, { outRoot });
	const sid = read(first, "launch.json").session_id;
	const continues = { run_id: "a-1", bundle: first.out, session_id: sid, seal_sha256: first.seal_sha256 };
	const next = await go(manifest("a-2", "MODE:ok go on", { continues }), w, { outRoot });
	const l = read(next, "launch.json");
	assert.equal(l.argv[l.argv.indexOf("--resume") + 1], sid);
	assert.ok(!l.argv.includes("--session-id"));
	assert.equal(l.cwd, join(outRoot, "a-1.work"));
	assert.equal(next.state, "completed");
	assert.equal(next.sealed, true);
	assert.equal(next.audit, "consistent", JSON.stringify(next.findings));
	assert.ok(!next.findings.some((f) => /usage|prompt|count/.test(f)), JSON.stringify(next.findings));
	const rec = read(next, "run-record.json");
	assert.equal(rec.evidence_planes.transcript_scope, "whole session, earlier runs included");
	assert.equal(rec.tokens.claude_reported.reconciliation.v.stream_equals_transcript, null);
	assert.ok(ctlText(next.out).includes('"continues"'));
	assert.equal(verifySeal(first.out).ok, true);
	const wrong = await go(manifest("a-3", "MODE:ok", { continues: { ...continues, seal_sha256: "0".repeat(64) } }), w, { outRoot });
	assert.equal(wrong.status, "refused");
	// the harness has no such conversation: no new one is started
	const gone = world();
	const lost = await go(manifest("a-4", "MODE:ok", { continues }), gone, { outRoot });
	assert.equal(lost.state, "infra_failed");
	assert.match(readFileSync(join(lost.out, "claude-stderr.txt"), "utf8"), /No conversation found/);
});

test("CPU with one half missing is unknown", () => {
	const m = (v) => (v === null ? { v: null, p: "unavailable" } : { v, p: "observed" });
	const st = buildClaudeStatus({ runId: "c", record: { status: "exited", resources: { user_cpu_ms: m(5), system_cpu_ms: m(null) } }, collection: "complete", evidenceSealed: true });
	assert.equal(st.telemetry.cpu_ms, undefined);
	assert.ok(st.unknown.includes("cpu_ms"));
});

test("a bundle from before this version gets none of the newer findings, so it still regenerates", () => {
	const dir = tmp();
	const ctl = new ChainLog(join(dir, "controller.chain.jsonl"));
	ctl.append({ kind: "run_start", run_id: "old" });
	ctl.append({ kind: "preflight", signin: { stored_login: { has_refresh_token: true } } });
	ctl.append({ kind: "run_end", status: "exited" });
	ctl.close();
	new ChainLog(join(dir, "claude-events.chain.jsonl")).append({ src: "claude-stream", n: 0, bytes: 1, sha256: "0" });
	assert.ok(!auditClaude(dir).findings.some((f) => /^(receipts|signin)\./.test(f.id)));
	assert.equal(buildClaudeRecord(dir).participant.inventory, undefined);
});
