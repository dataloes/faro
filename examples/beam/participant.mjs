#!/usr/bin/env node
// Stands in for the `claude` program in the sample Beam: no model, no network, made-up numbers. It speaks the same stream-json
// and leaves the same transcript, so the real harness records it like any other run.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(name) + 1];
const model = arg("--model");
const sid = arg("--session-id");
const seat = model.replace(/^sample-/, "");
const SEATS = {
	amber: { tides: ["05:10 3.1 m", "17:35 3.0 m"], words: "I averaged the gap between the peaks and moved the last peak forward by it, twice." },
	birch: { tides: ["05:00 3.0 m", "17:25 3.1 m"], words: "A single wave with a period of a little over twelve hours was fitted by eye; its crests give both times." },
	cedar: { tides: ["06:00 2.8 m"], words: "Yesterday's strongest reading, shifted by one day's usual delay, was taken as the answer. The second tide is missing." },
	dune: { tides: ["05:15 3.0 m", "17:40 3.0 m"], words: "Each day's crests arrive some fifty minutes later than the day before, so the fourth day follows from the third." },
};
const mine = SEATS[seat];

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;
const cwd = realpathSync(process.cwd());
const transcript = join(process.env.HOME, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`);
mkdirSync(dirname(transcript), { recursive: true });
const out = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);
const note = (row) => appendFileSync(transcript, `${JSON.stringify({ sessionId: sid, ...row })}\n`);
const usage = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 };
const say = (text) => {
	const message = { id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage };
	out({ type: "assistant", message, session_id: sid });
	note({ type: "assistant", message });
};

out({ type: "system", subtype: "init", session_id: sid, cwd, model, tools: [], mcp_servers: [], claude_code_version: "0.0.0-sample", apiKeySource: "none" });
note({ type: "user", message: { role: "user", content: prompt } });

// The walk-through makes this pipe for dune's first run only: stop there, halfway, until the whole run is cut off.
const halfway = join(process.env.HOME, "halfway");
if (seat === "dune" && existsSync(halfway)) {
	writeFileSync("answer.md", `High tides, day four (made up)\n${mine.tides[0]}\n`);
	say("One of two tides so far.");
	// wait until the controller has put both lines on disk, so that what it received is what it kept
	const stream = join(dirname(cwd), basename(cwd).replace(/\.work$/, ""), "claude-stream.jsonl");
	const landed = () => existsSync(stream) && readFileSync(stream, "utf8").split("\n").length > 2;
	await new Promise((done) => {
		const watcher = watch(dirname(stream), () => landed() && (watcher.close(), done()));
		if (landed()) (watcher.close(), done());
	});
	closeSync(openSync(halfway, "w"));
	setInterval(() => {}, 1000);
} else {
	writeFileSync("answer.md", `High tides, day four (made up)\n${mine.tides.join("\n")}\n`);
	writeFileSync("distillation.md", `${mine.words}\n`);
	say("Both files are written.");
	out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", result: "Both files are written.", num_turns: 1, usage, session_id: sid });
}
