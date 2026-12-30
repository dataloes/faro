"""Tests for tools/lens_run.py. The fake runner does what plan.json says; FIFOs order the runs, nothing sleeps."""

import fcntl
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import lens_run  # noqa: E402

RUNNER = '''
import json, os, signal, sys
from pathlib import Path
here = Path(__file__).parent
folder = Path(sys.argv[1])
task = json.loads((folder / "task.json").read_text())
plan = json.loads((here / "plan.json").read_text()).get(task["id"], {})
if "then" in plan and (here / "calls").exists() and task["id"] in (here / "calls").read_text().split():
    plan = plan["then"]
with open(here / "calls", "a") as calls:
    calls.write(task["id"] + "\\n")
if "trap" in plan:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
if "deaf" in plan:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
for name in plan.get("files", []):
    (folder / name).write_text(name)
if "early" in plan:
    (folder / "result.json").write_text(json.dumps(plan["early"]))
if "die" in plan:
    os.kill(os.getpid(), plan["die"])
if "ready" in plan:
    open(here / plan["ready"], "w").close()
if "read" in plan:
    open(here / plan["read"]).read()
if "write" in plan:
    open(here / plan["write"], "w").close()
for item in task["produces"] if plan.get("deliver", True) else []:
    target = folder / "out" / item
    if item.endswith("/"):
        target.mkdir(parents=True, exist_ok=True)
        if not plan.get("empty"):
            (target / "file").write_text("x")
    elif "link" in plan:
        target.symlink_to(here / plan["link"])
    else:
        target.write_text(task["id"])
if "result" in plan:
    (folder / "result.json").write_text(json.dumps(plan["result"]))
sys.exit(plan.get("exit", 0))
'''


def resolve(config):
    return {"config": config, "state": "ready", "reason": None, "seat": config, "label": config.split("-")[0].title(),
            "model": config, "harness": "h", "effort": "high", "route": "r"}


def node(needs=(), produces=None, name="", **more):
    more.setdefault("discipline", "two")
    if "by" in more or "assign" in more:
        del more["discipline"]
    return {"brief": f"Do {name}.", "needs": {n: [f"{n}.md"] for n in needs}, "produces": produces or [f"{name}.md"],
            **more}


LENS = {"key": "l", "configured": True, "disciplines": {"two": {"assign": ["alpha", "beta"]}}}


ENGINE = """
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import lens_run, test_lens_run as t
lens_run.start(json.loads(sys.argv[2]), t.LENS, t.resolve, Path(sys.argv[3]), [sys.executable, sys.argv[4]])
"""


class RunTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.out = self.dir / "run"
        (self.dir / "runner.py").write_text(RUNNER)
        (self.dir / "notify.py").write_text(
            "import sys\nfrom pathlib import Path\n"
            "with open(Path(__file__).parent / 'told', 'a') as f:\n    f.write(sys.argv[1] + '\\n')\n")
        (self.dir / "vision.md").write_text("first")
        self.plan({})
        self.addCleanup(self.reap)

    def reap(self):
        """End what still holds a task, by the pid in its lock."""
        for path in self.out.glob("tasks/*/lock"):
            if lens_run.held(path.parent):
                os.killpg(int(path.read_text()), signal.SIGKILL)

    def plan(self, plan):
        (self.dir / "plan.json").write_text(json.dumps(plan))

    def graph(self, **nodes):
        return {"schema": "faro-graph/1", "title": "T", "vision": ["vision.md"], "nodes": nodes, "_dir": str(self.dir)}

    def chain(self):
        return self.graph(a=node(name="a"), b=node(["a"], name="b"))

    def start(self, graph, roster=resolve, **more):
        return lens_run.start(graph, LENS, roster, self.out, [sys.executable, str(self.dir / "runner.py")],
                              notify=[sys.executable, str(self.dir / "notify.py")], **more)

    def calls(self):
        return (self.dir / "calls").read_text().split()

    def states(self, records):
        return {key: record["state"] for key, record in records.items()}

    def test_no_barrier(self):
        # b.alpha only ends once d has started: a wave barrier would never get there.
        os.mkfifo(self.dir / "gate")
        one = {"assign": ["alpha"]}
        graph = self.graph(a=node(name="a", **one), b=node(["a"], name="b", **one),
                           c=node(["a"], name="c", **one), d=node(["c"], name="d", **one))
        self.plan({"b.alpha": {"read": "gate"}, "d.alpha": {"write": "gate"}})
        self.assertEqual(set(self.states(self.start(graph)).values()), {"done"})

    def test_one_seat_unavailable(self):
        out_of_quota = {"exit": 75, "result": {"reason": "quota"}}
        self.plan({"a.alpha": out_of_quota})
        records = self.start(self.chain())
        self.assertEqual(records["a.alpha"]["state"], "unavailable")
        self.assertEqual(records["b.beta"]["state"], "done")
        self.assertEqual([(m["node"], m["seat"], m["reason"]) for m in records["b.beta"]["missing"]],
                         [("a", "alpha", "quota")])
        self.assertEqual([i["seat"] for i in records["b.beta"]["inputs"]], ["beta"])
        brief = (self.out / "tasks/b.beta/brief.md").read_text()
        self.assertIn("in/a/beta/a.md", brief)
        self.assertIn("alpha", brief)
        self.assertEqual((self.dir / "told").read_text().splitlines(), ["Alpha is unavailable: quota"])

    def test_one_notification_per_model_and_reason(self):
        out_of_quota = {"exit": 75, "result": {"reason": "quota"}}
        self.plan({"a.alpha": out_of_quota, "b.alpha": out_of_quota})
        self.start(self.chain())
        self.assertIn("b.alpha", self.calls())
        self.assertEqual((self.dir / "told").read_text().splitlines(), ["Alpha is unavailable: quota"])

    def test_blocked_and_independent_branch(self):
        self.plan({"a.alpha": {"exit": 1}, "a.beta": {"exit": 1}})
        graph = self.chain()
        graph["nodes"]["c"] = node(name="c")
        states = self.states(self.start(graph))
        self.assertEqual(states, {"a.alpha": "failed", "a.beta": "failed", "b.alpha": "blocked",
                                  "b.beta": "blocked", "c.alpha": "done", "c.beta": "done"})

    def test_missing_artifact_fails(self):
        self.plan({"a.alpha": {"deliver": False}, "a.beta": {"empty": True}})
        records = self.start(self.graph(a=node(produces=["source/"], name="a")))
        self.assertEqual(self.states(records), {"a.alpha": "failed", "a.beta": "failed"})

    def test_resume(self):
        graph = self.chain()
        self.plan({"a.beta": {"exit": 1, "result": {"reason": "broke", "session": {"id": 1}}}})
        self.start(graph)
        record = self.out / "tasks/a.beta/task.json"
        left = json.loads(record.read_text())
        left["state"] = "running"
        record.write_text(json.dumps(left))
        (self.dir / "vision.md").write_text("changed")
        (self.dir / "calls").unlink()
        self.plan({})
        records = self.start(graph)
        self.assertEqual(self.calls(), ["a.beta"])
        self.assertEqual(records["a.beta"]["state"], "done")
        self.assertEqual(records["a.beta"]["session"], {"id": 1})
        attempt = self.out / "tasks/a.beta/attempts/1"
        self.assertEqual((attempt / "out/a.md").read_text(), "a.beta")
        self.assertTrue((attempt / "result.json").is_file())
        self.assertFalse((self.out / "tasks/a.beta/result.json").exists())
        self.assertEqual((self.out / "vision/vision.md").read_text(), "first")

    def test_owner_stops_the_run(self):
        graph = self.graph(a=node(name="a"), pick=node(["a"], name="pick", by="owner"), b=node(["pick"], name="b"))
        records = self.start(graph)
        self.assertEqual(records["pick"]["state"], "waiting for the owner")
        self.assertEqual(records["b.alpha"]["state"], "waiting")
        self.assertTrue((self.out / "tasks/pick/in/a/alpha/a.md").is_file())
        (self.out / "tasks/pick/out/pick.md").write_text("chosen")
        records = self.start(graph)
        self.assertEqual(set(self.states(records).values()), {"done"})
        self.assertTrue((self.out / "tasks/b.beta/in/pick/owner/pick.md").is_file())

    def test_one_per_model(self):
        # alpha-1 and beta-1 meet at a FIFO, so two labels overlap; alpha-2 must wait for alpha-1.
        os.mkfifo(self.dir / "gate")
        self.plan({"a.alpha-1": {"read": "gate"}, "a.beta-1": {"write": "gate"}})
        running, overlaps, real = {}, [], subprocess.Popen

        def popen(args, **more):
            if args[1].endswith("lens_task.py"):
                label = Path(args[2]).name.split(".")[1].split("-")[0]
                if label in running and running[label].returncode is None:
                    overlaps.append(label)
                running[label] = real(args, **more)
                return running[label]
            return real(args, **more)

        with mock.patch.object(subprocess, "Popen", popen):
            records = self.start(self.graph(a=node(name="a", assign=["alpha-1", "alpha-2", "beta-1"])),
                                 one_per_model=True)
        self.assertEqual(overlaps, [])
        self.assertEqual(set(self.states(records).values()), {"done"})

    def test_usage_is_never_invented_or_added(self):
        self.plan({"a.alpha": {"result": {"usage": {"input_tokens": 7}, "usage_source": "log"}}})
        records = self.start(self.graph(a=node(name="a")))
        self.assertIsNone(records["a.beta"]["usage"])
        text = lens_run.status_text(self.out)
        self.assertIn('usage: {"input_tokens": 7} (log)', text)
        self.assertIn("usage: not reported", text)
        self.assertNotIn("total", text.lower())

    def test_second_start_is_refused(self):
        self.out.mkdir()
        with open(self.out / "lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(ValueError):
                self.start(self.chain())
        self.assertFalse((self.dir / "calls").exists())

    def test_link_outside_is_not_handed_over(self):
        (self.dir / "secret").write_text("no")
        self.plan({"a.alpha": {"link": "secret"}})
        records = self.start(self.chain())
        self.assertEqual(records["a.alpha"]["state"], "failed")
        self.assertIn("outside", records["a.alpha"]["reason"])
        self.assertFalse((self.out / "tasks/b.beta/in/a/alpha").exists())

    def test_interrupt_ends_the_children(self):
        os.mkfifo(self.dir / "never")
        self.plan({"a.alpha": {"read": "never"}})
        started, real = [], subprocess.Popen

        def popen(args, **more):
            started.append(real(args, **more))
            return started[-1]

        with mock.patch.object(subprocess, "Popen", popen), \
                mock.patch.object(lens_run, "wait", side_effect=KeyboardInterrupt), \
                self.assertRaises(KeyboardInterrupt):
            self.start(self.graph(a=node(name="a", assign=["alpha"])))
        self.assertIsNotNone(started[0].returncode)
        self.assertEqual(lens_run.load_run(self.out)[1]["a.alpha"]["state"], "stopped")
        self.assertTrue((self.out / "stopped").is_file())

    def fifos(self, *names):
        for name in names:
            os.mkfifo(self.dir / name)
            self.addCleanup(self.release, self.dir / name)

    def release(self, fifo):
        try:  # frees a stand-in a failed test left reading
            os.close(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK))
        except OSError:
            pass

    def one(self, **more):
        return self.graph(a=node(name="a", assign=["alpha"], **more))

    def killed_engine(self, **plan):
        """An engine in its own process, killed while its one stand-in waits on the gate."""
        self.fifos("up", "gate")
        self.plan({"a.alpha": {"ready": "up", "read": "gate", **plan}})
        engine = subprocess.Popen([sys.executable, "-c", ENGINE, str(Path(__file__).parent), json.dumps(self.one()),
                                   str(self.out), str(self.dir / "runner.py")],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)  # the stand-in outlives it
        self.addCleanup(engine.wait)
        self.addCleanup(engine.kill)
        open(self.dir / "up").close()
        engine.kill()
        engine.wait()

    def task_ended(self):
        with open(self.out / "tasks/a.alpha/lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)

    def end_group(self, number):
        os.killpg(int((self.out / "tasks/a.alpha/lock").read_text()), number)
        self.task_ended()

    def go(self):
        open(self.dir / "gate", "w").close()

    def test_killed_engine_takes_the_working_task_over(self):
        self.killed_engine()
        seen = []

        def changed(records):
            if not seen:
                self.go()  # only now may the stand-in of the killed engine end
            seen.append(records["a.alpha"]["state"])

        records = self.start(self.one(), changed=changed)
        self.assertEqual(seen, ["running", "done"])
        self.assertEqual(self.calls(), ["a.alpha"])
        self.assertEqual(records["a.alpha"]["attempt"], 1)
        self.assertEqual(records["a.alpha"]["outputs"][0]["path"], "a.md")

    def test_ended_meanwhile_is_not_paid_twice(self):
        self.killed_engine(exit=75, result={"reason": "quota"})
        self.go()
        self.task_ended()
        records = self.start(self.one(), again="cut-off")
        self.assertEqual(self.calls(), ["a.alpha"])
        self.assertEqual((records["a.alpha"]["state"], records["a.alpha"]["reason"]), ("unavailable", "quota"))
        self.assertEqual((self.dir / "told").read_text().splitlines(), ["Alpha is unavailable: quota"])

    def test_killed_with_everything_gets_one_new_attempt(self):
        for name, number, more in (("killed", signal.SIGKILL, {}), ("ended", signal.SIGTERM, {}),
                                   ("trapped", signal.SIGTERM, {"trap": True})):
            with self.subTest(name):
                self.setUp()
                self.killed_engine(**more)
                self.end_group(number)
                self.assertTrue(lens_run.cut_off(lens_run.load_run(self.out)[1]))
                self.plan({})
                records = self.start(self.one(), again="cut-off")
                self.assertEqual(self.calls(), ["a.alpha", "a.alpha"])
                self.assertEqual((records["a.alpha"]["state"], records["a.alpha"]["attempt"]), ("done", 2))
                self.assertFalse(lens_run.cut_off(records))

    def test_interrupt_ends_an_adopted_task(self):
        self.killed_engine()
        with mock.patch.object(lens_run, "wait", side_effect=KeyboardInterrupt), \
                self.assertRaises(KeyboardInterrupt):
            self.start(self.one())
        end = json.loads((self.out / "tasks/a.alpha/exit.json").read_text())
        self.assertEqual((end["attempt"], end["signal"]), (1, signal.SIGTERM))
        self.assertEqual(self.calls(), ["a.alpha"])

    def test_cut_off_and_named_tasks(self):
        graph = self.chain()
        graph["nodes"]["c"] = node(name="c", assign=["alpha"])
        self.plan({"a.alpha": {"exit": 1}, "a.beta": {"exit": 1}, "c.alpha": {"exit": 1}})
        records = self.start(graph)
        self.assertFalse(lens_run.cut_off(records))
        self.plan({})
        (self.dir / "calls").unlink()
        self.assertEqual(self.states(self.start(graph, again="cut-off")), self.states(records))
        self.assertFalse((self.dir / "calls").exists())
        records = self.start(graph, again=["a.alpha"])
        self.assertEqual(sorted(self.calls()), ["a.alpha", "b.alpha", "b.beta"])
        self.assertEqual((records["a.beta"]["state"], records["c.alpha"]["state"]), ("failed", "failed"))
        with self.assertRaises(ValueError):
            self.start(graph, again=["nobody"])

    def history(self):
        return [json.loads(line) for line in (self.out / "history.jsonl").read_text().splitlines()]

    def read(self, name):
        return json.loads((self.out / name).read_text())

    def test_a_changed_roster_leaves_the_run_as_frozen(self):
        self.plan({"a.alpha": {"exit": 1}})
        self.start(self.one())
        frozen = self.read("run.json")
        self.assertEqual(frozen["seats"]["alpha"]["model"], "alpha")
        self.assertRegex(frozen["frozen_sha256"], "^[0-9a-f]{64}$")

        def today(config):
            return {**resolve(config), "model": "new", "harness": "x", "effort": "low", "label": "New"}

        for _ in range(2):
            self.start(self.one(), roster=today)
        task = self.read("tasks/a.alpha/task.json")
        self.assertEqual([task[k] for k in ("model", "harness", "effort", "label", "attempt")],
                         ["alpha", "h", "high", "Alpha", 3])
        self.assertEqual(self.read("run.json")["frozen_sha256"], frozen["frozen_sha256"])
        changed = [line for line in self.history() if line["event"] == "roster_changed"]
        self.assertEqual(len(changed), 1)
        self.assertTrue(changed[0]["note"].startswith("alpha: "))

        def gone(config):
            return {**resolve(config), "state": "unresolved", "reason": "not in the roster", "seat": "x",
                    "model": None, "harness": None, "effort": None}

        record = self.start(self.one(), roster=gone)["a.alpha"]
        self.assertEqual((record["state"], record["reason"], record["model"], record["harness"]),
                         ("unavailable", "not in the roster", "alpha", "h"))

    def test_every_attempt_is_kept_whole(self):
        usage = {"input_tokens": 3}
        self.plan({"a.alpha": {"exit": 1, "files": ["harness.jsonl", "harness.1.jsonl", "harness.1.stderr",
                                                    "session.json"],
                               "result": {"reason": "broke", "usage": usage}, "then": {}}})
        self.start(self.one())
        self.start(self.one())
        folder = self.out / "tasks/a.alpha"
        kept = folder / "attempts/1"
        record = json.loads((kept / "record.json").read_text())
        self.assertEqual((record["state"], record["reason"], record["usage"], record["attempt"]),
                         ("failed", "broke", usage, 1))
        for name in ("brief.md", "out/a.md", "result.json", "exit.json", "harness.jsonl", "harness.1.jsonl",
                     "harness.1.stderr"):
            self.assertTrue((kept / name).is_file(), name)
        for name in ("result.json", "harness.jsonl", "harness.1.jsonl", "harness.1.stderr"):
            self.assertFalse((folder / name).exists(), name)
        self.assertEqual(json.loads((folder / "exit.json").read_text())["attempt"], 2)
        self.assertTrue((folder / "session.json").is_file())
        lines = self.history()
        self.assertEqual([(line["event"], line["attempt"]) for line in lines],
                         [("frozen", None), ("started", 1), ("ended", 1), ("resume", 1), ("started", 2), ("ended", 2)])
        self.assertEqual((lines[2]["task"], lines[2]["state"], lines[2]["note"]), ("a.alpha", "failed", "broke"))

    def test_why_and_continuation_are_on_the_record(self):
        continuation = {"kind": "fresh", "earlier": "s1", "reason": "gone"}
        self.plan({"a.alpha": {"exit": 75, "result": {"why": "quota", "continuation": continuation}, "then": {}}})
        record = self.start(self.one())["a.alpha"]
        self.assertEqual((record["why"], record["continuation"]), ("quota", continuation))
        record = self.start(self.one())["a.alpha"]
        self.assertEqual((record["why"], record["continuation"]), (None, None))

    def test_old_run_folder_resumes(self):
        self.start(self.one())
        head = self.read("run.json")
        for name in ("seats", "frozen_sha256"):
            head.pop(name)
        (self.out / "run.json").write_text(json.dumps(head))
        (self.out / "history.jsonl").unlink()
        (self.out / "tasks/a.alpha/record.json").unlink()
        for name in ("run.json", "tasks/a.alpha/task.json"):
            data = json.loads((self.out / name).read_text())
            data.pop("schema", None)
            data.pop("note", None)
            if "state" in data:
                data["state"] = "running"
            (self.out / name).write_text(json.dumps(data))
        for name in ("lock", "exit.json"):
            (self.out / "tasks/a.alpha" / name).unlink()
        self.assertEqual(lens_run.load_run(self.out)[0]["schema"], "faro-run/1")
        records = self.start(self.one(), again="cut-off",
                             roster=lambda config: {**resolve(config), "model": "new"})
        self.assertEqual((records["a.alpha"]["state"], records["a.alpha"]["attempt"]), ("done", 2))
        self.assertEqual(records["a.alpha"]["model"], "alpha")  # as the old record says it was started
        self.assertEqual(self.read("run.json")["schema"], "faro-run/1")
        self.assertEqual(self.read("run.json")["seats"]["alpha"]["model"], "alpha")
        self.assertEqual(self.read("tasks/a.alpha/attempts/1/record.json")["attempt"], 1)

    def test_at_rest_runs_again_with_a_note(self):
        self.plan({"a.alpha": {"exit": 1}})

        def at_rest(records):
            return {k: "Try less." for k, r in records.items() if r["state"] == "failed" and not r["note"]}

        records = self.start(self.chain_of_one(), at_rest=at_rest)
        self.assertEqual(self.calls(), ["a.alpha", "a.alpha"])
        self.assertEqual(self.states(records), {"a.alpha": "failed", "b.alpha": "blocked"})
        self.assertEqual(records["a.alpha"]["note"], "Try less.")
        self.assertTrue((self.out / "tasks/a.alpha/brief.md").read_text().endswith("\nTry less.\n"))
        self.assertIn("Try less.", [line["note"] for line in self.history() if line["event"] == "resume"])
        records = self.start(self.chain_of_one(), again="cut-off")
        self.assertEqual(records["a.alpha"]["note"], "Try less.")
        self.plan({})
        records = self.start(self.chain_of_one())
        self.assertIsNone(records["a.alpha"]["note"])
        self.assertEqual(self.states(records), {"a.alpha": "done", "b.alpha": "done"})

    def chain_of_one(self):
        return self.graph(a=node(name="a", assign=["alpha"]), b=node(["a"], name="b", assign=["alpha"]))

    def record(self, key="a.alpha"):
        return lens_run.load_run(self.out)[1][key]

    def when_up(self, act):
        """Do act from beside the engine, once the stand-in says it works."""
        def run():
            open(self.dir / "up").close()
            act()

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread

    def test_signal_under_a_living_engine_is_cut_off(self):
        self.plan({"a.alpha": {"die": signal.SIGTERM, "then": {}}})
        records = self.start(self.chain_of_one())
        self.assertEqual(self.states(records), {"a.alpha": "running", "b.alpha": "waiting"})
        self.assertTrue(lens_run.cut_off(records))
        records = self.start(self.chain_of_one(), again="cut-off")
        self.assertEqual(self.states(records), {"a.alpha": "done", "b.alpha": "done"})
        self.assertEqual(records["a.alpha"]["attempt"], 2)

    def test_a_cut_off_attempt_keeps_how_it_began(self):
        continuation = {"kind": "new", "earlier": None, "reason": None}
        self.plan({"a.alpha": {"die": signal.SIGTERM, "early": {"continuation": continuation}}})
        self.assertEqual(self.start(self.one())["a.alpha"]["continuation"], continuation)

    def test_an_attempt_cut_off_with_its_engine_gets_one_ended_line(self):
        self.killed_engine()
        self.end_group(signal.SIGKILL)
        self.plan({})
        self.start(self.one(), again="cut-off")
        history = [json.loads(line) for line in (self.out / "history.jsonl").read_text().splitlines()]
        self.assertEqual([(line["event"], line["attempt"]) for line in history if line["event"] != "frozen"],
                         [("started", 1), ("ended", 1), ("resume", 1), ("started", 2), ("ended", 2)])
        kept = json.loads((self.out / "tasks/a.alpha/attempts/1/record.json").read_text())
        self.assertEqual(kept["reason"], "It was cut off before it ended.")

    def test_crash_by_signal_is_a_failure(self):
        self.plan({"a.alpha": {"die": signal.SIGABRT}})
        self.assertEqual(self.start(self.one())["a.alpha"]["state"], "failed")

    def test_stop_one_task_with_an_engine(self):
        self.fifos("up", "gate")
        self.plan({"a.alpha": {"ready": "up", "read": "gate"}})
        graph = self.chain_of_one()
        graph["nodes"]["c"] = node(name="c", assign=["alpha"])
        thread = self.when_up(lambda: lens_run.stop(self.out, "a.alpha"))
        records = self.start(graph, at_rest=lambda records: {"a.alpha": "again"})  # never undoes a stop
        thread.join()
        self.assertEqual(self.states(records), {"a.alpha": "stopped", "b.alpha": "blocked", "c.alpha": "done"})
        self.assertEqual(records["a.alpha"]["reason"], "Stopped by you.")
        self.assertEqual([line["task"] for line in self.history() if line["event"] == "stop"], ["a.alpha"])
        self.assertFalse((self.out / "stopped").exists())
        self.assertFalse(lens_run.cut_off(records))
        self.assertEqual(self.states(self.start(graph, again="cut-off"))["a.alpha"], "stopped")
        with self.assertRaises(ValueError):
            lens_run.stop(self.out, "nobody")

    def test_stop_the_run_with_an_engine(self):
        self.fifos("up", "gate")
        self.plan({"a.alpha": {"ready": "up", "read": "gate", "then": {}}})
        graph = self.graph(a=node(name="a", assign=["alpha"]), c=node(name="c", assign=["alpha"]))
        thread = self.when_up(lambda: lens_run.stop(self.out))
        records = self.start(graph, parallel=1)
        thread.join()
        self.assertEqual(self.states(records), {"a.alpha": "stopped", "c.alpha": "stopped"})
        self.assertEqual(self.calls(), ["a.alpha"])
        self.assertTrue((self.out / "stopped").is_file())
        self.start(graph, again="cut-off")
        self.assertEqual(self.calls(), ["a.alpha"])
        self.assertTrue((self.out / "stopped").is_file())
        self.assertEqual(set(self.states(self.start(graph)).values()), {"done"})
        self.assertFalse((self.out / "stopped").exists())

    def test_stop_without_an_engine(self):
        for name, task in (("run", None), ("task", "a.alpha")):
            with self.subTest(name):
                self.setUp()
                self.killed_engine()
                self.assertFalse(lens_run.tell(self.out, {"stop": None}))
                lens_run.stop(self.out, task)
                self.task_ended()
                self.assertEqual(self.record()["state"], "stopped")
                self.assertEqual([line["event"] for line in self.history()], ["frozen", "started", "stop"])
                self.assertEqual((self.out / "stopped").is_file(), task is None)
                self.assertEqual(self.start(self.one(), again="cut-off")["a.alpha"]["state"], "stopped")
                self.assertEqual(self.calls(), ["a.alpha"])

    def test_stop_stays_when_the_task_has_not_ended_yet(self):
        for name, again, state, calls in (("cut-off", "cut-off", "stopped", 1), ("resumed", "all", "done", 2)):
            with self.subTest(name):
                self.setUp()
                self.killed_engine(deaf=True, then={})
                lens_run.stop(self.out, "a.alpha")
                seen = []

                def changed(records):
                    if not seen:
                        self.go()  # it ignored the signal and ends only now
                    seen.append(records["a.alpha"]["state"])

                records = self.start(self.one(), again=again, changed=changed)
                self.assertEqual(records["a.alpha"]["state"], state)
                self.assertEqual(len(self.calls()), calls)

    def test_resume_while_another_works(self):
        self.fifos("gate")
        self.plan({"a.alpha": {"exit": 1, "then": {"write": "gate"}}, "c.alpha": {"read": "gate"}})
        graph = self.chain_of_one()
        graph["nodes"]["c"] = node(name="c", assign=["alpha"])
        asked = []

        def changed(records):
            if records["a.alpha"]["state"] == "failed" and not asked:
                asked.append(records["c.alpha"]["state"])
                with open(self.out / "control", "w") as pipe:
                    pipe.write('not json\n[1]\n{"stop": [1]}\n{"resume": 3}\n{"other": 1}\n')
                self.assertTrue(lens_run.tell(self.out, {"resume": ["a.alpha", "nobody"]}))

        records = self.start(graph, changed=changed)
        self.assertEqual(asked, ["running"])
        self.assertEqual(set(self.states(records).values()), {"done"})
        self.assertEqual(records["a.alpha"]["attempt"], 2)
        self.assertFalse(lens_run.tell(self.out, {"stop": None}))

    def test_resume_leaves_a_working_task_alone(self):
        self.fifos("gate")
        self.plan({"a.alpha": {"read": "gate", "then": {}}})
        graph = self.graph(a=node(name="a", assign=["alpha"]), c=node(name="c", assign=["alpha"]))
        told = []

        def changed(records):
            a, c = records["a.alpha"]["state"], records["c.alpha"]["state"]
            if a == "running" and not told:
                told.append(lens_run.tell(self.out, {"resume": ["a.alpha"]}))
                told.append(lens_run.tell(self.out, {"stop": "c.alpha"}))
            elif a == "running" and c == "stopped" and len(told) == 2:
                told.append(self.go())  # the stop is read after the resume, so that one has been heard too

        records = self.start(graph, parallel=1, changed=changed)
        self.assertEqual(self.states(records), {"a.alpha": "done", "c.alpha": "stopped"})
        self.assertEqual(self.calls(), ["a.alpha"])

    def test_a_task_that_ends_well_despite_a_stop_is_not_run_again(self):
        self.fifos("up", "gate")
        self.plan({"a.alpha": {"ready": "up", "read": "gate", "then": {}}})
        went = []

        def act():
            lens_run.stop(self.out, "a.alpha")
            lens_run.tell(self.out, {"resume": ["a.alpha"]})
            lens_run.tell(self.out, {"stop": "c.alpha"})

        def changed(records):
            if records["a.alpha"]["state"] == "running" and records["c.alpha"]["state"] == "stopped" and not went:
                went.append(self.go())

        graph = self.graph(a=node(name="a", assign=["alpha"]), c=node(name="c", assign=["alpha"]))
        thread = self.when_up(act)
        with mock.patch.object(lens_run.os, "killpg"):  # it finished before the signal came
            records = self.start(graph, parallel=1, changed=changed)
        thread.join()
        self.assertEqual(records["a.alpha"]["state"], "done")
        self.assertEqual(self.calls(), ["a.alpha"])

    def test_what_you_ask_while_the_orchestrator_thinks_is_heard(self):
        for name, request, calls, stopped in (("stop", {"stop": None}, 1, True),
                                              ("resume", {"resume": ["a.alpha"]}, 2, False)):
            with self.subTest(name):
                self.setUp()
                self.plan({"a.alpha": {"exit": 1}})
                asked = []

                def at_rest(records):
                    asked.append(1)
                    if len(asked) > 1:
                        return {}
                    lens_run.tell(self.out, request)
                    return {"a.alpha": "Again."} if name == "stop" else {}

                records = self.start(self.one(), at_rest=at_rest)
                self.assertEqual(len(self.calls()), calls)
                self.assertEqual(records["a.alpha"]["state"], "failed")
                self.assertEqual((self.out / "stopped").is_file(), stopped)

    def test_parallel(self):
        for limit in (1, 2):
            with self.subTest(limit):
                self.setUp()
                self.fifos("gate")
                if limit == 2:  # the first two meet, so both must be working at once
                    self.plan({"a.alpha": {"read": "gate"}, "b.alpha": {"write": "gate"}})
                alive, most, real = [], [], subprocess.Popen

                def popen(args, **more):
                    process = real(args, **more)
                    if args[1].endswith("lens_task.py"):
                        alive.append(process)
                        most.append(sum(p.returncode is None for p in alive))
                    return process

                graph = self.graph(**{n: node(name=n, assign=["alpha"]) for n in "abc"})
                with mock.patch.object(subprocess, "Popen", popen):
                    records = self.start(graph, parallel=limit)
                self.assertEqual(max(most), limit)
                self.assertEqual(set(self.states(records).values()), {"done"})

    def test_reset_already_past(self):
        limited = {"exit": 75, "result": {"reason": "quota", "retry_at": "2000-01-01T00:00:00+00:00"}}
        self.plan({"a.alpha": {**limited, "then": {}}})
        records = self.start(self.chain_of_one(), wait_for_reset=True)
        self.assertEqual(self.states(records), {"a.alpha": "done", "b.alpha": "done"})
        self.assertEqual(records["a.alpha"]["attempt"], 2)

    def test_the_same_past_reset_is_not_tried_again_and_again(self):
        self.plan({"a.alpha": {"exit": 75, "result": {"retry_at": "2000-01-01T00:00:00+00:00"}}})
        records = self.start(self.one(), wait_for_reset=True)
        self.assertEqual((records["a.alpha"]["state"], records["a.alpha"]["attempt"]), ("unavailable", 2))

    def test_reset_far_away(self):
        later = "2999-01-01T00:00:00+00:00"
        self.fifos("up", "gate")
        self.plan({"a.alpha": {"exit": 75, "result": {"reason": "quota", "retry_at": later}},
                   "c.alpha": {"read": "gate"}})
        graph = self.chain_of_one()
        graph["nodes"]["c"] = node(name="c", assign=["alpha"])
        seen = []

        def changed(records):
            a, c = records["a.alpha"], records["c.alpha"]
            if a["state"] == "waiting" and a["attempt"] and c["state"] == "running":
                self.go()
            if a["state"] == "waiting" and c["state"] == "done" and not seen:
                seen.append((a["reason"], a["retry_at"], records["b.alpha"]["state"]))
                lens_run.tell(self.out, {"stop": "a.alpha"})

        records = self.start(graph, wait_for_reset=True, changed=changed)
        self.assertEqual(seen, [("quota", later, "waiting")])
        self.assertEqual(self.states(records), {"a.alpha": "stopped", "b.alpha": "blocked", "c.alpha": "done"})

    def test_a_cut_off_start_keeps_waiting_for_the_reset(self):
        later = "2999-01-01T00:00:00+00:00"
        self.plan({"a.alpha": {"exit": 75, "result": {"retry_at": later}}})
        stop = lambda records: records["a.alpha"]["state"] == "waiting" and records["a.alpha"]["attempt"] \
            and lens_run.tell(self.out, {"stop": None})
        self.start(self.one(), wait_for_reset=True, changed=stop)
        record = self.out / "tasks/a.alpha/task.json"
        left = json.loads(record.read_text())
        left.update(state="waiting", reason="quota")  # as an engine that died while waiting leaves it
        record.write_text(json.dumps(left))
        (self.out / "stopped").unlink()
        records = self.start(self.one(), again="cut-off", wait_for_reset=True,
                             changed=lambda records: lens_run.tell(self.out, {"stop": None}))
        self.assertEqual((self.calls(), records["a.alpha"]["state"]), (["a.alpha"], "stopped"))


if __name__ == "__main__":
    unittest.main()
