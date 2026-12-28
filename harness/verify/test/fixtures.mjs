// Bundles for the verifier's tests, made by the real adapters against stand-ins: no model, no provider, no private record.
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { runManifest as runClaude } from "../../claude-code/lib/runner.mjs";
import { runCodex } from "../../codex/lib/runner.mjs";
import { runManifest as runPi } from "../../pi/lib/runner.mjs";

// Stand-in for Pi's cli.js: one request to the endpoint in models.json, minimal Pi events on stdout and observer records
// on the observer's descriptor.
const FAKE_PI = `
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const argv = process.argv.slice(2), arg = (f) => argv[argv.indexOf(f) + 1];
const prompt = argv[argv.length - 1], [provider, model] = arg("--model").split("/");
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let n = 0;
const obs = (k, o = {}) => process.env.FARO_OBS_FD && fs.writeSync(Number(process.env.FARO_OBS_FD), JSON.stringify({ k, n: n++, ...o }) + "\\n");
(async () => {
	const base = JSON.parse(fs.readFileSync(path.join(arg("--agent-dir"), "models.json"), "utf8")).providers[provider].baseUrl;
	const body = { model, stream: true, max_tokens: 1000, messages: [{ role: "user", content: prompt }] }, text = JSON.stringify(body);
	obs("obs.session_start", { thinking_level_effective: "off", model: { id: model } });
	w({ type: "agent_start" });
	obs("obs.provider_request", { request_n: 1, payload_sha256: crypto.createHash("sha256").update(text).digest("hex"), payload_bytes: text.length, summary: { model, stream: true, effort_fields: { reasoning_effort: null, "reasoning.effort": null, "output_config.effort": null, "thinking.type": null, "thinking.budget_tokens": null, enable_thinking: null }, tool_names: [] } });
	let sse = "", failed = false, status = null;
	try {
		const r = await fetch(base + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "mock-not-a-secret" }, body: text });
		status = r.status;
		for await (const c of r.body) sse += Buffer.from(c).toString("utf8");
	} catch {
		failed = true;
	}
	obs("obs.provider_response", { request_n: 1, status, headers: { names: [], values: {}, credentials: {} } });
	const ev = sse.split("\\n\\n").map((f) => f.split("\\n").find((l) => l.startsWith("data: "))).filter(Boolean).map((l) => JSON.parse(l.slice(6)));
	const u = Object.assign({}, ...ev.map((e) => e.message?.usage ?? e.usage ?? {})), answer = ev.map((e) => e.delta?.text ?? "").join("");
	if (!failed) fs.writeFileSync("answer.md", answer + "\\n");
	w({ type: "message_end", message: { role: "assistant", provider, model, content: [{ type: "text", text: answer }], usage: failed ? { input: u.input_tokens ?? 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens }, stopReason: failed ? "error" : "stop", ...(failed ? { errorMessage: "stream ended early" } : {}) } });
	w({ type: "agent_settled", aborted: false });
	w({ type: "agent_end" });
	obs("obs.session_shutdown", { reason: "quit", handler_errors: 0, sink_errors: 0 });
	process.exitCode = failed ? 1 : 0;
})();
`;

const frame = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;

/** A provider on loopback; a prompt containing CUT gets its stream ended before the final usage. */
function provider() {
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const cut = JSON.parse(body).messages[0].content.includes("CUT");
			res.writeHead(200, { "content-type": "text/event-stream" });
			const head = frame({ type: "message_start", message: { id: "msg_1", model: "synthetic-1", usage: { input_tokens: 120, cache_read_input_tokens: 30, cache_creation_input_tokens: 0, output_tokens: 1 } } }) + frame({ type: "content_block_delta", delta: { text: "The lamp turns once every ten seconds." } });
			if (cut) return res.write(head, () => res.socket.end());
			res.write(head);
			res.write(frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } }));
			res.end(frame({ type: "message_stop" }));
		});
	});
	return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

/** dir: an empty folder. Returns the bundle folders { pi, piCut, piPrivate, claude, claudeKey, codex }. */
export async function makeBundles(dir) {
	const sub = (name) => {
		const p = join(dir, name);
		mkdirSync(p, { recursive: true });
		return p;
	};
	const outRoot = sub("runs");
	const data_use = { classification: "TRAINING_PERMITTED" };

	const piHome = sub("pi-home");
	const bundle = join(piHome, "packages/coding-agent/dist/bundle");
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(bundle, "cli.js"), FAKE_PI);
	const server = await provider();
	const pi = async (run_id, prompt, over = {}) =>
		(await runPi({ schema: "faro.pi.manifest/v1", run_id, data_use, participant: { route: "mock-anthropic", model: "synthetic-1", effort: "off" }, task: { prompt, tools: ["read"] }, billing: { allowed_classes: ["simulated"] }, endpoint: { base_url: `http://127.0.0.1:${server.address().port}` }, ...over }, { piHome, outRoot })).out;
	const out = {
		pi: await pi("pi-complete", "Describe the lamp."),
		piCut: await pi("pi-cut", "CUT describe the lamp."),
		piPrivate: await pi("pi-private", "Describe the private lamp.", { instrumentation: { native_content: "drop" } }),
	};
	server.close();

	const fakeClaude = join(sub("bin"), "fake-claude.mjs");
	copyFileSync(join(import.meta.dirname, "../../claude-code/test/fixtures/fake-claude.mjs"), fakeClaude);
	chmodSync(fakeClaude, 0o755);
	const env = { PATH: process.env.PATH, HOME: sub("claude-home"), LANG: "C.UTF-8", CLAUDE_CODE_OAUTH_TOKEN: "stand-in-sign-in-value" };
	const claude = async (run_id, prompt) => (await runClaude({ schema: "faro.claude-code.manifest/v1", run_id, data_use, participant: { model: "fake-model-1", effort: "high" }, task: { prompt }, billing: { allowed_classes: ["subscription"] } }, { outRoot, claudeBin: fakeClaude, env })).out;
	out.claude = await claude("claude-ok", "MODE:ok say OK");
	out.claudeKey = await claude("claude-key", "MODE:apikey say OK");

	const fakeCodex = join(dir, "bin", "fake-codex.mjs");
	copyFileSync(join(import.meta.dirname, "../../codex/test/fake-codex.mjs"), fakeCodex);
	chmodSync(fakeCodex, 0o755);
	const codexHome = sub("codex-home");
	const signin = { id_token: "stand-in-id", access_token: "stand-in-access", refresh_token: "stand-in-refresh", account_id: "stand-in" };
	writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: signin }), { mode: 0o600 });
	out.codex = (await runCodex({ schema: "faro.codex.manifest/v1", run_id: "codex-ok", data_use, participant: { route: "chatgpt-signin", model: "gpt-fake-1", effort: "high" }, task: { prompt: "Do the thing. scenario=completed" }, billing: { class: "subscription", allowed_classes: ["subscription"] }, harness: { bin: fakeCodex, args: ["--skip-git-repo-check"] } }, { outRoot, env: { ...process.env, HOME: sub("codex-user"), CODEX_HOME: codexHome } })).out;
	return out;
}
