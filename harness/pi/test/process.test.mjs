// node --test harness/pi/test/process.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { evidenceRoot, isRunning, onStop, processMark } from "../lib/process.mjs";

const noProc = !existsSync("/proc/self/stat");

test("the evidence root follows FARO_HOME, then XDG_DATA_HOME, then HOME", () => {
	assert.equal(evidenceRoot({ FARO_HOME: "/f", XDG_DATA_HOME: "/x", HOME: "/h" }), join("/f", "evidence"));
	assert.equal(evidenceRoot({ XDG_DATA_HOME: "/x", HOME: "/h" }), join("/x", "faro", "evidence"));
	assert.equal(evidenceRoot({ HOME: "/h" }), join("/h", ".local", "share", "faro", "evidence"));
});

test("a mark names one process, not whoever has its number later", { skip: noProc }, () => {
	assert.equal(isRunning(processMark()), true);
	assert.equal(isRunning({ pid: process.pid, started: 1 }), false);
	assert.equal(isRunning({ pid: process.pid, started: null }), true);
	assert.equal(isRunning({ pid: 0, started: null }), false);
	assert.equal(isRunning(null), false);
});

test("onStop registers the three stop signals and takes them off again", () => {
	const count = () => ["SIGTERM", "SIGINT", "SIGHUP"].map((s) => process.listenerCount(s));
	const before = count();
	const off = onStop(() => {});
	assert.deepEqual(count(), before.map((n) => n + 1));
	off();
	assert.deepEqual(count(), before);
});

test("a controller killed with SIGKILL takes its participant along", { skip: process.platform !== "linux" }, async () => {
	const wrapper = join(import.meta.dirname, "../lib/rusage_exec.py");
	const participant = "console.log('up'); setInterval(()=>{},1e3)";
	const controller = `require("node:child_process").spawn("python3", [${JSON.stringify(wrapper)}, "3", "--", process.execPath, "-e", ${JSON.stringify(participant)}], { stdio: ["ignore", "inherit", "inherit", "pipe"] });`;
	const c = spawn(process.execPath, ["-e", controller], { stdio: ["ignore", "pipe", "pipe"] });
	let errors = "";
	c.stderr.on("data", (d) => (errors += d));
	await once(c.stdout, "data");
	const closed = once(c, "close"); // waits for the pipe the participant holds too
	c.kill("SIGKILL");
	await closed;
	assert.doesNotMatch(errors, /Traceback/, "the report pipe died with the controller and that is not an error");
});
