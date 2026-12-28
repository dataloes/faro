// node --test harness/pi/test/pi-models.test.mjs
// manifest.pi_models: a models.json the runner writes into the run's own agent dir (hosted routes). Offline, fake Pi, dummy key values.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runManifest, validateManifest } from "../lib/runner.mjs";

const ROOT = join(import.meta.dirname, "..", "examples");
const tpl = (f) => ({ ...JSON.parse(readFileSync(join(ROOT, f), "utf8")), run_id: "pm-1", task: { prompt: "p" } });
const deepseek = () => tpl("deepseek-flash-high.manifest.json");
const m4 = () => tpl("minimax-m4-high.manifest.json");
const prov = (m) => m.pi_models.providers.minimax;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const refused = (m, re) => {
	const errs = validateManifest(m);
	assert.ok(errs.some((x) => re.test(x)), `expected an error matching ${re}, got ${JSON.stringify(errs)}`);
};
const clone = (o) => JSON.parse(JSON.stringify(o));

test("the DeepSeek template carries a pi_models entry with the catalog values; cost is zero (a subscription, not a price)", () => {
	const m = deepseek();
	assert.deepEqual(validateManifest(m), []);
	assert.deepEqual(Object.keys(m.pi_models), ["providers"]);
	const e = prov(m).models[0];
	assert.equal(e.id, "DeepSeek-Flash");
	assert.equal(e.name, "DeepSeek V4.1 Flash 1214");
	assert.equal(e.reasoning, true);
	assert.equal(e.contextWindow, 1000000);
	assert.equal(e.maxTokens, 393216);
	assert.deepEqual(e.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(e.thinkingLevelMap.high, "high");
	assert.equal(e.thinkingLevelMap.low, "low");
	assert.equal(e.thinkingLevelMap.max, "max");
	assert.deepEqual(e.compat, { forceAdaptiveThinking: true });
	assert.match(m.pi_models_note, /subscription, not a price/);
	assert.equal(prov(m).apiKey, "$MINIMAX_API_KEY", "a variable NAME only");
});

test("the M4 template carries its custom seat entry exactly", () => {
	const m = m4();
	assert.deepEqual(validateManifest(m), []);
	assert.deepEqual(m.pi_models, {
		providers: {
			minimax: {
				baseUrl: "https://api.minimax.io/anthropic",
				api: "anthropic-messages",
				apiKey: "$MINIMAX_API_KEY",
				models: [{ id: "MiniMax-M4", name: "MiniMax M4", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 524288, maxTokens: 131072 }],
			},
		},
	});
	assert.match(m.pi_models_note, /custom models\.json entry/);
});

test("manifests without pi_models are unchanged (the field is optional)", () => {
	const m = deepseek();
	delete m.pi_models;
	assert.deepEqual(validateManifest(m), []);
});

test("refused: the manifest model is not among the written entries (no silent Pi fallback)", () => {
	const m = deepseek();
	m.participant.model = "DeepSeek-Flash-Other";
	refused(m, /not among the models written/);
});

test("refused: wrong provider, foreign baseUrl, foreign api, extra top-level key, not an object, empty models", () => {
	let m = deepseek();
	m.pi_models.providers = { other: prov(m) };
	refused(m, /exactly the route's Pi provider/);
	m = deepseek();
	prov(m).baseUrl = "https://example.invalid/anthropic";
	refused(m, /baseUrl must equal the route's upstream/);
	m = deepseek();
	prov(m).models[0].baseUrl = "https://example.invalid/anthropic";
	refused(m, /models\[0\]\.baseUrl/);
	m = deepseek();
	prov(m).api = "openai-completions";
	refused(m, /api must equal/);
	m = deepseek();
	m.pi_models.modelOverrides = {};
	refused(m, /nothing else/);
	m = deepseek();
	m.pi_models = "x";
	refused(m, /nothing else/);
	m = deepseek();
	prov(m).models = [];
	refused(m, /non-empty list/);
});

test("refused: any field outside the allow-list (headers, samplingParams, command-style keys) on provider or model", () => {
	let m = deepseek();
	prov(m).headers = { authorization: "Bearer x" };
	refused(m, /provider field "headers"/);
	m = deepseek();
	prov(m).models[0].headers = { "x-api-key": "x" };
	refused(m, /models\[0\]\.headers is not allowed/);
	m = deepseek();
	prov(m).models[0].samplingParams = { temperature: 1 };
	refused(m, /samplingParams is not allowed/);
});

test("refused: apiKey as a literal value, another variable, or a command; allowed only as the route's own $NAME or ${NAME}", () => {
	for (const bad of ["literal-value-123", "$OTHER_PROVIDER_KEY", "!cat /etc/passwd", "$MINIMAX_API_KEY_X"]) {
		const m = deepseek();
		prov(m).apiKey = bad;
		refused(m, /environment-variable NAME/);
	}
	const ok = deepseek();
	prov(ok).apiKey = "${MINIMAX_API_KEY}";
	assert.deepEqual(validateManifest(ok), []);
});

test("refused: a secret-looking string anywhere (name, id, a value in thinkingLevelMap), and a nonsensical field type", () => {
	let m = deepseek();
	prov(m).models[0].name = "sk-ant-api03-" + "A".repeat(40);
	refused(m, /look like a secret/);
	m = deepseek();
	prov(m).models[0].name = "A".repeat(40);
	refused(m, /look like a secret/);
	m = deepseek();
	prov(m).models[0].name = `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)}`;
	refused(m, /look like a secret/);
	for (const [k, v, re] of [["contextWindow", -1, /contextWindow/], ["maxTokens", 1.5, /maxTokens/], ["reasoning", "yes", /reasoning/], ["input", ["audio"], /input/], ["cost", { input: 1 }, /cost/], ["cost", { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 }, /cost/], ["thinkingLevelMap", { ultra: "x" }, /thinkingLevelMap/], ["compat", { forceAdaptiveThinking: "yes" }, /compat/]]) {
		m = deepseek();
		prov(m).models[0][k] = v;
		refused(m, re);
	}
});

test("refused: pi_models on a mock route (those get a runner-built models.json)", () => {
	const m = { schema: "faro.pi.manifest/v1", run_id: "pm-2", participant: { route: "mock-openai", model: "m", effort: "off" }, task: { prompt: "p" }, billing: { allowed_classes: ["simulated"] }, pi_models: { providers: { "faro-mock-openai": { models: [{ id: "m" }] } } } };
	refused(m, /only a hosted route/);
});

// ---- run with a fake Pi: it reports what it finds in its agent dir, as a JSON event
const FAKE_PI = `
const fs = require("node:fs");
const i = process.argv.indexOf("--agent-dir");
const dir = process.argv[i + 1];
const p = dir + "/models.json";
const ev = { type: "fake_models_seen", exists: fs.existsSync(p) };
if (ev.exists) { ev.mode = (fs.statSync(p).mode & 0o777).toString(8); ev.text = fs.readFileSync(p, "utf8"); }
ev.has_auth = fs.existsSync(dir + "/auth.json");
ev.key_in_env = !!process.env.MINIMAX_API_KEY;
process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n" + JSON.stringify(ev) + "\\n" + JSON.stringify({ type: "agent_end" }) + "\\n");
`;
async function fakeRun(manifest) {
	const piHome = mkdtempSync(join(os.tmpdir(), "faro-pi-home-"));
	mkdirSync(join(piHome, "packages/coding-agent/dist/bundle"), { recursive: true });
	writeFileSync(join(piHome, "packages/coding-agent/dist/bundle/cli.js"), FAKE_PI);
	const m = { ...manifest, billing: { ...manifest.billing, operator_attestations: ["subscription-overage-disabled"] }, instrumentation: { observer: false, rusage: false, tap: false } };
	const saved = process.env.MINIMAX_API_KEY;
	process.env.MINIMAX_API_KEY = "dummy-value-not-a-secret";
	try {
		return await runManifest(m, { piHome, outRoot: mkdtempSync(join(os.tmpdir(), "faro-pi-out-")) });
	} finally {
		if (saved === undefined) delete process.env.MINIMAX_API_KEY;
		else process.env.MINIMAX_API_KEY = saved;
	}
}
const seen = (r) => readFileSync(join(r.out, "pi-events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "fake_models_seen");

test("run: Pi sees models.json in its agent dir (mode 600, no auth file, no key value in it); hash recorded in launch.json and the run record", async () => {
	const man = { ...deepseek(), run_id: "pm-run-1" };
	const r = await fakeRun(man);
	assert.equal(r.sealed, true, JSON.stringify(r));
	const ev = seen(r);
	assert.equal(ev.exists, true);
	assert.equal(ev.mode, "600");
	assert.equal(ev.has_auth, false);
	assert.equal(ev.key_in_env, true, "the key reaches Pi as the route's variable only");
	assert.deepEqual(JSON.parse(ev.text), man.pi_models);
	assert.ok(!ev.text.includes("dummy-value-not-a-secret"), "no credential value in the file");
	const launch = JSON.parse(readFileSync(join(r.out, "launch.json"), "utf8"));
	assert.equal(launch.models_json_sha256, sha(Buffer.from(ev.text)));
	assert.deepEqual(launch.models_json, man.pi_models);
	const rec = JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8"));
	assert.equal(rec.participant.config.models_json.v.sha256, launch.models_json_sha256);
	assert.deepEqual(rec.participant.config.models_json.v.model_ids, ["DeepSeek-Flash"]);
});

test("run: without pi_models the agent dir has no models.json and the record says so", async () => {
	const man = { ...deepseek(), run_id: "pm-run-2" };
	delete man.pi_models;
	const r = await fakeRun(man);
	assert.equal(seen(r).exists, false);
	const rec = JSON.parse(readFileSync(join(r.out, "run-record.json"), "utf8"));
	assert.equal(rec.participant.config.models_json.v, null);
	assert.equal(rec.participant.config.models_json.p, "inapplicable");
});

test("run: an unknown model with pi_models present is refused before anything is written", async () => {
	const man = { ...deepseek(), run_id: "pm-run-3" };
	man.participant = { ...man.participant, model: "DeepSeek-Flash-Typo" };
	await assert.rejects(fakeRun(man), /invalid manifest[\s\S]*not among the models written/);
});
