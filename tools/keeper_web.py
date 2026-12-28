"""The Board with its two clicks connected: Judge and close, and Implement. Also serves the Lens page.

Everything sent is untrusted: a Beam is looked up in our own list, and nothing sent is used as a path."""

import json
import sys
import tempfile
import threading
from pathlib import Path

import board
import board_close
import lens_config
import lens_page

MAX_BODY = 1_000_000
# the Lens page is one file with its script inside; it sends nothing anywhere, so it cannot use the two clicks
LENS_CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; "
            "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def lens_html():
    lenses, roster = lens_config.load_lenses(), lens_config.load_roster()
    ids = dict.fromkeys(roster)
    for lens in lenses.values():
        ids.update(dict.fromkeys(i for d in lens["disciplines"].values() for i in d["assign"]))
    return lens_page.build(list(lenses.values()), [lens_config.resolve(i, roster) for i in ids]).encode()


class Handler(board.Handler):
    def do_GET(self):
        if self.path.split("?", 1)[0] != "/lens.html":
            return super().do_GET()
        if not self.local():
            return
        try:
            body = lens_html()
        except board.BAD_INPUT as error:
            return self.refuse(500, error)
        self.reply(body, "text/html", LENS_CSP)

    def refuse(self, code, why):
        print(f"keeper: refused {code}: {str(why)!r}", file=sys.stderr)  # repr: sent text cannot steer the terminal
        self.send_error(code)

    def do_POST(self):
        length = self.headers.get("Content-Length", "")
        if not (length.isascii() and length.isdigit()):
            return self.refuse(411, "no length")
        if int(length) > MAX_BODY:
            return self.refuse(413, "too large")
        raw = self.rfile.read(int(length))  # read before refusing, or the sender may never see the answer
        if not self.local():
            return
        if self.headers.get("Origin") != "http://" + self.headers["Host"]:
            return self.refuse(403, "not sent by this page")
        if self.headers.get_content_type() != "application/json":
            return self.refuse(415, "not application/json")
        click = {"/verdict": self.judge, "/implement": self.build}.get(self.path)
        if not click or (click == self.build and not self.server.implement):
            return self.refuse(404, "no such address")
        try:
            sent = json.loads(raw)
            if not isinstance(sent, dict) or not isinstance(sent.get("beam"), str):
                raise ValueError("not a JSON object that names a Beam")
            folder = self.server.beams().get(sent["beam"])
            if folder is None:
                return self.refuse(404, "no such Beam")
            with self.server.clicks:  # "is it there already" and the write must not interleave
                taken = click(Path(folder), sent, raw)
        except (ValueError, RecursionError) as error:
            return self.refuse(400, error)
        except OSError as error:
            return self.refuse(500, error)
        if not taken:
            return self.refuse(409, "already there")
        self.reply(b"{}", "application/json")

    def judge(self, folder, sent, raw):
        """Record the judgment with close; False when it is the one already recorded."""
        def said(decision):  # the page stamps made_at anew at every press
            return {key: value for key, value in decision.items() if key != "made_at"}

        recorded = board.kept(folder, "decisions", "record.json")
        if recorded:
            try:
                if said(board.read_json(folder / "decisions" / str(recorded[-1][0]) / "decision.json")) == said(sent):
                    return False
            except board.BAD_INPUT:
                pass
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "decision.json"
            path.write_bytes(raw)
            board_close.close(folder, path)
        return True

    def build(self, folder, sent, raw):
        """Hand the latest decision to implement, which claims it; False when somebody has it."""
        n, record = board_close.latest(folder)
        run = board.run_id(folder, n)  # ours; the sent one is only compared
        if sent.get("schema") != "faro-handoff/1" or sent.get("run") != run or record.get("implement") is not True:
            raise ValueError("that is not the latest decision asking for implementation")
        if (folder / "progress" / f"{run}.json").exists():
            return False
        self.server.implement(folder, run)
        return True


def server(source, port, beams, implement=None, theme=None):
    """board.server with the two clicks. beams() is {beam key: folder}; implement(folder, run) claims and starts."""
    def connected():
        data, files = source()
        data |= {"verdict": {"url": "/verdict"}, "handoff": {"url": "/implement"} if implement else None,
                 "lens": {"url": "lens.html"}}
        return data, files

    httpd = board.server(connected, port, theme, handler=Handler)
    httpd.beams, httpd.implement, httpd.clicks = beams, implement, threading.Lock()
    return httpd
