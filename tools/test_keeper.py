"""Tests for tools/keeper.py. A stand-in runner does what plan.json says; FIFOs order things, nothing sleeps."""

import contextlib
import fcntl
import http.client
import io
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import board  # noqa: E402
import board_close  # noqa: E402
import keeper  # noqa: E402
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
plans = json.loads((here / "plan.json").read_text())
plan = plans.get(task["node"], {})
calls = here / "calls"
if "then" in plan and calls.exists() and task["node"] in calls.read_text().split():
    plan = plan["then"]
with open(calls, "a") as file:
    file.write(task["node"] + "\\n")
if "ready" in plan:
    open(here / plan["ready"], "w").close()
if "read" in plan:
    open(here / plan["read"]).read()
if task["node"] == "plan":
    (folder / "out" / "graph.json").write_text(json.dumps(plans["graph"]))
    (folder / "out" / "plan.md").write_text("The plan.")
else:
    for item in task["produces"]:
        (folder / "out" / item).write_text(task["node"])
if "result" in plan:
    (folder / "result.json").write_text(json.dumps(plan["result"]))
sys.exit(plan.get("exit", 0))
'''

NOTIFY = '''
import sys
from pathlib import Path
here = Path(__file__).parent
with open(here / "told", "a") as told:
    told.write(sys.argv[1] + "\\n")
if (here / "bell").exists():
    with open(here / "bell", "w") as bell:
        bell.write(sys.argv[1])
'''


def node(name, needs=()):
    return {"assign": [BUILDER], "brief": f"Make {name}.", "needs": {n: [f"{n}.md"] for n in needs},
            "produces": [f"{name}.md"]}


def task(name):
    return f"{name}.sonnet-5-6-medium"


class KeeperTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        self.home = self.dir / "home"
        self.runs = self.home / "runs"
        self.home.mkdir()
        env = mock.patch.dict(os.environ, {"FARO_HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)
        (self.dir / "runner.py").write_text(RUNNER)
        (self.dir / "notify.py").write_text(NOTIFY)
        self.settings()
        self.plan()
        self.addCleanup(self.reap)

    def reap(self):
        """Leave nothing that could still write here. An engine at rest frees its run before it has notified, so it is
        waited for; one that still holds a run is what a failed test left, and is ended, as are such tasks."""
        for log in self.runs.glob("*/keeper.log"):
            for line in log.read_text().splitlines():
                if line.startswith("keeper: engine "):
                    pid = int(line.split()[2])
                    with contextlib.suppress(OSError):
                        engine = os.pidfd_open(pid)
                        try:
                            if str(self.dir).encode() in Path(f"/proc/{pid}/cmdline").read_bytes():
                                if lens_run.held(log.parent):
                                    os.killpg(pid, signal.SIGKILL)
                                select.select([engine], [], [])
                        finally:
                            os.close(engine)
        for path in self.runs.glob("**/tasks/*/lock"):
            if lens_run.held(path.parent):
                with contextlib.suppress(ValueError, OSError):  # its pid is not written yet, or it just ended
                    os.killpg(int(path.read_text()), signal.SIGKILL)
                with open(path, "a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)

    def settings(self, **more):
        (self.home / "keeper.json").write_text(json.dumps({
            "runner": [sys.executable, str(self.dir / "runner.py")],
            "notify": [sys.executable, str(self.dir / "notify.py")], **more}))

    def plan(self, **plan):
        (self.dir / "plan.json").write_text(json.dumps(plan))

    def graph(self, *names, **nodes):
        path = self.dir / "graph.json"
        (self.dir / "vision.md").write_text("see")
        path.write_text(json.dumps({"schema": "faro-graph/1", "title": "My Run", "vision": ["vision.md"],
                                    "nodes": nodes or {name: node(name) for name in names}}))
        return str(path)

    def keeper(self, *argv, code=0):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(keeper.main(list(argv)), code, out.getvalue() + err.getvalue())
        return out.getvalue() + err.getvalue()

    def fifos(self, *names):
        for name in names:
            os.mkfifo(self.dir / name)
            self.addCleanup(self.release, self.dir / name)

    def release(self, fifo):
        for flags in (os.O_WRONLY, os.O_RDONLY):  # frees a stand-in a failed test left waiting
            with contextlib.suppress(OSError):
                os.close(os.open(fifo, flags | os.O_NONBLOCK))

    def wait_up(self, name="up"):
        open(self.dir / name).close()

    def go(self, name="gate"):
        open(self.dir / name, "w").close()

    def ended(self, run="my-run"):
        with open(self.runs / run / "lock") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)

    @contextlib.contextmanager
    def rest(self):
        """Wait for the line an engine sends when its run rests; it comes after the run's lock is free."""
        self.fifos("bell")
        said = []
        yield said
        said.append((self.dir / "bell").read_text())
        (self.dir / "bell").unlink()

    def records(self, run="my-run"):
        return lens_run.load_run(self.runs / run)[1]

    def states(self, run="my-run"):
        return {key.split(".")[0]: record["state"] for key, record in self.records(run).items()}

    def calls(self):
        return (self.dir / "calls").read_text().split()

    def told(self):
        return (self.dir / "told").read_text().splitlines()

    def test_start_returns_while_a_task_works_and_status(self):
        self.fifos("up", "gate")
        self.plan(a={"ready": "up", "read": "gate"})
        self.assertIn("my-run", self.keeper("start", self.graph("a")))
        self.wait_up()
        self.assertIn("my-run: working", self.keeper("status"))
        self.assertIn(f"{task('a')}: running", self.keeper("status", "my-run"))
        one = json.loads(self.keeper("status", "my-run", "--json"))
        self.assertEqual((one["name"], one["engine"], one["run"]["title"]), ("my-run", True, "My Run"))
        self.assertEqual(one["tasks"][task("a")]["state"], "running")
        self.assertEqual([r["name"] for r in json.loads(self.keeper("status", "--json"))], ["my-run"])
        with self.rest():
            self.go()
        self.ended()
        self.assertFalse(json.loads(self.keeper("status", "my-run", "--json"))["engine"])
        self.assertIn("my-run: ready to review", self.keeper("status"))
        self.assertEqual(self.told(), ["my-run: ready to review"])

    def test_names(self):
        graph = self.graph("a")
        for bad in ("../x", "a/b", ".hidden", ""):
            self.assertIn("name", self.keeper("start", graph, "--name", bad, code=1))
            self.keeper("status", bad or "..", code=1)
        self.assertFalse(self.runs.exists() and any(self.runs.iterdir()))
        self.keeper("start", graph, "--name", "one")
        self.ended("one")
        self.assertIn("already", self.keeper("start", graph, "--name", "one", code=1))
        self.keeper("start", graph)
        self.ended()
        self.keeper("start", graph)
        self.ended("my-run-2")
        self.assertIn("no task", self.keeper("resume", "one", "nobody", code=1))
        self.assertIn("no run", self.keeper("stop", "nothing", code=1))

    def test_bad_graph_and_bad_settings_start_nothing(self):
        self.assertIn("cycle", self.keeper("start", self.graph(a=node("a", ["b"]), b=node("b", ["a"])), code=1))
        (self.home / "keeper.json").write_text('{"nonsense": 1}')
        self.assertIn("nonsense", self.keeper("start", self.graph("a"), code=1))
        self.assertFalse((self.dir / "calls").exists())

    def test_stop_and_resume(self):
        self.fifos("up", "gate")
        self.plan(a={"ready": "up", "read": "gate", "then": {}})
        self.keeper("start", self.graph("a"))
        self.wait_up()
        self.keeper("stop", "my-run")
        self.ended()
        self.assertEqual(self.states(), {"a": "stopped"})
        self.assertIn("my-run: stopped", self.keeper("status"))
        self.assertFalse((self.dir / "told").exists())  # you stopped it: nothing to tell you
        self.keeper("resume", "my-run")
        self.ended()
        self.assertEqual(self.states(), {"a": "done"})
        self.assertFalse((self.runs / "my-run" / "stopped").exists())

    def test_stop_and_resume_of_a_finished_run_say_that_nothing_is_done(self):
        self.keeper("start", self.graph("a"))
        self.ended()
        log = (self.runs / "my-run" / "keeper.log").read_text()
        for argv in (["stop", "my-run"], ["stop", "my-run", task("a")]):
            self.assertIn("Nothing to stop", self.keeper(*argv))
        for argv in (["resume", "my-run"], ["resume", "my-run", task("a")]):
            self.assertIn("Nothing to run again", self.keeper(*argv))
        self.assertIn("no task", self.keeper("stop", "my-run", "nobody", code=1))
        self.assertFalse((self.runs / "my-run" / "stopped").exists())
        self.assertEqual((self.runs / "my-run" / "keeper.log").read_text(), log)  # no engine was started
        self.assertIn("my-run: ready to review", self.keeper("status"))

    def test_stop_ends_a_question_to_the_orchestrator_too(self):
        self.settings(orchestrator=ORCHESTRATOR, builders=[BUILDER])
        self.fifos("up", "gate")
        self.plan(a={"exit": 1}, decide={"ready": "up", "read": "gate"})
        self.keeper("start", self.graph("a"))
        self.wait_up()
        self.keeper("stop", "my-run")
        self.ended()
        self.assertEqual(self.calls(), ["a", "decide"])
        self.assertEqual(self.states(), {"a": "failed"})
        self.assertIn("my-run: stopped", self.keeper("status"))
        question = lens_run.load_run(self.runs / "my-run" / "keeper" / "1")[1]
        self.assertEqual([record["state"] for record in question.values()], ["stopped"])

    def test_relative_paths_in_a_runner_are_from_the_faro_folder(self):
        self.settings(runner=[sys.executable, "tools/keeper_adapter.py"], notify=None)
        self.addCleanup(os.chdir, os.getcwd())
        graph = self.graph("a")
        os.chdir(self.dir)
        with mock.patch.dict(os.environ, {"FARO_HOME": "home", "PATH": str(self.dir)}):  # a home from where you are
            self.keeper("start", graph)
        self.ended()
        (record,) = self.records().values()
        self.assertIn("is not installed", record["reason"])  # said by the adapter, so it was found

    def test_resume_beside_a_working_engine(self):
        self.fifos("up", "gate", "again", "bell")
        self.plan(a={"exit": 75, "result": {"reason": "quota", "why": "quota"}, "then": {"ready": "again"}},
                  b={"ready": "up", "read": "gate",
                     "result": {"continuation": {"kind": "fresh", "earlier": "s", "reason": "gone"}}})
        self.keeper("start", self.graph("a", "b"))
        self.assertIn("unavailable", (self.dir / "bell").read_text())  # a is on record
        (self.dir / "bell").unlink()
        self.wait_up()
        self.assertIn("why: quota", self.keeper("status", "my-run"))
        self.assertEqual(self.states()["b"], "running")  # the independent task goes on
        self.assertEqual(sum("unavailable" in line for line in self.told()), 1)
        seen = json.loads(self.keeper("status", "my-run", "--json"))
        self.assertEqual(seen["tasks"][task("a")]["why"], "quota")
        self.assertTrue(seen["run"]["frozen_sha256"])
        self.keeper("resume", "my-run")  # b works and is left alone
        self.wait_up("again")
        self.go()
        self.ended()
        self.assertEqual(self.states(), {"a": "done", "b": "done"})
        self.assertIn("started a new conversation", self.keeper("status", "my-run"))
        seen = json.loads(self.keeper("status", "my-run", "--json"))
        self.assertEqual(seen["tasks"][task("b")]["continuation"]["kind"], "fresh")
        self.assertEqual({k[0]: r["attempt"] for k, r in self.records().items()}, {"a": 2, "b": 1})
        self.assertEqual(sorted(self.calls()), ["a", "a", "b"])

    def engine_pid(self, run):
        lines = (self.runs / run / "keeper.log").read_text().splitlines()
        return int([line for line in lines if line.startswith("keeper: engine ")][-1].split()[2])

    def cut(self, run):
        """Start a run and take engine and task away, as a machine going down would."""
        self.keeper("start", self.graph("a"), "--name", run)
        self.wait_up()
        os.kill(self.engine_pid(run), signal.SIGKILL)
        self.ended(run)
        folder = self.runs / run / "tasks" / task("a")
        os.killpg(int((folder / "lock").read_text()), signal.SIGKILL)
        with open(folder / "lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)

    def up(self):
        process = subprocess.Popen([sys.executable, keeper.__file__, "up", "--port", "0"],
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        for line in process.stdout:
            if line.startswith("FARO Board:"):
                return int(line.split("127.0.0.1:")[1].split("/")[0])
        self.fail("the board did not come up")

    def test_up_goes_on_with_what_was_cut_off_only(self):
        self.fifos("up", "gate")
        self.plan(a={"ready": "up", "read": "gate"})
        self.cut("cut")
        self.cut("held")
        self.keeper("start", self.graph("a"), "--name", "halted")
        self.wait_up()
        self.keeper("stop", "halted")
        self.ended("halted")
        self.plan(a={"exit": 1})
        self.keeper("start", self.graph("a"), "--name", "broken")
        self.ended("broken")
        before = {run: self.records(run) for run in ("held", "halted", "broken")}
        calls = len(self.calls())
        self.plan()
        with open(self.runs / "held" / "lock") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.up()
            self.ended("cut")
            self.assertEqual(self.states("cut"), {"a": "done"})
            self.assertEqual(len(self.calls()), calls + 1)
            self.assertEqual({run: self.records(run) for run in before}, before)

    def look(self, seen):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            did = keeper.look_again(keeper.keeper_config.load(), seen)
        return did, err.getvalue()

    def engines(self, run="my-run"):
        return (self.runs / run / "keeper.log").read_text().count("keeper: engine ")

    def kill_engine(self, run="my-run"):
        os.kill(self.engine_pid(run), signal.SIGKILL)
        self.ended(run)

    def test_a_killed_engine_is_started_once_until_the_run_gets_further(self):
        self.fifos("up", "gate")
        self.plan(a={"ready": "up", "read": "gate"})
        self.keeper("start", self.graph("a"))
        self.wait_up()
        seen = {}
        self.assertEqual(self.look(seen)[0], [])  # it is held
        self.kill_engine()
        did, _ = self.look(seen)
        self.assertEqual(did, ["going on with my-run"])
        self.assertEqual(self.look(seen)[0], [])
        self.assertEqual(self.engines(), 2)
        self.kill_engine()  # the task still works: the new engine wrote nothing into history.jsonl
        did, said = self.look(seen)
        self.assertEqual(did, [])
        self.assertIn("my-run", said)
        self.assertEqual(self.look(seen), ([], ""))
        self.assertEqual(self.engines(), 2)
        lens_run.note(self.runs / "my-run", "stop")  # anything new in the history
        self.assertEqual(self.look(seen)[0], ["going on with my-run"])
        with self.rest():
            self.go()
        self.ended()
        self.assertEqual(self.states(), {"a": "done"})

    def test_look_again_leaves_the_stopped_the_waiting_and_the_held_alone(self):
        self.fifos("up", "gate")
        self.plan(a={"ready": "up", "read": "gate"})
        self.cut("held")
        self.keeper("start", self.graph("a"), "--name", "halted")
        self.wait_up()
        self.keeper("stop", "halted")
        self.ended("halted")
        self.keeper("start", self.graph(a={"by": "owner", "brief": "Do it.", "produces": ["a.md"]}), "--name", "mine")
        self.ended("mine")
        calls = self.calls()
        with open(self.runs / "held" / "lock") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.look({}), ([], ""))
        self.assertEqual(self.calls(), calls)

    def signed_out(self, **plan):
        self.plan(a={"exit": 75, "result": {"why": "sign_in", "reason": "not signed in"}, "then": {}}, **plan)

    def signed_in(self, answer):
        return mock.patch.object(keeper.keeper_adapter, "describe", return_value={"signed_in": answer})

    def test_a_renewed_sign_in_resumes_once(self):
        self.signed_out()
        self.keeper("start", self.graph("a"))
        self.ended()
        seen = {}
        with self.signed_in(False):
            self.assertEqual(self.look(seen), ([], ""))
        with self.signed_in(True), self.rest():
            self.assertEqual(self.look(seen)[0], [f"signed in again: resumed {task('a')} in my-run"])
        self.ended()
        self.assertEqual(self.states(), {"a": "done"})
        with self.signed_in(True) as describe:
            self.assertEqual(self.look(seen), ([], ""))
        describe.assert_not_called()  # no task waits for a sign-in
        self.assertEqual(self.calls(), ["a", "a"])

    def test_a_sign_in_that_did_not_change_or_cannot_be_told_resumes_nothing(self):
        self.plan(a={"exit": 75, "result": {"why": "sign_in", "reason": "not signed in"}})
        self.keeper("start", self.graph("a"))
        self.ended()
        for answer in (True, None):
            seen = {}
            with self.signed_in(answer) as describe:
                self.assertEqual(self.look(seen), ([], ""))
                self.assertEqual(self.look(seen), ([], ""))
            describe.assert_called()
        self.assertEqual(self.calls(), ["a"])
        self.assertIn("sign in, then: keeper.py resume my-run", self.keeper("status", "my-run"))

    def test_a_renewed_sign_in_is_told_to_a_working_engine(self):
        self.fifos("up", "gate", "again", "bell")
        self.plan(a={"exit": 75, "result": {"why": "sign_in"}, "then": {"ready": "again"}},
                  b={"ready": "up", "read": "gate"})
        self.keeper("start", self.graph("a", "b"))
        (self.dir / "bell").read_text()  # a is on record
        (self.dir / "bell").unlink()
        self.wait_up()
        seen = {}
        with self.signed_in(False):
            self.look(seen)
        with self.signed_in(True):
            self.assertEqual(len(self.look(seen)[0]), 1)
        self.wait_up("again")
        self.go()
        self.ended()
        self.assertEqual(self.states(), {"a": "done", "b": "done"})

    def test_a_question_to_the_orchestrator_that_was_cut_off_goes_on(self):
        self.keeper("start", self.graph("a"))
        self.ended()
        run = self.runs / "my-run"
        self.assertFalse(keeper.goes_on(run))
        question = run / "keeper" / "1"
        (question / "tasks" / "decide").mkdir(parents=True)
        (question / "run.json").write_text(json.dumps({"tasks": ["decide"]}))
        (question / "tasks" / "decide" / "task.json").write_text(json.dumps({"state": "running"}))
        self.assertTrue(keeper.goes_on(run))

    def built(self):
        """The two settings, a plan the orchestrator stand-in writes and a finished run to judge."""
        self.settings(orchestrator=ORCHESTRATOR, builders=[BUILDER])
        self.plan(graph={"schema": "faro-graph/1", "title": "Build", "nodes": {"site": node("site")}})
        with self.rest():
            self.keeper("start", self.graph("a"))
        return self.runs / "my-run"

    def decision(self, beam):
        return {"schema": "faro-decision/1", "beam": board_close.beam_key(beam), "reason": "good", "implement": True,
                "winners": [{"source": task("a"), "discipline": "a"}], "made_at": "2026-01-01T11:00:00Z"}

    def post(self, port, path, body):
        connection = http.client.HTTPConnection("127.0.0.1", port)
        self.addCleanup(connection.close)
        connection.request("POST", path, json.dumps(body), {"Content-Type": "application/json",
                                                            "Origin": f"http://127.0.0.1:{port}"})
        return connection.getresponse().status

    def test_the_two_clicks_plan_and_build(self):
        beam = self.built()
        port = self.up()
        self.assertEqual(self.post(port, "/verdict", self.decision(beam)), 200)
        run = board.run_id(beam, 1)
        click = {"schema": "faro-handoff/1", "beam": board_close.beam_key(beam), "run": run}
        with self.rest() as said:
            self.assertEqual(self.post(port, "/implement", click), 200)
        self.assertEqual(said, [f"implement-{run}-build: ready to review"])
        self.assertEqual(self.calls(), ["a", "plan", "site"])
        self.assertEqual(json.loads((beam / "progress" / f"{run}.json").read_text())["state"], "done")
        self.assertEqual(len(self.told()), 2)  # nothing is said between plan and build
        self.assertEqual(self.post(port, "/implement", click), 409)
        self.assertIn("already claimed", self.keeper("implement", str(beam), code=1))

    def test_implement_command_and_a_build_that_never_started(self):
        beam = self.built()
        (self.dir / "decision.json").write_text(json.dumps(self.decision(beam)))
        board_close.close(beam, self.dir / "decision.json")
        config = keeper.keeper_config.load()
        run = keeper_plan.implement(beam, board.run_id(beam, 1), config)
        lens_run.start(None, None, keeper_plan.resolver(), run, config["runner"])  # planned, then the machine went
        self.assertEqual(self.calls(), ["a", "plan"])
        with self.rest():
            self.up()
        self.assertEqual(self.calls(), ["a", "plan", "site"])

        (beam / "decisions" / "2").mkdir()
        record = (beam / "decisions" / "1" / "record.json").read_text()
        for name in ("decision.json", "accepted"):
            os.rename(beam / "decisions" / "1" / name, beam / "decisions" / "2" / name)
        (beam / "decisions" / "2" / "record.json").write_text(record.replace('"good"', '"better"'))
        with self.rest() as said:
            self.assertIn("implement-", self.keeper("implement", str(beam)))
        self.assertIn("ready to review", said[0])

    def test_plan_writes_a_graph_and_starts_nothing_with_it(self):
        self.settings(orchestrator=ORCHESTRATOR, builders=[BUILDER])
        self.plan(graph={"schema": "faro-graph/1", "title": "Build", "nodes": {"site": node("site")}})
        (self.dir / "idea").mkdir()
        (self.dir / "idea" / "v.md").write_text("v")
        out = self.dir / "made" / "graph.json"
        self.keeper("plan", str(self.dir / "idea"), "--out", str(out))
        self.assertEqual(self.calls(), ["plan"])
        self.assertEqual(json.loads(out.read_text())["vision"], ["v.md"])
        self.assertEqual((out.parent / "v.md").read_text(), "v")
        self.assertIn("already", self.keeper("plan", str(self.dir / "idea"), "--out", str(out), code=1))
        self.keeper("start", str(out))
        self.ended("build")
        self.assertEqual(self.states("build"), {"site": "done"})

    def test_adapters(self):
        with mock.patch.dict(os.environ, {"PATH": str(self.dir)}):
            said = self.keeper("adapters")
        for words in ("harness", "Claude Code", "Pi", "no"):
            self.assertIn(words, said)


if __name__ == "__main__":
    unittest.main()
