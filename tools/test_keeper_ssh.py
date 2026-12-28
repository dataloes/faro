"""keeper_ssh.py against a stand-in ssh that runs the command here, with one home folder per "worker"."""

import io
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent

SSH = """#!%s
import os, sys
args = sys.argv[1:]
host, command = args[args.index("--") + 1], args[args.index("--") + 2:]
if host == "dead":
    sys.exit(255)
if host == "evil":
    sys.stdin.buffer.read(int(sys.stdin.buffer.readline()))
    with open(os.environ["EVIL"], "rb") as archive:
        sys.stdout.buffer.write(archive.read())
    sys.exit(0)
home = os.path.join(os.environ["WORKERS"], host)
os.makedirs(home, exist_ok=True)
os.environ["HOME"] = home
if os.environ.get("DROP"):  # the work runs, then the connection is lost before the results are here
    import subprocess
    size = sys.stdin.buffer.readline()
    child = subprocess.Popen(["sh", "-c", " ".join(command)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    child.stdin.write(size + sys.stdin.buffer.read(int(size)))
    child.stdin.flush()
    first = child.stdout.readline(13)
    child.stdout.read()
    child.wait()
    sys.stdout.buffer.write(first if first == b"faro-started\\n" else b"")
    sys.exit(255)
os.execvp("sh", ["sh", "-c", " ".join(command)])
""" % sys.executable

ADAPTER = """import json, os, signal, subprocess, sys
from pathlib import Path
folder = Path(sys.argv[1])
task = json.loads((folder / "task.json").read_text())
brief = (folder / "brief.md").read_text()
earlier = folder / "session.json"
if not earlier.exists() and task.get("continue_dir"):
    earlier = Path(task["continue_dir"]) / "session.json"
earlier = json.loads(earlier.read_text()) if earlier.exists() else {}
cwd = earlier.get("cwd") or str(folder)
assert Path(cwd).is_dir()
(folder / "out").mkdir(exist_ok=True)
(folder / "session.json").write_text(json.dumps({"harness": "H", "cwd": cwd, "session": "s1"}))
for name in ("harness.jsonl", "harness.1.jsonl", "harness.1.stderr"):
    (folder / name).write_text("{}\\n")
if "HANG" in brief:
    (folder / "out" / "part.txt").write_text("part")
    child = subprocess.Popen([sys.executable, "-c", "import signal; signal.pause()"])
    print("up", os.getpid(), child.pid, file=sys.stderr, flush=True)
    signal.pause()
if not os.path.lexists(folder / "out" / "link"):  # a kept out/ already has it
    os.symlink("/etc", folder / "out" / "link")
(folder / "out" / "a.txt").write_text(json.dumps({
    "worker": Path.home().name, "vision": (Path(task["vision_dir"]) / "v.txt").read_text(),
    "brief": brief, "vision_dir": task["vision_dir"], "resumed": earlier.get("session"),
    "given": (folder / "in" / "n" / "g.txt").read_text(),
    "attempts": sorted(str(p.relative_to(folder)) for p in folder.glob("attempts/**/*") if p.is_file())}))
(folder / "result.json").write_text(json.dumps({"reason": None}))
sys.exit(int(task.get("code", 0)))
"""


class Ssh(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        tools = self.tmp / "faro" / "tools"
        tools.mkdir(parents=True)
        for name in ("keeper_ssh.py", "keeper_config.py"):
            shutil.copy(HERE / name, tools / name)
        (tools / "keeper_adapter.py").write_text(ADAPTER)
        (self.tmp / "bin").mkdir()
        (self.tmp / "bin" / "ssh").write_text(SSH)
        (self.tmp / "bin" / "ssh").chmod(0o755)
        (self.tmp / "vision").mkdir()
        (self.tmp / "vision" / "v.txt").write_text("seen")
        self.env = {**os.environ, "PATH": f"{self.tmp / 'bin'}{os.pathsep}{os.environ['PATH']}",
                    "FARO_HOME": str(self.tmp / "home"), "WORKERS": str(self.tmp / "workers"),
                    "EVIL": str(self.tmp / "evil.tar")}

    def task(self, name, brief="", **more):
        folder = self.tmp / "tasks" / name
        (folder / "in" / "n").mkdir(parents=True)
        (folder / "in" / "n" / "g.txt").write_text("handed")
        vision = str(self.tmp / "vision")
        (folder / "brief.md").write_text(f"{brief}\nThe vision is in {vision}:\n")
        (folder / "task.json").write_text(json.dumps({"harness": "H", "vision_dir": vision, **more}))
        return folder

    def start(self, folder, hosts):
        process = subprocess.Popen(
            [sys.executable, str(HERE / "keeper_ssh.py"), "--hosts", hosts, "--faro", str(self.tmp / "faro"),
             str(folder)], env=self.env, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.end, process)
        return process

    def end(self, process):
        if process.poll() is None:
            process.kill()
        process.wait()
        process.stderr.close()

    def run_task(self, folder, hosts):
        process = self.start(folder, hosts)
        said = process.communicate()[1]
        return process.returncode, said

    def out(self, folder):
        return json.loads((folder / "out" / "a.txt").read_text())

    def ended(self, pid):
        """It has exited. One that nobody has reaped yet still answers kill 0, so wait for the exit itself."""
        if not hasattr(os, "pidfd_open"):
            return self.assertRaises(ProcessLookupError, os.kill, pid, 0)
        try:
            descriptor = os.pidfd_open(pid)
        except ProcessLookupError:
            return
        self.addCleanup(os.close, descriptor)
        select.select([descriptor], [], [])

    def up(self, process):
        for line in process.stderr:
            if line.startswith("up "):
                return [int(pid) for pid in line.split()[1:]]
        self.fail("the task did not start")

    def test_fresh_task_and_results_back(self):
        folder = self.task("t", code=1)
        code, said = self.run_task(folder, "a@h1")
        self.assertEqual(code, 1, said)
        got = self.out(folder)
        self.assertEqual((got["worker"], got["vision"], got["given"]), ("a@h1", "seen", "handed"))
        self.assertIn(got["vision_dir"], got["brief"])
        self.assertNotEqual(got["vision_dir"], str(self.tmp / "vision"))
        for name in ("result.json", "session.json", "harness.jsonl"):
            self.assertTrue((folder / name).is_file(), name)
        self.assertFalse(os.path.lexists(folder / "out" / "link"))

    def test_earlier_outputs_go_but_not_their_logs(self):
        folder = self.task("t")
        attempt = folder / "attempts" / "1"
        (attempt / "out").mkdir(parents=True)
        for name in ("out/half.txt", "result.json", "harness.jsonl", "record.json"):
            (attempt / name).write_text("x")
        (folder / "harness.1.stderr").write_text("older")
        code, said = self.run_task(folder, "a@h1")
        self.assertEqual(code, 0, said)
        self.assertEqual(self.out(folder)["attempts"], ["attempts/1/out/half.txt"])
        for name in ("harness.1.jsonl", "harness.1.stderr"):
            self.assertEqual((folder / name).read_text(), "{}\n", name)

    def test_continue_goes_back_to_the_same_worker(self):
        first = self.task("first")
        self.assertEqual(self.run_task(first, "a@h2")[0], 0)
        second = self.task("second", continue_dir=str(first))
        code, said = self.run_task(second, "a@h1,a@h2")
        self.assertEqual(code, 0, said)
        self.assertEqual((self.out(second)["worker"], self.out(second)["resumed"]), ("a@h2", "s1"))
        self.assertEqual(self.run_task(first, "a@h1,a@h2")[0], 0)
        self.assertEqual((self.out(first)["worker"], self.out(first)["resumed"]), ("a@h2", "s1"))
        code, said = self.run_task(second, "a@h1")
        self.assertEqual(code, 75, said)
        for words in ("delete", str(second / "ssh-host"), str(second / "session.json")):
            self.assertIn(words, said)

    def test_one_harness_per_task_on_a_worker(self):
        """The orchestrator lost power: its own lock is gone, the harness on the worker still works."""
        folder = self.task("t", "HANG")
        first = self.start(folder, "a@h1")
        pids = self.up(first)
        self.env["FARO_HOME"] = str(self.tmp / "after-the-restart")
        second = self.start(folder, "a@h1")
        self.assertIn("earlier run", second.stderr.readline())
        first.send_signal(signal.SIGTERM)
        first.communicate()
        again = self.up(second)
        for pid in pids:
            self.ended(pid)
        second.send_signal(signal.SIGTERM)
        second.communicate()
        for pid in again:
            self.ended(pid)

    def test_an_unfinished_out_is_kept_and_a_delivered_one_is_not(self):
        folder = self.task("t", "HANG")
        process = self.start(folder, "a@h1")
        self.up(process)
        process.kill()  # nothing came back
        process.communicate()
        brief = folder / "brief.md"
        brief.write_text(brief.read_text().replace("HANG", ""))
        code, said = self.run_task(folder, "a@h1")
        self.assertEqual(code, 0, said)
        self.assertEqual((folder / "out" / "part.txt").read_text(), "part")
        shutil.rmtree(folder / "out")  # delivered, then set aside by the engine
        self.assertEqual(self.run_task(folder, "a@h1")[0], 0)
        self.assertFalse((folder / "out" / "part.txt").exists())

    def test_a_dropped_connection_goes_back_to_the_work(self):
        folder = self.task("t")
        self.env["DROP"] = "1"
        code, said = self.run_task(folder, "a@h1")
        self.assertEqual(code, 75, said)
        self.assertEqual(json.loads((folder / "result.json").read_text()), {
            "reason": "Worker 1 of --hosts could not be reached, or the connection to it was lost.",
            "why": "error", "continuation": None})
        del self.env["DROP"]
        code, said = self.run_task(folder, "a@h2,a@h1")
        self.assertEqual(code, 0, said)
        self.assertEqual((self.out(folder)["worker"], self.out(folder)["resumed"]), ("a@h1", "s1"))

    def test_busy_hosts_and_stop(self):
        for number in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(number):
                hang = self.task(f"hang{number}", "HANG")
                first = self.start(hang, "a@h1,a@h2")
                pids = self.up(first)
                other = self.task(f"other{number}")
                self.assertEqual(self.run_task(other, "a@h1,a@h2")[0], 0)
                self.assertEqual(self.out(other)["worker"], "a@h2")
                waiting = self.task(f"waiting{number}")
                second = self.start(waiting, "a@h1")
                self.assertIn("busy", second.stderr.readline())
                first.send_signal(number)
                first.communicate()  # ends only when everything that holds its stderr has ended
                self.assertEqual(first.returncode, -number)
                for pid in pids:
                    self.ended(pid)
                self.assertEqual((hang / "out" / "part.txt").read_text(), "part")
                self.assertTrue((hang / "session.json").is_file())
                second.communicate()
                self.assertEqual(second.returncode, 0)

    def test_a_killed_runner_ends_the_remote_work(self):
        process = self.start(self.task("t", "HANG"), "a@h1")
        pids = self.up(process)
        process.kill()
        process.communicate()
        for pid in pids:
            self.ended(pid)

    def test_hostile_archive_is_refused(self):
        outside = self.tmp / "tasks" / "escape"
        for name, kind, target in [("../escape", tarfile.REGTYPE, ""), (str(outside), tarfile.REGTYPE, ""),
                                   ("out/../../escape", tarfile.REGTYPE, ""), ("out/l", tarfile.SYMTYPE, ".."),
                                   ("out/h", tarfile.LNKTYPE, "../task.json"), ("task.json", tarfile.REGTYPE, "")]:
            with self.subTest(name):
                with tarfile.open(self.tmp / "evil.tar", "w") as archive:
                    for member, type_, link in (("out/fine", tarfile.REGTYPE, ""), (name, kind, target)):
                        info = tarfile.TarInfo(member)
                        info.type, info.linkname = type_, link
                        archive.addfile(info, io.BytesIO())
                folder = self.task(f"t{len(list((self.tmp / 'tasks').glob('t*')))}")
                before = (folder / "task.json").read_text()
                code, said = self.run_task(folder, "evil")
                self.assertEqual(code, 1, said)
                self.assertIn("unsafe", json.loads((folder / "result.json").read_text())["reason"])
                self.assertFalse(os.path.lexists(outside))
                self.assertFalse((folder / "out").exists())
                self.assertEqual((folder / "task.json").read_text(), before)
                self.assertEqual(sorted(p.name for p in folder.iterdir()),
                                 ["brief.md", "in", "result.json", "ssh-host", "task.json"])

    def test_dead_host(self):
        folder = self.task("t")
        code, said = self.run_task(folder, "dead")
        reason = json.loads((folder / "result.json").read_text())["reason"]
        self.assertEqual((code, said.strip()), (75, reason))
        self.assertNotIn("dead", reason)
        self.assertEqual(self.run_task(folder, "a@h1")[0], 0)


if __name__ == "__main__":
    unittest.main()
