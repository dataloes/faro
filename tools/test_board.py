"""Check of tools/board.py and board_close.py. Run: python3 tools/test_board.py"""

import contextlib
import fcntl
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock

import board
import board_close
import lens_config

HIDDEN = "/srv/private/notes.log"
ADVISOR = "claude-code:claude-sonnet-5-6:medium:none"


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


def status(**kwargs):
    return board.status(**kwargs)[0]


def quiet(argv):
    """board.main with its output caught: (exit code, what it said)."""
    said = io.StringIO()
    with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
        code = board.main([str(a) for a in argv])
    return code, said.getvalue()


class Board(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)

    def run_folder(self):
        run = self.dir / "run"
        write(run / "run.json", {"title": "T", "started_at": "2026-01-01T10:00:00+00:00", "graph": {"nodes": {
            "a": {"brief": HIDDEN}}}, "tasks": ["a.one", "b.one", "b.two", "c.one", "../outside"]})
        write(run / "tasks/a.one/task.json", {
            "id": "a.one", "node": "a", "label": "Model A", "model": "a-1", "effort": "high", "state": "done",
            "brief": HIDDEN, "reason": HIDDEN, "vision_dir": HIDDEN, "observed": {"model": "maker/a-1"},
            "started_at": "2026-01-01T10:00:00+00:00", "ended_at": "2026-01-01T10:12:00+00:00"})
        write(run / "tasks/a.one/out/answer.md", "the answer")
        write(run / "tasks/b.one/task.json", {
            "id": "b.one", "node": "b", "needs": {"a": ["a.md"]}, "state": "running", "model": "b-1",
            "observed": {"model": "b-0"}, "missing": [{"node": "a", "reason": HIDDEN}],
            "started_at": "2026-01-01T10:12:00+00:00"})
        write(run / "tasks/b.two/task.json", "{half")
        write(run / "tasks/c.one/task.json", {"id": "c.one", "node": "c", "needs": {"b": []}, "state": "waiting"})
        write(run / "tasks/old.one/task.json", {"id": "old.one", "node": "old", "state": "done"})  # not in the run
        return run

    def classic_folders(self):
        beams, files = self.dir / "beams.json", self.dir / "files"
        write(beams, {"schema": "faro-beams/1", "participants": [{"id": "p", "model": "M", "effort": "low"},
                                                                {"id": "q", "model": "N"}],
                      "beams": [{"id": "b1", "name": "One"}],
                      "cells": {"p": {"b1": {"state": "done", "previews": {
                          "light": "b1/p/shot.png", "dark": "../secret.png"}}}, "q": {"b1": {"state": "done"}}}})
        write(files / "b1/p/report.md", "from p")
        write(files / "b1/p/page.html", "<script>alert(1)</script>")
        write(files / "b1/q/report.md", "from q")
        write(files / "b1/brief.md", "do it")
        (files / "b1/p/shot.png").write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(20))
        (self.dir / "secret.png").write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(9))
        (files / "b1/p/link.md").symlink_to(self.dir / "beams.json")
        return beams, files

    def decision(self, folder, beam, **fields):
        path = self.dir / "decision.json"
        write(path, {"schema": "faro-decision/1", "beam": beam, "reason": "because", "winners": [], **fields})
        return path

    def test_run_folder_shows_only_what_files_prove(self):
        got = status(runs=[self.run_folder()])
        self.assertNotIn("private", json.dumps(got))
        self.assertNotIn(str(self.dir), json.dumps(got))
        self.assertNotIn("the answer", json.dumps(got))
        self.assertNotIn("review", got["runs"][0])  # submissions only when asked
        self.assertEqual(got["runs"][0]["stage"], "run")
        tasks = {t["id"]: t for t in got["runs"][0]["tasks"]}
        self.assertEqual((tasks["a.one"]["state"], tasks["a.one"]["minutes"], tasks["a.one"]["wave"]), ("done", 12, 1))
        self.assertEqual((tasks["b.one"]["state"], tasks["b.one"]["needs"], tasks["b.one"]["wave"]), ("stopped", ["a"], 2))
        self.assertTrue(tasks["b.one"]["partial"])
        self.assertEqual(tasks["b.two"]["state"], "unknown")
        self.assertEqual((tasks["c.one"]["state"], tasks["c.one"]["wave"]), ("waiting", 3))
        self.assertEqual((tasks["a.one"]["ran"], tasks["b.one"]["ran"]), ("", "b-0"))
        self.assertEqual(set(tasks), {"a.one", "b.one", "b.two", "c.one"})

    def test_running_needs_a_held_lock(self):
        run = self.run_folder()
        with open(run / "lock", "w") as lock:
            self.assertEqual(board.alive(run), False)
            fcntl.flock(lock, fcntl.LOCK_EX)
            got = status(runs=[run])["runs"][0]
        self.assertTrue(got["active"])
        task = next(t for t in got["tasks"] if t["id"] == "b.one")
        self.assertEqual((task["state"], task["since"]), ("running", "2026-01-01T10:12:00Z"))

    def test_a_joined_run_is_one_card_judged_once(self):
        main, other = self.run_folder(), self.dir / "other"
        write(other / "run.json", {"title": "Elsewhere", "started_at": "2026-01-01T11:00:00+00:00", "tasks": ["b.three"]})
        write(other / "tasks/b.three/task.json", {"id": "b.three", "node": "b", "label": "Model C", "state": "done"})
        write(other / "tasks/b.three/out/more.md", "from the other run")
        got = status(runs=[[main, other]], review=True)["runs"]
        self.assertEqual((len(got), got[0]["title"], got[0]["joined"]), (1, "T", 1))
        self.assertNotIn("Elsewhere", json.dumps(got))
        self.assertEqual(next(t["wave"] for t in got[0]["tasks"] if t["id"] == "b.three"), 2)  # beside its own lane
        self.assertIn("b.three", [s["id"] for s in got[0]["review"]["sources"]])
        path = self.decision(main, board_close.beam_key(main), winners=[{"source": "b.three", "discipline": "b"}])
        before = sorted(p.name for p in other.rglob("*"))
        self.assertEqual(quiet(["close", main, path])[0], 1)  # not without the joined run
        self.assertEqual(quiet(["close", main, path, "--join", other])[0], 0)
        self.assertEqual((main / "decisions/1/accepted/b.three/more.md").read_text(), "from the other run")
        self.assertEqual(sorted(p.name for p in other.rglob("*")), before)  # the other run is only read

    def test_classic_copies_listed_fields_only(self):
        path = self.dir / "beams.json"
        write(path, {"schema": "faro-beams/1", "participants": [{"id": "p", "model": "M", "effort": "low", "host": HIDDEN}],
                     "beams": [{"id": "b1", "name": "One", "path": HIDDEN}, {"id": "b2"}, {"id": "b3"}],
                     "cells": {"p": {"b1": {"state": "done", "minutes": 3, "log": HIDDEN, "since": "yesterday",
                                            "note": "🔁 redone · tidy", "ticks": {"report": True, "site": "yes"}},
                                     "b2": {"state": "finished!", "minutes": True}}}})
        got = status(beams=path)["classic"]
        self.assertNotIn("private", json.dumps(got))
        self.assertEqual(got["cells"]["p"]["b1"], {
            "state": "done", "since": None, "minutes": 3, "note": "tidy", "redone": True,
            "ticks": {"report": True, "site": False}, "previews": {}})
        self.assertEqual((got["cells"]["p"]["b2"]["state"], got["cells"]["p"]["b2"]["minutes"]), ("unknown", None))
        self.assertEqual([b["stage"] for b in got["beams"]], ["review", "run", "prepare"])

    def test_submissions_stay_inside_their_folder(self):
        beams, files = self.classic_folders()
        got, served = board.status(beams=beams, folders=files)
        cell = got["classic"]["cells"]["p"]["b1"]
        self.assertEqual(list(cell["previews"]), ["light"])  # the one that pointed outside is dropped
        self.assertEqual(len(served), 1)
        got, served = board.status(beams=beams, folders=files, review=True)
        sources = {s["id"]: s for s in got["classic"]["beams"][0]["review"]["sources"]}
        listed = {f["name"]: f for f in sources["p"]["files"]}
        self.assertEqual(set(listed), {"page.html", "report.md", "shot.png"})  # no link is followed
        self.assertTrue(listed["page.html"]["url"].endswith(".txt"))  # never served as a page
        self.assertNotIn(str(self.dir), json.dumps(got))

    def test_an_entry_swapped_for_a_link_shows_nothing(self):
        run = self.run_folder()
        shutil.rmtree(run / "tasks/a.one/out")
        (run / "tasks/a.one/out").symlink_to(run)  # inside the run folder, but not this task's own work
        self.assertEqual(board.sources(run)["a.one"]["files"], [])

    def test_a_long_entry_says_so_and_is_accepted_whole(self):
        beams, files = self.classic_folders()
        for n in range(board.MAX_FILES + 5):
            write(files / f"b1/q/{n}.txt", str(n))
        got = status(beams=beams, folders=files, review=True)["classic"]["beams"][0]["review"]["sources"]
        self.assertEqual([(s["id"], len(s["files"]), s["more"]) for s in got], [("p", 3, 0), ("q", board.MAX_FILES, 6)])
        board_close.close(files / "b1", self.decision(files, "b.b1", winners=[{"source": "q"}]), beams)
        record = json.loads((files / "b1/decisions/1/record.json").read_text())
        self.assertEqual(len(record["accepted"]), board.MAX_FILES + 6)

    def test_the_credit_names_the_model_that_ran(self):
        found = board.sources(self.run_folder())
        self.assertEqual((found["a.one"]["model"], found["b.one"]["model"]), ("Model A", "b-1 (reported running b-0)"))

    def test_a_lens_run_says_why_and_what_was_frozen(self):
        run = self.dir / "run"
        write(run / "run.json", {"title": "T", "frozen_sha256": "ab" * 32, "tasks": ["a.one", "b.one", "c.one"]})
        write(run / "tasks/a.one/task.json", {
            "id": "a.one", "node": "a", "state": "unavailable", "why": "quota", "reason": HIDDEN,
            "retry_at": "2026-01-01T12:00:00+01:00",
            "continuation": {"kind": "fresh", "earlier": HIDDEN, "reason": HIDDEN}})
        write(run / "tasks/b.one/task.json", {"id": "b.one", "node": "b", "state": "failed", "why": HIDDEN,
                                              "continuation": {"kind": "native"}})
        write(run / "tasks/c.one/task.json", {"id": "c.one", "node": "c", "state": "done"})
        got = status(runs=[run])["runs"][0]
        said = {t["id"]: (t["why"], t["until"], t["fresh"]) for t in got["tasks"]}
        self.assertEqual(said, {"a.one": ("quota", "2026-01-01T11:00:00Z", True), "b.one": ("error", None, False),
                                "c.one": (None, None, False)})
        self.assertEqual(got["frozen"], {"sha": "ab" * 8, "roster_changed": False})
        self.assertNotIn("private", json.dumps(got))
        write(run / "history.jsonl", '{"event": "frozen"}\n{half\n{"event": "roster_changed", "note": "x"}\n')
        self.assertTrue(status(runs=[run])["runs"][0]["frozen"]["roster_changed"])
        old = self.dir / "old"
        self.small_run(old, "Old", "2026-01-01T10:00:00+00:00")
        got = status(runs=[old])["runs"][0]
        self.assertEqual(got["frozen"], {"sha": None, "roster_changed": False})
        self.assertEqual([(t["why"], t["until"], t["fresh"]) for t in got["tasks"]], [(None, None, False)])

    def test_classic_evidence_shows_only_its_listed_fields(self):
        beams, files = self.classic_folders()

        def evidence():
            return status(beams=beams, folders=files)["classic"]["beams"][0]["evidence"]

        self.assertIsNone(evidence())
        seat = {"run": "b900-p-1", "outcome": "completed", "sealed": False, "anchored": None, "path": HIDDEN,
                "seal_sha256": "c" * 64, "mismatches": ["model: asked a, ran " + "d" * 64, "m" * 500] + ["x"] * 20}
        data = {"schema": "faro-evidence/1", "beam": "b1", "state": "collection_finished", "freeze": "changed",
                "reason": HIDDEN, "seats": {"p": seat, "q": {"run": HIDDEN, "outcome": HIDDEN, "sealed": "yes"}},
                "at": "2026-01-01T10:00:00Z"}
        write(files / "b1/evidence.json", data)
        got = evidence()
        self.assertEqual((got["state"], got["freeze"], got["at"]),
                         ("collection_finished", "changed", "2026-01-01T10:00:00Z"))
        self.assertEqual(got["seats"]["q"], {"run": "", "outcome": "unknown", "sealed": None, "anchored": None,
                                             "mismatches": []})
        shown = got["seats"]["p"]
        self.assertEqual((shown["sealed"], len(shown["mismatches"]), len(shown["mismatches"][1])), (False, 8, 120))
        self.assertEqual(shown["mismatches"][0], "model: asked a, ran " + "d" * 16)
        self.assertNotIn("private", json.dumps(got))
        self.assertNotIn("c" * 17, json.dumps(got))
        for bad in (data | {"schema": "faro-evidence/2"}, "{half"):
            write(files / "b1/evidence.json", bad)
            self.assertIsNone(evidence())
        write(self.dir / "elsewhere.json", data)
        (files / "b1/evidence.json").unlink()
        (files / "b1/evidence.json").symlink_to(self.dir / "elsewhere.json")
        self.assertIsNone(evidence())

    @unittest.skipUnless(shutil.which("node"), "the page's own rules need node")
    def test_the_page_words_the_evidence(self):
        script = """
const vm = require("vm"), fs = require("fs");
const page = { window: {}, URL };
vm.runInNewContext(fs.readFileSync(process.argv[1], "utf8"), page);
const { facts, basis } = page.window.boardReviewRules;
const task = why => ({ id: "a.one", why, until: null, fresh: false });
const seats = { evidence: { freeze: "verified", seats: {
  p: { sealed: false, mismatches: ["model: asked a, ran b"] }, q: { sealed: null, mismatches: [] } } } };
console.log(JSON.stringify([
  ["quota", "sign_in", "missing", "level", "access", "error", null].map(why => facts(task(why), {})),
  facts({ id: "a.one", why: "quota", until: "2026-01-01T11:00:00Z", fresh: true }, {}),
  ["p", "q", "nobody", "constructor"].map(id => facts({ id }, seats)),
  [seats, { evidence: { freeze: "unverified" } }, { evidence: { freeze: "changed" } },
    { frozen: { sha: "abababababababab" } }, { frozen: { sha: null } }, { evidence: null }, {}].map(basis)]));
"""
        ran = subprocess.run(["node", "-e", script, str(board.PAGE / "review.js")], capture_output=True, text=True,
                             env=os.environ | {"TZ": "UTC"})
        self.assertEqual(ran.returncode, 0, ran.stderr)
        words, timed, seats, basis = json.loads(ran.stdout)
        self.assertEqual(words, [["out of quota"], ["needs a sign-in"], ["its program is not installed"],
                                 ["the level is not offered"], ["needs full access"], [], []])
        self.assertRegex(timed[0], r"^out of quota until .*11:00")
        self.assertEqual(timed[1:], ["started a new conversation"])
        self.assertEqual(seats, [["evidence not sealed", "model: asked a, ran b"], [], [], []])
        same = "Inputs fixed; not checked against an outside record."
        self.assertEqual(basis, ["Inputs fixed before the start and unchanged.", same,
                                 "Inputs changed after the start.", same, "", "", ""])

    def test_sample_and_static_build(self):
        out = self.dir / "site"
        self.assertEqual(quiet(["build", "--sample", "--out", out])[0], 0)
        self.assertEqual({p.name for p in out.iterdir()}, {*board.TYPES, "status.json", "files"})
        got = json.loads((out / "status.json").read_text())
        self.assertTrue(got["sample"])
        light = got["runs"][0]
        self.assertEqual((len(light["tasks"]), light["stage"]), (3, "prepare"))
        self.assertEqual({t["state"] for t in light["tasks"]}, {"waiting"})  # a prepared graph shows nothing done
        self.assertEqual(max(t["wave"] for t in light["tasks"]), 2)
        self.assertEqual(got["classic"]["beams"][1]["evidence"]["freeze"], "verified")
        self.assertEqual([b["stage"] for b in got["classic"]["beams"]], ["closed", "judgment", "run", "run"])
        self.assertTrue(all(board.SERVED.fullmatch(p.name) for p in (out / "files").iterdir()))
        page = (out / "index.html").read_text()
        for inline in ("<style", " style=", "onclick=", "<script>"):
            self.assertNotIn(inline, page)
        # a later build without submissions takes them away again
        self.assertEqual(quiet(["build", "--out", out])[0], 0)
        self.assertEqual(list((out / "files").iterdir()), [])

    def test_bad_input_writes_nothing(self):
        write(self.dir / "beams.json", "{half")
        out = self.dir / "site"
        self.assertEqual(quiet(["build", "--beams", self.dir / "beams.json", "--out", out])[0], 1)
        self.assertFalse(out.exists())

    def test_close_records_and_keeps_originals(self):
        beams, files = self.classic_folders()
        folder = files / "b1"
        before = {p: p.read_bytes() for p in folder.rglob("*") if p.is_file() and not p.is_symlink()}
        sha = board.digest(folder / "q/report.md")
        path = self.decision(folder, "b.b1", winners=[{"source": "p"}], contributions=[
            {"source": "q", "file": "report.md", "sha256": sha, "verdict": "combine"},
            {"source": "p", "file": "page.html", "sha256": board.digest(folder / "p/page.html"), "verdict": "reject"}])
        board_close.close(folder, path, beams)
        record = json.loads((folder / "decisions/1/record.json").read_text())
        self.assertEqual((record["winners"][0]["model"], record["contributions"][0]["model"]), ("M", "N"))
        self.assertEqual([a["path"] for a in record["accepted"]], ["accepted/q/report.md"])
        self.assertEqual((folder / "decisions/1/accepted/q/report.md").read_text(), "from q")
        # again, with only a winner: a new record, the old one kept, and the winner's entry accepted
        board_close.close(folder, self.decision(folder, "b.b1", winners=[{"source": "p"}]), beams)
        record = json.loads((folder / "decisions/2/record.json").read_text())
        self.assertEqual({a["file"] for a in record["accepted"]}, {"page.html", "report.md", "shot.png"})
        self.assertTrue((folder / "decisions/1/record.json").is_file())
        self.assertEqual(before, {p: p.read_bytes() for p in before})
        got = status(beams=beams, folders=files)["classic"]["beams"][0]
        self.assertEqual((got["stage"], got["outcome"]["records"], got["outcome"]["winners"][0]["source"]),
                         ("closed", 2, "p"))
        self.assertNotIn("reason", got["outcome"])

    def test_two_winners_to_be_merged_are_both_accepted(self):
        beams, files = self.classic_folders()
        folder = files / "b1"
        both = [{"source": "p"}, {"source": "q"}]

        def accepted(n):
            record = json.loads((folder / f"decisions/{n}/record.json").read_text())
            self.assertEqual(([w["source"] for w in record["winners"]], record["implement"]), (["p", "q"], True))
            return sorted(a["source"] + "/" + a["file"] for a in record["accepted"])

        whole = ["p/page.html", "p/report.md", "p/shot.png", "q/report.md"]
        board_close.close(folder, self.decision(folder, "b.b1", winners=both, implement=True), beams)
        self.assertEqual(accepted(1), whole)
        self.assertEqual(quiet(["claim", folder, board.run_id(folder, 1)])[0], 0)
        # one file picked out of one winner must not silently drop the other winner
        pick = {"source": "p", "file": "page.html", "sha256": board.digest(folder / "p/page.html"), "verdict": "select"}
        board_close.close(folder, self.decision(folder, "b.b1", winners=both, contributions=[pick], implement=True), beams)
        self.assertEqual(accepted(2), ["p/page.html", "q/report.md"])

    def test_close_refuses_what_does_not_fit(self):
        beams, files = self.classic_folders()
        folder = files / "b1"
        sha = board.digest(folder / "q/report.md")
        entry = {"source": "q", "file": "report.md", "sha256": sha, "verdict": "select"}
        for why, fields in {
                "another Beam": {"beam": "b.b2"}, "no entry": {"winners": [{"source": "zed"}]},
                "did not work on": {"winners": [{"source": "p", "discipline": "ux"}]},
                "has no file": {"contributions": [entry | {"file": "../p/report.md"}]},
                "has changed": {"contributions": [entry | {"sha256": "0" * 64}]},
                "report.md' of 'q' has changed": {"winners": [{"source": "q", "files": {"report.md": "0" * 64}}]},
                "A verdict is": {"contributions": [entry | {"verdict": "maybe"}]},
                "needs a reason": {"reason": "  "}, "unknown fields": {"winers": []}}.items():
            with self.subTest(why), self.assertRaisesRegex(ValueError, why):
                board_close.close(folder, self.decision(folder, fields.pop("beam", "b.b1"), **fields), beams)
        self.assertFalse((folder / "decisions").exists())

    def test_advice_distillation_and_handoff(self):
        run = self.run_folder()
        runner = self.dir / "runner.py"
        write(runner, """
import json, sys
from pathlib import Path
task = Path(sys.argv[1])
record = json.loads((task / "task.json").read_text())
name, = record["produces"]
(task / "out" / name).write_text(json.dumps({"winners": ["entry-1", "entry-9"], "reason": "short"}))
""")
        command = f"{sys.executable} -B {runner}"
        code, said = quiet(["judge", run, "--with", ADVISOR, "--runner", command])
        self.assertEqual(code, 0, said)
        advice = json.loads((run / "advice/1/advice.json").read_text())
        self.assertEqual((advice["winners"], advice["reason"]), (["a.one"], "short"))
        seen = (run / "advice/1/run/vision/entry-1/answer.md")
        self.assertEqual(seen.read_text(), "the answer")
        got = status(runs=[run], review=True)["runs"][0]
        self.assertEqual((got["advice"][0]["winners"], got["outcome"]), (["a.one"], None))  # advice decides nothing
        code, said = quiet(["distill", run, "--with", ADVISOR, "--runner", command])
        self.assertEqual(code, 0, said)
        self.assertIn("distillation-2", board.sources(run))
        self.assertEqual(quiet(["handoff", run])[0], 1)  # nothing decided yet
        beam = board_close.beam_key(run)
        board_close.close(run, self.decision(run, beam, winners=[{"source": "a.one", "discipline": "a"}]))
        self.assertEqual(quiet(["handoff", run])[0], 0)
        note = (run / "decisions/1/handoff.md").read_text()
        self.assertIn("decisions/1/accepted/a.one/answer.md", note)
        self.assertNotIn(str(self.dir), note)
        self.assertIn("not in the roster", quiet(["judge", run, "--with", "x:y:z:none", "--runner", command])[1])

    def judge_runner(self, reason="entry-1 is best"):
        runner = self.dir / "runner.py"
        write(runner, f"""
import json, sys
from pathlib import Path
task = Path(sys.argv[1])
name, = json.loads((task / "task.json").read_text())["produces"]
(task / "out" / name).write_text(json.dumps({{"winners": ["entry-1"], "reason": {reason!r}}}))
""")
        return f"{sys.executable} -B {runner}"

    def test_blind_review_hides_who_made_what_until_decided(self):
        run = self.run_folder()
        record = json.loads((run / "tasks/a.one/task.json").read_text())
        write(run / "tasks/a.one/task.json", record | {"harness": "claude-code", "config": "cfg-a"})
        self.assertEqual(quiet(["judge", run, "--with", ADVISOR, "--runner", self.judge_runner()])[0], 0)
        got, files = board.status(runs=[run], review=True, blind=True)
        card = got["runs"][0]
        for hidden in ("a.one", "b.one", "b.two", "c.one", "Model A", "a-1", "b-1", "b-0", "high", "claude-code",
                       "sonnet", "Sonnet"):
            self.assertNotIn(hidden, json.dumps(got), hidden)
        self.assertEqual(sorted(t["model"] for t in card["tasks"]), [f"Entry {n}" for n in range(1, 5)])
        self.assertEqual([t["node"] for t in card["tasks"]], ["a", "b", "b", "c"])
        aliases = json.loads((run / "blind.json").read_text())["aliases"]
        entry = next(s for s in card["review"]["sources"] if s["id"] == aliases["a.one"])
        self.assertEqual((entry["discipline"], entry["state"], entry["files"][0]["name"]), ("a", "done", "answer.md"))
        self.assertEqual((card["advice"][0]["winners"], card["advice"][0]["reason"]),
                         ([aliases["a.one"]], f"Entry {aliases['a.one'][6:]} is best"))
        self.assertNotIn(run / "blind.json", files.values())
        again = status(runs=[run], review=True, blind=True)
        self.assertEqual(again["runs"], got["runs"])

        key = board_close.beam_key(run)
        with self.assertRaisesRegex(ValueError, "no entry"):
            board_close.close(run, self.decision(run, key, winners=[{"source": "entry-99"}]))
        board_close.close(run, self.decision(run, key, winners=[{"source": aliases["a.one"], "discipline": "a"}]))
        record = json.loads((run / "decisions/1/record.json").read_text())
        self.assertEqual((record["winners"][0]["source"], record["blind"]), ("a.one", True))
        card = status(runs=[run], review=True, blind=True)["runs"][0]
        self.assertIn("a.one", [t["id"] for t in card["tasks"]])
        self.assertEqual(card["outcome"]["winners"][0]["model"], "Model A")

    def test_blind_classic_beams_are_numbered_each_on_its_own(self):
        beams, files = self.classic_folders()
        data = json.loads(beams.read_text())
        data["participants"] = [{"id": "opus", "model": "Opus", "effort": "xhigh", "harness": "Claude Code"},
                                {"id": "grok", "model": "Grok"}]
        data["beams"].append({"id": "b2", "name": "Two"})
        cell = {"state": "done", "note": "Opus wrote it"}
        data["cells"] = {"opus": {"b1": cell, "b2": cell}, "grok": {"b1": cell, "b2": cell}}
        write(beams, data)
        for beam in ("b1", "b2"):
            write(files / beam / "opus/a.md", "one")
            write(files / beam / "grok/a.md", "two")
        write(files / "b1/evidence.json", {"schema": "faro-evidence/1", "seats": {"opus": {"run": "opus-1"}}})
        got = status(beams=beams, folders=files, review=True, blind=True)["classic"]
        for hidden in ("opus", "Opus", "grok", "Grok", "xhigh", "Claude Code"):
            self.assertNotIn(hidden, json.dumps(got), hidden)
        self.assertEqual([p["model"] for p in got["participants"]], ["Entry 1", "Entry 2"])
        alias = json.loads((files / "b2/blind.json").read_text())["aliases"]
        path = self.decision(files / "b2", "b.b2", winners=[{"source": alias["opus"]}])
        board_close.close(files / "b2", path, beams)
        got = status(beams=beams, folders=files, review=True, blind=True)["classic"]
        self.assertEqual(got["cells"][alias["opus"]]["b2"]["model"], "Opus")  # decided: real names, in that round only
        self.assertNotIn("model", got["cells"][alias["opus"]]["b1"])
        self.assertEqual(got["beams"][1]["outcome"]["winners"][0]["source"], alias["opus"])
        self.assertNotIn("Opus", json.dumps(got["beams"][0]))

    def test_blind_review_reports_an_entry_that_names_its_author(self):
        run = self.run_folder()
        write(run / "tasks/a.one/out/report.md", "Written by model a.")
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            got = status(runs=[run], review=True, blind=True)
            status(runs=[run], review=True, blind=True)
        alias = json.loads((run / "blind.json").read_text())["aliases"]["a.one"]
        self.assertEqual(said.getvalue(), f"{alias}: report.md names its author\n")  # once, not at every request
        self.assertNotIn("names its author", json.dumps(got))

    def test_a_judge_that_made_an_entry_is_not_independent(self):
        model = lens_config.resolve(ADVISOR, lens_config.load_roster())["model"]
        for n, (made, same) in enumerate((({"config": ADVISOR}, True), ({"model": model}, True),
                                          ({"model": model.split("-")[0]}, False))):
            with self.subTest(made):
                self.dir = self.dir / str(n)
                run = self.run_folder()
                record = json.loads((run / "tasks/a.one/task.json").read_text())
                write(run / "tasks/a.one/task.json", record | {"observed": {}} | made)
                code, said = quiet(["judge", run, "--with", ADVISOR, "--runner", self.judge_runner("short")])
                self.assertEqual(code, 0, said)
                advice = json.loads((run / "advice/1/advice.json").read_text())
                self.assertEqual((advice["independent"], advice["same_model"]), (not same, ["a.one"] if same else []))
                self.assertEqual(advice["reason"], "short" + (
                    " This model also made a.one, so this is not independent advice." if same else ""))
                self.dir = self.dir.parent

    def test_implementation_is_claimed_once_and_reported(self):
        beams, files = self.classic_folders()
        folder = files / "b1"
        board_close.close(folder, self.decision(folder, "b.b1", winners=[{"source": "p"}]), beams)
        run = board.run_id(folder, 1)
        with self.assertRaisesRegex(ValueError, "does not ask"):
            board_close.claim(folder, run)
        board_close.close(folder, self.decision(folder, "b.b1", winners=[{"source": "p"}], implement=True), beams)
        with self.assertRaisesRegex(ValueError, "not the latest"):
            board_close.claim(folder, run)
        run = board.run_id(folder, 2)
        self.assertEqual(quiet(["claim", folder, run])[0], 0)
        code, said = quiet(["claim", folder, run])
        self.assertEqual(code, 1)
        self.assertIn("already claimed", said)

        def beam():
            return status(beams=beams, folders=files)["classic"]["beams"][0]

        self.assertEqual((beam()["outcome"]["run"], beam()["progress"][0]["state"]), (run, "accepted"))
        write(folder / f"progress/{run}.json", {
            "schema": "faro-progress/1", "run": run, "state": "running", "step": "wave 2 of 3", "done": 3, "total": 9,
            "link": "javascript:alert(1)", "host": HIDDEN})
        report = beam()["progress"][0]
        self.assertEqual((report["state"], report["step"], report["done"], report["link"]), ("running", "wave 2 of 3", 3, ""))
        self.assertNotIn("private", json.dumps(report))
        for link, kept in (("results/1.html", True), ("https://example.org/r", True), ("//example.org/r", False),
                           ("data:text/html,x", False), ("http://[x", False)):
            self.assertEqual(bool(board.safe_link(link)), kept, link)

    def test_export_holds_the_accepted_files_and_who_made_them(self):
        beams, files = self.classic_folders()
        folder = files / "b1"
        self.assertEqual(quiet(["export", folder])[0], 1)  # nothing decided
        board_close.close(folder, self.decision(folder, "b.b1", winners=[{"source": "q"}]), beams)
        out = self.dir / "outcome.zip"
        self.assertEqual(quiet(["export", folder, "--out", out])[0], 0)
        with zipfile.ZipFile(out) as pack:
            self.assertEqual(set(pack.namelist()), {"manifest.json", "handoff.md", "accepted/q/report.md"})
            manifest = json.loads(pack.read("manifest.json"))
            self.assertEqual((manifest["winners"][0]["model"], manifest["implement"]), ("N", False))
            self.assertNotIn(str(self.dir), pack.read("handoff.md").decode() + json.dumps(manifest))
        (folder / "decisions/1/accepted/q/report.md").write_text("altered")
        self.assertIn("any more", quiet(["export", folder, "--out", out])[1])

    @unittest.skipUnless(shutil.which("node"), "the page's own rules need node")
    def test_waiting_for_you_is_not_a_problem(self):
        script = """
const vm = require("vm"), fs = require("fs"), noop = () => {};
const page = { window: {}, document: { documentElement: { dataset: {} }, addEventListener: noop },
  localStorage: { getItem: () => null }, location: { hash: "" }, URLSearchParams };
vm.runInNewContext(fs.readFileSync(process.argv[1], "utf8"), page);
const { count, words, unattended } = page.window.boardRules;
const task = (node, state, needs = []) => ({ node, state, needs });
const yours = [task("a", "done"), task("pick", "owner", ["a"]), task("build", "waiting", ["pick"])];
console.log(JSON.stringify([words(count(yours)), unattended(yours),
  unattended([...yours, task("b", "waiting", ["a"])]), unattended([...yours, task("b", "stopped")]),
  unattended([task("a", "done"), task("b", "waiting", ["a"])])]));
"""
        ran = subprocess.run(["node", "-e", script, str(board.PAGE / "board.js")], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        said, *warned = json.loads(ran.stdout)
        self.assertEqual(said, "1 of 3 done · 0 working · 1 waiting for you")
        self.assertEqual(warned, [False, True, True, True])  # only work that is due, and has no scheduler, warns

    @unittest.skipUnless(shutil.which("node"), "the page's own rules need node")
    def test_an_entry_leads_with_its_website_or_its_document(self):
        script = """
const vm = require("vm"), fs = require("fs");
const page = { window: {}, URL };
vm.runInNewContext(fs.readFileSync(process.argv[1], "utf8"), page);
const { lead, pageLink } = page.window.boardReviewRules;
const pick = (...names) => (lead(names.map(name => ({ name, kind: name.endsWith(".html") ? "html" : "text" }))) || {}).name;
const base = "https://host/board/index.html";
console.log(JSON.stringify([
  pick("website/icon.svg", "website/about/index.html", "website/index.html"), pick("a.md", "page.html"),
  pick("ux.md"), pick("data.csv", "notes.md"), pick("tool.py"), pick("a.svg", "b.svg") || null,
  pageLink("../teaser/x/index.html", base), pageLink("javascript:alert(1)", base), pageLink(undefined, base)]));
"""
        ran = subprocess.run(["node", "-e", script, str(board.PAGE / "review.js")], capture_output=True, text=True)
        self.assertEqual(ran.returncode, 0, ran.stderr)
        self.assertEqual(json.loads(ran.stdout), ["website/index.html", "page.html", "ux.md", "notes.md", "tool.py", None,
                                                  "https://host/teaser/x/index.html", "", ""])

    def test_no_button_without_an_address_and_only_that_address_is_allowed(self):
        self.assertIsNone(status()["handoff"])
        self.assertEqual(status(handoff="/implement")["handoff"], {"url": "/implement"})
        for bad in ("//example.org/x", "javascript:alert(1)", "http://a.example;script-src *", "ftp://example.org/x"):
            with self.subTest(bad), self.assertRaises(ValueError):
                status(handoff=bad)
        out = self.dir / "site"
        self.assertEqual(quiet(["build", "--out", out, "--handoff-url", "http://127.0.0.1:9000/implement"])[0], 0)
        self.assertIn("connect-src 'self' http://127.0.0.1:9000;", (out / "index.html").read_text())
        # the verdict address is opt-in too, and both can be allowed at once
        self.assertIsNone(status(handoff="/implement")["verdict"])
        self.assertEqual(status(verdict="/verdict")["verdict"], {"url": "/verdict"})
        with self.assertRaises(ValueError):
            status(verdict="javascript:alert(1)")
        self.assertEqual(quiet(["build", "--out", out, "--handoff-url", "http://127.0.0.1:9000/implement",
                                "--verdict-url", "http://127.0.0.1:9001/verdict"])[0], 0)
        self.assertIn("connect-src 'self' http://127.0.0.1:9000 http://127.0.0.1:9001;", (out / "index.html").read_text())

    def test_server_is_local_reads_only_and_serves_its_own_files(self):
        beams, files = self.classic_folders()
        httpd = board.server(lambda: board.status(beams=beams, folders=files, review=True), 0)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.assertEqual(httpd.server_address[0], "127.0.0.1")
        base = f"http://127.0.0.1:{httpd.server_address[1]}"

        def get(path, host=None, data=None):
            request = urllib.request.Request(base + path, headers={"Host": host} if host else {}, data=data)
            try:
                with urllib.request.urlopen(request) as answer:
                    return answer.status, answer.headers, answer.read()
            except urllib.error.HTTPError as error:
                with error:
                    return error.code, error.headers, error.read()

        code, headers, _ = get("/")
        self.assertEqual(code, 200)
        self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
        self.assertEqual(get("/", host="evil.example")[0], 403)
        self.assertEqual(get("/status.json", data=b"{}")[0], 501)  # nothing can be written
        self.assertEqual(get("/../tools/board.py")[0], 404)
        self.assertEqual(get("/sample/beams.json")[0], 404)
        sources = json.loads(get("/status.json")[2])["classic"]["beams"][0]["review"]["sources"]
        url = next(f["url"] for s in sources for f in s["files"] if f["name"] == "page.html")
        code, headers, body = get("/" + url)
        self.assertEqual((code, headers["Content-Type"]), (200, "text/plain; charset=utf-8"))
        self.assertIn("sandbox", headers["Content-Security-Policy"])
        (files / "b1/p/page.html").write_text("changed")
        self.assertEqual(get("/" + url)[0], 404)
        shutil.rmtree(files)
        code, _, body = get("/status.json")
        self.assertEqual(code, 500)
        self.assertNotIn(str(self.dir).encode(), body)

    def small_run(self, folder, title, started, state="done"):
        write(folder / "run.json", {"title": title, "started_at": started, "tasks": ["a.one"]})
        write(folder / "tasks/a.one/task.json", {"id": "a.one", "node": "a", "state": state})

    def test_runs_folder_is_read_again_newest_first(self):
        runs = self.dir / "runs"
        runs.mkdir()
        self.small_run(runs / "z-old", "Old", "2026-01-01T10:00:00+00:00")
        self.small_run(runs / "a-new", "New", "2026-01-03T10:00:00+00:00")
        write(runs / "half/run.json", "{half")  # one broken run must not hide the others
        write(runs / "not-a-run/notes.txt", "x")
        single = self.dir / "single"
        self.small_run(single, "Named", "2025-01-01T10:00:00+00:00")

        def titles():
            with contextlib.redirect_stderr(io.StringIO()):
                got = status(runs=[single, runs / "z-old"], runs_dir=runs)
            return [r["title"] for r in got["runs"]]

        self.assertEqual(titles(), ["Named", "Old", "New"])  # --run first, and no run twice
        self.small_run(runs / "later", "Later", "2026-01-02T10:00:00+00:00")
        self.assertEqual(titles(), ["Named", "Old", "New", "Later"])
        (runs / "half/run.json").unlink()
        got = status(runs_dir=runs)
        self.assertEqual([r["title"] for r in got["runs"]], ["New", "Later", "Old"])
        with self.assertRaisesRegex(ValueError, "not a folder"):
            status(runs_dir=self.dir / "nowhere")
        out = self.dir / "site"
        self.assertEqual(quiet(["build", "--runs", runs, "--out", out])[0], 0)
        self.assertEqual(len(json.loads((out / "status.json").read_text())["runs"]), 3)

    def test_an_engine_is_seen_through_its_control_pipe(self):
        run = self.run_folder()
        os.mkfifo(run / "control")
        with open(run / "lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertIs(board.alive(run), False)  # the pipe decides, and nobody reads it
        reader = os.open(run / "control", os.O_RDONLY | os.O_NONBLOCK)
        try:
            self.assertIs(board.alive(run), True)
        finally:
            os.close(reader)
        self.assertIs(board.alive(run), False)

    def test_a_task_you_stopped_has_ended(self):
        run = self.dir / "run"
        self.small_run(run, "T", "2026-01-01T10:00:00+00:00", "stopped")
        got = status(runs=[run])["runs"][0]
        self.assertEqual((got["tasks"][0]["state"], got["stage"]), ("stopped", "review"))
        self.small_run(run, "T", "2026-01-01T10:00:00+00:00", "running")  # cut off, not stopped by you
        got = status(runs=[run])["runs"][0]
        self.assertEqual((got["tasks"][0]["state"], got["stage"]), ("stopped", "run"))

    def test_lens_link_only_when_given(self):
        self.assertNotIn("lens", status())
        self.assertEqual(status(lens_url="lens.html")["lens"], {"url": "lens.html"})
        with self.assertRaises(ValueError):
            status(lens_url="javascript:alert(1)")
        out = self.dir / "site"
        self.assertEqual(quiet(["build", "--out", out, "--lens-url", "lens.html"])[0], 0)
        self.assertEqual(json.loads((out / "status.json").read_text())["lens"], {"url": "lens.html"})
        self.assertRegex((out / "index.html").read_text(), r'<a id="lens" hidden>Lens</a>')

    def test_a_graph_that_says_who_does_what_needs_no_lens(self):
        graph = self.dir / "graph.json"
        node = {"assign": [ADVISOR], "brief": "write it", "produces": ["a.md"]}
        write(graph, {"schema": "faro-graph/1", "title": "No lens", "nodes": {"a": node}})
        got = status(graphs=[graph])["runs"][0]
        self.assertEqual((got["lens"], got["stage"], [t["state"] for t in got["tasks"]]), ("", "prepare", ["waiting"]))
        for graph_lens, nodes in (("no-such-lens", {"a": node}),
                                  (None, {"a": {"discipline": "ux", "brief": "b", "produces": ["a.md"]}})):
            write(graph, {"schema": "faro-graph/1", "title": "T", "nodes": nodes,
                          **({"lens": graph_lens} if graph_lens else {})})
            with self.assertRaisesRegex(ValueError, "no lens that is there"):
                status(graphs=[graph])

    def test_judge_and_distill_use_the_built_in_adapters(self):
        adapters = [sys.executable, str(board.ROOT / "tools" / "keeper_adapter.py")]
        for command in ("judge", "distill"):
            for extra, runner in (([], adapters), (["--runner", "mine -x"], ["mine", "-x"]), (["--runner", ""], [])):
                with mock.patch.object(board_close, "ask", return_value="ok") as ask:
                    self.assertEqual(quiet([command, self.dir, "--with", ADVISOR, *extra])[0], 0)
                self.assertEqual(ask.call_args.args[3], runner)

    def test_the_request_handler_can_be_extended(self):
        class More(board.Handler):
            def do_POST(self):
                if self.local():
                    self.reply(b"taken", "text/plain")

        httpd = board.server(lambda: board.status(), 0, handler=More)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        base = f"http://127.0.0.1:{httpd.server_address[1]}"
        with urllib.request.urlopen(urllib.request.Request(base + "/x", data=b"{}")) as answer:
            self.assertEqual(answer.read(), b"taken")
        with urllib.request.urlopen(base + "/status.json") as answer:
            self.assertEqual(answer.status, 200)
        with self.assertRaises(urllib.error.HTTPError) as refused:
            urllib.request.urlopen(urllib.request.Request(base + "/x", data=b"{}", headers={"Host": "evil.example"}))
        with refused.exception:
            self.assertEqual(refused.exception.code, 403)


if __name__ == "__main__":
    unittest.main()
