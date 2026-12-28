// node --test harness/pi/test/record.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChainLog } from "../lib/chainlog.mjs";
import { buildRunRecord } from "../lib/record.mjs";

const chain = (path, events) => {
	const log = new ChainLog(path);
	for (const e of events) log.append(e);
	log.close();
};
function record({ end = { pi_exit_code: 0, pi_term_signal: null }, kind = "mock", events = [], observer = [] } = {}) {
	const d = mkdtempSync(join(os.tmpdir(), "faro-rec-"));
	chain(join(d, "controller.chain.jsonl"), [
		{ kind: "run_start", route_definition: { kind }, instrumentation: { rusage: true }, runtime: {} },
		{ kind: "run_end", status: "exited", ...end },
	]);
	if (events.length) writeFileSync(join(d, "pi-events.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
	if (observer.length) chain(join(d, "observer.chain.jsonl"), observer.map((ev) => ({ ev })));
	return buildRunRecord(d);
}

test("a signal is an error; no exit record under the accounting wrapper is not a completion", () => {
	assert.equal(record({ end: { pi_exit_code: null, pi_term_signal: "SIGKILL" } }).status, "ended_in_error");
	assert.equal(record({ end: { pi_exit_code: null, pi_term_signal: null } }).status, "ended_without_exit_record");
});

test("tool time says how many tools it does not cover", () => {
	const t = record({
		events: [
			{ type: "tool_execution_start", toolCallId: "1", toolName: "read" },
			{ type: "tool_execution_end", toolCallId: "1", durationMs: 5 },
			{ type: "tool_execution_start", toolCallId: "2", toolName: "bash" },
		],
	}).timing.tool_time_ms;
	assert.equal(t.v, 5);
	assert.equal(t.complete, false);
	assert.equal(t.calls_without_value, 1);
});

test("a price table without any costed message is unknown, not zero", () => {
	const c = record({
		kind: "hosted",
		observer: [{ k: "obs.session_start", model: { cost_table: { input: 3 } } }],
		events: [{ type: "message_end", message: { role: "assistant", content: [] } }],
	}).billing.pi_cost_estimate_usd;
	assert.equal(c.p, "unavailable");
	assert.equal(c.v, null);
});
