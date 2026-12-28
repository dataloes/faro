"""Tests for tools/keeper_plan.py. A stand-in runner does what plan.json says; no harness, model or network."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import board  # noqa: E402
import board_close  # noqa: E402
import keeper_config  # noqa: E402
import keeper_plan  # noqa: E402
import lens_run  # noqa: E402

BUILDER = "claude-code:claude-sonnet-5-6:medium:none"
ORCHESTRATOR = "claude-code:claude-opus-5-6:high:none"

RUNNER = '''
import json, sys
from pathlib import Path
here = Path(__file__).parent
folder = Path(sys.argv[1])
task = json.loads((folder / "task.json").read_text())
plan = json.loads((here / "plan.json").read_text())
with open(here / "calls", "a") as calls:
    calls.write(task["node"] + "\\n")
out = folder / "out"
if task["node"] == "plan":
    (out / "graph.json").write_text(json.dumps(plan["graph"]))
    (out / "plan.md").write_text("The plan.")
elif task["node"] == "decide":
    material = json.loads((Path(task["vision_dir"]) / "failed.json").read_text())
    with open(here / "asked", "a") as asked:
        asked.write(json.dumps(material) + "\\n")
    answers = plan.get("answers", [])
    number = len((here / "asked").read_text().splitlines()) - 1
    (out / "answer.json").write_text(json.dumps(answers[number] if number < len(answers) else {"again": {}}))
else:
    if task["node"] in plan.get("fail", []):
        (folder / "result.json").write_text(json.dumps({"reason": "it broke"}))
        sys.exit(1)
    for item in task["produces"]:
        (out / item).write_text(task["node"])
'''


def node(name, needs=(), **more):
    return {"assign": [BUILDER], "brief": f"Make {name}.", "needs": {n: [f"{n}.md"] for n in needs},
            "produces": [f"{name}.md"], **more}


def graph(**nodes):
    return {"schema": "faro-graph/1", "title": "Build", "nodes": nodes or {"a": node("a"), "all": node("all", ["a"])}}


def again(task, note):
    return {"again": {task: note}, "reason": "worth another try"}


A = "a.sonnet-5-6-medium"


class PlanTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        env = mock.patch.dict(os.environ, {"FARO_HOME": str(self.dir / "home")})
        env.start()
        self.addCleanup(env.stop)
        (self.dir / "runner.py").write_text(RUNNER)
        self.runner = [sys.executable, str(self.dir / "runner.py")]
        self.config = {**keeper_config.load(), "orchestrator": ORCHESTRATOR, "builders": [BUILDER]}
        self.plan(graph=graph())
        self.beam = self.dir / "beam"
        record = self.beam / "decisions" / "1"
        (record / "accepted" / "x").mkdir(parents=True)
        accepted = record / "accepted" / "x" / "idea.md"
        accepted.write_text("an idea")
        (record / "record.json").write_text(json.dumps({
            "schema": "faro-record/1", "beam": "b.beam", "recorded_at": "2026-01-01T00:00:00Z", "reason": "good",
            "implement": True, "winners": [], "contributions": [],
            "accepted": [{"source": "x", "file": "idea.md", "path": "accepted/x/idea.md",
                          "sha256": board.digest(accepted)}]}))
        self.id = board.run_id(self.beam, 1)

    def plan(self, **plan):
        (self.dir / "plan.json").write_text(json.dumps(plan))

    def lines(self, name):
        path = self.dir / name
        return path.read_text().splitlines() if path.is_file() else []

    def progress(self):
        return json.loads((self.beam / "progress" / f"{self.id}.json").read_text())

    def engine(self, run, **more):
        """What the keeper does with a run: the engine, with at_rest and report plugged in."""
        def changed(records):
            keeper_plan.report(run, records)
            self.seen.append(self.progress()["state"])
        self.seen = []
        return lens_run.start(None, None, keeper_plan.resolver(), run, self.runner, again="cut-off",
                              at_rest=lambda records: keeper_plan.at_rest(run, records, self.config, self.runner),
                              changed=changed, **more)

    def implement(self):
        return keeper_plan.implement(self.beam, self.id, self.config)

    def test_plan_graph(self):
        (self.dir / "vision" / "sub").mkdir(parents=True)
        (self.dir / "vision" / "sub" / "v.md").write_text("v")
        made = keeper_plan.plan_graph(self.dir / "vision", self.config, "T")
        (only,) = made["nodes"].values()
        self.assertEqual(only["assign"], [ORCHESTRATOR])
        self.assertEqual(only["produces"], ["graph.json", "plan.md"])
        self.assertEqual(made["vision"], ["sub/v.md"])
        for words in ("faro-graph/1", BUILDER, "same file", "last node"):
            self.assertIn(words, only["brief"])

    def test_from_accepted_to_done(self):
        run = self.implement()
        self.assertEqual(run.parent, keeper_config.home() / "runs")
        self.assertEqual(self.lines("calls"), [])  # starts nothing
        self.assertEqual(self.progress()["state"], "accepted")
        self.assertEqual(json.loads((run / "implements.json").read_text())["run"], self.id)
        self.assertEqual((run / "vision" / "accepted" / "x" / "idea.md").read_text(), "an idea")
        self.assertIsNone(keeper_plan.after(run, self.config))  # the plan has not run yet
        self.assertTrue(lens_run.cut_off(lens_run.load_run(run)[1]))

        self.engine(run)
        self.assertEqual(set(self.seen), {"running"})
        build = keeper_plan.after(run, self.config)
        self.assertEqual(keeper_plan.after(run, self.config), build)
        self.assertEqual(sorted(p.name for p in run.parent.iterdir()), sorted([run.name, build.name]))
        self.assertEqual(self.lines("calls"), ["plan"])  # after starts nothing
        self.assertTrue(lens_run.cut_off(lens_run.load_run(build)[1]))

        records = self.engine(build)
        self.assertEqual({r["state"] for r in records.values()}, {"done"})
        self.assertEqual(self.lines("calls"), ["plan", "a", "all"])
        self.assertIsNone(keeper_plan.after(build, self.config))
        self.assertEqual(self.progress() | {"updated": None},
                         {"schema": "faro-progress/1", "run": self.id, "state": "done", "updated": None,
                          "step": "building", "done": 2, "total": 2})

    def test_second_implement_refused(self):
        self.implement()
        with self.assertRaisesRegex(ValueError, "already claimed"):
            self.implement()
        self.assertEqual(len(list((keeper_config.home() / "runs").iterdir())), 1)

    def test_settings_are_asked_for_before_claiming(self):
        for field, empty in (("orchestrator", None), ("builders", [])):
            with self.assertRaisesRegex(ValueError, field):
                keeper_plan.implement(self.beam, self.id, {**self.config, field: empty})
        self.assertFalse((self.beam / "progress").exists())

    def test_what_cannot_be_laid_out_is_not_claimed(self):
        with mock.patch.object(lens_run.shutil, "copyfile", side_effect=OSError(28, "disk full")), \
                self.assertRaises(OSError):
            self.implement()
        self.assertFalse((self.beam / "progress").exists())
        self.assertTrue(self.implement().is_dir())

    def test_a_planned_graph_inherits_the_data_use(self):
        real = keeper_plan.resolver()

        def today():
            return lambda cid: {**real(cid), "training": "none_verified" if cid == ORCHESTRATOR else "unverified"}

        (self.beam / "run.json").write_text(json.dumps({"title": "T", "graph": {"data_use": "TRAINING_PROHIBITED"}}))
        with mock.patch.object(keeper_plan, "resolver", today):
            run = self.implement()
            self.engine(run)
            self.assertEqual(lens_run.load_run(run)[0]["graph"]["data_use"], "TRAINING_PROHIBITED")
            self.assertEqual(keeper_plan.planned(run, self.config)[0]["data_use"], "TRAINING_PROHIBITED")
            build = keeper_plan.after(run, self.config)
        head, records = lens_run.load_run(build)
        self.assertEqual(head["graph"]["data_use"], "TRAINING_PROHIBITED")
        self.assertEqual({r["state"] for r in records.values()}, {"unavailable"})
        self.assertIn("forbids training", records[A]["reason"])
        self.assertEqual(self.progress()["state"], "failed")

    def test_the_question_to_the_orchestrator_has_the_data_use_too(self):
        build = self.build(fail=["a"], answers=[again(A, "n")])
        path = build / "run.json"
        head = json.loads(path.read_text())
        head["graph"]["data_use"] = "TRAINING_PERMITTED"
        head.pop("seats")
        path.write_text(json.dumps(head))
        records = lens_run.start(None, None, keeper_plan.resolver(), build, self.runner)
        keeper_plan.at_rest(build, records, self.config, self.runner)
        question = lens_run.load_run(build / "keeper" / "1")[0]
        self.assertEqual(question["graph"]["data_use"], "TRAINING_PERMITTED")

    def test_bad_graph_fails_the_plan(self):
        outsider = graph(a=node("a", assign=[ORCHESTRATOR]))
        cycle = graph(a=node("a", ["b"]), b=node("b", ["a"]))
        owner = graph(a={"by": "owner", "brief": "Do it.", "produces": ["a.md"]})
        run = self.implement()
        lens_run.start(None, None, keeper_plan.resolver(), run, self.runner)
        out = next((run / "tasks").iterdir()) / "out" / "graph.json"
        for bad, words in ((outsider, "builders"), (cycle, "cycle"), (owner, "builders"), ({"nodes": 3}, "schema")):
            out.write_text(json.dumps(bad))
            made, errors = keeper_plan.planned(run, self.config)
            self.assertIn(words, " ".join(errors))
        out.write_text(json.dumps(outsider))
        self.assertIsNone(keeper_plan.after(run, self.config))
        (record,) = lens_run.load_run(run)[1].values()
        self.assertEqual(record["state"], "failed")
        self.assertIn("builders", record["reason"])
        self.assertEqual(self.progress()["state"], "failed")
        self.assertEqual(len(list(run.parent.iterdir())), 1)

    def test_good_graph(self):
        run = self.implement()
        self.engine(run)
        made, errors = keeper_plan.planned(run, self.config)
        self.assertEqual(errors, [])
        self.assertEqual(made["vision"], [item["path"] for item in lens_run.load_run(run)[0]["vision"]])

    def test_bad_graph_goes_back_to_the_orchestrator(self):
        self.plan(graph={"nodes": 3}, answers=[again("plan.opus-5-6-high", "Write a real graph.")])
        run = self.implement()
        (record,) = self.engine(run).values()
        self.assertEqual((record["state"], record["attempt"], record["note"]), ("failed", 2, "Write a real graph."))
        first = json.loads(self.lines("asked")[0])
        self.assertIn("schema", first["failed"][0]["reason"])

    def build(self, **plan):
        self.plan(graph=graph(), **plan)
        run = self.implement()
        self.engine(run)
        return keeper_plan.after(run, self.config)

    def test_sent_back_as_often_as_the_orchestrator_says(self):
        build = self.build(fail=["a"], answers=[again(A, "first note"), again(A, "second note")])
        records = self.engine(build)
        self.assertEqual((records[A]["state"], records[A]["attempt"]), ("failed", 3))
        seen = [json.loads(line)["failed"][0] for line in self.lines("asked")]
        self.assertEqual([(s["task"], s["attempt"], s["reason"], s["earlier_notes"]) for s in seen],
                         [(A, 1, "it broke", []), (A, 2, "it broke", ["first note"]),
                          (A, 3, "it broke", ["first note", "second note"])])
        self.assertEqual(self.progress()["state"], "failed")

        # The same question again is answered from the files; nothing is asked twice.
        self.assertEqual(keeper_plan.at_rest(build, records, self.config, self.runner), {})
        self.assertEqual(len(self.lines("asked")), 3)

    def test_not_asked(self):
        build = self.build(fail=["a"], answers=[again(A, "n")])
        records = lens_run.start(None, None, keeper_plan.resolver(), build, self.runner)
        ask = lambda **more: keeper_plan.at_rest(build, records, {**self.config, **more}, self.runner)
        self.assertEqual(ask(orchestrator=None), {})
        (build / "stopped").touch()
        self.assertEqual(ask(), {})
        (build / "stopped").unlink()
        for record in records.values():
            record["state"] = "unavailable"
        self.assertEqual(ask(), {})
        self.assertFalse((build / "keeper").exists())

    def test_only_failed_tasks_are_sent_back(self):
        build = self.build(fail=["a"], answers=[{"again": {"all.sonnet-5-6-medium": "x", "nope": "y", A: 4}}])
        records = lens_run.start(None, None, keeper_plan.resolver(), build, self.runner)
        self.assertEqual(keeper_plan.at_rest(build, records, self.config, self.runner), {})


if __name__ == "__main__":
    unittest.main()
