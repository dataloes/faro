// node --test harness/pi/test/compare.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainLog } from "../lib/chainlog.mjs";
import { compareRuns } from "../lib/compare.mjs";

const chain = (path, events) => {
	const log = new ChainLog(path);
	for (const e of events) log.append(e);
	log.close();
};
const tmp = () => mkdtempSync(join(os.tmpdir(), "faro-cmp-"));
const tapped = (path) => {
	const d = tmp();
	chain(join(d, "tap.chain.jsonl"), [{ kind: "request", call: 1, body_sha256: "a".repeat(64), headers: { values: {} }, path }]);
	return d;
};
// Every plane present.
const full = ({ text = "t", files = { "a.txt": "1" }, listing = true } = {}) => {
	const d = tmp();
	mkdirSync(join(d, "provider"));
	chain(join(d, "provider", "mock.chain.jsonl"), [
		{ kind: "request", call: 1, body_sha256: "a".repeat(64), headers: {}, path: "/v1" },
		{ kind: "response", call: 1, status: 200, outcome: "ok", text: "hi" },
	]);
	chain(join(d, "controller.chain.jsonl"), listing ? [{ kind: "workdir_after", files }] : []);
	writeFileSync(join(d, "pi-events.jsonl"), "");
	writeFileSync(join(d, "run-record.json"), JSON.stringify({ status: "completed", tool_activity: [], final_assistant_text_sha256: { sha256: text } }));
	return d;
};

test("a different request path is a difference even with equal bodies and no responses", () => {
	assert.equal(compareRuns(tapped("/v1/a"), tapped("/v1/b")).equivalent, false);
});

test("without responses or a work listing the answer is unknown, and says which planes were not compared", () => {
	const r = compareRuns(tapped("/v1/a"), tapped("/v1/a"));
	assert.equal(r.equivalent, null);
	assert.ok(r.not_compared.includes("provider_responses") && r.not_compared.includes("workdir"));
	assert.ok(r.compared.includes("request_bodies"));
	assert.equal(r.every_provider_response_identical, null);
});

test("two empty folders are unknown", () => {
	const r = compareRuns(tmp(), tmp());
	assert.equal(r.equivalent, null);
	assert.deepEqual(r.compared, []);
	assert.equal(r.every_request_body_byte_identical, null);
});

test("all planes equal is equivalent", () => {
	const r = compareRuns(full(), full());
	assert.deepEqual(r.not_compared, []);
	assert.equal(r.equivalent, true);
});

test("one differing plane is false even when another is missing", () => {
	assert.equal(compareRuns(full(), full({ text: "u" })).equivalent, false);
	assert.equal(compareRuns(full({ text: "u" }), full({ listing: false })).equivalent, false);
});
