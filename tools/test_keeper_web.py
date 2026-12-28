"""Check of tools/keeper_web.py. Run: python3 tools/test_keeper_web.py"""

import contextlib
import http.client
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path

import board
import board_close
import keeper_web


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


class Clicks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.run_dir = Path(temp.name) / "run"
        write(self.run_dir / "run.json", {"title": "T", "started_at": "2026-01-01T10:00:00+00:00", "tasks": ["a.one"]})
        write(self.run_dir / "tasks/a.one/task.json", {"id": "a.one", "node": "a", "model": "a-1", "state": "done"})
        write(self.run_dir / "tasks/a.one/out/answer.md", "the answer")
        self.key = board_close.beam_key(self.run_dir)
        self.built = []
        self.said = io.StringIO()
        caught = contextlib.redirect_stderr(self.said)
        caught.__enter__()
        self.addCleanup(caught.__exit__, None, None, None)
        self.serve(self.implement)

    def implement(self, folder, run):
        board_close.claim(folder, run)
        self.built.append((folder, run))

    def serve(self, implement):
        httpd = keeper_web.server(lambda: board.status(runs=[self.run_dir], review=True), 0,
                                  lambda: {self.key: self.run_dir}, implement)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.port = httpd.server_address[1]
        self.here = f"127.0.0.1:{self.port}"

    def ask(self, path, body=None, method="POST", **headers):
        """(status, body, headers). A header given as None is left out."""
        sent = {"Host": self.here, "Origin": "http://" + self.here, "Content-Type": "application/json"}
        sent.update({name.replace("_", "-").title(): value for name, value in headers.items()})
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
        if method == "POST":
            sent.setdefault("Content-Length", str(len(body or b"")))
        connection = http.client.HTTPConnection("127.0.0.1", self.port)
        self.addCleanup(connection.close)
        connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for name, value in sent.items():
            if value is not None:
                connection.putheader(name, value)
        connection.endheaders(body)
        answer = connection.getresponse()
        return answer.status, answer.read(), answer.headers

    def verdict(self, reason="because", **fields):
        return {"schema": "faro-decision/1", "beam": self.key, "reason": reason, "implement": True,
                "winners": [{"source": "a.one", "discipline": "a"}], "made_at": "2026-01-01T11:00:00Z", **fields}

    def handoff(self, **fields):
        return {"schema": "faro-handoff/1", "beam": self.key, "decision": 1,
                "run": board.run_id(self.run_dir, 1), **fields}

    def decisions(self):
        return len(board.kept(self.run_dir, "decisions", "record.json"))

    def test_both_clicks_work_once(self):
        self.assertEqual(self.ask("/verdict", self.verdict())[0], 200)
        # pressed again: the page stamps a new time, the judgment is the same one
        self.assertEqual(self.ask("/verdict", self.verdict(made_at="2026-01-01T11:00:05Z"))[0], 409)
        self.assertEqual(self.decisions(), 1)
        click = self.handoff()
        self.assertEqual(self.ask("/implement", click)[0], 200)
        self.assertEqual(self.ask("/implement", click)[0], 409)
        self.assertEqual(self.built, [(self.run_dir, click["run"])])

    def test_another_judgment_is_a_new_record_even_back_again(self):
        for reason in ("one", "two", "one"):
            self.assertEqual(self.ask("/verdict", self.verdict(reason))[0], 200)
        self.assertEqual(self.decisions(), 3)

    def test_only_this_page_may_write(self):
        good = self.verdict()
        for headers, code in (({"origin": "http://evil.example"}, 403), ({"origin": "null"}, 403),
                              ({"origin": None}, 403), ({"origin": f"http://localhost:{self.port}"}, 403),
                              ({"host": "evil.example", "origin": "http://evil.example"}, 403),
                              ({"content_type": "application/x-www-form-urlencoded"}, 415),
                              ({"content_type": "text/plain"}, 415), ({"content_type": None}, 415),
                              ({"content_length": "1000001"}, 413), ({"content_length": "-1"}, 411),
                              ({"content_length": None}, 411)):
            body = None if "content_length" in headers else good
            self.assertEqual(self.ask("/verdict", body, **headers)[0], code, headers)
        self.assertEqual(self.decisions(), 0)
        self.assertIn("refused", self.said.getvalue())
        self.assertEqual(self.ask("/verdict", good, host=f"localhost:{self.port}",
                                  origin=f"http://localhost:{self.port}")[0], 200)

    def test_bad_requests_record_and_start_nothing(self):
        outside = str(self.run_dir)
        for body, code in ((b"{half", 400), (b"[1]", 400), (b"[" * 100000, 400), (self.verdict(beam="r.00000000"), 404),
                           (self.verdict(beam=outside), 404), (self.verdict(beam=["x"]), 400),
                           (self.verdict(""), 400), (self.verdict("\ud800"), 400),
                           (self.verdict(schema="faro-handoff/1"), 400)):
            self.assertEqual(self.ask("/verdict", body)[0], code, str(body)[:80])
        self.assertEqual(self.decisions(), 0)
        self.assertEqual(self.ask("/elsewhere", self.verdict())[0], 404)
        nothing_judged = {"schema": "faro-handoff/1", "beam": self.key, "run": "0" * 16}
        self.assertEqual(self.ask("/implement", nothing_judged)[0], 400)
        self.assertEqual(self.ask("/verdict", self.verdict())[0], 200)
        for body, code in ((self.handoff(run="../../x"), 400), (self.handoff(beam="b.nothing"), 404),
                           (self.handoff(schema="faro-decision/1"), 400)):
            self.assertEqual(self.ask("/implement", body)[0], code, body)
        self.assertEqual(self.built, [])
        self.assertFalse((self.run_dir / "progress").exists())

    def test_an_implementation_that_cannot_start_is_not_called_taken(self):
        def unset(folder, run):
            raise ValueError("Set builders and orchestrator first.")

        self.serve(unset)
        self.assertEqual(self.ask("/verdict", self.verdict())[0], 200)
        self.assertEqual(self.ask("/implement", self.handoff())[0], 400)

    def test_the_page_gets_both_addresses_and_the_lens(self):
        state = json.loads(self.ask("/status.json", method="GET")[1])
        self.assertEqual((state["verdict"], state["handoff"], state["lens"]),
                         ({"url": "/verdict"}, {"url": "/implement"}, {"url": "lens.html"}))
        code, body, headers = self.ask("/lens.html", method="GET")
        self.assertEqual(code, 200)
        self.assertIn(b'<script id="data"', body)
        self.assertIn("connect-src 'none'", headers["Content-Security-Policy"])
        self.assertEqual(self.ask("/lens.html", method="GET", host="evil.example")[0], 403)

    def test_without_implement_there_is_no_button(self):
        self.serve(None)
        self.assertIsNone(json.loads(self.ask("/status.json", method="GET")[1])["handoff"])
        self.assertEqual(self.ask("/verdict", self.verdict())[0], 200)
        self.assertEqual(self.ask("/implement", self.handoff())[0], 404)


if __name__ == "__main__":
    unittest.main()
