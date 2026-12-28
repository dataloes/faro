// node --test harness/pi/test/tap.test.mjs — the tap on its own, against a throwaway upstream (no Pi, no mock).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ChainLog, readChain, verifyChain } from "../lib/chainlog.mjs";
import { startTap } from "../lib/tap.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const SSE = ['data: {"id":"c1","model":"m-real","choices":[{"delta":{"content":"hel"},"finish_reason":null}]}\n\n', 'data: {"id":"c1","model":"m-real","choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n', 'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":4}}}\n\n', "data: [DONE]\n\n"];

function upstream(handler) {
	return new Promise((res) => {
		const seen = [];
		const s = http.createServer((req, rsp) => {
			const chunks = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
				handler(req, rsp);
			});
		});
		s.listen(0, "127.0.0.1", () => res({ port: s.address().port, seen, close: () => new Promise((r) => { s.closeAllConnections(); s.close(r); }) }));
	});
}
async function withTap(handler, pins, fn) {
	const up = await upstream(handler);
	const dir = mkdtempSync(join(os.tmpdir(), "faro-tap-"));
	const chain = new ChainLog(join(dir, "tap.chain.jsonl"));
	const tap = await startTap({ upstream: `http://127.0.0.1:${up.port}`, chain, pins });
	try {
		await fn(tap, up);
	} finally {
		await tap.close();
		chain.close();
		await up.close();
	}
	assert.equal(verifyChain(join(dir, "tap.chain.jsonl")).ok, true);
	return readChain(join(dir, "tap.chain.jsonl"));
}
const post = (tap, body, headers = {}) => fetch(`${tap.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer sk-ant-" + "api03-" + "S".repeat(30), ...headers }, body });

test("tap forwards bytes verbatim, records facts, never records the credential", async () => {
	const body = JSON.stringify({ model: "m-req", stream: true, reasoning_effort: "high", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "read" } }] });
	let got;
	const log = await withTap((_q, rsp) => { rsp.writeHead(200, { "content-type": "text/event-stream", "x-ratelimit-remaining-requests": "41", "set-cookie": "sid=private" }); for (const f of SSE) rsp.write(f); rsp.end(); }, null, async (tap, up) => {
		const r = await post(tap, body);
		got = await r.text();
		assert.equal(up.seen[0].body.toString(), body, "request body reached upstream unchanged");
		assert.equal(up.seen[0].headers.authorization.startsWith("Bearer sk-ant-"), true, "credential is forwarded, just not logged");
		assert.equal(r.headers.get("x-ratelimit-remaining-requests"), "41");
	});
	assert.equal(got, SSE.join(""), "response body reached the client unchanged");
	const rq = log.find((e) => e.kind === "request");
	const rs = log.find((e) => e.kind === "response");
	assert.equal(rq.body_sha256, sha(body));
	assert.equal(rq.summary.model, "m-req");
	assert.deepEqual(rq.headers.credentials.authorization, { scheme: "bearer", cls: "anthropic-api-key", len: 43 });
	assert.equal(rs.outcome, "complete");
	assert.equal(rs.body_sha256, sha(SSE.join("")));
	assert.deepEqual(rs.facts.models, ["m-real"]);
	assert.deepEqual(rs.facts.usage, { prompt_tokens: 11, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } });
	assert.equal(rs.headers.values["x-ratelimit-remaining-requests"], "41");
	const text = JSON.stringify(log);
	assert.ok(!text.includes("SSSS") && !text.includes("sid=private"), "no credential or cookie value in the log");
});

for (const [enc, compress] of [["gzip", zlib.gzipSync], ["br", zlib.brotliCompressSync]]) {
	test(`tap parses a decoded copy of a ${enc}-compressed stream and forwards the compressed bytes untouched`, async () => {
		const packed = compress(Buffer.from(SSE.join("")));
		let raw;
		const log = await withTap((_q, rsp) => { rsp.writeHead(200, { "content-type": "text/event-stream", "content-encoding": enc }); rsp.write(packed.subarray(0, 20)); rsp.end(packed.subarray(20)); }, null, async (tap) => {
			// read the raw (still compressed) bytes the client receives
			raw = await new Promise((res, rej) => {
				const q = http.request(`${tap.url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" } }, (r) => { const c = []; r.on("data", (d) => c.push(d)); r.on("end", () => res(Buffer.concat(c))); });
				q.on("error", rej);
				q.end(JSON.stringify({ model: "m", stream: true }));
			});
		});
		assert.equal(sha(raw), sha(packed), "compressed bytes forwarded verbatim");
		const rs = log.find((e) => e.kind === "response");
		assert.equal(rs.body_sha256, sha(packed));
		assert.equal(rs.outcome, "complete");
		assert.equal(rs.facts.content_encoding.parsed_from_decoded_copy, true);
		assert.deepEqual(rs.facts.models, ["m-real"]);
		assert.equal(rs.facts.usage.prompt_tokens, 11);
		assert.equal(rs.facts.done_marker, true);
	});
}

test("tap pins: a different model is refused and never reaches upstream", async () => {
	const log = await withTap((_q, rsp) => rsp.end("{}"), { model: "m-pinned" }, async (tap, up) => {
		const r = await post(tap, JSON.stringify({ model: "m-other", stream: false }));
		assert.equal(r.status, 403);
		assert.equal((await r.json()).error.type, "faro_policy_block");
		assert.equal(up.seen.length, 0);
		const ok = await post(tap, JSON.stringify({ model: "m-pinned", stream: false }));
		assert.equal(ok.status, 200);
		await ok.text();
		assert.equal(up.seen.length, 1);
	});
	assert.deepEqual(log.find((e) => e.kind === "policy_block").violations, [{ field: "model", pinned: "m-pinned", on_wire: "m-other" }]);
});

test("tap pins fail closed: an unreadable body is refused; strict 'off' refuses any effort or thinking budget", async () => {
	const log = await withTap((_q, rsp) => rsp.end("{}"), { model: "m", effort: null }, async (tap, up) => {
		assert.equal((await post(tap, "this is not json")).status, 403);
		assert.equal((await post(tap, JSON.stringify({ model: "m", reasoning_effort: "low" }))).status, 403);
		assert.equal((await post(tap, JSON.stringify({ model: "m", thinking: { type: "enabled", budget_tokens: 1024 } }))).status, 403);
		assert.equal(up.seen.length, 0);
		const ok = await post(tap, JSON.stringify({ model: "m" }));
		assert.equal(ok.status, 200);
		await ok.text();
		assert.equal(up.seen.length, 1);
	});
	assert.deepEqual(log.filter((e) => e.kind === "policy_block").map((e) => e.violations[0].field), ["body", "effort", "effort"]);
});

test("tap pins on a budget-style wire: strict needs the expected thinking budget; a matching budget passes", async () => {
	const budgetBody = (n) => JSON.stringify({ model: "m", thinking: { type: "enabled", budget_tokens: n } });
	// named level pinned, no budget stated: a level cannot be compared with a budget -> refused, with a hint
	let log = await withTap((_q, rsp) => rsp.end("{}"), { model: "m", effort: "medium" }, async (tap, up) => {
		assert.equal((await post(tap, budgetBody(8192))).status, 403);
		assert.equal(up.seen.length, 0);
	});
	assert.match(log.find((e) => e.kind === "policy_block").violations[0].hint, /effort_budget_tokens/);
	// budget stated: equal passes, different is refused
	log = await withTap((_q, rsp) => rsp.end("{}"), { model: "m", effort: "medium", effort_budget_tokens: 8192 }, async (tap, up) => {
		assert.equal((await post(tap, budgetBody(4096))).status, 403);
		assert.equal(up.seen.length, 0);
		const ok = await post(tap, budgetBody(8192));
		assert.equal(ok.status, 200);
		await ok.text();
		assert.equal(up.seen.length, 1);
		// a named level on the wire is still compared as a named level
		const named = await post(tap, JSON.stringify({ model: "m", reasoning_effort: "medium" }));
		assert.equal(named.status, 200);
		await named.text();
		assert.equal((await post(tap, JSON.stringify({ model: "m", reasoning_effort: "low" }))).status, 403);
	});
	assert.deepEqual(log.filter((e) => e.kind === "policy_block").map((e) => e.violations[0].field), ["effort_budget_tokens", "effort"]);
});

test("tap does not record query-string values and adds no Date header", async () => {
	let date = "unset";
	const log = await withTap((_q, rsp) => { rsp.sendDate = false; rsp.writeHead(200, { "content-type": "application/json" }); rsp.end("{}"); }, null, async (tap, up) => {
		const r = await fetch(`${tap.url}/v1/models?key=${"K".repeat(24)}&alt=sse`, { method: "POST", body: "{}" });
		date = r.headers.get("date");
		await r.text();
		assert.equal(up.seen[0].url, `/v1/models?key=${"K".repeat(24)}&alt=sse`, "query is forwarded");
	});
	const rq = log.find((e) => e.kind === "request");
	assert.equal(rq.path, "/v1/models");
	assert.deepEqual(rq.query_param_names, ["key", "alt"]);
	assert.ok(!JSON.stringify(log).includes("KKKK"));
	assert.equal(date, null);
});

test("tap outcomes: client closing after [DONE] on a kept-open stream is complete; closing earlier is a client abort", async () => {
	const run = async (frames) => {
		let done;
		const finished = new Promise((r) => (done = r));
		const log = await withTap((_q, rsp) => { rsp.writeHead(200, { "content-type": "text/event-stream" }); for (const f of frames) rsp.write(f); /* never ends: like a keep-alive server */ }, null, async (tap) => {
			const ac = new AbortController();
			const r = await fetch(`${tap.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", stream: true }), signal: ac.signal });
			const reader = r.body.getReader();
			let text = "";
			while (!text.includes(frames[frames.length - 1].trim())) text += new TextDecoder().decode((await reader.read()).value);
			ac.abort();
			await new Promise((r2) => setTimeout(r2, 150));
			done();
		});
		await finished;
		return log.find((e) => e.kind === "response");
	};
	const complete = await run(SSE);
	assert.equal(complete.outcome, "complete");
	assert.match(complete.closed_by, /after the stream's terminal event/);
	const aborted = await run(SSE.slice(0, 2));
	assert.equal(aborted.outcome, "client_abort");
});

test("tap outcomes: upstream that dies mid-body is reported and the client sees a broken stream", async () => {
	let clientError = null;
	const log = await withTap((_q, rsp) => { rsp.writeHead(200, { "content-type": "text/event-stream" }); rsp.write(SSE[0]); setTimeout(() => rsp.socket.destroy(), 30); }, null, async (tap) => {
		try {
			const r = await post(tap, JSON.stringify({ model: "m", stream: true }));
			await r.text();
		} catch (e) {
			clientError = e;
		}
	});
	assert.ok(clientError, "client must not be given a tidy end of stream");
	assert.match(log.find((e) => e.kind === "response").outcome, /upstream_(reset|truncated)/);
});
