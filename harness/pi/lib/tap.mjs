// FARO wire tap: a loopback reverse proxy that sits between Pi and the provider endpoint, on the CONTROLLER side of
// the boundary. It forwards request and response bytes unchanged and records what crossed the wire in a hash chain.
//
// What it changes (all of it; `faro-pi compare` measures it against a run without the tap):
//   - Pi's configured base URL points at the tap (host:port differs). Path, query, body and every header the client
//     sent are forwarded verbatim, except `Host`, which is set to the upstream authority as any proxy must.
//   - the tap is an HTTP hop of its own: hop-by-hop `Connection` handling is per connection (Node adds
//     `Connection: close` upstream when the client sent none, and its own `Connection` header downstream), and stream
//     chunks are re-segmented. Response status, end-to-end headers and body bytes are passed through unchanged.
//   - one extra loopback hop of latency per request.
//   - with `pins`, a request whose model/effort differs from the manifest, or whose body is not readable JSON, is
//     refused with HTTP 403 and never reaches the provider (fail-closed "no silent substitution").
// What it never does: retry, cache, reorder, rewrite, or log a credential value.
import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describeRawHeaders } from "./redact.mjs";
import { ResponseFacts, summarizeRequest, wireEffort, wireThinkingBudget } from "./wire.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");

export function startTap({ upstream, chain, blobsDir = null, content = "hash", pins = null, label = "tap" }) {
	const up = new URL(upstream);
	const client = up.protocol === "https:" ? https : http;
	const basePath = up.pathname.replace(/\/$/, "");
	let call = 0;
	const t0 = performance.now();
	const rel = () => Math.round((performance.now() - t0) * 1000) / 1000;
	const stats = { requests: 0, blocked: 0, completed: 0, client_aborts: 0, upstream_errors: 0, overhead_ms: [] };
	const pendingLogs = new Set(); // response records still waiting for a decoded copy to drain
	if (blobsDir) mkdirSync(blobsDir, { recursive: true });
	const blob = (buf) => {
		const h = sha(buf);
		if (blobsDir && content === "full") writeFileSync(join(blobsDir, h), buf, { flag: "w" });
		return h;
	};

	const server = http.createServer((req, res) => {
		const n = ++call;
		stats.requests++;
		const tReq = rel();
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("error", () => {});
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			let parsed = null;
			try {
				parsed = body.length ? JSON.parse(body.toString("utf8")) : null;
			} catch {
				parsed = null;
			}
			const summary = summarizeRequest(parsed);
			const tRecv = rel();
			chain.append({
				kind: "request",
				call: n,
				t_rel_ms: tReq,
				method: req.method,
				// query strings can carry keys (e.g. ?key=...): keep the path and the parameter NAMES only
				path: req.url.split("?")[0],
				query_param_names: req.url.includes("?") ? [...new URLSearchParams(req.url.slice(req.url.indexOf("?") + 1)).keys()] : [],
				upstream: `${up.protocol}//${up.host}${basePath}`,
				headers: describeRawHeaders(req.rawHeaders),
				body_sha256: blob(body),
				body_bytes: body.length,
				body_is_json: parsed !== null,
				summary,
			});

			// ---- fail-closed policy pins (only ever refuses; never rewrites)
			if (pins && req.method === "POST") {
				const violations = [];
				// Fail closed: a body the tap cannot read cannot be shown to match the manifest.
				const identityPinned = pins.model !== undefined || pins.effort !== undefined;
				if (!parsed && identityPinned) violations.push({ field: "body", pinned: "a JSON object", on_wire: "unparseable" });
				if (parsed && pins.model && summary.model !== pins.model) violations.push({ field: "model", pinned: pins.model, on_wire: summary.model });
				if (parsed && pins.effort !== undefined) {
					const w = wireEffort(summary.effort_fields);
					const budget = wireThinkingBudget(summary.effort_fields);
					if (pins.effort !== null && w === null && budget !== null) {
						// Budget-style wire: the named level is not on the wire at all. It can only be checked against a
						// budget the manifest states; otherwise strict mode cannot show the request matches, and refuses.
						if (pins.effort_budget_tokens === undefined) violations.push({ field: "effort", pinned: pins.effort, on_wire: `thinking.budget_tokens=${budget}`, hint: "this wire carries effort as a token budget: strict mode needs participant.effort_budget_tokens" });
						else if (budget !== pins.effort_budget_tokens) violations.push({ field: "effort_budget_tokens", pinned: pins.effort_budget_tokens, on_wire: budget });
					} else if (w !== pins.effort) violations.push({ field: "effort", pinned: pins.effort, on_wire: w });
					else if (pins.effort === null && budget !== null) violations.push({ field: "effort", pinned: null, on_wire: `thinking.budget_tokens=${budget}` });
				}
				if (violations.length) {
					stats.blocked++;
					const msg = `FARO policy block: request differs from the run manifest (${violations.map((v) => `${v.field}: pinned ${JSON.stringify(v.pinned)}, on wire ${JSON.stringify(v.on_wire)}`).join("; ")}). Not forwarded.`;
					const payload = JSON.stringify({ type: "error", error: { type: "faro_policy_block", code: "faro_policy_block", message: msg } });
					chain.append({ kind: "policy_block", call: n, t_rel_ms: rel(), violations, status_returned: 403 });
					res.writeHead(403, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), connection: "close", "x-faro-tap": "policy-block" });
					res.end(payload);
					return;
				}
			}

			// ---- forward verbatim
			const headers = [];
			for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
				const k = req.rawHeaders[i];
				if (k.toLowerCase() === "host") headers.push(k, up.host);
				else headers.push(k, req.rawHeaders[i + 1]);
			}
			const tFwd = rel();
			let state = "pending"; // pending -> headers -> done | client_abort | upstream_error
			let frames = 0;
			let bytes = 0;
			const facts = new ResponseFacts();
			const hash = createHash("sha256");
			const keep = content === "full" ? [] : null;
			let tHeaders = null;
			let tFirstByte = null;
			let isSse = false;
			let status = null;
			let respHeaders = null;

			const ureq = client.request({ protocol: up.protocol, hostname: up.hostname, port: up.port || (up.protocol === "https:" ? 443 : 80), method: req.method, path: basePath + req.url, headers, agent: false });

			const finish = (outcome, extra = {}) => {
				if (state === "done" || state === "client_abort" || state === "upstream_error") return;
				const prior = state;
				state = outcome === "complete" ? "done" : outcome === "client_abort" ? "client_abort" : "upstream_error";
				const bodyBuf = keep ? Buffer.concat(keep) : null;
				const f = facts.end(isSse, !isSse ? nonSseText : null);
				if (contentEncoding) f.content_encoding = { encoding: contentEncoding, parsed_from_decoded_copy: !!decoder && !decodeError, note: !decoder ? "unsupported encoding: wire facts (model, usage, finish) are unavailable for this response" : decodeError ? "decoding failed: wire facts may be incomplete" : "bytes forwarded as received; a decoded copy was parsed" };
				const digest = hash.digest("hex");
				if (bodyBuf && blobsDir) writeFileSync(join(blobsDir, digest), bodyBuf, { flag: "w" });
				if (outcome === "complete") stats.completed++;
				else if (outcome === "client_abort") stats.client_aborts++;
				else stats.upstream_errors++;
				chain.append({
					kind: "response",
					call: n,
					outcome,
					phase: prior,
					status,
					headers: respHeaders,
					stream: isSse,
					t_rel_ms: rel(),
					timing_ms: {
						request_read: Math.round((tRecv - tReq) * 1000) / 1000,
						tap_before_forward: Math.round((tFwd - tRecv) * 1000) / 1000,
						upstream_headers: tHeaders === null ? null : Math.round((tHeaders - tFwd) * 1000) / 1000,
						first_body_byte: tFirstByte === null ? null : Math.round((tFirstByte - tFwd) * 1000) / 1000,
						total: Math.round((rel() - tFwd) * 1000) / 1000,
					},
					chunks_forwarded: frames,
					body_bytes: bytes,
					body_sha256: digest,
					facts: f,
					...extra,
				});
				stats.overhead_ms.push(tFwd - tRecv);
			};

			let nonSseText = "";
			let upstreamEnded = false;
			let contentEncoding = null;
			let decoder = null;
			let decodeError = false;
			const parse = (c) => {
				if (isSse) facts.sse(c.toString("utf8"));
				else if (nonSseText.length < 4 * 1024 * 1024) nonSseText += c.toString("utf8");
			};
			ureq.on("response", (ures) => {
				state = "headers";
				tHeaders = rel();
				status = ures.statusCode;
				respHeaders = describeRawHeaders(ures.rawHeaders);
				isSse = /text\/event-stream/i.test(String(ures.headers["content-type"] ?? ""));
				// A compressed body is forwarded as received; a decompressed COPY feeds the parser.
				const enc = String(ures.headers["content-encoding"] ?? "").trim().toLowerCase();
				if (enc && enc !== "identity") {
					contentEncoding = enc;
					const mk = { gzip: zlib.createGunzip, "x-gzip": zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress, zstd: zlib.createZstdDecompress }[enc];
					try {
						// finishFlush lets a truncated gzip/deflate stream yield what it has instead of erroring
						decoder = mk ? (enc === "br" || enc === "zstd" ? mk() : mk({ finishFlush: zlib.constants.Z_SYNC_FLUSH })) : null;
					} catch {
						decoder = null;
					}
					if (decoder) {
						decoder.on("data", (c) => parse(c));
						decoder.on("error", () => (decodeError = true));
					}
				}
				// rawHeaders preserves the provider's header names, order and duplicates
				const out = [];
				for (let i = 0; i + 1 < ures.rawHeaders.length; i += 2) out.push([ures.rawHeaders[i], ures.rawHeaders[i + 1]]);
				try {
					res.sendDate = false; // do not add a Date header the provider did not send
					res.writeHead(ures.statusCode, ures.statusMessage, out);
					res.flushHeaders();
				} catch {
					/* client already gone */
				}
				ures.on("data", (c) => {
					if (tFirstByte === null) tFirstByte = rel();
					frames++;
					bytes += c.length;
					hash.update(c);
					if (keep) keep.push(c);
					if (!contentEncoding) parse(c);
					else if (decoder && !decodeError) decoder.write(c);
					res.write(c);
				});
				ures.on("end", () => {
					// The client is served first; the log entry waits for the decoded copy (if any) to drain.
					const logged = (outcome, extra) => {
						if (decoder && !decodeError && !decoder.writableEnded) {
							let once = false;
							let release;
							const p = new Promise((r) => (release = r));
							pendingLogs.add(p);
							const go = () => { if (!once) { once = true; finish(outcome, extra); pendingLogs.delete(p); release(); } };
							decoder.once("end", go);
							decoder.once("error", go);
							decoder.once("close", go);
							decoder.end();
						} else finish(outcome, extra);
					};
					upstreamEnded = true; // from here on a closing client socket is our own doing, not a cancellation
					if (ures.complete) {
						res.end();
						logged("complete");
					} else {
						// upstream closed without the terminating chunk: propagate the broken stream, do not tidy it up
						res.socket?.resetAndDestroy?.() ?? res.destroy();
						logged("upstream_truncated", { error: "upstream closed before the body was complete" });
					}
				});
				ures.on("aborted", () => {
					finish("upstream_reset", { error: "upstream aborted the response" });
					res.socket?.resetAndDestroy?.() ?? res.destroy();
				});
				ures.on("error", (e) => {
					finish("upstream_reset", { error: String(e.code ?? e.message) });
					res.socket?.resetAndDestroy?.() ?? res.destroy();
				});
			});
			ureq.on("error", (e) => {
				if (state === "client_abort" || state === "done") return;
				finish(state === "pending" ? "upstream_connect_error" : "upstream_reset", { error: String(e.code ?? e.message) });
				res.socket?.resetAndDestroy?.() ?? res.destroy();
			});
			// the client (Pi) went away: cancel upstream immediately so the provider sees the cancellation too
			res.on("close", () => {
				if (upstreamEnded || state === "done" || state === "upstream_error" || state === "client_abort") return;
				// Streaming clients commonly drop the connection as soon as they have read the stream's terminal event
				// ([DONE], message_stop, response.completed), before the server ends the HTTP transfer. Observed with
				// llama.cpp, which keeps the connection open. That is a completed response, not a cancellation.
				if (isSse && facts.terminal_event) finish("complete", { closed_by: "client, after the stream's terminal event and before the HTTP transfer was formally ended" });
				else finish("client_abort", { error: "client closed the connection before the response completed" });
				ureq.destroy();
			});
			ureq.end(body);
		});
	});
	server.keepAliveTimeout = 0;

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			chain.append({ kind: "tap_start", label, listen: `127.0.0.1:${port}`, upstream: `${up.protocol}//${up.host}${basePath}`, content_mode: content, pins: pins ?? null });
			resolve({
				port,
				url: `http://127.0.0.1:${port}`,
				stats,
				close: async () => {
					await Promise.race([Promise.all([...pendingLogs]), new Promise((r) => setTimeout(r, 2000))]);
					return new Promise((r) => {
						server.closeAllConnections?.();
						server.close(() => {
							chain.append({ kind: "tap_stop", requests: stats.requests, completed: stats.completed, blocked: stats.blocked, client_aborts: stats.client_aborts, upstream_errors: stats.upstream_errors });
							r();
						});
					});
				},
			});
		});
	});
}
