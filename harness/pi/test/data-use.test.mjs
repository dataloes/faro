// node --test harness/pi/test/data-use.test.mjs
// Experiment-level data-use classification, so nothing reaches a route that may train on it without permission:
// TRAINING_PERMITTED | TRAINING_PROHIBITED (default when absent).
// Offline: a fake Pi, no provider, no network, no credential value.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classificationOf, dataUseCheck, isLoopback } from "../lib/data-use.mjs";
import { preflight, runManifest, validateManifest } from "../lib/runner.mjs";

const ROUTES = JSON.parse(readFileSync(join(import.meta.dirname, "..", "routes", "routes.json"), "utf8")).routes;
const PERMITTED = { classification: "TRAINING_PERMITTED" };
const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-du-"));
const FAKE_PI = `process.stdout.write('{"type":"agent_start"}\\n{"type":"message_end","message":{"role":"assistant","stopReason":"stop","usage":{"input":1,"output":1}}}\\n{"type":"agent_end"}\\n');`;
const piHome = () => {
	const home = tmp();
	mkdirSync(join(home, "packages/coding-agent/dist/bundle"), { recursive: true });
	writeFileSync(join(home, "packages/coding-agent/dist/bundle/cli.js"), FAKE_PI);
	return home;
};
const mock = (run_id, over = {}) => ({ schema: "faro.pi.manifest/v1", run_id, participant: { route: "mock-openai", model: "m-test", effort: "off" }, task: { prompt: "p", tools: ["read"] }, billing: { allowed_classes: ["simulated"] }, endpoint: { base_url: "http://127.0.0.1:9" }, instrumentation: { observer: false, rusage: false, tap: false }, ...over });
// The Muse route as the B2 template declares it, with the overage attestation a named operator would add (a dummy key value, not a secret).
const muse = (data_use) => ({ schema: "faro.pi.manifest/v1", run_id: "du-muse", participant: { route: "opencode-go-plan", model: "muse-ember-1.1-free", effort: "high" }, task: { prompt: "p" }, billing: { allowed_classes: ["subscription"], operator_attestations: ["subscription-overage-disabled"] }, ...(data_use ? { data_use } : {}) });
const KEY = { OPENCODE_API_KEY: "dummy-value-not-a-secret" };
const failedIds = (m, env) => preflight(m, { env }).checks.filter((c) => !c.ok).map((c) => c.id);

test("route table: every route names data_use.training; only mock and local are none_verified; the free Go route may train", () => {
	for (const [id, r] of Object.entries(ROUTES)) assert.ok(["none_verified", "may_train", "unverified"].includes(r.data_use?.training), `${id} has no valid data_use.training`);
	assert.deepEqual(Object.keys(ROUTES).filter((id) => ROUTES[id].data_use.training === "none_verified").sort(), ["local-llamacpp", "mock-anthropic", "mock-openai"]);
	assert.equal(ROUTES["opencode-go-plan"].data_use.training, "may_train");
	for (const id of ["minimax-plan", "openai-api", "anthropic-api", "openai-chatgpt-signin", "claude-code-native", "codex-sdk-native"]) assert.equal(ROUTES[id].data_use.training, "unverified", id);
});

test("absent classification means TRAINING_PROHIBITED and refuses a may_train route before anything starts", () => {
	assert.equal(classificationOf(muse()), "TRAINING_PROHIBITED");
	assert.deepEqual(failedIds(muse(), KEY), ["data_use.training"]);
	const c = preflight(muse(), { env: KEY }).checks.find((x) => x.id === "data_use.training");
	assert.match(c.detail, /TRAINING_PROHIBITED/);
	assert.match(c.detail, /may_train|verified/);
	assert.deepEqual(failedIds(muse({ classification: "TRAINING_PROHIBITED" }), KEY), ["data_use.training"], "stated and absent behave the same");
});

test("an unverified route (subscription or paid) is refused under the default too: payment is not proof", () => {
	const mm = { schema: "faro.pi.manifest/v1", run_id: "du-mm", participant: { route: "minimax-plan", model: "MiniMax-M4", effort: "high" }, task: { prompt: "p" }, billing: { allowed_classes: ["subscription"], operator_attestations: ["subscription-overage-disabled"] } };
	assert.deepEqual(failedIds(mm, { MINIMAX_API_KEY: "dummy-value-not-a-secret" }), ["data_use.training"]);
	assert.deepEqual(failedIds({ ...mm, data_use: PERMITTED }, { MINIMAX_API_KEY: "dummy-value-not-a-secret" }), []);
});

test("TRAINING_PERMITTED allows the may_train route", () => {
	assert.deepEqual(failedIds(muse(PERMITTED), KEY), []);
});

test("a none_verified route (mock) passes under the default", () => {
	assert.deepEqual(failedIds(mock("du-mock"), {}), []);
	assert.deepEqual(failedIds(mock("du-mock", { data_use: PERMITTED }), {}), []);
});

test("an unknown classification value is refused by validateManifest and by preflight", () => {
	const bad = mock("du-bad", { data_use: { classification: "TRAINING_MAYBE" } });
	assert.ok(validateManifest(bad).some((e) => e.startsWith("data_use.classification")));
	assert.deepEqual(failedIds(bad, {}), ["data_use.training"]);
	assert.equal(dataUseCheck(mock("x"), "mystery").ok, false, "an unknown route value fails closed");
	assert.deepEqual(validateManifest(mock("du-ok", { data_use: PERMITTED })), []);
	assert.deepEqual(validateManifest(mock("du-absent")), []);
});

test("refused run: infra_failed, nothing started, classification and route value recorded", async () => {
	const r = await runManifest(muse(), { piHome: piHome(), outRoot: tmp() });
	assert.equal(r.state, "infra_failed");
	const s = JSON.parse(readFileSync(join(r.out, "harness-run-status.json"), "utf8"));
	assert.deepEqual(Object.keys(s).sort(), ["audit", "child_exit", "collection", "ended_at", "evidence_sealed", "outcome", "run_id", "schema", "seal_sha256", "started_at", "state", "telemetry", "unknown"]);
	assert.equal(s.child_exit, null);
	assert.deepEqual(s.telemetry.data_use, { classification: "TRAINING_PROHIBITED", route_training: "may_train" });
	const rec = JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8"));
	assert.equal(rec.status, "refused");
	assert.deepEqual(rec.data_use, { classification: "TRAINING_PROHIBITED", route_training: "may_train" });
	assert.ok(rec.preflight.checks.some((c) => c.id === "data_use.training" && c.ok === false));
});

test("a permitted run on a mock route completes and records the classification in the record and the status telemetry", async () => {
	const r = await runManifest(mock("du-run", { task: { prompt: "MODE:ok", tools: ["read"] }, data_use: PERMITTED }), { piHome: piHome(), outRoot: tmp() });
	assert.equal(r.state, "completed");
	const s = JSON.parse(readFileSync(join(r.out, "harness-run-status.json"), "utf8"));
	assert.deepEqual(s.telemetry.data_use, { classification: "TRAINING_PERMITTED", route_training: "none_verified" });
	assert.deepEqual(JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8")).data_use, s.telemetry.data_use);
});

test("local means local: under the default a mock or local route needs a loopback address", () => {
	const at = (kind, baseUrl, m = {}) => dataUseCheck(m, "none_verified", { kind, baseUrl });
	for (const kind of ["local", "mock"]) {
		for (const u of ["http://127.0.0.1:8080", "http://127.8.8.8", "http://[::1]:1", "http://localhost:1"]) {
			assert.equal(at(kind, u).ok, true, u);
			assert.match(at(kind, u).detail, /what a program behind this address does with the data is not observed/);
		}
		for (const u of ["https://api.example.com", "http://127.0.0.1.example.com", "http://user@example.com#127.0.0.1", "http://0.0.0.0:1", "http://localhost.example.com", "not an address", undefined]) {
			assert.equal(at(kind, u).ok, false, `${u}`);
			assert.equal(at(kind, u, { data_use: PERMITTED }).ok, true, `permitted ${u}`);
		}
		const d = at(kind, "http://someone:pw@example.com:81/path?q=1").detail;
		assert.match(d, /'example\.com'/);
		assert.doesNotMatch(d, /someone|pw|81|path|q=1/);
	}
	assert.equal(at("hosted", "https://api.example.com").ok, true, "hosted routes are unchanged");
	assert.equal(isLoopback("localhost:1"), false, "no scheme, no host");
});

test("the route table carries no private history", () => {
	const strings = [];
	const walk = (v) => (typeof v === "string" ? strings.push(v) : v && typeof v === "object" && Object.entries(v).forEach(([k, x]) => (strings.push(k), walk(x))));
	walk(JSON.parse(readFileSync(join(import.meta.dirname, "..", "routes", "routes.json"), "utf8")));
	assert.deepEqual(strings.filter((s) => /\bD-\d{3}\b|\bOwner\b|\blab\b/.test(s)), []);
});
