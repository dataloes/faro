// node --test harness/pi/test/run-status.test.mjs
// Production-safety corrections: no implicit wall cap, no credential delivery by file, streaming/drain, terminal status, explicit routes.
// Runs the real controller against a fake Pi (a tiny cli.js); no provider, no network, no model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRunStatus, buildTelemetry, classifyState, outcomeOf, validateLimits, wallLimitMs, writeStatusAtomic } from "../lib/run-status.mjs";
import { authShape, preflight, runManifest } from "../lib/runner.mjs";
import { verifySeal } from "../lib/seal.mjs";

const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-rs-"));
const BIN = join(import.meta.dirname, "../bin/faro-pi.mjs");
const STATUS_KEYS = ["child_exit", "collection", "ended_at", "evidence_sealed", "run_id", "schema", "started_at", "state", "telemetry", "unknown"];

// The fake Pi picks its behaviour from the prompt (the last argv). It never prints an environment value.
const FAKE_PI = `
const prompt = process.argv[process.argv.length - 1];
const w = (s) => process.stdout.write(s);
const argAfter = (f) => process.argv[process.argv.indexOf(f) + 1];
const fs = require("node:fs");
const said = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 } } }) + "\\n";
if (prompt === "MODE:ok") { w('{"type":"agent_start"}\\n' + said + '{"type":"agent_end"}\\n'); }
else if (prompt === "MODE:big") { const l = JSON.stringify({ type: "x", pad: "p".repeat(1000) }) + "\\n"; for (let i = 0; i < 3000; i++) w(l); w(said);process.stderr.write("e".repeat(200000)); }
else if (prompt === "MODE:partial") { w('{"type":"agent_start"}\\n{"type":"agent_en'); }
else if (prompt === "MODE:fail") { w('{"type":"agent_start"}\\n'); process.exitCode = 1; }
else if (prompt === "MODE:slow") { w('{"type":"agent_start"}\\n'); setInterval(() => {}, 1000); }
else if (prompt === "MODE:probe") {
  const ad = argAfter("--agent-dir");
  w(JSON.stringify({ type: "probe", has_key: !!process.env.OPENAI_API_KEY, auth_in_agent_dir: fs.existsSync(ad + "/auth.json"), model_arg: argAfter("--model") }) + "\\n");
}
`;
function fakePiHome() {
	const home = tmp();
	const dir = join(home, "packages/coding-agent/dist/bundle");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "cli.js"), FAKE_PI);
	return home;
}
const manifest = (run_id, prompt, over = {}) => ({
	schema: "faro.pi.manifest/v1",
	run_id,
	data_use: { classification: "TRAINING_PERMITTED" },
	participant: { route: "mock-openai", model: "m-test", effort: "off" },
	task: { prompt, tools: ["read"] },
	billing: { allowed_classes: ["simulated"] },
	endpoint: { base_url: "http://127.0.0.1:9" },
	instrumentation: { observer: false, rusage: false, tap: false },
	...over,
});
const run = async (m, o = {}) => runManifest(m, { piHome: fakePiHome(), outRoot: tmp(), ...o });
const statusOf = (r) => JSON.parse(readFileSync(join(r.out, "harness-run-status.json"), "utf8"));

test("no implicit wall limit: default is unlimited, an explicit value applies", () => {
	assert.equal(wallLimitMs({}), null);
	assert.equal(wallLimitMs({ limits: {} }), null);
	assert.equal(wallLimitMs({ limits: { wall_ms: 250 } }), 250);
	assert.equal(wallLimitMs({ limits: { wall_ms: 0 } }), null, "0 is not a limit");
	for (const f of ["lib/runner.mjs", "lib/suite.mjs", "bin/faro-pi.mjs"]) assert.ok(!/120000|90000/.test(readFileSync(join(import.meta.dirname, "..", f), "utf8")), `${f} still carries a default wall number`);
});

test("terminal status: exact shape, atomic file written last, sealed bundle stays verifiable", async () => {
	const r = await run(manifest("ok-1", "MODE:ok"));
	const s = statusOf(r);
	assert.deepEqual(Object.keys(s).sort(), [...STATUS_KEYS, "audit", "outcome", "seal_sha256"].sort());
	assert.equal(s.schema, "faro-pi-run-status/1");
	assert.equal(s.run_id, "ok-1");
	assert.equal(s.state, "completed");
	assert.deepEqual(s.child_exit, { code: 0, signal: null });
	assert.equal(s.collection, "complete");
	assert.equal(s.evidence_sealed, true);
	assert.ok(Array.isArray(s.unknown));
	assert.ok(Date.parse(s.started_at) <= Date.parse(s.ended_at));
	assert.deepEqual(readdirSync(r.out).filter((f) => f.includes(".tmp")), []);
	assert.equal(verifySeal(r.out).ok, true, "the status file lives outside the seal");
	// unknown stays unknown: nothing observed the wire, so no provider-call count is claimed
	assert.ok(s.unknown.includes("provider_http_attempts"));
	assert.ok(!("provider_http_attempts" in s.telemetry));
	assert.equal(s.telemetry.stdout_bytes, statSize(r, "pi-events.jsonl"));
});
const statSize = (r, f) => statSync(join(r.out, f)).size;

test("stream and drain: large output reaches the files complete, child close is awaited", async () => {
	const r = await run(manifest("big-1", "MODE:big"));
	const said = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 } } });
	assert.equal(statSize(r, "pi-events.jsonl"), 3000 * (JSON.stringify({ type: "x", pad: "p".repeat(1000) }).length + 1) + said.length + 1);
	assert.equal(statSize(r, "pi-stderr.txt"), 200000);
	assert.equal(statusOf(r).state, "completed");
});

test("an incomplete last line is preserved and the run is recorded as partial", async () => {
	const r = await run(manifest("part-1", "MODE:partial"));
	assert.ok(readFileSync(join(r.out, "pi-events.jsonl"), "utf8").endsWith('{"type":"agent_en'));
	const s = statusOf(r);
	assert.equal(s.state, "partial");
	assert.equal(s.collection, "partial");
	assert.equal(s.evidence_sealed, true);
	// private-data mode keeps no content, but still says the tail was cut
	const d = await run(manifest("part-2", "MODE:partial", { instrumentation: { observer: false, rusage: false, tap: false, native_content: "drop" } }));
	const last = readFileSync(join(d.out, "pi-events.jsonl"), "utf8").trim().split("\n").pop();
	assert.deepEqual(JSON.parse(last), { type: "partial_line", bytes: '{"type":"agent_en'.length });
	assert.equal(statusOf(d).state, "partial");
});

test("an explicit wall limit ends the run as partial; an infrastructure-free nonzero exit is not model_failed without evidence", async () => {
	const r = await run(manifest("slow-1", "MODE:slow", { limits: { wall_ms: 400, kill_grace_ms: 3000 } }));
	const s = statusOf(r);
	assert.equal(s.state, "partial");
	assert.equal(s.child_exit.signal, "SIGTERM");
	assert.equal(s.collection, "complete");
	// nonzero exit, no provider call observed at all: the model never produced a result, so this is not a model failure
	const f = await run(manifest("fail-1", "MODE:fail"));
	assert.equal(statusOf(f).state, "infra_failed");
	assert.deepEqual(statusOf(f).child_exit, { code: 1, signal: null });
});

test("classification: a model's completed negative result is never infra_failed", () => {
	const rec = (status, calls = [], pi = []) => ({ status, provider_calls: { calls }, errors: { pi_messages: pi } });
	const ok = { status: 200, outcome: "complete" };
	assert.equal(classifyState(rec("completed", [ok]), "complete"), "completed");
	assert.equal(classifyState(rec("completed_after_errors", [{ status: 429, outcome: "http_error" }, ok]), "complete"), "completed");
	assert.equal(classifyState(rec("ended_in_error", [ok]), "complete"), "model_failed");
	assert.equal(classifyState(rec("ended_in_error", [ok, { status: 503, outcome: "http_error" }]), "complete"), "infra_failed");
	assert.equal(classifyState(rec("ended_in_error", [ok], [{ stopReason: "error" }]), "complete"), "infra_failed");
	assert.equal(classifyState(rec("ended_in_error", []), "complete"), "infra_failed");
	assert.equal(classifyState(rec("refused"), "complete"), "infra_failed");
	assert.equal(classifyState(rec("failed_to_start"), "complete"), "infra_failed");
	assert.equal(classifyState(rec("interrupted", [ok]), "complete"), "partial");
	assert.equal(classifyState(rec("completed", [ok]), "partial"), "partial");
	assert.equal(classifyState(null, "failed"), "infra_failed");
});

test("only a named success is completed", () => {
	const rec = (status) => ({ status, provider_calls: { calls: [] }, errors: {} });
	assert.equal(classifyState(rec("no_provider_call"), "complete"), "infra_failed");
	assert.equal(classifyState(rec("exited_unobserved"), "complete"), "partial");
	assert.equal(classifyState(rec("ended_without_exit_record"), "complete"), "partial");
	assert.equal(classifyState(rec("a-word-from-the-future"), "complete"), "partial");
	assert.equal(outcomeOf("infra_failed", "refused"), "refused");
	assert.equal(outcomeOf("infra_failed", "failed_to_start"), "unavailable");
	assert.equal(outcomeOf("infra_failed", "no_provider_call"), "unavailable");
	assert.equal(outcomeOf("partial", "interrupted"), "interrupted");
	assert.equal(outcomeOf("infra_failed", "ended_in_error"), "failed");
	assert.equal(outcomeOf("infra_failed", null), "unknown");
	assert.equal(outcomeOf("completed", "completed"), "completed");
	assert.equal(outcomeOf("partial", "completed"), "partial");
	assert.equal(outcomeOf("model_failed", "a-word-from-the-future"), "failed");
});

test("half a CPU reading is unknown, not a smaller number", () => {
	const o = (v) => ({ v, p: v === null ? "unavailable" : "observed" });
	const { telemetry, unknown } = buildTelemetry({ resources: { user_cpu_ms: o(7), system_cpu_ms: o(null) } }, {});
	assert.ok(!("cpu_ms" in telemetry) && unknown.includes("cpu_ms"));
});

test("a limit that is not a number is an error, not silently no limit", () => {
	assert.deepEqual(validateLimits({}), []);
	assert.deepEqual(validateLimits({ limits: { wall_ms: 1000 } }), []);
	assert.equal(validateLimits({ limits: { wall_ms: "60000" } }).length, 1);
	assert.equal(validateLimits({ limits: { kill_grace_ms: 0 } }).length, 1);
});

test("outcome, audit and seal hash are written only when given", () => {
	const given = buildRunStatus({ record: null, outcome: "unknown", audit: null, sealSha256: "ab" });
	assert.deepEqual([given.outcome, given.audit, given.seal_sha256], ["unknown", null, "ab"]);
	const none = buildRunStatus({ record: null });
	for (const k of ["outcome", "audit", "seal_sha256"]) assert.ok(!(k in none), k);
});

test("the status file is never written through a link left at its temporary name", () => {
	const dir = tmp();
	const target = join(tmp(), "outside");
	writeFileSync(target, "untouched");
	symlinkSync(target, join(dir, ".harness-run-status.json.tmp"));
	writeStatusAtomic(dir, { a: 1 });
	assert.equal(readFileSync(target, "utf8"), "untouched");
	assert.ok(lstatSync(join(dir, "harness-run-status.json")).isFile());
});

test("a refused run still gets a terminal status, with no child", async () => {
	const r = await run(manifest("ref-1", "MODE:ok", { participant: { route: "anthropic-subscription-oauth", model: "m", effort: "off" }, billing: { allowed_classes: ["subscription"] } }));
	assert.equal(r.status, "refused");
	const s = statusOf(r);
	assert.equal(s.state, "infra_failed");
	assert.equal(s.child_exit, null);
	assert.ok(!s.unknown.includes("child_exit"), "no process was started: that is known, not unknown");
});

test("a controller error after the result directory exists still leaves a terminal status", async () => {
	const outRoot = tmp();
	const busy = tmp();
	writeFileSync(join(busy, "occupied"), "x");
	await assert.rejects(() => run(manifest("crash-1", "MODE:ok", { task: { prompt: "MODE:ok", workdir: busy } }), { outRoot }), /absent or empty/);
	const s = JSON.parse(readFileSync(join(outRoot, "crash-1", "harness-run-status.json"), "utf8"));
	assert.equal(s.state, "infra_failed");
	assert.equal(s.collection, "failed");
	assert.equal(s.evidence_sealed, false);
	assert.equal(s.child_exit, null);
});

test("routes are explicit: an unknown route fails loudly and creates nothing", async () => {
	const outRoot = tmp();
	await assert.rejects(() => run(manifest("bad-1", "MODE:ok", { participant: { route: "no-such-route", model: "m", effort: "off" } }), { outRoot }), /unknown route/);
	assert.equal(existsSync(join(outRoot, "bad-1")), false);
	assert.throws(() => preflight(manifest("bad-2", "p", { participant: { route: "no-such-route", model: "m", effort: "off" } }), { env: {} }), /unknown route/);
});

test("the exact model is passed through and recorded, no substitution", async () => {
	const r = await run(manifest("model-1", "MODE:probe"));
	const ev = JSON.parse(readFileSync(join(r.out, "pi-events.jsonl"), "utf8").trim());
	assert.equal(ev.model_arg, "faro-mock-openai/m-test");
	assert.ok(JSON.parse(readFileSync(join(r.out, "launch.json"), "utf8")).argv.includes("faro-mock-openai/m-test"));
});

// ---------------------------------------------------------------- credentials
const CANARY = "sk-proj-" + "Zq7".repeat(14);
const hostedManifest = (id) => manifest(id, "MODE:probe", { participant: { route: "openai-api", model: "m-hosted", effort: "off" }, billing: { allowed_classes: ["metered_api"], spend_authorized: true }, endpoint: undefined });
const allFiles = (d) => readdirSync(d, { recursive: true }).map((f) => join(d, String(f))).filter((p) => statSync(p).isFile());

test("hosted credential: delivered only as a per-run env variable; names and presence are recorded, never the value", () => {
	const outRoot = tmp();
	const mf = join(tmp(), "m.json");
	writeFileSync(mf, JSON.stringify(hostedManifest("sec-1")));
	const authFile = join(tmp(), "auth.json"); // a stored key must NOT be delivered either
	writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "stored-" + CANARY } }));
	const r = spawnSync(process.execPath, [BIN, "run", mf, "--out", outRoot, "--pi-home", fakePiHome(), "--auth-file", authFile], { encoding: "utf8", env: { PATH: process.env.PATH, OPENAI_API_KEY: CANARY } });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const bundle = join(outRoot, "sec-1");
	const blob = [r.stdout, r.stderr, ...allFiles(bundle).map((p) => readFileSync(p, "utf8"))].join("\n");
	assert.ok(!blob.includes(CANARY), "secret value leaked into a record, event log or stdout");
	assert.ok(!blob.includes("stored-"), "stored credential value leaked");
	const ev = JSON.parse(readFileSync(join(bundle, "pi-events.jsonl"), "utf8").trim());
	assert.equal(ev.has_key, true, "the variable reached Pi");
	assert.equal(ev.auth_in_agent_dir, false, "no auth file is placed in the agent directory");
	const ctl = readFileSync(join(bundle, "controller.chain.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const cred = ctl.find((e) => e.kind === "credential_delivery");
	assert.deepEqual(cred.env_names, ["OPENAI_API_KEY"]);
	assert.deepEqual(cred.present, { OPENAI_API_KEY: true });
	assert.equal(cred.file_delivery, false);
	assert.equal(JSON.parse(readFileSync(join(bundle, "harness-run-status.json"), "utf8")).evidence_sealed, true);
});

test("credential delivery: a stored key is not enough, and OAuth routes have no permitted delivery and are refused", () => {
	const d = tmp();
	const key = join(d, "key.json");
	writeFileSync(key, JSON.stringify({ openai: { type: "api_key", key: "x" }, "openai-codex": { type: "oauth", access: "x" } }));
	const m = hostedManifest("pf-1");
	const failed = (mm, o) => preflight(mm, { env: {}, ...o }).checks.filter((c) => !c.ok).map((c) => c.id);
	assert.deepEqual(failed(m, { authFile: key }), ["credential.type"]);
	assert.deepEqual(failed(m, { env: { OPENAI_API_KEY: "x" } }), []);
	const oauthM = { ...m, participant: { route: "openai-codex-subscription", model: "m", effort: "off" }, billing: { allowed_classes: ["subscription"], operator_attestations: ["openai-codex-third-party-client-permitted", "subscription-overage-disabled"] } };
	assert.ok(failed(oauthM, { authFile: key }).includes("credential.delivery"));
	assert.equal(authShape(key).providers.openai.type, "api_key");
});
