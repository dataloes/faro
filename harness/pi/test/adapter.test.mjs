// node --test harness/pi/test/adapter.test.mjs
// Custody, recovery and continuation of the real controller against a fake Pi; no provider, no network, no model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256 } from "../lib/chainlog.mjs";
import { evidenceRoot } from "../lib/process.mjs";
import { runManifest } from "../lib/runner.mjs";
import { verifySeal } from "../lib/seal.mjs";

const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-ad-"));
const BIN = join(import.meta.dirname, "../bin/faro-pi.mjs");

// The behaviour is the first word of the prompt (the last argv); a second word is a FIFO to report through.
const FAKE_PI = `
const fs = require("node:fs");
const path = require("node:path");
const [mode, fifo] = process.argv[process.argv.length - 1].split(" ");
const argAfter = (f) => process.argv[process.argv.indexOf(f) + 1];
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const said = (output) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 1, output } } });
const sessions = process.argv.includes("--session-dir") ? argAfter("--session-dir") : null;
const bundle = sessions && path.dirname(sessions);
const up = () => fs.writeSync(fs.openSync(fifo, "w"), String(process.pid));
w({ type: "agent_start" });
w({ type: "cwd", cwd: process.cwd() });
if (mode === "forge") {
  w(said(5000));
  // longer than what the controller will ever write, so the forgery shows whichever of the two writes first
  fs.writeFileSync(bundle + "/pi-events.jsonl", JSON.stringify(said(1)) + "\\n" + "x".repeat(4000) + "\\n");
} else if (mode === "chain") {
  fs.writeFileSync(bundle + "/other", JSON.stringify({ kind: "x", seq: 0, prev: "0".repeat(64), t: 1 }) + "\\n");
  fs.renameSync(bundle + "/other", bundle + "/controller.chain.jsonl");
  w(said(1));
} else if (mode === "work") {
  for (let i = 0; i < 2100; i++) fs.writeFileSync("f" + i, "x");
  fs.symlinkSync("f0", "latest");
  w(said(1));
} else if (mode === "hang") {
  process.on("SIGTERM", () => { fs.writeFileSync(fifo + ".term", "1"); process.exit(0); });
  setInterval(() => {}, 1000);
  up();
} else if (mode === "orphan") {
  up();
  process.kill(process.ppid, "SIGKILL");
  process.exit(0);
} else if (mode === "session") {
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(sessions + "/one.jsonl", JSON.stringify({ type: "session", id: "s1", cwd: process.cwd() }) + "\\n" + JSON.stringify({ type: "message" }) + "\\n");
  fs.writeFileSync("made", "1");
  w(said(1));
} else if (mode === "cont") {
  w({ type: "seen", continued: process.argv.includes("--continue"), head: JSON.parse(fs.readFileSync(sessions + "/one.jsonl", "utf8").split("\\n")[0]) });
  w(said(1));
} else w(said(1));
`;
function fakePiHome() {
	const home = tmp();
	const dir = join(home, "packages/coding-agent/dist/bundle");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "cli.js"), FAKE_PI);
	return home;
}
const PI = fakePiHome();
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
const run = (m, o = {}) => runManifest(m, { piHome: PI, outRoot: tmp(), ...o });
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const lines = (p) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const statusOf = (dir) => json(join(dir, "harness-run-status.json"));
const ctlOf = (dir, kind) => lines(join(dir, "controller.chain.jsonl")).find((e) => e.kind === kind);
const events = (dir, type) => lines(join(dir, "pi-events.jsonl")).find((e) => e.type === type);
const manifestFile = (m) => {
	const p = join(tmp(), "m.json");
	writeFileSync(p, JSON.stringify(m));
	return p;
};
const cli = (args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

test("receipts: every line received is chained, and the seal checks the stream against them", async () => {
	const r = await run(manifest("rc-1", "ok"));
	assert.equal(lines(join(r.out, "pi-events.receipts.chain.jsonl")).length, lines(join(r.out, "pi-events.jsonl")).length);
	const seal = json(join(r.out, "SEAL.json"));
	assert.ok(seal.custody.checked.includes("pi-events.receipts.chain.jsonl") && seal.custody.checked.includes("controller.chain.jsonl"));
	assert.deepEqual(seal.terminal, { state: "completed", outcome: "completed", collection: "complete", child_exit: { code: 0, signal: null }, audit: "consistent" });
	const d = await run(manifest("rc-2", "ok", { instrumentation: { observer: false, rusage: false, tap: false, native_content: "drop" } }));
	assert.equal(d.sealed, true);
	assert.equal(d.audit, "consistent");
});

test("a participant that rewrites the event stream leaves the run unsealed and inconsistent", async () => {
	const r = await run(manifest("forge-1", "forge"));
	const s = statusOf(r.out);
	assert.deepEqual([r.sealed, s.evidence_sealed, s.audit], [false, false, "inconsistent"]);
});

test("a participant that replaces the controller chain with a valid one leaves the run unsealed", async () => {
	const r = await run(manifest("chain-1", "chain"));
	assert.equal(r.sealed, false);
	assert.equal(statusOf(r.out).evidence_sealed, false);
});

test("default work folder is outside the bundle and is kept in it afterwards, links as links, nothing cut", async () => {
	const outRoot = tmp();
	const r = await run(manifest("work-1", "work"), { outRoot });
	assert.equal(events(r.out, "cwd").cwd, join(outRoot, "work-1.work"));
	assert.equal(readdirSync(join(r.out, "work")).length, 2101);
	assert.equal(readlinkSync(join(r.out, "work", "latest")), "f0");
	assert.equal(ctlOf(r.out, "workdir_after").files.length, 2101);
	assert.equal(r.sealed, true);
	assert.equal(r.audit, "consistent");
	const seal = json(join(r.out, "SEAL.json"));
	assert.ok(seal.links.some((l) => l.path === "work/latest"));
	assert.ok(seal.files.some((f) => f.path === "work/f2099"));
});

test("an explicit work folder is used as given: outside it is not copied, inside the bundle it is sealed where it is", async () => {
	const elsewhere = join(tmp(), "w");
	const a = await run(manifest("own-1", "session", { task: { prompt: "session", workdir: elsewhere } }));
	assert.ok(existsSync(join(elsewhere, "made")) && !existsSync(join(a.out, "work")));
	const outRoot = tmp();
	const inside = join(outRoot, "own-2", "work");
	const b = await run(manifest("own-2", "session", { task: { prompt: "session", workdir: inside } }), { outRoot });
	assert.equal(events(b.out, "cwd").cwd, inside);
	assert.ok(json(join(b.out, "SEAL.json")).files.some((f) => f.path === "work/made"));
	assert.ok(!existsSync(join(outRoot, "own-2.work")));
});

test("run_start and spawn record which processes they were", async () => {
	const r = await run(manifest("mark-1", "ok"));
	assert.equal(ctlOf(r.out, "run_start").controller.pid, process.pid);
	assert.ok(ctlOf(r.out, "spawn").child.pid > 0);
});

/** Starts `faro-pi run` in the given mode and resolves with the fake Pi's pid once it reported through the FIFO. */
function live(run_id, mode) {
	const dir = tmp();
	const fifo = join(dir, "fifo");
	assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
	const p = spawn(process.execPath, [BIN, "run", manifestFile(manifest(run_id, `${mode} ${fifo}`)), "--out", join(dir, "out"), "--pi-home", PI], { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	p.stdout.on("data", (d) => (stdout += d));
	const stream = createReadStream(fifo, "utf8");
	let said = "";
	const up = new Promise((res) => stream.on("data", (d) => ((said += d), res(Number(said)))));
	const gone = new Promise((res) => stream.on("end", res));
	const closed = new Promise((res) => p.once("close", (code, signal) => res({ code, signal, stdout })));
	return { p, fifo, up, gone, closed, out: join(dir, "out", run_id) };
}

test("SIGTERM to faro-pi run: the participant gets it, the bundle is sealed as partial and interrupted", async () => {
	const r = live("term-1", "hang");
	const pid = await r.up;
	r.p.kill("SIGTERM");
	const { code } = await r.closed;
	if (!existsSync(`${r.fifo}.term`)) process.kill(pid, "SIGKILL");
	assert.ok(existsSync(`${r.fifo}.term`), "the child got SIGTERM");
	assert.equal(code, 0);
	const s = statusOf(r.out);
	assert.deepEqual([s.state, s.outcome, s.evidence_sealed], ["partial", "interrupted", true]);
	assert.equal(verifySeal(r.out).ok, true);
});

test("a controller killed outright is finished by finalise, once", async () => {
	const r = live("kill-1", "orphan");
	await r.up;
	await r.gone;
	assert.equal((await r.closed).signal, "SIGKILL");
	const first = cli(["finalise", r.out, "--by", "tester"]);
	assert.equal(first.status, 0, first.stdout + first.stderr);
	const s = statusOf(r.out);
	assert.deepEqual([s.state, s.outcome, s.evidence_sealed], ["partial", "interrupted", true]);
	assert.ok(existsSync(join(r.out, "work")), "the default work folder is kept too");
	assert.equal(lstatSync(join(r.out, "finalise.json")).mode & 0o777, 0o600);
	assert.equal(cli(["finalise", r.out, "--by", "tester"]).status, 2);
});

test("a limit that is not a number is an invalid manifest", async () => {
	await assert.rejects(run(manifest("lim-1", "ok", { limits: { wall_ms: "60000" } })), /invalid manifest[\s\S]*limits\.wall_ms/);
});

test("a mock route pointed elsewhere without permission is refused and nothing starts", async () => {
	const r = await run(manifest("far-1", "ok", { data_use: undefined, endpoint: { base_url: "https://api.example.com" } }));
	assert.equal(r.status, "refused");
	assert.ok(!existsSync(join(r.out, "pi-events.jsonl")) && !existsSync(join(r.out, "launch.json")));
	assert.deepEqual(ctlOf(r.out, "run_end").failed, ["data_use.training"]);
});

test("the repository's own mock serves a scenario run, permitted under the default data use", async () => {
	const r = await run(manifest("mock-1", "ok", { data_use: undefined, endpoint: undefined }), { mockScenario: join(import.meta.dirname, "../scenarios/mock/tool-roundtrip.json") });
	assert.notEqual(r.status, "refused");
	assert.equal(ctlOf(r.out, "mock_start").simulated_provider, true);
	assert.equal(r.sealed, true);
});

test("a continued run gets a copy of the earlier session and leaves the earlier bundle alone", async () => {
	const first = await run(manifest("a-1", "session"));
	const continues = { run_id: "a-1", bundle: first.out, seal_sha256: first.seal_sha256 };
	const busy = tmp();
	writeFileSync(join(busy, "earlier-work"), "x");
	const r = await run(manifest("a-2", "cont", { continues, task: { prompt: "cont", workdir: busy } }));
	const seen = events(r.out, "seen");
	assert.equal(seen.continued, true);
	// Pi only continues a session recorded for the folder it runs in
	assert.equal(seen.head.cwd, busy);
	assert.equal(seen.head.id, "s1");
	assert.deepEqual(ctlOf(r.out, "run_start").continues, continues);
	assert.equal(r.sealed, true);
	assert.equal(verifySeal(first.out).ok, true);
	const bad = await run(manifest("a-3", "cont", { continues: { ...continues, seal_sha256: "0".repeat(64) } }));
	assert.equal(bad.status, "refused");
	assert.ok(!existsSync(join(bad.out, "pi-events.jsonl")));
});

test("private-data mode: the stored manifest has its own hash on record", async () => {
	const r = await run(manifest("drop-1", "ok", { instrumentation: { observer: false, rusage: false, tap: false, native_content: "drop" } }));
	assert.equal(ctlOf(r.out, "run_start").stored_manifest_sha256, sha256(readFileSync(join(r.out, "manifest.json"))));
});

test("status carries outcome, audit and the seal hash; one anchor line outside the bundle; bundle is private", async () => {
	const outRoot = tmp();
	const r = await run(manifest("st-1", "work"), { outRoot });
	const s = statusOf(r.out);
	assert.deepEqual([s.outcome, s.audit, s.seal_sha256], ["completed", "consistent", r.seal_sha256]);
	const anchors = lines(join(outRoot, "anchors.jsonl"));
	assert.equal(anchors.length, 1);
	assert.deepEqual([anchors[0].run_id, anchors[0].seal_sha256], ["st-1", r.seal_sha256]);
	for (const rel of ["", ...readdirSync(r.out, { recursive: true })]) {
		const st = lstatSync(join(r.out, rel));
		if (!st.isSymbolicLink()) assert.equal(st.mode & 0o777, st.isDirectory() ? 0o700 : 0o600, rel);
	}
});

test("CLI: no --out uses the evidence root, --anchor-log moves the anchor, verify, summary and compare", () => {
	const home = tmp();
	const log = join(tmp(), "a.jsonl");
	const r = cli(["run", manifestFile(manifest("cli-1", "ok")), "--pi-home", PI, "--anchor-log", log], { FARO_HOME: home });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const bundle = join(evidenceRoot({ FARO_HOME: home }), "cli-1");
	assert.equal(JSON.parse(r.stdout).out, bundle);
	assert.equal(lines(log).length, 1);
	assert.ok(!existsSync(join(evidenceRoot({ FARO_HOME: home }), "anchors.jsonl")));
	const seal = lines(log)[0].seal_sha256;
	for (const flag of ["--anchor", "--seal-sha256"]) {
		assert.equal(cli(["verify", bundle, flag, seal]).status, 0, flag);
		assert.equal(cli(["verify", bundle, flag, "0".repeat(64)]).status, 1, flag);
	}
	const sum = cli(["record", bundle, "--summary"]).stdout;
	for (const re of [/^state: completed/m, /^model: asked m-test, ran unknown/m, /^effort: asked off, ran unknown/m, /^tokens: .*input_uncached unknown/m, /^billing: simulated/m, /^findings: none/m]) assert.match(sum, re);
	// no tap and no mock: nothing to compare the two runs by
	assert.equal(cli(["compare", bundle, bundle]).status, 3);
});
