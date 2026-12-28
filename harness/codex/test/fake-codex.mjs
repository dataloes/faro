#!/usr/bin/env node
// Test double for the official `codex` binary: emits representative `codex exec --json` events and a rollout file.
// Scenario comes from the prompt (the last argv): "scenario=<name>". No network, no model. It logs each invocation
// into $CODEX_HOME/invoked.jsonl so a test can prove whether it was started and with which argv.
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const log = (o) => home && fs.appendFileSync(path.join(home, "invoked.jsonl"), `${JSON.stringify(o)}\n`);
if (argv[0] === "--version") {
	console.log("codex-cli 0.178.0-fake");
	process.exit(0);
}
const prompt = argv[argv.length - 1];
const scenario = /scenario=([a-z0-9-]+)/.exec(prompt)?.[1] ?? "completed";
const after = (f) => argv[argv.indexOf(f) + 1];
const cfg = (k) => argv.filter((a, i) => argv[i - 1] === "-c" && a.startsWith(`${k}=`)).map((a) => a.slice(k.length + 1))[0];
const model = after("-m") ?? "gpt-fake-1";
const effort = scenario === "effort-differs" ? "low" : (cfg("model_reasoning_effort") ?? "medium");
log({ argv, stdin_bytes: fs.readFileSync(0).length, cwd: process.cwd(), env_names: Object.keys(process.env).sort(), sees_canary: Object.values(process.env).some((v) => /CANARY/.test(v)) });

let emitted = 0;
const out = (o) => {
	const line = `${JSON.stringify(o)}\n`;
	emitted += Buffer.byteLength(line);
	process.stdout.write(line);
};
const threadId = "019a0000-0000-7000-8000-00000000fa01";
const childId = "019a0000-0000-7000-8000-00000000fa03";
const turnId = "019a0000-0000-7000-8000-00000000fa02";
const U = (i, c, o, r) => ({ input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: 0, output_tokens: o, reasoning_output_tokens: r, total_tokens: i + o });
const add = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]]));
const req1 = U(1200, 0, 40, 10);
const req2 = U(1800, 1000, 110, 40);
const turnTotal = add(req1, req2);

function rollout({ requests = [req1, req2], complete = true, user = prompt, id = threadId, error = null } = {}) {
	const d = new Date();
	const dir = path.join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
	fs.mkdirSync(dir, { recursive: true });
	let n = 0;
	const lines = [];
	const L = (type, payload) => lines.push(JSON.stringify({ timestamp: new Date().toISOString(), ordinal: n++, type, payload }));
	L("session_meta", { id, session_id: id, cli_version: "0.178.0-fake", originator: "codex_exec", source: "exec", model_provider: "openai", cwd: process.cwd() });
	L("event_msg", { type: "task_started", turn_id: turnId, started_at: 1797199930 });
	L("turn_context", { turn_id: turnId, model, effort, approval_policy: "never" });
	L("event_msg", { type: "thread_settings_applied", thread_id: threadId, thread_settings: { model, reasoning_effort: effort, service_tier: "default", model_provider_id: "openai" } });
	L("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: user }] });
	let cum = U(0, 0, 0, 0);
	requests.forEach((u, i) => {
		cum = add(cum, u);
		L("token_usage_record", { thread_id: id, turn_id: turnId, session_id: id, response_id: `resp_${id.slice(-4)}_${i + 1}`, model, usage: u, turn_token_usage: cum, thread_token_usage: cum });
		L("event_msg", { type: "token_count", info: { total_token_usage: cum, last_token_usage: u, last_usage_includes_reasoning: true }, rate_limits: { plan_type: "plus", primary: { used_percent: 1 + i, window_minutes: 300 }, secondary: { used_percent: 10, window_minutes: 10080 }, credits: { has_credits: false, unlimited: false, balance: "0" } } });
		if (i === 0) {
			L("response_item", { type: "function_call", name: "shell", call_id: "call_1", arguments: "{}" });
			L("event_msg", { type: "item_completed", turn_id: turnId, item: { type: "command", id: "item_1" }, started_at_ms: 1000, completed_at_ms: 1250 });
		}
	});
	if (complete) L("event_msg", { type: "task_complete", turn_id: turnId, duration_ms: 2300, time_to_first_token_ms: 400, started_at: 1797199930, completed_at: 1797199932, last_agent_message: "done", ...(error ? { error } : {}) });
	fs.writeFileSync(path.join(dir, `rollout-2026-12-16T10-00-00-${id}.jsonl`), `${lines.join("\n")}\n`);
}

const start = () => {
	out({ type: "thread.started", thread_id: threadId });
	out({ type: "turn.started" });
};
const tool = () => {
	out({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "echo hi", aggregated_output: "", exit_code: null, status: "in_progress" } });
	out({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "echo hi", aggregated_output: "hi\n", exit_code: 0, status: "completed" } });
};
const message = (text) => out({ type: "item.completed", item: { id: "item_2", type: "agent_message", text } });
const envNames = () => `env=${Object.keys(process.env).sort().join(",")} canary=${Object.values(process.env).some((v) => /CANARY/.test(v))}`;

switch (scenario) {
	case "completed":
	case "effort-differs":
	case "links":
	case "many":
	case "rewrite":
	case "rechain":
	case "retry":
	case "leak":
	case "usage-mismatch":
	case "big":
	case "collab":
	case "collab-missing":
	case "completed-no-rollout":
		fs.writeFileSync("out.txt", "artifact\n");
		if (scenario === "links") {
			fs.symlinkSync("out.txt", "latest.txt");
			fs.symlinkSync("/nonexistent/elsewhere", "away");
		}
		if (scenario === "many") for (let i = 1; i < 2100; i++) fs.writeFileSync(`f${i}.txt`, `${i}\n`);
		start();
		if (scenario === "retry") {
			out({ type: "error", message: "Reconnecting... 1/5" });
			out({ type: "error", message: "Reconnecting... 2/5" });
		}
		if (scenario === "big") {
			process.stderr.write("e".repeat(200000));
			for (let i = 0; i < 3000; i++) out({ type: "item.completed", item: { id: `pad_${i}`, type: "reasoning", text: "p".repeat(1000) } });
		}
		out({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "thinking" } });
		tool();
		message(scenario === "leak" ? `signin ${JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8")).tokens.access_token}` : `done ${envNames()}`);
		if (scenario.startsWith("collab")) out({ type: "item.completed", item: { id: "item_3", type: "collab_tool_call", tool: "spawn_agent", status: "completed", sender_thread_id: threadId, receiver_thread_ids: [childId] } });
		out({ type: "turn.completed", usage: scenario === "usage-mismatch" ? U(9999, 0, 1, 0) : turnTotal });
		if (scenario !== "completed-no-rollout") rollout();
		if (scenario === "collab") rollout({ id: childId, requests: [U(500, 0, 20, 5)] });
		// the default work folder is <bundle>.work, so a participant can find its own evidence
		if (scenario === "rewrite") {
			const file = path.join(process.cwd().replace(/\.work$/, ""), "native", "codex-events.jsonl");
			// only once the controller has written every line: the file system says so, nothing is polled
			await new Promise((res) => {
				let watcher;
				const check = () => fs.statSync(file).size >= emitted && (watcher.close(), res());
				watcher = fs.watch(file, check);
				check();
			});
			fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"output_tokens":150', '"output_tokens":1'));
		}
		if (scenario === "rechain") {
			const file = path.join(process.cwd().replace(/\.work$/, ""), "controller.chain.jsonl");
			fs.rmSync(file);
			fs.writeFileSync(file, `${JSON.stringify({ kind: "made_up", prev: "0".repeat(64), seq: 0 })}\n`);
		}
		break;
	case "model-negative":
		start();
		tool();
		out({ type: "turn.failed", error: { message: "the model returned an unusable result" } });
		rollout({ requests: [req1], error: { message: "unusable", codex_error_info: "invalid_prompt" } });
		process.exitCode = 1;
		break;
	case "stream-fail":
		start();
		tool();
		out({ type: "turn.failed", error: { message: "stream disconnected before completion" } });
		rollout({ requests: [req1], error: { message: "x", codex_error_info: { response_stream_disconnected: { http_status_code: null } } } });
		process.exitCode = 1;
		break;
	case "unknown-failure": // wording the classifier has never seen, structured kind not on the model-side list
		start();
		tool();
		out({ type: "turn.failed", error: { message: "we are experiencing high demand, please come back later" } });
		rollout({ requests: [req1], error: { message: "x", codex_error_info: "other" } });
		process.exitCode = 1;
		break;
	case "unstructured-failure": // model answered, native failure, but no structured kind in the rollout
		start();
		tool();
		out({ type: "turn.failed", error: { message: "the model returned an unusable result" } });
		rollout({ requests: [req1] });
		process.exitCode = 1;
		break;
	case "no-model":
		start();
		out({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } });
		process.exitCode = 1;
		break;
	case "no-terminal":
		start();
		rollout({ requests: [], complete: false });
		break;
	case "crash":
		start(); // dies before Codex wrote any rollout
		process.kill(process.pid, "SIGSEGV");
		break;
	case "hang":
		start();
		process.stdout.write('{"type":"item.sta'); // unfinished last line, then never ends
		// held open until this process is gone: a test reads the FIFO to its end to know that
		if (fs.existsSync(path.join(home, "alive"))) fs.openSync(path.join(home, "alive"), "w");
		fs.writeFileSync(path.join(home, "ready"), "1");
		setInterval(() => {}, 1000);
		break;
	default:
		process.exitCode = 2;
}
