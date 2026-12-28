// node --test harness/pi/test/custody.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainLog, sha256 } from "../lib/chainlog.mjs";
import { checkReceipts, headsOf, Receipts } from "../lib/custody.mjs";
import { finalise } from "../lib/finalise.mjs";
import { SECRET_NAME } from "../lib/redact.mjs";
import { appendAnchor, seal, verifySeal } from "../lib/seal.mjs";

const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-custody-"));
const read = (d, f) => JSON.parse(readFileSync(join(d, f), "utf8"));

function receive(dir, data, size) {
	const chain = new ChainLog(join(dir, "pi-events.receipts.chain.jsonl"));
	const r = new Receipts(chain, { file: "pi-events.jsonl", rel: () => 1.5 });
	for (let i = 0; i < data.length; i += size) r.push(data.subarray(i, i + size));
	const out = r.end();
	chain.close();
	writeFileSync(join(dir, "pi-events.jsonl"), data);
	return out;
}

test("receipts equal the file, byte for byte", () => {
	const short = [Buffer.from('{"a":1}\n\n'), Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from("cut")];
	const long = Buffer.concat([short[0], Buffer.from(`${"x".repeat(5 * 1024 * 1024)}\n`), short[1], short[2]]);
	for (const [data, size, lines] of [[long, 7, 4], [long, 65536, 4], [Buffer.concat(short), 1, 3]]) {
		const d = tmp();
		assert.deepEqual(receive(d, data, size), { lines, partial: true });
		assert.deepEqual(checkReceipts(d, "pi-events.receipts.chain.jsonl"), { ok: true, lines, problems: [] });
	}
	const d = tmp();
	const data = Buffer.concat(short);
	receive(d, data, 1024);
	const check = (bytes) => {
		writeFileSync(join(d, "pi-events.jsonl"), bytes);
		return checkReceipts(d, "pi-events.receipts.chain.jsonl");
	};
	const changed = Buffer.from(data);
	changed[2] ^= 1;
	assert.equal(check(changed).ok, false);
	assert.match(check(changed).problems[0], /line 0\b/);
	assert.equal(check(data.subarray(8)).ok, false, "a line removed");
	assert.equal(check(Buffer.concat([Buffer.from("new\n"), data])).ok, false, "a line added");
	assert.equal(check(Buffer.concat([data, Buffer.from("\n")])).ok, false, "the unfinished line finished later");
	rmSync(join(d, "pi-events.jsonl"));
	assert.equal(checkReceipts(d, "pi-events.receipts.chain.jsonl").ok, false);
});

test("receipts: annotate adds fields, older Claude rows mean claude-stream.jsonl", () => {
	const d = tmp();
	const chain = new ChainLog(join(d, "claude-events.chain.jsonl"));
	chain.append({ src: "claude-stream", n: 0, bytes: 2, sha256: sha256("{}"), type: null });
	const r = new Receipts(chain, { file: "claude-stream.jsonl", src: "claude-stream", annotate: (head) => ({ type: head.toString(), sha256: "no" }) });
	r.push(Buffer.from("[]\n"));
	r.end();
	chain.close();
	writeFileSync(join(d, "claude-stream.jsonl"), "{}\n[]\n");
	assert.deepEqual(checkReceipts(d, "claude-events.chain.jsonl").problems, []);
	assert.match(readFileSync(chain.path, "utf8"), /"type":"\[\]"/);
});

test("a chain rewritten on disk does not match the one in memory", () => {
	const d = tmp();
	const path = join(d, "controller.chain.jsonl");
	const chain = new ChainLog(path);
	for (const k of ["a", "b", "c"]) chain.append({ kind: k });
	chain.close();
	const heads = headsOf({ "controller.chain.jsonl": chain });
	rmSync(path);
	const other = new ChainLog(path);
	for (const k of ["x", "y", "z"]) other.append({ kind: k });
	other.close();
	const s = seal(d, { heads, terminal: { state: "completed" } });
	assert.equal(s.sealed, false);
	assert.match(s.custody_problems.join("\n"), /controller\.chain\.jsonl/);
	const doc = read(d, "SEAL.json");
	assert.deepEqual(doc.custody, { checked: ["controller.chain.jsonl"], problems: s.custody_problems });
	assert.deepEqual(doc.terminal, { state: "completed" });
	assert.equal(verifySeal(d).ok, false);
});

test("a stream edited after receipt is not sealed", () => {
	const d = tmp();
	const chain = new ChainLog(join(d, "pi-events.receipts.chain.jsonl"));
	const r = new Receipts(chain, { file: "pi-events.jsonl" });
	r.push(Buffer.from('{"tokens":900}\n'));
	r.end();
	chain.close();
	writeFileSync(join(d, "pi-events.jsonl"), '{"tokens":9}\n');
	const s = seal(d, { heads: headsOf({ "pi-events.receipts.chain.jsonl": chain }) });
	assert.equal(s.sealed, false);
	assert.match(s.custody_problems.join("\n"), /pi-events\.jsonl: line 0/);
});

test("a link is listed, not followed; other kinds of entry are a custody problem", () => {
	const d = tmp();
	mkdirSync(join(d, "work"));
	writeFileSync(join(d, "work", "a.md"), "a\n");
	symlinkSync("a.md", join(d, "work", "latest.md"));
	symlinkSync("/etc", join(d, "work", "out"));
	symlinkSync("/nowhere/outside", join(d, "SEAL.json"));
	assert.equal(seal(d).sealed, true);
	const doc = read(d, "SEAL.json");
	assert.deepEqual(doc.links, [{ path: "work/latest.md", target: "a.md" }, { path: "work/out", target: "/etc" }]);
	assert.deepEqual(doc.files.map((f) => f.path), ["work/a.md"]);
	assert.deepEqual(verifySeal(d).problems, []);
	rmSync(join(d, "work", "latest.md"));
	symlinkSync("b.md", join(d, "work", "latest.md"));
	symlinkSync("a.md", join(d, "work", "third"));
	const p = verifySeal(d).problems.join("\n");
	assert.match(p, /work\/latest\.md/);
	assert.match(p, /work\/third/);
	assert.equal(spawnSync("mkfifo", [join(d, "work", "pipe")]).status, 0);
	const s = seal(d);
	assert.deepEqual([s.sealed, s.custody_problems], [false, ["not a file, folder or link: work/pipe"]]);
});

test("secrets by shape, and known values in three spellings", () => {
	const made = {
		"openrouter-key": "sk-or-" + "v1-" + "a1".repeat(20),
		"google-key": "AI" + "za" + "b".repeat(35),
		"aws-key": "AK" + "IA" + "Q".repeat(16),
		"gitlab-token": "gl" + "pat-" + "c".repeat(20),
		"slack-token": "xo" + "xb-" + "1234567890-abcdef",
		"groq-key": "gs" + "k_" + "d".repeat(40),
		"huggingface-token": "h" + "f_" + "e".repeat(34),
	};
	const d = tmp();
	for (const [name, v] of Object.entries(made)) writeFileSync(join(d, `${name}.txt`), `v=${v}\n`);
	const value = "signin-value-that-has-no-shape";
	writeFileSync(join(d, "plain"), value);
	writeFileSync(join(d, "b64"), Buffer.from(value).toString("base64"));
	writeFileSync(join(d, "hex"), Buffer.from(value).toString("hex"));
	const before = JSON.stringify(process.env);
	const s = seal(`${d}/`, { extraValues: [{ name: "signin", value }] });
	assert.equal(JSON.stringify(process.env), before);
	assert.equal(s.sealed, false);
	for (const name of Object.keys(made)) assert.ok(s.findings.some((f) => f.file === `${name}.txt` && f.kind === `pattern:${name}`), name);
	for (const file of ["plain", "b64", "hex"]) assert.ok(s.findings.some((f) => f.file === file && f.kind.endsWith(":signin")), file);
	assert.ok(!readFileSync(join(d, "SEAL.json"), "utf8").includes(value));
	for (const n of ["DB_PASS", "SESSION_COOKIE", "AWS_CRED"]) assert.ok(SECRET_NAME.test(n), n);
});

test("anchor lines are appended", () => {
	const f = join(tmp(), "sub", "anchors.jsonl");
	appendAnchor(f, { run_id: "r", seal_sha256: "s", controller_head: "h" });
	appendAnchor(f, { run_id: "r", seal_sha256: "s2", controller_head: "h" });
	const lines = readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(lines.length, 2);
	assert.match(lines[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
	assert.deepEqual({ ...lines[0], at: 0 }, { schema: "faro-anchor/1", run_id: "r", seal_sha256: "s", controller_head: "h", at: 0 });
});

test("finalise seals a cut-off run as partial, once, and not while it runs", () => {
	const root = tmp();
	const d = join(root, "run-1");
	mkdirSync(d);
	writeFileSync(join(d, "manifest.json"), '{"run_id":"run-1"}\n');
	const chain = new ChainLog(join(d, "controller.chain.jsonl"));
	chain.append({ kind: "run_start", run_id: "run-1", controller: { pid: 111, started: 1 } });
	chain.append({ kind: "spawn", child: { pid: 222, started: 2 } });
	chain.close();
	writeFileSync(join(d, "pi-events.jsonl"), "{}\n");
	const hashes = () => Object.fromEntries(readdirSync(d).map((f) => [f, sha256(readFileSync(join(d, f)))]));
	const before = hashes();
	const opts = { buildRecord: () => ({ status: "incomplete_evidence" }), audit: () => ({ verdict: "consistent" }), harness: "pi", by: "tester", isRunning: () => false };
	assert.throws(() => finalise(d, { ...opts, isRunning: () => true }), (e) => (assert.deepEqual(e.running, [111, 222]), true));
	assert.deepEqual(hashes(), before);
	assert.ok(!existsSync(join(root, "anchors.jsonl")));
	const r = finalise(d, opts);
	assert.deepEqual({ sealed: r.sealed, state: r.state }, { sealed: true, state: "partial" });
	const after = hashes();
	for (const [f, h] of Object.entries(before)) assert.equal(after[f], h, f);
	const note = read(d, "finalise.json");
	assert.deepEqual(Object.keys(note), ["schema", "run_id", "finalised_at", "finalised_by", "reason", "controller_chain"]);
	assert.deepEqual(note.controller_chain, { ok: true, events: 2, head: chain.prev });
	assert.equal(note.finalised_by, "tester");
	const st = read(d, "harness-run-status.json");
	assert.deepEqual([st.state, st.outcome, st.audit, st.seal_sha256, st.evidence_sealed], ["partial", "interrupted", "consistent", r.seal_sha256, true]);
	assert.equal(verifySeal(d).ok, true);
	const anchors = readFileSync(join(root, "anchors.jsonl"), "utf8").trim().split("\n");
	assert.equal(anchors.length, 1);
	assert.equal(JSON.parse(anchors[0]).controller_head, chain.prev);
	assert.throws(() => finalise(d, opts), /already sealed/);
});

test("finalise copes with a torn chain and no marks, and writes through no planted link", () => {
	const root = tmp();
	const d = join(root, "run-2");
	mkdirSync(d);
	writeFileSync(join(d, "controller.chain.jsonl"), '{"kind":"run_st');
	symlinkSync(join(root, "victim"), join(d, "run-record.json"));
	const boom = () => {
		throw new Error("torn");
	};
	const r = finalise(d, { buildRecord: () => ({}), audit: boom, by: "tester", isRunning: boom, anchorLog: join(root, "a.jsonl") });
	assert.equal(r.sealed, true);
	assert.ok(!existsSync(join(root, "victim")));
	assert.equal(read(d, "finalise.json").controller_chain.ok, false);
	assert.equal(read(d, "harness-run-status.json").audit, null);
	assert.throws(() => finalise(root, { by: "tester" }), /not a run folder/);
});
