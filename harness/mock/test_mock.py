"""Tests for the mock provider. Run: python3 harness/mock/test_mock.py"""
import http.client, json, os, signal, socket, subprocess, sys, tempfile, threading, time, unittest

MP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, MP)
import mp_chainlog, mp_scenario, serve  # noqa: E402

D = {"usage": {"input_tokens": 100, "output_tokens": 20, "reasoning_tokens": 8, "cache_read_tokens": 40}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.servers = []

    def start(self, scenario):
        scenario.setdefault("name", "t")
        path = os.path.join(self.tmp.name, "s%d.json" % len(self.servers))
        with open(path, "w") as f:
            json.dump(scenario, f)
        self.logp = os.path.join(self.tmp.name, "log%d.jsonl" % len(self.servers))
        srv = serve.make_server(mp_scenario.load(path), 0, self.logp)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        self.servers.append((srv, t))
        self.addCleanup(self.stop, srv, t)
        self.srv = srv
        self.port = srv.server_address[1]
        return srv

    def stop(self, srv, t):
        srv.shutdown(); t.join(); srv.server_close()

    def post(self, path, body, headers=None, raw=False):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request("POST", path, json.dumps(body), dict({"Content-Type": "application/json"}, **(headers or {})))
        r = c.getresponse()
        data = r.read()
        return r, (data if raw else json.loads(data))

    def chat(self, **kw):
        body = {"model": "mock-1", "messages": [{"role": "user", "content": "hi"}]}
        body.update(kw)
        return self.post("/v1/chat/completions", body, raw=bool(kw.get("stream")))

    def events(self, kind=None):
        ok, n, err = mp_chainlog.verify(self.logp)
        self.assertTrue(ok, err)
        with open(self.logp) as f:
            out = [json.loads(l) for l in f]
        return [e for e in out if kind is None or e["kind"] == kind]

    @staticmethod
    def sse(raw):
        return [b[6:] for b in raw.decode().split("\n\n") if b.startswith("data: ")]


class TestOpenAI(Base):
    def test_nonstream_fixed_counts(self):
        self.start({"defaults": dict(D, text="hello there")})
        r, b = self.chat()
        self.assertEqual(r.status, 200)
        self.assertEqual(b["choices"][0]["message"]["content"], "hello there")
        self.assertEqual(b["usage"], {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120,
                                      "prompt_tokens_details": {"cached_tokens": 40},
                                      "completion_tokens_details": {"reasoning_tokens": 8}})

    def test_stream_usage_only_when_asked(self):
        self.start({"defaults": dict(D, text="a b c")})
        r, raw = self.chat(stream=True, stream_options={"include_usage": True})
        parts = self.sse(raw)
        self.assertEqual(parts[-1], "[DONE]")
        chunks = [json.loads(p) for p in parts[:-1]]
        self.assertEqual("".join(c["choices"][0]["delta"].get("content", "") for c in chunks if c["choices"]), "a b c")
        self.assertEqual(chunks[-1]["usage"]["prompt_tokens"], 100)
        r, raw = self.chat(stream=True)
        self.assertFalse(any('"usage"' in p for p in self.sse(raw)))

    def test_tool_call(self):
        self.start({"defaults": dict(D), "steps": [{"tool_calls": [{"name": "read", "arguments": {"path": "x"}}]}]})
        r, b = self.chat()
        m = b["choices"][0]
        self.assertEqual(m["finish_reason"], "tool_calls")
        tc = m["message"]["tool_calls"][0]
        self.assertEqual((tc["function"]["name"], json.loads(tc["function"]["arguments"])), ("read", {"path": "x"}))
        self.start({"defaults": dict(D), "steps": [{"tool_calls": [{"name": "read", "arguments": {"path": "x"}}]}]})
        r, raw = self.chat(stream=True)
        chunks = [json.loads(p) for p in self.sse(raw)[:-1]]
        args = "".join(t["function"].get("arguments", "") for c in chunks if c["choices"]
                       for t in c["choices"][0]["delta"].get("tool_calls", []))
        self.assertEqual(json.loads(args), {"path": "x"})

    def test_errors(self):
        self.start({"defaults": dict(D), "steps": [
            {"error": {"status": 429, "retry_after": 7}}, {"error": {"status": 429}}, {"error": {"status": 500}}]})
        r, b = self.chat()
        self.assertEqual((r.status, r.getheader("retry-after")), (429, "7"))
        self.assertIn("message", b["error"])
        r, b = self.chat()
        self.assertEqual((r.status, r.getheader("retry-after")), (429, None))
        r, b = self.chat()
        self.assertEqual(r.status, 500)
        r, b = self.chat()
        self.assertEqual(r.status, 200)  # steps are consumed once, then defaults

    def test_quota_exhaustion(self):
        self.start({"defaults": dict(D), "quota": {"after_calls": 2, "retry_after": 60}})
        self.assertEqual([self.chat()[0].status for _ in range(2)], [200, 200])
        r, b = self.chat()
        self.assertEqual((r.status, r.getheader("retry-after"), b["error"]["code"]), (429, "60", "insufficient_quota"))
        self.assertEqual(self.chat()[0].status, 429)

    def test_unsupported_model_and_effort(self):
        self.start({"defaults": dict(D), "models": ["mock-1", "mock-r"], "efforts": {"mock-r": ["low", "high"]}})
        r, b = self.chat(model="nope")
        self.assertEqual((r.status, b["error"]["param"], b["error"]["code"]), (400, "model", "model_not_found"))
        r, b = self.chat(model="mock-r", reasoning_effort="xhigh")
        self.assertEqual((r.status, b["error"]["param"]), (400, "reasoning_effort"))
        self.assertIn("low", b["error"]["message"])
        self.assertEqual(self.chat(model="mock-r", reasoning_effort="low")[0].status, 200)

    def test_malformed_stream(self):
        self.start({"defaults": dict(D, text="a b c d"), "steps": [{"stream_fault": {"kind": "malformed", "after_chunks": 2}}]})
        r, raw = self.chat(stream=True)
        parts = self.sse(raw)
        self.assertEqual(len(parts), 3)
        json.loads(parts[0]); json.loads(parts[1])
        with self.assertRaises(ValueError):
            json.loads(parts[2])
        self.assertEqual(self.events("response")[0]["outcome"], "fault_malformed")

    def test_midstream_disconnect(self):
        self.start({"defaults": dict(D, text="a b c d"), "steps": [{"stream_fault": {"kind": "disconnect", "after_chunks": 2}}]})
        with self.assertRaises(http.client.IncompleteRead):
            self.chat(stream=True)
        self.assertEqual(self.events("response")[0]["outcome"], "fault_disconnect")

    def test_delay(self):
        self.start({"defaults": dict(D), "steps": [{"delay_ms": 200}]})
        t0 = time.monotonic()
        self.chat()
        self.assertGreaterEqual(time.monotonic() - t0, 0.19)

    def _raw_stream(self, body):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        b = json.dumps(body).encode()
        s.sendall(b"POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(b) + b)
        return s

    def test_cancel_mid_stream(self):
        self.start({"defaults": dict(D, text="a b c d e"), "steps": [{"chunk_delay_ms": 3000}]})
        s = self._raw_stream({"model": "mock-1", "stream": True, "messages": []})
        s.recv(65536)  # headers and at least the first frame
        s.close()
        e = self.srv.state.log.wait_for("cancel", 10)
        self.assertEqual(e["call"], 1)
        self.assertIn(e["phase"], ("stream", "write"))

    def test_cancel_during_delay(self):
        self.start({"defaults": dict(D), "steps": [{"delay_ms": 5000}]})
        s = self._raw_stream({"model": "mock-1", "messages": []})
        s.close()
        e = self.srv.state.log.wait_for("cancel", 10)
        self.assertEqual((e["call"], e["phase"]), (1, "delay"))


class TestAnthropic(Base):
    def msg(self, **kw):
        body = {"model": "mock-1", "max_tokens": 50, "messages": [{"role": "user", "content": "hi"}]}
        body.update(kw)
        return self.post("/v1/messages", body, raw=bool(kw.get("stream")))

    def test_nonstream_and_error(self):
        self.start({"defaults": dict(D, text="yo"), "steps": [{}, {"error": {"status": 429, "retry_after": 3}}]})
        r, b = self.msg()
        self.assertEqual(b["content"], [{"type": "text", "text": "yo"}])
        self.assertEqual(b["usage"]["input_tokens"], 60)  # uncached part
        self.assertEqual((b["usage"]["cache_read_input_tokens"], b["usage"]["output_tokens"]), (40, 20))
        r, b = self.msg()
        self.assertEqual((r.status, b["type"], r.getheader("retry-after")), (429, "error", "3"))

    def test_stream_and_tool(self):
        self.start({"defaults": dict(D, text="yo"), "steps": [{}, {"tool_calls": [{"name": "t", "arguments": {"a": 1}}]}]})
        r, raw = self.msg(stream=True)
        txt = raw.decode()
        self.assertIn("event: message_start", txt)
        self.assertIn("event: message_stop", txt)
        self.assertIn('"output_tokens": 20', txt)
        r, b = self.msg()
        self.assertEqual((b["stop_reason"], b["content"][0]["type"], b["content"][0]["input"]), ("tool_use", "tool_use", {"a": 1}))


class TestLogAndScenario(Base):
    def test_log_records_request_and_redacts_auth(self):
        self.start({"defaults": dict(D, text="x")})
        self.post(
            "/v1/chat/completions", {"model": "mock-1", "reasoning_effort": "low", "messages": []}, {"Authorization": "Bearer SECRET-VALUE"})
        ev = self.events()
        self.assertEqual([e["kind"] for e in ev], ["server_start", "request", "response"])
        self.assertEqual(ev[1]["body"]["reasoning_effort"], "low")
        self.assertTrue(ev[1]["auth_present"])
        with open(self.logp) as f:
            self.assertNotIn("SECRET-VALUE", f.read())
        self.assertEqual(ev[2]["usage"]["input_tokens"], 100)

    def test_chain_detects_tamper_delete_truncate(self):
        self.start({"defaults": dict(D)})
        self.chat(); self.chat()
        with open(self.logp) as f:
            lines = f.read().splitlines()
        self.assertGreaterEqual(len(lines), 5)

        def check(new, expect_ok=False):
            p = os.path.join(self.tmp.name, "v.jsonl")
            with open(p, "w") as f:
                f.write(new)
            ok, n, err = mp_chainlog.verify(p)
            self.assertEqual(ok, expect_ok, err)
        check("\n".join(lines) + "\n", True)
        check("\n".join(lines[:2] + [lines[2].replace("mock-1", "mock-2")] + lines[3:]) + "\n")
        check("\n".join(lines[:2] + lines[3:]) + "\n")
        check("\n".join(lines)[:-5])  # truncated last line
        check("\n".join(lines[1:]) + "\n")  # head dropped

    def test_log_resumes_chain(self):
        self.start({"defaults": dict(D)})
        self.chat()
        n = len(self.events())
        w = mp_chainlog.ChainLog(self.logp)
        w.append({"kind": "note"})
        w.close()
        self.assertTrue(mp_chainlog.verify(self.logp)[0])
        with open(self.logp) as f:
            self.assertEqual(len(f.read().splitlines()), n + 1)

    def test_unknown_key_rejected(self):
        p = os.path.join(self.tmp.name, "bad.json")
        for bad in ({"defaults": {"oops": 1}}, {"typo": 1}, {"steps": [{"errr": {}}]}, {"steps": [{"stream_fault": {"kind": "x"}}]}):
            with open(p, "w") as f:
                json.dump(bad, f)
            with self.assertRaises(mp_scenario.ScenarioError):
                mp_scenario.load(p)

    def test_held_out_must_be_outside_repo(self):
        inside = os.path.join(MP, "sample.json")
        with self.assertRaises(mp_scenario.ScenarioError):
            mp_scenario.load(inside, held_out=True)
        p = os.path.join(self.tmp.name, "h.json")
        with open(p, "w") as f:
            json.dump({"name": "h", "defaults": {"text": "x"}}, f)
        self.assertTrue(mp_scenario.load(p, held_out=True)["_held_out"])

    def test_public_sample_runs_in_order(self):
        sc = mp_scenario.load(os.path.join(MP, "sample.json"))
        self.start(json.loads(json.dumps({k: v for k, v in sc.items() if not k.startswith("_")})))
        statuses = []
        for _ in range(len(sc["steps"])):
            try:
                statuses.append(self.chat(stream=True)[0].status)
            except http.client.IncompleteRead:
                statuses.append("disconnect")
        self.assertEqual(statuses[0], 200)
        self.assertIn(429, statuses); self.assertIn(500, statuses); self.assertIn("disconnect", statuses)

    def test_selftest_is_deterministic(self):
        outs = [subprocess.run([sys.executable, "-I", os.path.join(MP, "serve.py"), "--self-test"], capture_output=True, text=True, timeout=120)
                for _ in range(2)]
        for o in outs:
            self.assertEqual(o.returncode, 0, o.stderr + o.stdout)
            self.assertIn("SELFTEST OK", o.stdout)
        self.assertEqual(outs[0].stdout, outs[1].stdout)

    def test_cli_verify_log(self):
        self.start({"defaults": dict(D)})
        self.chat()
        o = subprocess.run([sys.executable, os.path.join(MP, "serve.py"), "--verify-log", self.logp], capture_output=True, text=True)
        self.assertEqual(o.returncode, 0)
        self.assertIn("CHAIN OK", o.stdout)


class TestCli(Base):
    def test_port_0_serves_both_wire_styles_and_logs_a_valid_chain(self):
        serve_py = os.path.join(MP, "serve.py")
        scenario = os.path.join(MP, "..", "pi", "scenarios", "mock", "tool-roundtrip.json")
        self.logp = os.path.join(self.tmp.name, "cli.jsonl")
        p = subprocess.Popen([sys.executable, serve_py, "--scenario", scenario, "--port", "0", "--log", self.logp],
                             stdout=subprocess.PIPE, text=True)
        self.addCleanup(p.stdout.close)
        try:
            self.port = int(p.stdout.readline().split("127.0.0.1:")[1].split()[0])
            self.assertNotEqual(self.port, 0)
            for path in ("/v1/chat/completions", "/v1/messages"):
                r, _ = self.post(path, {"model": "mock-1", "messages": []})
                self.assertEqual(r.status, 200)
        finally:
            p.send_signal(signal.SIGINT)
            p.wait(timeout=10)
        self.assertEqual([e["style"] for e in self.events("request")], ["openai", "anthropic"])
        o = subprocess.run([sys.executable, serve_py, "--verify-log", self.logp], capture_output=True, text=True)
        self.assertEqual(o.returncode, 0, o.stdout)


if __name__ == "__main__":
    unittest.main()
