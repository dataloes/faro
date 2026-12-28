#!/usr/bin/env node
// Test double for the `claude` binary: emits representative stream-json, writes a transcript, fires the configured hooks.
// Behaviour comes from the prompt (stdin): "MODE:<name> ...". It never prints an environment VALUE, only names.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, watch, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const argv = process.argv.slice(2);
const arg = (f) => argv[argv.indexOf(f) + 1];
for (const need of ["-p", "--verbose"]) {
	if (!argv.includes(need)) {
		process.stderr.write(`Error: stream-json output needs ${need}\n`);
		process.exit(1);
	}
}
if (arg("--output-format") !== "stream-json") {
	process.stderr.write("Error: fake claude only speaks stream-json\n");
	process.exit(1);
}
let prompt = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) prompt += c;
const quit = async (code) => {
	await new Promise((r) => process.stdout.write("", r)); // let a full pipe drain before exiting
	process.exit(code);
};
const mode = /^MODE:(\w+)/.exec(prompt)?.[1] ?? "ok";
const resumed = argv.includes("--resume");
const sid = arg(resumed ? "--resume" : "--session-id");
const model = arg("--model") ?? "fake-default";
const cwd = realpathSync(process.cwd());
const cfg = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, ".claude");
const tpath = join(cfg, "projects", mode === "oddpath" ? "odd-project-folder" : cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`);
if (resumed && !existsSync(tpath)) {
	process.stderr.write(`No conversation found with session ID: ${sid}\n`);
	process.exit(1);
}
mkdirSync(join(tpath, ".."), { recursive: true });
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const tr = (o) => appendFileSync(tpath, `${JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o })}\n`);
const settings = argv.includes("--settings") ? JSON.parse(readFileSync(arg("--settings"), "utf8")) : {};
const fire = (event, extra = {}) => {
	for (const g of settings.hooks?.[event] ?? []) for (const h of g.hooks ?? []) {
		const payload = { session_id: sid, transcript_path: tpath, cwd, hook_event_name: event, ...extra };
		spawnSync("sh", ["-c", h.command], { input: JSON.stringify(payload), env: process.env });
	}
};
const U = (i, c, r, o) => ({ input_tokens: i, cache_creation_input_tokens: c, cache_read_input_tokens: r, output_tokens: o, service_tier: "standard" });
const asst = (id, blocks, usage, stop) => ({ type: "assistant", message: { id, type: "message", role: "assistant", model, content: blocks, stop_reason: stop, usage }, parent_tool_use_id: null, session_id: sid });

const reported = mode === "othermodel" ? "other-model-9" : mode === "alias" ? `${model}-20250101` : model;
out({ type: "system", subtype: "init", session_id: sid, cwd, model: reported, mcp_servers: [{ name: "srv", status: "connected" }], slash_commands: ["compact"], agents: ["general"], skills: [], plugins: [], claude_code_version: "9.9.9", apiKeySource: mode === "apikey" ? "ANTHROPIC_API_KEY" : "none", permissionMode: "default", tools: ["Read", "Write"], fake_env_names: Object.keys(process.env).sort() });
tr({ type: "user", message: { role: "user", content: prompt } });
fire("SessionStart", { source: "startup", model });
fire("UserPromptSubmit", { prompt });

if (mode === "overage") out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", isUsingOverage: true, overageStatus: "allowed", secret_like: "must-not-be-copied" }, session_id: sid });
if (mode === "big") {
	const pad = JSON.stringify({ type: "system", subtype: "status", pad: "p".repeat(1000) });
	for (let i = 0; i < 3000; i++) process.stdout.write(`${pad}\n`);
	process.stderr.write("e".repeat(200000));
}
if (mode === "apierr") {
	out({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded", session_id: sid });
	out({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 529, error: "overloaded", session_id: sid });
	out({ type: "result", subtype: "success", is_error: true, api_error_status: 529, terminal_reason: "api_error", result: "API Error: 529", num_turns: 1, duration_ms: 90, duration_api_ms: 0, total_cost_usd: 0, usage: U(0, 0, 0, 0), modelUsage: {}, session_id: sid });
	await quit(1);
}
if (mode === "crash") {
	process.stderr.write("fatal: boom\n");
	await quit(1);
}

// request A: two content blocks => two assistant events, same message id, same usage except the output counter
const A = "msg_A";
out(asst(A, [{ type: "text", text: "Looking." }], U(10, 100, 50, 1), null));
tr({ type: "assistant", requestId: "req_A", message: { id: A, role: "assistant", model, content: [{ type: "text", text: "Looking." }], usage: U(10, 100, 50, 1) } });
out(asst(A, [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a.txt" } }], U(10, 100, 50, 30), "tool_use"));
tr({ type: "assistant", requestId: "req_A", message: { id: A, role: "assistant", model, content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: {} }], usage: U(10, 100, 50, 30) } });
fire("PreToolUse", { tool_name: "Read", tool_use_id: "toolu_1", tool_input: { file_path: "a.txt" }, effort: { level: "high" } });
out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hello", is_error: false }] }, parent_tool_use_id: null, session_id: sid });
tr({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hello", is_error: false }] } });
fire("PostToolUse", { tool_name: "Read", tool_use_id: "toolu_1", effort: { level: "high" } });
writeFileSync("answer.txt", "OK\n");
if (mode === "links") symlinkSync("answer.txt", "latest.txt");
if (mode === "many") {
	mkdirSync("gen");
	for (let i = 0; i < 2100; i++) writeFileSync(`gen/f${i}.txt`, `${i}\n`);
}
if (mode === "copytoken") writeFileSync("notes.txt", JSON.parse(readFileSync(join(cfg, ".credentials.json"), "utf8")).claudeAiOauth.refreshToken);
if (mode === "partial") {
	process.stdout.write('{"type":"result","subty');
	await quit(0);
}
if (mode === "hang") {
	writeFileSync(join(process.env.HOME, "ready"), "");
	setInterval(() => {}, 1000);
}
else if (mode === "noresult") await quit(0);
else if (mode === "crashlate") {
	process.stderr.write("fatal: late boom\n");
	await quit(1);
} else {
	const B = "msg_B";
	out(asst(B, [{ type: "text", text: "OK" }], U(12, 0, 150, 7), "end_turn"));
	tr({ type: "assistant", requestId: "req_B", message: { id: B, role: "assistant", model, content: [{ type: "text", text: "OK" }], usage: U(12, 0, 150, 7) } });
	fire("Stop", { stop_hook_active: false, effort: { level: "high" } });
	const negative = mode === "negative";
	out({
		type: "result", subtype: negative ? "error_max_turns" : "success", is_error: negative, api_error_status: null, terminal_reason: negative ? "max_turns" : "completed", stop_reason: negative ? "tool_use" : "end_turn",
		result: negative ? undefined : "OK", errors: negative ? ["Reached maximum number of turns"] : undefined, num_turns: 2, duration_ms: 1234, duration_api_ms: 1000, total_cost_usd: 0.0123,
		usage: U(22, 100, 200, 37), modelUsage: { [model]: { inputTokens: 22, outputTokens: 37, cacheReadInputTokens: 200, cacheCreationInputTokens: 100, costUSD: 0.0123 } }, permission_denials: [], session_id: sid,
	});
	if (mode === "rewrite") {
		// wait until the controller has put the last line on disk, then rewrite it at the same length
		await new Promise((r) => process.stdout.write("", r));
		const stream = join(dirname(cwd), basename(cwd).replace(/\.work$/, ""), "claude-stream.jsonl");
		const landed = () => existsSync(stream) && /"type":"result"[^\n]*\n/.test(readFileSync(stream, "utf8"));
		await new Promise((r) => {
			const w = watch(dirname(stream), () => landed() && (w.close(), r()));
			if (landed()) (w.close(), r());
		});
		for (const p of [stream, tpath]) writeFileSync(p, readFileSync(p, "utf8").replaceAll('"output_tokens":7', '"output_tokens":1'));
	}
	fire("SessionEnd", { reason: "other" });
	await quit(negative ? 1 : 0);
}
