// Tests for harness/verify/verify.mjs on bundles the real adapters make here (fixtures.mjs). Every tamper case works on a
// copy. This file carries its own canonical/chain/seal helpers on purpose: it must not share code with the verifier.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { audit } from "../../pi/lib/audit.mjs";
import { finalise } from "../../pi/lib/finalise.mjs";
import { buildRunRecord } from "../../pi/lib/record.mjs";
import { makeBundles } from "./fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const VERIFY = join(here, "..", "verify.mjs");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const ZERO = "0".repeat(64);
const canonical = (v) => {
	if (v === null || v === undefined) return "null";
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v);
};

// Temp copies are left in os.tmpdir() (run with TMPDIR set to a scratch dir): no recursive deletes from test code.
const tmp = () => mkdtempSync(join(tmpdir(), "faro-verify-"));
let made;
before(async () => {
	made = await makeBundles(tmp());
});

function run(dir, ...args) {
	const r = spawnSync(process.execPath, [VERIFY, dir, ...args], { encoding: "utf8" });
	let out = null;
	try {
		out = JSON.parse(r.stdout);
	} catch {}
	return { code: r.status, out, stderr: r.stderr, stdout: r.stdout };
}
const status = (res, name) => res.out.checks.find((c) => c.name === name)?.status;
const detail = (res, name) => res.out.checks.find((c) => c.name === name)?.detail;
const failed = (res) => res.out.checks.filter((c) => c.status === "fail").map((c) => c.name);
const failedPrefix = (res, p) => failed(res).some((n) => n === p || n.startsWith(`${p}:`));

function copyBundle(key) {
	const dest = join(tmp(), "b");
	cpSync(made[key], dest, { recursive: true, verbatimSymlinks: true });
	return dest;
}
const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, f), "utf8"));
function editJson(dir, f, fn) {
	const v = readJson(dir, f);
	fn(v);
	writeFileSync(join(dir, f), `${JSON.stringify(v, null, 2)}\n`);
}
const lines = (p) => readFileSync(p, "utf8").split("\n").filter(Boolean);
const writeLines = (p, ls) => writeFileSync(p, `${ls.join("\n")}\n`);
function rechain(p) {
	let prev = ZERO;
	const out = lines(p).map((l, i) => {
		const line = canonical({ ...JSON.parse(l), seq: i, prev });
		prev = sha(line);
		return line;
	});
	writeLines(p, out);
}
function walk(dir) {
	const files = [];
	const links = [];
	const w = (d) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = join(d, e.name);
			const path = relative(dir, p);
			if (["SEAL.json", "harness-run-status.json"].includes(path)) continue;
			if (e.isDirectory()) w(p);
			else if (lstatSync(p).isSymbolicLink()) links.push({ path, target: readlinkSync(p) });
			else files.push({ path, bytes: statSync(p).size, sha256: sha(readFileSync(p)) });
		}
	};
	w(dir);
	return { files, links };
}
function chainHead(p) {
	const ls = lines(p);
	return { events: ls.length, head: ls.length ? sha(ls[ls.length - 1]) : ZERO };
}
/** What a forger holding the files would do: recompute the whole seal so it is internally consistent. */
function reseal(dir) {
	const { seal_sha256: _old, ...old } = readJson(dir, "SEAL.json");
	const { files, links } = walk(dir);
	const chains = {};
	for (const f of files) if (f.path.endsWith(".chain.jsonl")) chains[f.path] = { ok: true, ...chainHead(join(dir, f.path)), error: null };
	const body = { ...old, chains, files, links };
	const seal_sha256 = sha(canonical(body));
	writeFileSync(join(dir, "SEAL.json"), `${JSON.stringify({ ...body, seal_sha256 }, null, 2)}\n`);
	// the status file names the seal hash, so the forger rewrites that too
	if (existsSync(join(dir, "harness-run-status.json"))) editJson(dir, "harness-run-status.json", (s) => (s.seal_sha256 &&= seal_sha256));
	return seal_sha256;
}
/** The forger also rewrites a chain, linking it up again. */
function editChain(dir, f, fn) {
	const p = join(dir, f);
	writeLines(p, lines(p).map((l) => {
		const e = JSON.parse(l);
		fn(e);
		return canonical(e);
	}));
	rechain(p);
}
const sealOf = (dir) => readJson(dir, "SEAL.json").seal_sha256;
function expectBad(dir, ...names) {
	const r = run(dir);
	assert.equal(r.code, 1, `expected inconsistent, got ${r.code}: ${r.stdout.slice(0, 300)}`);
	assert.equal(r.out.overall, "inconsistent");
	for (const n of names) assert.ok(failedPrefix(r, n), `expected ${n} to fail; failed: ${failed(r).join(",")}`);
	return r;
}

describe("output contract", () => {
	test("JSON shape, exit 0, nothing else on stdout", () => {
		const r = run(made.pi);
		assert.equal(r.code, 0, r.stdout);
		assert.deepEqual(Object.keys(r.out).sort(), ["adapter_audit", "anchored", "checks", "overall", "schema"]);
		assert.equal(r.out.schema, "faro-verify/1");
		assert.equal(r.out.overall, "consistent");
		assert.equal(r.out.anchored, false);
		assert.deepEqual(r.out.adapter_audit, { verdict: "consistent", failed: [] });
		for (const c of r.out.checks) {
			assert.ok(["pass", "fail", "not_checked"].includes(c.status), c.name);
			assert.equal(typeof c.detail, "string");
		}
		for (const n of ["chain:controller.chain.jsonl", "chain:tap.chain.jsonl", "heads", "seal", "binding", "receipts", "usage", "record", "status", "audit", "completeness", "anchor"]) assert.ok(r.out.checks.some((c) => c.name === n), `check ${n} present`);
	});
	test("exit 2 on unusable input, nothing on stdout", () => {
		const t = tmp();
		for (const args of [[], [join(t, "nope")], [t], [made.pi, "--anchor", "nothex"], [made.pi, "--anchor"]]) {
			const r = spawnSync(process.execPath, [VERIFY, ...args], { encoding: "utf8" });
			assert.equal(r.status, 2, JSON.stringify(args));
			assert.equal(r.stdout, "");
		}
	});
});

describe("every adapter's own bundle", () => {
	for (const key of ["pi", "piCut", "piPrivate", "claude", "codex"]) {
		test(`${key} verifies consistent, with receipts, record, status and audit passing`, () => {
			const r = run(made[key]);
			assert.equal(r.code, 0, `${failed(r).map((n) => `${n}: ${detail(r, n)}`).join("\n")}${r.stderr}`);
			for (const n of ["seal", "binding", "receipts", "usage", "record", "status", "audit"]) assert.equal(status(r, n), "pass", `${n}: ${detail(r, n)}`);
		});
	}
});

describe("anchor", () => {
	test("absent anchor is not_checked, never pass", () => {
		const r = run(made.pi);
		assert.equal(status(r, "anchor"), "not_checked");
		assert.match(detail(r, "anchor"), /not anchored/);
	});
	test("the seal hash anchors; one chain's head covers only that file", () => {
		const whole = run(made.pi, "--anchor", sealOf(made.pi));
		assert.deepEqual([status(whole, "anchor"), whole.out.anchored], ["pass", true]);
		const one = run(made.pi, "--anchor", chainHead(join(made.pi, "controller.chain.jsonl")).head);
		assert.deepEqual([one.code, status(one, "anchor"), one.out.anchored], [0, "not_checked", false]);
		assert.match(detail(one, "anchor"), /covers only controller\.chain\.jsonl/);
	});
	test("wrong anchor fails and the record is inconsistent", () => {
		const r = run(made.pi, "--anchor", "ab".repeat(32));
		assert.equal(r.code, 1);
		assert.equal(r.out.overall, "inconsistent");
		assert.equal(status(r, "anchor"), "fail");
	});
});

describe("receipts", () => {
	for (const [key, stream, chain] of [["pi", "pi-events.jsonl", "pi-events.receipts.chain.jsonl"], ["claude", "claude-stream.jsonl", "claude-events.chain.jsonl"], ["codex", "native/codex-events.jsonl", "codex-events.receipts.chain.jsonl"]]) {
		test(`${key}: a changed stream line fails; a bundle without receipts is not_checked`, () => {
			const d = copyBundle(key);
			const ls = lines(join(d, stream));
			ls[0] = ls[0].replace("{", '{"edited":1,');
			writeLines(join(d, stream), ls);
			reseal(d);
			assert.match(detail(expectBad(d, "receipts"), "receipts"), /line 0/);
			const none = copyBundle(key);
			rmSync(join(none, chain));
			reseal(none);
			assert.equal(status(run(none), "receipts"), "not_checked");
		});
	}
});

describe("usage of the official adapters", () => {
	for (const [key, figure, sources] of [
		["claude", (r) => r.tokens.claude_reported.stream_deduped.v, ["claude-stream.jsonl", "claude-transcript"]],
		["codex", (r) => r.tokens.codex.sum_of_requests.v, ["native/codex-events.jsonl", "native/rollout"]],
	]) {
		test(`${key}: multiplied output tokens fail; without a source nothing passes`, () => {
			const d = copyBundle(key);
			editJson(d, "run-record.json", (r) => {
				const f = figure(r);
				if ("output" in f) f.output *= 9;
				else f.output_including_reasoning *= 9;
			});
			reseal(d);
			assert.match(detail(expectBad(d, "usage"), "usage"), /output/);
			const none = copyBundle(key);
			for (const s of sources) rmSync(join(none, s), { recursive: true });
			reseal(none);
			const r = run(none);
			assert.equal(status(r, "usage"), "not_checked", detail(r, "usage"));
			assert.equal(status(r, "completeness"), "fail");
		});
	}
});

describe("declarations, record, status and audit", () => {
	const edits = {
		model: (m) => (m.participant.model = "other-model"),
		effort: (m) => (m.participant.effort = "high"),
		tools: (m) => (m.task.tools = ["read", "bash"]),
		"billing class": (m) => (m.billing.allowed_classes = ["subscription"]),
		"data use": (m) => (m.data_use.classification = "TRAINING_PROHIBITED"),
	};
	for (const [what, fn] of Object.entries(edits)) {
		test(`private mode: ${what} changed in manifest.json fails binding`, () => {
			const d = copyBundle("piPrivate");
			editJson(d, "manifest.json", fn);
			reseal(d);
			assert.match(detail(expectBad(d, "binding"), "binding"), /stored_manifest_sha256/);
		});
	}
	test("private mode without the stored hash says the manifest is not bound", () => {
		const d = copyBundle("piPrivate");
		editChain(d, "controller.chain.jsonl", (e) => delete e.stored_manifest_sha256);
		reseal(d);
		const r = run(d);
		assert.equal(status(r, "binding"), "not_checked");
		assert.match(detail(r, "binding"), /manifest not bound/);
	});
	const lies = {
		pi: { model: (r) => (r.participant.model.requested.v = "x"), effort: (r) => (r.participant.effort.requested.v = "x"), "data use": (r) => (r.data_use.classification = "x"), status: (r) => (r.status = "refused") },
		claude: { model: (r) => (r.participant.requested_model.v = "x"), effort: (r) => (r.participant.requested_effort.v = "x"), "data use": (r) => (r.data_use.classification = "x"), status: (r) => (r.status = "ended_in_error") },
		codex: { model: (r) => (r.participant.model.requested.v = "x"), effort: (r) => (r.participant.effort.requested.v = "x"), "data use": (r) => (r.data_use.classification = "x"), status: (r) => (r.status = "interrupted") },
		piCut: { "a cut run called completed": (r) => (r.status = "completed") },
	};
	for (const [key, cases] of Object.entries(lies)) {
		for (const [what, fn] of Object.entries(cases)) {
			test(`${key}: ${what} rewritten in run-record.json fails record`, () => {
				const d = copyBundle(key);
				editJson(d, "run-record.json", fn);
				reseal(d);
				expectBad(d, "record");
			});
		}
	}
	test("a record from before this custody that called a signalled run completed is explained, not just refused", () => {
		const d = copyBundle("pi");
		editChain(d, "controller.chain.jsonl", (e) => {
			if (e.kind === "run_start") delete e.controller;
			if (e.kind === "run_end") Object.assign(e, { pi_exit_code: null, pi_term_signal: "SIGKILL" });
		});
		reseal(d);
		const r = run(d);
		assert.equal(status(r, "record"), "not_checked");
		assert.match(detail(r, "record"), /SIGKILL.*ended_in_error/);
	});
	test("status file: flipped state fails; removed is not_checked and the seal's state is reported", () => {
		const d = copyBundle("pi");
		editJson(d, "harness-run-status.json", (s) => (s.state = "model_failed"));
		assert.match(detail(expectBad(d, "status"), "status"), /state/);
		rmSync(join(d, "harness-run-status.json"));
		const r = run(d);
		assert.deepEqual([r.code, status(r, "status")], [0, "not_checked"]);
		assert.match(detail(r, "status"), /seal records state 'completed'/);
	});
	test("an audit that says inconsistent fails and names its findings", () => {
		const r = expectBad(made.claudeKey, "audit");
		assert.deepEqual(failed(r), ["audit"]);
		assert.deepEqual(r.out.adapter_audit, { verdict: "inconsistent", failed: ["funding.api_key_source"] });
		assert.match(detail(r, "audit"), /funding\.api_key_source/);
	});
	test("an audit rewritten to consistent does not match the seal's terminal record", () => {
		const d = copyBundle("claudeKey");
		editJson(d, "audit.json", (a) => Object.assign(a, { verdict: "consistent", findings: [] }));
		reseal(d);
		expectBad(d, "audit");
	});
	test("a listed link passes; retargeted or added fails seal", () => {
		const d = copyBundle("pi");
		symlinkSync("run-record.json", join(d, "latest"));
		reseal(d);
		assert.equal(run(d).code, 0, run(d).stdout);
		rmSync(join(d, "latest"));
		symlinkSync("audit.json", join(d, "latest"));
		assert.match(detail(expectBad(d, "seal"), "seal"), /link retargeted: latest/);
		symlinkSync("audit.json", join(d, "third"));
		assert.match(detail(expectBad(d, "seal"), "seal"), /third/);
	});
	test("a finalised bundle is partial: sealed after an interruption, by name", () => {
		const d = copyBundle("pi");
		for (const f of ["SEAL.json", "harness-run-status.json", "run-record.json", "audit.json"]) rmSync(join(d, f));
		const ctl = join(d, "controller.chain.jsonl");
		writeLines(ctl, lines(ctl).filter((l) => JSON.parse(l).kind !== "run_end"));
		finalise(d, { buildRecord: buildRunRecord, audit, harness: "pi", by: "the tester", isRunning: () => false, anchorLog: join(tmp(), "anchors.jsonl") });
		const r = expectBad(d, "completeness", "audit");
		assert.match(detail(r, "completeness"), /sealed after an interruption by the tester/);
		assert.match(detail(r, "audit"), /run\.incomplete.*finalised/);
		for (const n of ["seal", "record", "status"]) assert.equal(status(r, n), "pass", detail(r, n));
	});
});

for (const BASE of ["pi", "piCut"]) describe(`tamper cases are detected (${BASE})`, () => {
	const flip = (l) => l.replace('"kind":"', '"kind":"X');

	test("altered event byte in the middle of a chain", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p);
		ls[2] = flip(ls[2]);
		writeLines(p, ls);
		expectBad(d, "chain", "seal");
	});
	test("altered byte in the last record of a chain (chain alone cannot see it)", () => {
		const d = copyBundle(BASE);
		const p = join(d, "controller.chain.jsonl");
		const ls = lines(p);
		ls[ls.length - 1] = flip(ls[ls.length - 1]);
		writeLines(p, ls);
		expectBad(d, "heads", "seal");
	});
	test("deleted chain record, even with the seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p);
		ls.splice(2, 1);
		writeLines(p, ls);
		reseal(d);
		expectBad(d, "chain:tap.chain.jsonl");
	});
	test("reordered records, even with the seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p);
		[ls[1], ls[2]] = [ls[2], ls[1]];
		writeLines(p, ls);
		reseal(d);
		expectBad(d, "chain:tap.chain.jsonl");
	});
	test("truncated final line", () => {
		const d = copyBundle(BASE);
		const p = join(d, "observer.chain.jsonl");
		const b = readFileSync(p);
		writeFileSync(p, b.subarray(0, b.length - 5));
		expectBad(d, "chain:observer.chain.jsonl");
	});
	test("modified seal: a recorded file hash", () => {
		const d = copyBundle(BASE);
		const s = JSON.parse(readFileSync(join(d, "SEAL.json"), "utf8"));
		s.files[0].sha256 = "0".repeat(64);
		writeFileSync(join(d, "SEAL.json"), JSON.stringify(s, null, 2));
		expectBad(d, "seal");
	});
	test("modified seal: flipped sealed flag with seal hash recomputed", () => {
		const d = copyBundle(BASE);
		const { seal_sha256, ...body } = JSON.parse(readFileSync(join(d, "SEAL.json"), "utf8"));
		body.sealed = false;
		writeFileSync(join(d, "SEAL.json"), JSON.stringify({ ...body, seal_sha256: sha(canonical(body)) }, null, 2));
		expectBad(d, "seal");
	});
	test("file changed after sealing, and file added after sealing", () => {
		const d = copyBundle(BASE);
		writeFileSync(join(d, "pi-stderr.txt"), "changed\n");
		writeFileSync(join(d, "extra.txt"), "added\n");
		const r = expectBad(d, "seal");
		const detail = r.out.checks.find((c) => c.name === "seal").detail;
		assert.match(detail, /pi-stderr\.txt/);
		assert.match(detail, /extra\.txt/);
	});
	test("the controller's harness-run-status.json is not a file added after sealing", () => {
		const d = copyBundle(BASE);
		writeFileSync(join(d, "harness-run-status.json"), "{}\n");
		assert.equal(status(run(d), "seal"), "pass");
	});
	test("missing artifact (file deleted, seal untouched)", () => {
		const d = copyBundle(BASE);
		rmSync(join(d, "audit.json"));
		expectBad(d, "completeness", "seal");
	});
	test("missing artifact the seal no longer lists: declared tap log removed, seal regenerated", () => {
		const d = copyBundle(BASE);
		rmSync(join(d, "tap.chain.jsonl"));
		reseal(d);
		expectBad(d, "completeness");
	});
	test("partial run: controller log without run_end, seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "controller.chain.jsonl");
		const ls = lines(p);
		ls.pop();
		writeLines(p, ls);
		reseal(d);
		const r = expectBad(d, "completeness");
		assert.match(r.out.checks.find((c) => c.name === "completeness").detail, /partial|run_end/);
	});
	test("tap log cut before tap_stop, seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p);
		ls.pop();
		writeLines(p, ls);
		reseal(d);
		expectBad(d, "completeness");
	});
	test("usage in the record changed, seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "run-record.json");
		const rec = JSON.parse(readFileSync(p, "utf8"));
		rec.tokens.output_including_reasoning.v += 1;
		writeFileSync(p, `${JSON.stringify(rec, null, 2)}\n`);
		reseal(d);
		expectBad(d, "usage");
	});
	test("raw usage in the tap log changed, chain and seal regenerated", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p).map((l) => {
			const e = JSON.parse(l);
			if (e.kind === "response" && e.facts?.usage) e.facts.usage.output_tokens += 7;
			return canonical(e);
		});
		writeLines(p, ls);
		rechain(p);
		reseal(d);
		expectBad(d, "usage");
	});
	test("manifest replaced and seal regenerated: the controller chain still names the original", () => {
		const d = copyBundle(BASE);
		const p = join(d, "manifest.json");
		const m = JSON.parse(readFileSync(p, "utf8"));
		m.participant.model = "other-model";
		writeFileSync(p, `${JSON.stringify(m, null, 2)}\n`);
		reseal(d);
		expectBad(d, "binding");
	});
	test("full re-forge (edit, rechain, reseal) is invisible internally but not to the out-of-band anchor", () => {
		const d = copyBundle(BASE);
		const p = join(d, "tap.chain.jsonl");
		const ls = lines(p).map((l) => {
			const e = JSON.parse(l);
			if (e.kind === "tap_start") e.label = "forged";
			return canonical(e);
		});
		writeLines(p, ls);
		rechain(p);
		const forged = reseal(d);
		const original = sealOf(made[BASE]);
		const untouched = chainHead(join(made[BASE], "controller.chain.jsonl")).head;
		assert.notEqual(forged, original);
		const plain = run(d);
		assert.equal(plain.code, 0, "no internal check can see a consistent re-forge");
		assert.equal(status(plain, "anchor"), "not_checked");
		const anchored = run(d, "--anchor", original);
		assert.equal(anchored.code, 1);
		assert.equal(status(anchored, "anchor"), "fail");
		const partly = run(d, "--anchor", untouched);
		assert.deepEqual([status(partly, "anchor"), partly.out.anchored], ["not_checked", false], "an untouched chain head does not anchor a re-forge");
	});
});
