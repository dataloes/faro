#!/usr/bin/env python3
"""Deterministic mock LLM provider (stdlib only, loopback only).

  serve.py --scenario FILE --port N --log FILE [--held-out]
  serve.py --verify-log FILE        verify a hash chain (exit 0 ok)
  serve.py --self-test              run the public sample in-process, twice, compare

Endpoints: POST /v1/chat/completions (OpenAI style, stream or not), POST /v1/messages (Anthropic style),
GET /v1/models. Scenario format: see mp_scenario.py. Log format: see mp_chainlog.py. Event kinds:
server_start, request, response, cancel (the client went away), server_stop. Nothing is scored.
"""
import argparse, base64, hashlib, http.client, json, os, select, socket, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mp_chainlog, mp_scenario  # noqa: E402

OPENAI = ("/v1/chat/completions", "/chat/completions")
ANTHROPIC = ("/v1/messages", "/messages")
USAGE0 = {"input_tokens": 10, "output_tokens": 5, "reasoning_tokens": 0, "cache_read_tokens": 0}
KEEP_HEADERS = ("content-type", "accept", "anthropic-version", "user-agent")


class State:
    def __init__(self, sc, logpath):
        self.sc, self.lock, self.calls = sc, threading.Lock(), 0
        self.log = mp_chainlog.ChainLog(logpath)
        self.idle = threading.Event()  # never set: an interruptible wait that is not a sleep

    def next_call(self):
        with self.lock:
            self.calls += 1
            return self.calls

    def step(self, call):
        d, steps = self.sc.get("defaults", {}), self.sc.get("steps", [])
        s = steps[call - 1] if call <= len(steps) else {}
        m = dict(d, **s)
        m["usage"] = {**USAGE0, **d.get("usage", {}), **s.get("usage", {})}
        return m


class Gone(Exception):
    def __init__(self, phase):
        self.phase = phase


def err_body(style, status, message, typ, param=None, code=None):
    if style == "anthropic":
        return {"type": "error", "error": {"type": typ, "message": message}}
    return {"error": {"message": message, "type": typ, "param": param, "code": code}}


def frames_openai(call, model, step, include_usage):
    u, cid = step["usage"], "chatcmpl-mock-%d" % call

    def ch(delta, fin=None, **extra):
        return dict({"id": cid, "object": "chat.completion.chunk", "model": model,
                     "choices": [{"index": 0, "delta": delta, "finish_reason": fin}]}, **extra)
    out = [ch({"role": "assistant", "content": ""})]
    tcs = step.get("tool_calls")
    if tcs:
        for i, t in enumerate(tcs):
            args = json.dumps(t.get("arguments", {}))
            out.append(ch({"tool_calls": [{"index": i, "id": "call_%d_%d" % (call, i), "type": "function",
                                           "function": {"name": t["name"], "arguments": ""}}]}))
            out.append(ch({"tool_calls": [{"index": i, "function": {"arguments": args}}]}))
    else:
        words = step.get("text", "ok").split(" ")
        out += [ch({"content": w + (" " if i < len(words) - 1 else "")}) for i, w in enumerate(words)]
    out.append(ch({}, "tool_calls" if tcs else "stop"))
    if include_usage and not step.get("omit_usage"):
        out.append({"id": cid, "object": "chat.completion.chunk", "model": model, "choices": [], "usage": usage_openai(u)})
    return [b"data: " + json.dumps(o).encode() + b"\n\n" for o in out] + [b"data: [DONE]\n\n"]


def usage_openai(u):
    return {"prompt_tokens": u["input_tokens"], "completion_tokens": u["output_tokens"],
            "total_tokens": u["input_tokens"] + u["output_tokens"],
            "prompt_tokens_details": {"cached_tokens": u["cache_read_tokens"]},
            "completion_tokens_details": {"reasoning_tokens": u["reasoning_tokens"]}}


def body_openai(call, model, step):
    tcs = step.get("tool_calls")
    msg = {"role": "assistant", "content": None if tcs else step.get("text", "ok")}
    if tcs:
        msg["tool_calls"] = [{"id": "call_%d_%d" % (call, i), "type": "function",
                              "function": {"name": t["name"], "arguments": json.dumps(t.get("arguments", {}))}}
                             for i, t in enumerate(tcs)]
    b = {"id": "chatcmpl-mock-%d" % call, "object": "chat.completion", "model": model,
         "choices": [{"index": 0, "message": msg, "finish_reason": "tool_calls" if tcs else "stop"}]}
    if not step.get("omit_usage"):
        b["usage"] = usage_openai(step["usage"])
    return b


def usage_anthropic(u, out_only=False):
    r = {"output_tokens": u["output_tokens"]}
    if not out_only:  # Anthropic reports the uncached part of the input separately from cache reads
        r.update(input_tokens=u["input_tokens"] - u["cache_read_tokens"], cache_read_input_tokens=u["cache_read_tokens"],
                 cache_creation_input_tokens=0)
    return r


def content_anthropic(call, step):
    if step.get("tool_calls"):
        return [{"type": "tool_use", "id": "toolu_%d_%d" % (call, i), "name": t["name"], "input": t.get("arguments", {})}
                for i, t in enumerate(step["tool_calls"])]
    return [{"type": "text", "text": step.get("text", "ok")}]


def body_anthropic(call, model, step):
    b = {"id": "msg_mock_%d" % call, "type": "message", "role": "assistant", "model": model,
         "content": content_anthropic(call, step), "stop_reason": "tool_use" if step.get("tool_calls") else "end_turn",
         "stop_sequence": None}
    if not step.get("omit_usage"):
        b["usage"] = usage_anthropic(step["usage"])
    return b


def frames_anthropic(call, model, step):
    u = step["usage"]
    ev = lambda n, o: ("event: %s\ndata: %s\n\n" % (n, json.dumps(o))).encode()
    full = body_anthropic(call, model, step)
    start = dict(full, content=[], stop_reason=None)
    if "usage" in start:
        start["usage"] = dict(usage_anthropic(u), output_tokens=0)
    out = [ev("message_start", {"type": "message_start", "message": start})]
    for i, blk in enumerate(full["content"]):
        if blk["type"] == "text":
            words = blk["text"].split(" ")
            out.append(ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}))
            out += [ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "text_delta", "text": w + (" " if k < len(words) - 1 else "")}}) for k, w in enumerate(words)]
        else:
            out.append(ev("content_block_start", {"type": "content_block_start", "index": i, "content_block": dict(blk, input={})}))
            out.append(ev("content_block_delta", {"type": "content_block_delta", "index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps(blk["input"])}}))
        out.append(ev("content_block_stop", {"type": "content_block_stop", "index": i}))
    md = {"type": "message_delta", "delta": {"stop_reason": full["stop_reason"], "stop_sequence": None}}
    if not step.get("omit_usage"):
        md["usage"] = usage_anthropic(u, out_only=True)
    return out + [ev("message_delta", md), ev("message_stop", {"type": "message_stop"})]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    # ---- plumbing
    def _gone(self):
        """True when the client closed its side (peek sees EOF or a reset)."""
        try:
            if select.select([self.connection], [], [], 0)[0]:
                return self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True
        return False

    def _wait(self, ms, phase):
        """Wait ms, waking early if the client goes away. select on the socket is the timer."""
        deadline = ms / 1000.0
        import time
        end = time.monotonic() + deadline
        while True:
            left = end - time.monotonic()
            if left <= 0:
                return
            try:
                r = select.select([self.connection], [], [], left)[0]
                if r and self.connection.recv(1, socket.MSG_PEEK) == b"":
                    raise Gone(phase)
            except OSError:
                raise Gone(phase)
            if r:  # stray pipelined bytes: wait out the rest without busy-looping
                self.server.state.idle.wait(left)

    def _send(self, status, body, headers=None, ctype="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        h = [("Content-Type", ctype), ("Content-Length", str(len(data))), ("Connection", "close")] + list((headers or {}).items())
        try:
            self.send_response(status)
            for k, v in h:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data); self.wfile.flush()
        except OSError:
            raise Gone("write")
        self.close_connection = True

    def _chunk(self, b):
        try:
            self.wfile.write(b"%x\r\n" % len(b) + b + b"\r\n"); self.wfile.flush()
        except OSError:
            raise Gone("write")

    # ---- routes
    def do_GET(self):
        st = self.server.state
        if self.path.rstrip("/") in ("/v1/models", "/models"):
            data = [{"id": m, "object": "model"} for m in st.sc.get("models", [])]
            return self._send(200, {"object": "list", "data": data})
        self._send(404, err_body("openai", 404, "not found", "invalid_request_error"))

    def do_POST(self):
        st = self.server.state
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n)
        path = self.path.split("?")[0]
        style = "openai" if path in OPENAI else "anthropic" if path in ANTHROPIC else None
        call = st.next_call() if style else None
        try:
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError
        except ValueError:
            body = None
        rec = {"kind": "request", "call": call, "method": "POST", "path": path, "style": style,
               "auth_present": any(self.headers.get(k) for k in ("Authorization", "x-api-key")),
               "headers": {k: self.headers.get(k) for k in KEEP_HEADERS if self.headers.get(k)},
               "body_sha256": hashlib.sha256(raw).hexdigest()}
        if body is not None:
            rec["body"] = body
        else:
            rec["body_raw_b64"] = base64.b64encode(raw[:4096]).decode()
        st.log.append(rec)
        try:
            if not style:
                return self._reply(call, 404, err_body("openai", 404, "no such endpoint", "invalid_request_error"), "error")
            if body is None:
                return self._reply(call, 400, err_body(style, 400, "request body is not a JSON object", "invalid_request_error"), "error")
            self._completion(call, style, body)
        except Gone as g:
            st.log.append({"kind": "cancel", "call": call, "phase": g.phase, "frames_sent": getattr(g, "frames", 0)})
            self.close_connection = True

    def _reply(self, call, status, body, outcome, headers=None, **extra):
        self.server.state.log.append(dict({"kind": "response", "call": call, "status": status, "stream": False,
                                           "outcome": outcome, "body": body, "headers": headers or {}}, **extra))
        self._send(status, body, headers)

    def _error(self, call, style, e):
        h = {"retry-after": str(e["retry_after"])} if e.get("retry_after") is not None else {}
        status = e["status"]
        typ = e.get("type") or ("rate_limit_error" if status == 429 else "api_error" if status >= 500 else "invalid_request_error")
        b = err_body(style, status, e.get("message") or "mock error %d" % status, typ, code=e.get("code"))
        self._reply(call, status, b, "error", h)

    def _completion(self, call, style, body):
        st, sc = self.server.state, self.server.state.sc
        model = body.get("model", "")
        effort = body.get("reasoning_effort") or (body.get("output_config") or {}).get("effort")
        q = sc.get("quota")
        if q and call > q["after_calls"]:
            return self._error(call, style, {"status": 429, "retry_after": q.get("retry_after"), "code": "insufficient_quota",
                                             "type": "insufficient_quota", "message": q.get("message", "You exceeded your current quota.")})
        if "models" in sc and model not in sc["models"]:
            return self._reply(call, 400, err_body(style, 400, "The model `%s` does not exist or you do not have access to it." % model,
                                                   "invalid_request_error", "model", "model_not_found"), "error")
        allowed = sc.get("efforts", {}).get(model)
        if effort is not None and allowed is not None and effort not in allowed:
            return self._reply(call, 400, err_body(style, 400, "Unsupported value: '%s' is not supported with the '%s' model. Supported values are: %s." % (
                effort, model, ", ".join("'%s'" % a for a in allowed)), "invalid_request_error", "reasoning_effort", "unsupported_value"), "error")
        step = st.step(call)
        if step.get("delay_ms"):
            self._wait(step["delay_ms"], "delay")
        if step.get("error"):
            return self._error(call, style, step["error"])
        stream = bool(body.get("stream"))
        meta = {"model": model, "effort": effort, "usage": None if step.get("omit_usage") else step["usage"],
                "text": None if step.get("tool_calls") else step.get("text", "ok"), "tool_calls": step.get("tool_calls")}
        if not stream:
            b = (body_openai if style == "openai" else body_anthropic)(call, model, step)
            return self._reply(call, 200, b, "ok", **meta)
        inc = bool((body.get("stream_options") or {}).get("include_usage"))
        frames = frames_openai(call, model, step, inc) if style == "openai" else frames_anthropic(call, model, step)
        fault = step.get("stream_fault")
        try:
            self.send_response(200)
            for k, v in (("Content-Type", "text/event-stream"), ("Cache-Control", "no-cache"),
                         ("Transfer-Encoding", "chunked"), ("Connection", "close")):
                self.send_header(k, v)
            self.end_headers(); self.wfile.flush()
        except OSError:
            raise Gone("write")
        self.close_connection = True
        sent = 0
        try:
            for i, f in enumerate(frames):
                if fault and i == fault.get("after_chunks", 0):
                    break
                if i and step.get("chunk_delay_ms"):
                    self._wait(step["chunk_delay_ms"], "stream")
                self._chunk(f); sent += 1
            else:
                fault = None
        except Gone as g:
            g.frames = sent
            raise
        outcome = "ok"
        if fault and fault["kind"] == "malformed":
            self._chunk(b'data: {"id":"mock","choices":[{"delta":{"content":\n\n')
            self.wfile.write(b"0\r\n\r\n"); self.wfile.flush()
            outcome = "fault_malformed"
        elif fault:  # disconnect: no terminating chunk, reset the connection
            outcome = "fault_disconnect"
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
        else:
            self.wfile.write(b"0\r\n\r\n"); self.wfile.flush()
        st.log.append(dict({"kind": "response", "call": call, "status": 200, "stream": True, "outcome": outcome,
                            "frames_sent": sent, "frames_total": len(frames)}, **meta))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_close(self):
        self.state.log.append({"kind": "server_stop", "calls": self.state.calls})
        self.state.log.close()
        super().server_close()


def make_server(sc, port, logpath):
    srv = Server(("127.0.0.1", port), Handler)
    srv.state = State(sc, logpath)
    srv.state.log.append({"kind": "server_start", "scenario": sc["name"], "scenario_sha256": sc["_sha256"], "held_out": sc["_held_out"]})
    return srv


def normalize(logpath):
    """Log lines without time, for determinism comparison."""
    out = []
    for l in open(logpath):
        e = json.loads(l)
        for k in ("t", "prev"):
            e.pop(k, None)
        out.append(json.dumps(e, sort_keys=True))
    return out


def self_test():
    here = os.path.dirname(os.path.abspath(__file__))
    sc = mp_scenario.load(os.path.join(here, "sample.json"))
    runs = []
    for _ in range(2):
        with tempfile.TemporaryDirectory() as d:
            lp = os.path.join(d, "log.jsonl")
            srv = make_server(sc, 0, lp)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            seen = []
            for i in range(len(sc["steps"]) + 1):
                c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
                c.request("POST", "/v1/chat/completions", json.dumps({"model": sc["models"][0], "stream": i % 2 == 1, "messages": []}),
                          {"Content-Type": "application/json"})
                try:
                    r = c.getresponse(); seen.append(r.status); r.read()
                except http.client.IncompleteRead:
                    seen.append("cut")
                except (ConnectionError, http.client.HTTPException):
                    seen.append("cut")
            srv.shutdown(); t.join(); srv.server_close()
            ok, n, err = mp_chainlog.verify(lp)
            if not ok:
                print("SELFTEST FAIL chain:", err); return 1
            runs.append((seen, normalize(lp)))
    if runs[0] != runs[1]:
        print("SELFTEST FAIL: two runs differ"); return 1
    print("SELFTEST OK statuses=%s events=%d digest=%s" % (runs[0][0], len(runs[0][1]), hashlib.sha256("\n".join(runs[0][1]).encode()).hexdigest()[:16]))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--scenario"); ap.add_argument("--port", type=int); ap.add_argument("--log")
    ap.add_argument("--held-out", action="store_true", help="scenario file is held-out: must be outside the repo")
    ap.add_argument("--verify-log"); ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    if a.verify_log:
        ok, n, err = mp_chainlog.verify(a.verify_log)
        print("CHAIN OK %d events" % n if ok else "CHAIN BROKEN: " + err)
        return 0 if ok else 1
    if not (a.scenario and a.port is not None and a.log):
        ap.error("--scenario, --port and --log are required")
    try:
        sc = mp_scenario.load(a.scenario, a.held_out)
    except (mp_scenario.ScenarioError, OSError) as e:
        print("scenario refused:", e, file=sys.stderr); return 2
    srv = make_server(sc, a.port, a.log)
    print("mockprovider listening on 127.0.0.1:%d scenario=%s" % (srv.server_address[1], sc["name"]), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
