// node --test harness/pi/test/unit.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainLog, canonical, verifyChain } from "../lib/chainlog.mjs";
import { readGgufMetadata } from "../lib/local.mjs";
import { credentialClass, describeRawHeaders, scanForSecrets } from "../lib/redact.mjs";
import { authShape, preflight, validateManifest } from "../lib/runner.mjs";
import { ResponseFacts, callFailed, normalizeWireUsage, summarizeRequest, wireEffort, wireThinkingBudget } from "../lib/wire.mjs";

const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-test-"));
const MOCK = join(import.meta.dirname, "../../mock/serve.py");

test("runtime facts without a source tarball raise no deprecation", () => {
	const code = `import(${JSON.stringify(join(import.meta.dirname, "../lib/runner.mjs"))}).then((m) => m.runtimeFacts(${JSON.stringify(tmp())}))`;
	const env = { ...process.env };
	delete env.FARO_PI_SOURCE_TARBALL;
	const run = spawnSync(process.execPath, ["--throw-deprecation", "-e", code], { encoding: "utf8", env });
	assert.equal(run.status, 0, run.stderr);
});

test("chain log: append, verify, detect edits and truncation", () => {
	const d = tmp();
	const p = join(d, "c.jsonl");
	const c = new ChainLog(p);
	c.append({ kind: "a", x: 1 });
	c.append({ kind: "b", nested: { z: 1, a: [3, 2, 1] } });
	c.append({ kind: "c" });
	c.close();
	assert.deepEqual({ ok: true, n: 3 }, (({ ok, n }) => ({ ok, n }))(verifyChain(p)));
	const lines = readFileSync(p, "utf8").split("\n");
	writeFileSync(join(d, "edited.jsonl"), [lines[0], lines[1].replace('"z":1', '"z":2'), lines[2], ""].join("\n"));
	assert.equal(verifyChain(join(d, "edited.jsonl")).ok, false);
	writeFileSync(join(d, "dropped.jsonl"), [lines[0], lines[2], ""].join("\n"));
	assert.equal(verifyChain(join(d, "dropped.jsonl")).ok, false);
	writeFileSync(join(d, "cut.jsonl"), lines[0] + "\n" + lines[1].slice(0, 20));
	assert.equal(verifyChain(join(d, "cut.jsonl")).ok, false);
	// resuming an existing chain continues it
	const c2 = new ChainLog(p);
	c2.append({ kind: "d" });
	c2.close();
	assert.equal(verifyChain(p).n, 4);
});

test("chain log is accepted by FARO's own verifier (mp_chainlog)", () => {
	const p = join(tmp(), "c.jsonl");
	const c = new ChainLog(p);
	for (let i = 0; i < 5; i++) c.append({ kind: "k", i, text: "ünï©ode ✓" });
	c.close();
	const r = spawnSync("python3", [MOCK, "--verify-log", p], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /CHAIN OK 5 events/);
});

test("canonical JSON sorts keys recursively", () => {
	assert.equal(canonical({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
});

test("token classes: three wire dialects map to the same classes; absence stays null", () => {
	assert.deepEqual(normalizeWireUsage({ prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 7 } }), { style: "openai-chat", input_uncached: 40, cache_read: 80, cache_write: null, output: 30, reasoning: 7, input_uncached_is_derived: true });
	assert.deepEqual(normalizeWireUsage({ input_tokens: 40, cache_read_input_tokens: 80, cache_creation_input_tokens: 0, output_tokens: 30 }), { style: "anthropic", input_uncached: 40, cache_read: 80, cache_write: 0, output: 30, reasoning: null, input_uncached_is_derived: false });
	assert.deepEqual(normalizeWireUsage({ input_tokens: 120, output_tokens: 30, total_tokens: 150, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 7 } }), { style: "openai-responses", input_uncached: 40, cache_read: 80, cache_write: null, output: 30, reasoning: 7, input_uncached_is_derived: true });
	assert.equal(normalizeWireUsage(null), null);
	assert.equal(normalizeWireUsage(undefined), null);
	assert.equal(normalizeWireUsage({ prompt_tokens: 10, completion_tokens: 2 }).reasoning, null, "reasoning not reported != 0");
});

test("SSE facts: OpenAI stream with a malformed frame, Anthropic split usage, tool calls", () => {
	const f = new ResponseFacts();
	f.sse('data: {"id":"c1","model":"m","choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\ndata: {"id":"c1","cho');
	f.sse('ices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":""}}]},"finish_reason":"tool_calls"}]}\n\n');
	f.sse('data: {"broken":\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
	const r = f.end(true);
	assert.equal(r.frames, 5);
	assert.equal(r.malformed_frames, 1);
	assert.equal(r.done_marker, true);
	assert.equal(r.terminal_event, true);
	assert.deepEqual(r.models, ["m"]);
	assert.deepEqual(r.tool_calls, [{ id: "call_1", name: "read" }]);
	assert.deepEqual(r.usage, { prompt_tokens: 5, completion_tokens: 1 });
	const a = new ResponseFacts();
	a.sse('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-x","usage":{"input_tokens":9,"cache_read_input_tokens":3,"output_tokens":0}}}\n\n');
	a.sse('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"bash","input":{}}}\n\n');
	a.sse('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}\n\n');
	assert.equal(a.terminal_event, false, "no message_stop yet: a close here would be a cancellation");
	a.sse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
	assert.equal(a.terminal_event, true);
	const ra = a.end(true);
	assert.deepEqual(ra.usage, { input_tokens: 9, cache_read_input_tokens: 3, output_tokens: 12 });
	assert.deepEqual(ra.tool_calls, [{ id: "toolu_1", name: "bash" }]);
	assert.deepEqual(ra.finish, ["tool_use"]);
	// Responses-style stream: usage, model, tool call and the echoed effort come from the response object
	const o = new ResponseFacts();
	o.sse('data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-x","status":"in_progress","reasoning":{"effort":"high"}}}\n\n');
	o.sse('data: {"type":"response.output_item.added","item":{"type":"function_call","call_id":"call_9","name":"read"}}\n\n');
	o.sse('data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-x-2026-11-01","status":"completed","service_tier":"default","reasoning":{"effort":"high"},"usage":{"input_tokens":50,"output_tokens":9,"input_tokens_details":{"cached_tokens":20},"output_tokens_details":{"reasoning_tokens":4}}}}\n\n');
	assert.equal(o.terminal_event, true);
	const ro = o.end(true);
	assert.deepEqual(ro.models, ["gpt-x", "gpt-x-2026-11-01"]);
	assert.deepEqual(ro.effort_echoed, ["high"]);
	assert.deepEqual(ro.tool_calls, [{ id: "call_9", name: "read" }]);
	assert.deepEqual(ro.service_tiers, ["default"]);
	assert.equal(normalizeWireUsage(ro.usage).input_uncached, 30);
});

test("request summary and effort extraction across dialects", () => {
	assert.equal(wireEffort(summarizeRequest({ model: "m", reasoning_effort: "high" }).effort_fields), "high");
	assert.equal(wireEffort(summarizeRequest({ model: "m", reasoning: { effort: "low" } }).effort_fields), "low");
	assert.equal(wireEffort(summarizeRequest({ model: "m", output_config: { effort: "medium" }, thinking: { type: "adaptive" } }).effort_fields), "medium");
	const b = summarizeRequest({ model: "m", thinking: { type: "enabled", budget_tokens: 8192 } }).effort_fields;
	assert.equal(wireEffort(b), null);
	assert.equal(wireThinkingBudget(b), 8192);
	assert.deepEqual(summarizeRequest({ tools: [{ type: "function", function: { name: "read" } }, { name: "bash" }] }).tool_names, ["read", "bash"]);
	assert.equal(callFailed({ status: 200, outcome: "complete", malformed_frames: 1 }), true);
	assert.equal(callFailed({ status: 200, outcome: "complete", malformed_frames: 0 }), false);
	assert.equal(callFailed({ status: 429, outcome: "complete" }), true);
});

test("credentials are reduced to a class; header values of credentials never survive", () => {
	const fake = "sk-ant-oat01-" + "A".repeat(40);
	assert.deepEqual(credentialClass(`Bearer ${fake}`), { scheme: "bearer", cls: "anthropic-oauth-access-token", len: fake.length });
	// built at runtime so that no credential-shaped literal sits in the repository
	assert.equal(credentialClass(`Bearer ${["eyJhbGciOi", "eyJzdWIiOi", "sig"].join(".")}`).cls, "jwt");
	assert.equal(credentialClass("xai-" + "b".repeat(30)).cls, "xai-api-key");
	const d = describeRawHeaders(["Authorization", `Bearer ${fake}`, "x-api-key", "sk-ant-api03-" + "Z".repeat(30), "Content-Type", "application/json", "Cookie", "session=topsecret", "chatgpt-account-id", "acct_123"]);
	const text = JSON.stringify(d);
	assert.ok(!text.includes(fake) && !text.includes("ZZZZ") && !text.includes("topsecret") && !text.includes("acct_123"));
	assert.deepEqual(d.names, ["authorization", "chatgpt-account-id", "content-type", "cookie", "x-api-key"]);
	assert.equal(d.values["content-type"], "application/json");
});

test("secret scan: planted credentials are found and reported without their text", () => {
	const d = tmp();
	writeFileSync(join(d, "clean.json"), JSON.stringify({ apiKey: "mock-not-a-secret", sha: "a".repeat(64) }));
	assert.deepEqual(scanForSecrets(d, { env: {} }).findings, []);
	const fake = "sk-ant-api03-" + "Q".repeat(48);
	writeFileSync(join(d, "leak.txt"), `header: Bearer ${fake}\n`);
	const ambient = "s3cr3t-ambient-value-123456";
	writeFileSync(join(d, "leak2.txt"), `x=${ambient}`);
	const r = scanForSecrets(d, { env: { MY_API_TOKEN: ambient } });
	assert.ok(r.findings.some((f) => f.file === "leak.txt" && f.kind === "pattern:anthropic-key"));
	assert.ok(r.findings.some((f) => f.file === "leak2.txt" && f.kind === "ambient-env-value:MY_API_TOKEN"));
	assert.ok(!JSON.stringify(r).includes(fake) && !JSON.stringify(r).includes(ambient));
});

const base = { schema: "faro.pi.manifest/v1", run_id: "t", data_use: { classification: "TRAINING_PERMITTED" }, participant: { route: "mock-openai", model: "m", effort: "off" }, task: { prompt: "p" }, billing: { allowed_classes: ["simulated"] } };
const withP = (p, b) => ({ ...base, participant: { ...base.participant, ...p }, billing: { ...base.billing, ...b } });
test("manifest validation rejects fuzzy or incomplete input", () => {
	assert.deepEqual(validateManifest(base), []);
	assert.ok(validateManifest(withP({ route: "nope" })).length);
	assert.ok(validateManifest(withP({ effort: "turbo" })).length);
	assert.ok(validateManifest({ ...base, billing: {} }).length);
});
test("preflight: billing classes, spend authorization, credential type, blocked and attested routes", () => {
	const d = tmp();
	const oauth = join(d, "oauth.json");
	const key = join(d, "key.json");
	writeFileSync(oauth, JSON.stringify({ "openai-codex": { type: "oauth", access: "x" }, xai: { type: "oauth", access: "x" }, anthropic: { type: "oauth", access: "x" } }));
	writeFileSync(key, JSON.stringify({ "openai-codex": { type: "api_key", key: "x" }, openai: { type: "api_key", key: "x" } }));
	// credential.delivery (OAuth sign-ins have no permitted delivery) is covered in run-status.test.mjs; here it is set aside
	const failed = (m, o) => preflight(m, { env: {}, ...o }).checks.filter((c) => !c.ok && c.id !== "credential.delivery").map((c) => c.id);
	const CODEX = "openai-codex-third-party-client-permitted";
	const XAI = "xai-subscription-third-party-permitted";
	const NO_OVERAGE = "subscription-overage-disabled";
	const sub = (route, att = []) => withP({ route }, { allowed_classes: ["subscription"], operator_attestations: att });
	assert.deepEqual(failed(base), []);
	// Codex backend: Pi reuses the Codex CLI client id -> operator attestation; plus the overage guard
	assert.deepEqual(failed(sub("openai-codex-subscription"), { authFile: oauth }), ["route.attestation", "billing.overage_guard"]);
	assert.deepEqual(failed(sub("openai-codex-subscription", [CODEX]), { authFile: oauth }), ["billing.overage_guard"]);
	assert.deepEqual(failed(sub("openai-codex-subscription", [CODEX, NO_OVERAGE]), { authFile: oauth }), []);
	assert.deepEqual(failed(sub("openai-codex-subscription", [CODEX, NO_OVERAGE]), { authFile: key }), ["credential.type"]);
	assert.deepEqual(failed(sub("openai-codex-subscription", [CODEX, NO_OVERAGE]), {}), ["credential.type"]);
	// explicit spend authorization is the other way through the overage guard (paid continuation is then authorized)
	assert.deepEqual(failed(withP({ route: "openai-codex-subscription" }, { allowed_classes: ["subscription"], operator_attestations: [CODEX], spend_authorized: true }), { authFile: oauth }), []);
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["subscription"] }), { env: { OPENAI_API_KEY: "x" } }), ["billing.class_allowed", "billing.spend_authorized"]);
	// a stored key in the auth file is never delivered to Pi, so it does not satisfy the credential check
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["metered_api"], spend_authorized: true }), { authFile: key }), ["credential.type"]);
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["metered_api"], spend_authorized: true }), { env: { OPENAI_API_KEY: "x" } }), []);
	assert.deepEqual(failed(sub("anthropic-subscription-oauth", [NO_OVERAGE]), { authFile: oauth }), ["route.policy"]);
	assert.deepEqual(failed(sub("xai-subscription", [NO_OVERAGE]), { authFile: oauth }), ["route.attestation"]);
	assert.deepEqual(failed(sub("xai-subscription", [XAI]), { authFile: oauth }), ["billing.overage_guard"]);
	assert.deepEqual(failed(sub("xai-subscription", [XAI, NO_OVERAGE]), { authFile: oauth }), []);
	assert.deepEqual(failed(withP({ route: "anthropic-api" }, { allowed_classes: ["included_api_credits"], class: "included_api_credits", spend_authorized: false }), { env: { ANTHROPIC_API_KEY: "x" } }), ["billing.spend_authorized"]);
	// included API credits are a declared class on the API-key routes of both OpenAI and Anthropic, and still need spend authorization
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["included_api_credits"], class: "included_api_credits", spend_authorized: true }), { env: { OPENAI_API_KEY: "x" } }), []);
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["included_api_credits"], class: "included_api_credits" }), { env: { OPENAI_API_KEY: "x" } }), ["billing.spend_authorized"]);
	assert.deepEqual(failed(withP({ route: "openai-api" }, { allowed_classes: ["free_allowance"], class: "free_allowance", spend_authorized: true }), { env: { OPENAI_API_KEY: "x" } }), ["billing.class_matches_route"]);
	// preflight output never contains a credential value
	assert.ok(!JSON.stringify(preflight(withP({ route: "openai-api" }, { allowed_classes: ["metered_api"], spend_authorized: true }), { env: { OPENAI_API_KEY: "sk-proj-" + "k".repeat(30) } })).includes("kkkk"));
});
test("preflight: a token that authenticates is not a plan grant (Sign in with ChatGPT scope check)", () => {
	const d = tmp();
	const w = (name, cred) => {
		const p = join(d, name);
		writeFileSync(p, JSON.stringify({ openai: cred }));
		return p;
	};
	const failed = (authFile) => preflight(withP({ route: "openai-chatgpt-signin" }, { allowed_classes: ["subscription"], operator_attestations: ["subscription-overage-disabled"] }), { env: {}, authFile }).checks.filter((c) => !c.ok && c.id !== "credential.delivery").map((c) => c.id);
	assert.deepEqual(failed(w("plan.json", { type: "oauth", access: "x", scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"] })), []);
	assert.deepEqual(failed(w("identity-only.json", { type: "oauth", access: "x", scopes: ["openid", "profile", "email"] })), ["credential.scopes"]);
	assert.deepEqual(failed(w("no-scopes.json", { type: "oauth", access: "x" })), ["credential.scopes"]);
	// scope NAMES appear in the decision, token material does not
	const shape = authShape(w("shape.json", { type: "oauth", access: "A".repeat(40), refresh: "R".repeat(40), scopes: ["openid", "chatgpt.tokens.use.direct"] }));
	assert.deepEqual(shape.providers.openai.scopes, ["chatgpt.tokens.use.direct", "openid"]);
	assert.ok(!JSON.stringify(shape).includes("AAAA") && !JSON.stringify(shape).includes("RRRR"));
});
test("preflight: a Claude subscription token in an API-key slot is refused (Pi picks its Claude Code branch from the key text)", () => {
	const d = tmp();
	const oat = "sk-ant-" + "oat01-" + "Z".repeat(40); // assembled at run time: not a credential, and not a literal in this repository
	const m = withP({ route: "anthropic-api" }, { allowed_classes: ["metered_api"], spend_authorized: true });
	const failed = (o) => preflight(m, { env: {}, ...o }).checks.filter((c) => !c.ok).map((c) => c.id);
	assert.deepEqual(failed({ env: { ANTHROPIC_API_KEY: "sk-ant-" + "api03-" + "Z".repeat(40) } }), []);
	assert.deepEqual(failed({ env: { ANTHROPIC_API_KEY: oat } }), ["credential.class"]);
	const stored = join(d, "stored.json");
	writeFileSync(stored, JSON.stringify({ anthropic: { type: "api_key", key: oat } }));
	assert.deepEqual(failed({ authFile: stored }), ["credential.type"], "a stored key is never delivered, so it is not even looked at for its class");
	assert.ok(!JSON.stringify(preflight(m, { env: { ANTHROPIC_API_KEY: oat } })).includes("ZZZZ"));
	assert.ok(!JSON.stringify(authShape(stored)).includes("ZZZZ"));
});
test("preflight: provider-native agent loops are named in the registry and refused, never mapped onto a Pi route", () => {
	for (const route of ["claude-code-native", "codex-sdk-native", "grok-build-native"]) {
		const m = withP({ route }, { allowed_classes: ["subscription"], operator_attestations: ["subscription-overage-disabled"] });
		assert.deepEqual(validateManifest(m), []);
		const pf = preflight(m, { env: {} });
		assert.deepEqual(pf.checks.filter((c) => !c.ok).map((c) => c.id), ["route.policy"]);
		assert.match(pf.checks[0].detail, /provider-native agent loop/);
	}
});

const GGUF = process.env.FARO_TEST_GGUF; // a Qwen2.5 0.5B Instruct Q4_K_M file
test("GGUF header: quantization and identity are read from the artifact", { skip: !(GGUF && existsSync(GGUF)) && "set FARO_TEST_GGUF" }, () => {
	const g = readGgufMetadata(GGUF);
	assert.equal(g.file_type_name, "MOSTLY_Q4_K_M");
	assert.equal(g.metadata["general.architecture"], "qwen2");
});
