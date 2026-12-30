"""FARO Keeper shown in both modes: on its own, and driven by an outside system. No model is called.

Everything runs from a fresh clone of the current commit with only HOME and PATH set. A stand-in `claude` or a stand-in
site runner does the work. What has to be waited for arrives as one line on a pipe; nothing sleeps."""

import contextlib
import fcntl
import http.client
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import lens_run  # noqa: E402
GIT = shutil.which("git")
BUILDER = "claude-code:claude-sonnet-5-6:medium:none"
ORCHESTRATOR = "claude-code:claude-opus-5-6:high:none"
PLANNED = {"schema": "faro-graph/1", "title": "Build", "nodes": {
    "page": {"assign": [BUILDER], "brief": "Make the page.", "produces": ["page.html"]}}}

# What both stand-ins do with a task folder. plan.json beside the script says who waits and who fails.
WORK = f'''
def work(here, folder):
    task = json.loads((folder / "task.json").read_text())
    plan = json.loads((here / "plan.json").read_text()).get(task["node"], {{}})
    calls = here / "calls"
    again = calls.exists() and task["node"] in calls.read_text().split()
    with open(calls, "a") as file:
        file.write(task["node"] + "\\n")
    hold = plan.get("hold")
    if hold:
        own = "" if hold is True else hold  # a task with its own two pipes is waited for by itself
        (here.parent / (own + "events")).write_text("up")
        (here.parent / (own + "gate")).read_text()
    if plan.get("fail_once") and not again:
        sys.exit(1)
    if task["node"] == "plan":
        (folder / "out" / "graph.json").write_text({json.dumps(json.dumps(PLANNED))})
    for name in task["produces"]:
        if name != "graph.json":
            (folder / "out" / name).write_text("made by " + task["node"])
'''

CLAUDE = '''
import json, sys
from pathlib import Path
''' + WORK + '''
model = sys.argv[sys.argv.index("--model") + 1]
sys.stdin.read()
print(json.dumps({"type": "system", "subtype": "init", "session_id": "s", "model": model,
                  "claude_code_version": "1.0.0", "apiKeySource": "none"}), flush=True)
work(Path(__file__).parent, Path.cwd())
print(json.dumps({"type": "result", "is_error": False, "usage": {"output_tokens": 1}}))
'''

SITE = '''
import json, sys
from pathlib import Path
''' + WORK + '''
work(Path(__file__).parent, Path(sys.argv[1]))
'''

TRAP = '''
from pathlib import Path
Path(__file__).with_name("called").touch()
'''

NOTIFY = '''
import sys
from pathlib import Path
(Path(__file__).parent / "events").write_text(sys.argv[1])
'''


class ModesTest(unittest.TestCase):
    def setUp(self):
        if not (ROOT / ".git").exists():
            self.skipTest("needs a git checkout to clone")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        for fifo in ("events", "gate", "warm-events", "warm-gate"):
            os.mkfifo(self.dir / fifo)
            self.addCleanup(self.release, self.dir / fifo)
        self.bin, self.site = self.dir / "bin", self.dir / "site"
        self.faro = self.dir / "user" / ".local" / "share" / "faro"  # where a fresh user's files go by default
        self.runs = self.faro / "runs"
        for folder in (self.bin, self.site, self.faro):
            folder.mkdir(parents=True)
        self.env = {"HOME": str(self.dir / "user"),
                    "PATH": os.pathsep.join([str(self.bin), os.path.dirname(GIT)])}
        (self.dir / "notify.py").write_text(NOTIFY)
        self.addCleanup(self.reap)

        self.clone = self.dir / "faro"
        head = subprocess.run([GIT, "-C", str(ROOT), "rev-parse", "HEAD"], check=True, capture_output=True, text=True)
        self.command(GIT, "clone", "--quiet", "--no-checkout", str(ROOT), str(self.clone), cwd=self.dir)
        self.command(GIT, "checkout", "--quiet", head.stdout.strip())

    # --- processes --------------------------------------------------------------------------------------------------

    def release(self, fifo):
        for flags in (os.O_RDONLY, os.O_WRONLY):  # frees whoever a failed test left waiting
            with contextlib.suppress(OSError):
                os.close(os.open(fifo, flags | os.O_NONBLOCK))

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

    def command(self, *argv, code=0, cwd=None):
        done = subprocess.run(argv, cwd=cwd or self.clone, env=self.env, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, code, done.stdout + done.stderr)
        return done.stdout + done.stderr

    def tool(self, name, *argv, code=0):
        return self.command(sys.executable, f"tools/{name}", *argv, code=code)

    def up(self):
        process = subprocess.Popen([sys.executable, "tools/keeper.py", "up", "--port", "0"], cwd=self.clone,
                                   env=self.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        said = []
        for line in process.stdout:
            said.append(line)
            if line.startswith("FARO Board:"):
                self.port = int(line.split("127.0.0.1:")[1].split("/")[0])
                return "".join(said)
        self.fail("the board did not come up: " + "".join(said))

    def event(self):
        """The next line: "up" from a task that holds, or what the engine tells when a run rests."""
        return (self.dir / "events").read_text()

    def go(self):
        (self.dir / "gate").write_text("go")

    # --- what a user and a page do ----------------------------------------------------------------------------------

    def stand_in(self, path, body):
        path.write_text(f"#!{sys.executable}\n{body}")
        path.chmod(0o755)

    def settings(self, **settings):
        settings["notify"] = [sys.executable, str(self.dir / "notify.py")]
        (self.faro / "keeper.json").write_text(json.dumps(settings))

    def request(self, method, path, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port)
        self.addCleanup(connection.close)
        headers = {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{self.port}"} if body else {}
        connection.request(method, path, json.dumps(body) if body else None, headers)
        response = connection.getresponse()
        return response.status, response.read()

    def card(self, title):
        status, body = self.request("GET", "/status.json")
        self.assertEqual(status, 200)
        card, = [run for run in json.loads(body)["runs"] if run["title"] == title]
        return card

    def judge(self, title, node):
        """Post a judgment as the page does; returns what the Implement button then sends."""
        card = self.card(title)
        winner, = [task["id"] for task in card["tasks"] if task["node"] == node]
        decision = {"schema": "faro-decision/1", "beam": "r." + card["id"], "reason": "This one.", "implement": True,
                    "winners": [{"source": winner, "discipline": node}], "made_at": "2026-01-01T11:00:00Z"}
        self.assertEqual(self.request("POST", "/verdict", decision)[0], 200)
        return {"schema": "faro-handoff/1", "beam": "r." + card["id"], "run": self.card(title)["outcome"]["run"]}

    def status(self, run):
        return json.loads(self.tool("keeper.py", "status", run, "--json"))

    def states(self, run):
        return {record["node"]: (record["state"], record["attempt"]) for record in self.status(run)["tasks"].values()}

    def calls(self, folder):
        return sorted((folder / "calls").read_text().split())

    # --- the two modes ----------------------------------------------------------------------------------------------

    def test_on_its_own(self):
        self.stand_in(self.bin / "claude", CLAUDE)
        (self.bin / "plan.json").write_text(json.dumps({"plain": {"hold": True}, "warm": {"hold": "warm-"}}))
        self.settings(orchestrator=ORCHESTRATOR, builders=[BUILDER])

        self.tool("keeper.py", "start", "lens/examples/first-light/graph.json")
        self.assertEqual(self.event(), "up")
        self.assertEqual((self.dir / "warm-events").read_text(), "up")  # the second one works too
        log = (self.runs / "first-light" / "keeper.log").read_text().splitlines()
        engine, = [int(line.split()[2]) for line in log if line.startswith("keeper: engine ")]
        os.kill(engine, signal.SIGKILL)  # in the middle: both harnesses are working
        with open(self.runs / "first-light" / "lock") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)

        self.assertIn("going on with first-light", self.up())
        self.go()
        (self.dir / "warm-gate").write_text("go")
        self.assertEqual(self.event(), "first-light: ready to review")
        self.assertEqual(self.states("first-light"),
                         {"plain": ("done", 1), "warm": ("done", 1), "combine": ("done", 1)})
        self.assertEqual(self.calls(self.bin), ["combine", "plain", "warm"])

        click = self.judge("First Light", "combine")
        self.assertEqual(self.request("POST", "/implement", click)[0], 200)
        build = f"implement-{click['run']}-build"
        self.assertEqual(self.event(), f"{build}: ready to review")
        self.assertEqual(self.calls(self.bin), ["combine", "page", "plain", "plan", "warm"])
        self.assertTrue(list((self.runs / f"implement-{click['run']}" / "vision").rglob("card.md")))
        result, = (self.runs / build / "tasks").glob("*/out/page.html")
        self.assertEqual(result.read_text(), "made by page")
        progress, = self.card("First Light")["progress"]
        self.assertEqual(progress["state"], "done")

    def test_with_a_private_core(self):
        self.stand_in(self.bin / "claude", TRAP)  # no built-in adapter may reach it
        self.stand_in(self.site / "runner.py", SITE)
        (self.site / "plan.json").write_text(json.dumps({"a": {"fail_once": True}, "h": {"hold": True}}))
        runner = [str(self.site / "runner.py")]
        self.settings(runner=runner)

        def graph(title, *nodes):
            (self.site / "vision.md").write_text("see")
            path = self.site / f"{title}.json"
            path.write_text(json.dumps({"schema": "faro-graph/1", "title": title, "vision": ["vision.md"], "nodes": {
                n: {"assign": [BUILDER], "brief": f"Make {n}.", "produces": [f"{n}.md"]} for n in nodes}}))
            return str(path)

        # the outside orchestrator reads JSON and runs the failed task again
        self.tool("keeper.py", "start", graph("first", "a", "b"))
        self.assertEqual(self.event(), "first: 1 task failed")
        seen = self.status("first")
        self.assertFalse(seen["engine"])
        failed, = [key for key, record in seen["tasks"].items() if record["state"] == "failed"]
        listed = json.loads(self.tool("keeper.py", "status", "--json"))
        self.assertEqual([run["name"] for run in listed], ["first"])
        self.tool("keeper.py", "resume", "first", failed)
        self.assertEqual(self.event(), "first: ready to review")
        self.assertEqual(self.states("first"), {"a": ("done", 2), "b": ("done", 1)})

        # a run Keeper holds has one owner
        second = graph("second", "h")
        self.tool("keeper.py", "start", second)
        self.assertEqual(self.event(), "up")
        said = self.tool("lens.py", "run", second, "--out", str(self.runs / "second"), code=1)
        self.assertIn("Another start is still running", said)
        self.go()
        self.assertEqual(self.event(), "second: ready to review")
        self.assertEqual(self.calls(self.site), ["a", "a", "b", "h"])

        # whoever claims an implementation first has it
        self.settings(runner=runner, orchestrator=ORCHESTRATOR, builders=[BUILDER])
        self.up()
        click = self.judge("first", "a")
        self.tool("board.py", "claim", str(self.runs / "first"), click["run"])
        self.assertEqual(self.request("POST", "/implement", click)[0], 409)
        self.assertIn("already claimed", self.tool("keeper.py", "implement", str(self.runs / "first"), code=1))
        self.assertFalse((self.runs / f"implement-{click['run']}").exists())

        click = self.judge("second", "h")
        self.assertEqual(self.request("POST", "/implement", click)[0], 200)
        said = self.tool("board.py", "claim", str(self.runs / "second"), click["run"], code=1)
        self.assertIn("already claimed", said)
        self.assertEqual(self.event(), f"implement-{click['run']}-build: ready to review")
        self.assertEqual(self.calls(self.site), ["a", "a", "b", "h", "page", "plan"])

        self.assertFalse((self.bin / "called").exists())
        self.assertEqual(list(self.runs.rglob("harness.jsonl")), [])


if __name__ == "__main__":
    unittest.main()
