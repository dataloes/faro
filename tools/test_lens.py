"""Tests for tools/lens.py: the command, through main(argv), with the shipped lenses and a temporary own folder."""

import contextlib
import io
import json
import shlex
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import lens  # noqa: E402
import lens_config  # noqa: E402

OPUS = "claude-code:claude-opus-5-6:high:none"
RUNNER = ('import json,sys,pathlib as p; d=p.Path(sys.argv[1]); '
          '[(d/"out"/n).write_text("x") for n in json.loads((d/"task.json").read_text())["produces"]]\n')


class CommandTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.own = self.dir / "own"
        patch = mock.patch.object(lens_config, "CUSTOM", self.own)
        patch.start()
        self.addCleanup(patch.stop)
        (self.dir / "vision.md").write_text("v")

    def run_lens(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = lens.main([str(a) for a in argv])
            except SystemExit as stop:
                code = stop.code
        return code, out.getvalue(), err.getvalue()

    def graph(self, title="T", **changes):
        nodes = {"a": {"assign": [OPUS], "brief": "Do a.", "produces": ["a.md"]},
                 "b": {"assign": [OPUS], "brief": "Do b.", "needs": {"a": ["a.md"]}, "produces": ["b.md"],
                       "continue_from": "a"}}
        nodes.update(changes)
        path = self.dir / "graph.json"
        path.write_text(json.dumps({"schema": "faro-graph/1", "title": title, "lens": "balanced-5-mx",
                                    "vision": ["vision.md"], "nodes": nodes}))
        return path

    def runner(self):
        (self.dir / "runner.py").write_text(RUNNER)
        return shlex.join([sys.executable, str(self.dir / "runner.py")])

    def test_list_and_show(self):
        code, out, _ = self.run_lens("list")
        self.assertEqual(code, 0)
        self.assertEqual(len(out.splitlines()), 8)
        self.assertIn("Grok 4.7, medium", self.run_lens("show", "balanced-6-mx")[1])
        self.assertIn("Medium is not offered", self.run_lens("show", "balanced-8-mx")[1])
        self.assertEqual(out.count("not set up yet"), 4)
        self.assertIn("Nothing runs with it.", self.run_lens("show", "swift-3")[1])
        self.assertIn("Opus 5.6, high", self.run_lens("show", "balanced-5-mx")[1])
        self.assertEqual(self.run_lens("show", "nope")[::2], (1, "There is no lens nope.\n"))

    def test_new_export_import(self):
        self.assertEqual(self.run_lens("new", "mine", "--from", "balanced-5-mx", "--name", "Mine")[0], 0)
        file = self.dir / "mine.json"
        self.assertEqual(self.run_lens("export", "mine", file)[0], 0)
        self.assertEqual(self.run_lens("export", "mine")[1], file.read_text())
        code, _, err = self.run_lens("import", file)
        self.assertEqual(code, 1)
        self.assertIn("already", err)
        self.assertEqual(self.run_lens("import", file, "--replace")[0], 0)
        self.assertEqual((self.own / "mine.json").read_text(), file.read_text())

    def test_page(self):
        file = self.dir / "lens.html"
        self.assertEqual(self.run_lens("page", "--graph", self.graph(), "--out", file)[0], 0)
        self.assertIn('"mermaid": "flowchart LR', file.read_text("utf-8"))

    def test_preview_starts_nothing(self):
        graph = self.graph()
        before = sorted(self.dir.rglob("*"))
        code, out, _ = self.run_lens("preview", graph)
        self.assertEqual(code, 0)
        self.assertTrue(out.endswith("Nothing was started.\n"))
        for text in ("Can start at once: a.opus-5-6-high", "after a", "Opus 5.6: 2", "a -> b", "Quota and sign-in"):
            self.assertIn(text, out)
        self.assertEqual(sorted(self.dir.rglob("*")), before)

    def test_preview_says_the_data_use(self):
        path = self.graph()
        self.assertIn("Data use: not declared; a provider may train on what this graph sends\n",
                      self.run_lens("preview", path)[1])
        data = json.loads(path.read_text())
        path.write_text(json.dumps({**data, "data_use": "TRAINING_PROHIBITED"}))
        self.assertIn("Data use: TRAINING_PROHIBITED\n", self.run_lens("preview", path)[1])

    def test_lens_overrides_the_graph(self):
        code, _, err = self.run_lens("preview", self.graph(), "--lens", "swift-3")
        self.assertEqual(code, 1)
        self.assertIn("not set up", err)

    def test_cycle(self):
        cycle = {"assign": [OPUS], "brief": "Do a.", "needs": {"b": ["b.md"]}, "produces": ["a.md"]}
        for command in ("preview", "graph"):
            code, _, err = self.run_lens(command, self.graph(a=cycle))
            self.assertEqual(code, 1)
            self.assertIn("a -> b -> a", err)
            self.assertNotIn("Traceback", err)

    def lensless(self):
        nodes = {"a": {"assign": [OPUS], "brief": "Do a.", "produces": ["a.md"]},
                 "b": {"by": "owner", "brief": "Pick.", "needs": {"a": ["a.md"]}, "produces": ["b.md"]}}
        path = self.dir / "bare.json"
        path.write_text(json.dumps({"schema": "faro-graph/1", "title": "T", "nodes": nodes}))
        return path

    def test_no_lens_needed_without_disciplines(self):
        code, out, err = self.run_lens("preview", self.lensless())
        self.assertEqual((code, err), (0, ""))
        self.assertIn("Lens: none", out)
        self.assertIn("flowchart LR", self.run_lens("graph", self.lensless())[1])
        self.assertEqual(self.run_lens("page", "--graph", self.lensless(), "--out", self.dir / "p.html")[0], 0)
        argv = ("run", self.lensless(), "--out", self.dir / "run", "--runner", self.runner())
        self.assertEqual(self.run_lens(*argv)[0], 0)
        code, text, _ = self.run_lens(*argv)
        self.assertEqual(code, 0)
        self.assertNotIn("is ignored", text)

    def test_a_discipline_still_needs_a_lens(self):
        path = self.graph(a={"discipline": "ux", "brief": "Do a.", "produces": ["a.md"]})
        data = json.loads(path.read_text())
        del data["lens"]
        path.write_text(json.dumps(data))
        code, _, err = self.run_lens("preview", path)
        self.assertEqual(code, 1)
        self.assertIn("names no lens", err)

    def test_run_without_runner_uses_the_built_in_adapters(self):
        with mock.patch.object(lens.lens_run, "start", return_value={}) as start, \
                mock.patch.object(lens.lens_run, "status_text", return_value=""):
            self.assertEqual(self.run_lens("run", self.graph(), "--out", self.dir / "run")[0], 0)
        adapter = Path(__file__).resolve().parent / "keeper_adapter.py"
        self.assertEqual(start.call_args.args[4], [sys.executable, str(adapter)])

    def test_first_light_preview(self):
        example = Path(__file__).resolve().parent.parent / "lens" / "examples" / "first-light" / "graph.json"
        code, out, err = self.run_lens("preview", example)
        self.assertEqual((code, err), (0, ""))
        for text in ("Lens: none", "Seats not ready: none", "Tasks: 3, 3 of them", "(2 steps)"):
            self.assertIn(text, out)
        self.assertEqual(out.count("Claude Code"), 3)

    def test_empty_runner_is_refused(self):
        out = self.dir / "run"
        self.assertEqual(self.run_lens("run", self.graph(), "--out", out, "--runner", " ")[0], 1)
        self.assertFalse(out.exists())

    def test_run_status_graph_and_resume(self):
        out = self.dir / "run"
        argv = ("run", self.graph(), "--out", out, "--runner", self.runner())
        code, text, _ = self.run_lens(*argv)
        self.assertEqual(code, 0)
        self.assertNotIn("frozen", text)
        self.assertIn("b.opus-5-6-high: done", self.run_lens("status", out)[1])
        self.assertIn("(done)", self.run_lens("graph", out)[1])
        self.graph(title="Changed")
        code, text, _ = self.run_lens(*argv)
        self.assertEqual(code, 0)
        self.assertIn("is ignored", text)

    def test_run_that_fails_exits_1(self):
        runner = shlex.join([sys.executable, "-c", "raise SystemExit(3)"])
        code, text, _ = self.run_lens("run", self.graph(), "--out", self.dir / "run", "--runner", runner)
        self.assertEqual(code, 1)
        self.assertIn("blocked", text)


if __name__ == "__main__":
    unittest.main()
