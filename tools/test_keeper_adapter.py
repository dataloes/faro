"""The adapters and settings, against stand-in programs on PATH. No harness, model or network."""

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import keeper_config

ADAPTER = Path(__file__).resolve().parent / "keeper_adapter.py"

STANDIN = """import json, os, sys, time
from pathlib import Path
here = Path(__file__).resolve().parent
plan = json.loads((here / "plan.json").read_text())
call = {"argv": sys.argv[1:], "env": sorted(os.environ), "cwd": os.getcwd(), "stdin": sys.stdin.read()}
call["recorded"] = Path("result.json").read_text() if Path("result.json").is_file() else None
with open(here / "calls.jsonl", "a") as log:
    log.write(json.dumps(call) + "\\n")
if sys.argv[1:] == ["--version"]:
    print("9.8.7 (stand-in)")
    sys.exit(0)
if sys.argv[1:3] == ["auth", "status"]:
    print(json.dumps({"loggedIn": True, "email": "somebody"}))
    sys.exit(0)
for line in plan.get("lines", []):
    print(json.dumps(line), flush=True)
sys.stderr.write(plan.get("stderr", ""))
if plan.get("lost") and "--resume" in sys.argv:
    sys.stderr.write(plan["lost"])
    sys.exit(1)
if plan.get("linger"):
    # Leaves something holding its output open, as a background command would.
    if os.fork() == 0:
        os.read(os.open(here / "release", os.O_RDONLY), 1)
        os._exit(0)
if plan.get("hang"):
    os.read(os.open(here / "release", os.O_RDONLY), 1)
sys.exit(plan.get("exit", 0))
"""

INIT = {"type": "system", "subtype": "init", "session_id": "s-1", "model": "m-1",
        "claude_code_version": "9.9.9", "apiKeySource": "none"}
RESULT = {"type": "result", "subtype": "success", "is_error": False, "result": "done", "usage": {"input_tokens": 3}}
PI_END = {"type": "message_end", "message": {"role": "assistant", "provider": "prov", "model": "m",
                                             "stopReason": "stop", "usage": {"input": 2, "output": 1}}}


class Case(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.bin, self.home, self.run_dir = self.root / "bin", self.root / "home", self.root / "run"
        for path in (self.bin, self.home, self.run_dir / "vision"):
            path.mkdir(parents=True)
        (self.run_dir / "vision" / "vision.md").write_text("v")
        for name in ("claude", "pi", "muse", "grok", "agy", "mine"):
            program = self.bin / name
            program.write_text(f"#!{sys.executable}\n{STANDIN}")
            program.chmod(0o755)
        self.plan([])

    def plan(self, lines, **more):
        (self.bin / "plan.json").write_text(json.dumps({"lines": lines, **more}))

    def settings(self, **fields):
        (self.home / "keeper.json").write_text(json.dumps(fields))

    def task(self, harness, name="a.seat", **fields):
        folder = self.run_dir / "tasks" / name
        (folder / "out").mkdir(parents=True, exist_ok=True)
        (folder / "brief.md").write_text(f"Do it.\n\nThe shared vision is in {self.run_dir / 'vision'}:\n")
        record = {"harness": harness, "model": "m-1", "effort": "high", "cost": "plan",
                  "vision_dir": str(self.run_dir / "vision"), "continue_dir": None, **fields}
        (folder / "task.json").write_text(json.dumps(record))
        return folder

    def run_adapter(self, *args, **env):
        # the stand-in reads its input to the end; an inherited, never closed one would hang the suite
        return subprocess.run([sys.executable, str(ADAPTER), *map(str, args)], capture_output=True, text=True,
                              stdin=subprocess.DEVNULL,
                              env={"PATH": str(self.bin), "FARO_HOME": str(self.home), **env})

    def calls(self):
        path = self.bin / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.is_file() else []

    def result(self, folder):
        return json.loads((folder / "result.json").read_text())


def after(argv, flag):
    return argv[argv.index(flag) + 1]


class Claude(Case):
    def test_fresh_then_going_on(self):
        self.plan([INIT, RESULT])
        folder = self.task("Claude Code")
        done = self.run_adapter(folder)
        self.assertEqual(done.returncode, 0, done.stderr)
        call = self.calls()[0]
        argv = call["argv"]
        for flag in ("-p", "--verbose", "--safe-mode", "--strict-mcp-config"):
            self.assertIn(flag, argv)
        self.assertEqual(after(argv, "--output-format"), "stream-json")
        self.assertEqual(after(argv, "--model"), "m-1")
        self.assertEqual(after(argv, "--effort"), "high")
        self.assertEqual(after(argv, "--permission-mode"), "acceptEdits")
        self.assertEqual(argv[argv.index("--add-dir") + 1:], [str(self.run_dir / "vision"), str(folder)])
        self.assertNotIn("--resume", argv)
        self.assertEqual(call["cwd"], str(folder))
        first = call["stdin"].splitlines()[0]
        self.assertIn(str(folder), first)
        self.assertIn("Do it.", call["stdin"])
        result = self.result(folder)
        self.assertEqual(result["observed"], {"model": "m-1", "effort": None, "harness_version": "9.9.9"})
        self.assertEqual(result["usage"], {"input_tokens": 3})
        self.assertEqual(result["session"], {"id": "s-1"})
        self.assertEqual(len((folder / "harness.jsonl").read_text().splitlines()), 2)
        self.assertIsNone(result["why"])
        self.assertEqual(result["continuation"], {"kind": "new", "earlier": None, "reason": None})

        kept = folder / "attempts" / "1" / "out"
        kept.mkdir(parents=True)
        (kept / "half.txt").write_text("half")
        self.settings(adapters={"Claude Code": {"full_access": True, "args": ["--extra"]}})
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        call = self.calls()[1]
        self.assertEqual(after(call["argv"], "--resume"), "s-1")
        self.assertNotIn("--session-id", call["argv"])
        self.assertIn("--extra", call["argv"])
        self.assertEqual(after(call["argv"], "--permission-mode"), "bypassPermissions")
        self.assertIn("cut off", call["stdin"])
        self.assertEqual((folder / "out" / "half.txt").read_text(), "half")
        self.assertEqual(self.result(folder)["continuation"], {"kind": "native", "earlier": "s-1", "reason": None})

    def test_a_session_that_was_never_saved_starts_fresh(self):
        address = "@".join(("someone", "b.example"))
        self.plan([INIT, RESULT], lost=f"No conversation found with session ID: s-gone for {address}\n")
        gone = json.dumps({"harness": "Claude Code", "session": "s-gone", "cwd": str(self.run_dir)})
        folder = self.task("Claude Code")
        (folder / "session.json").write_text(gone)
        self.assertEqual(self.run_adapter(folder).returncode, 0, self.result(folder))
        first, second = self.calls()
        self.assertEqual(after(first["argv"], "--resume"), "s-gone")
        self.assertIn("--session-id", second["argv"])
        self.assertNotIn("You go on", second["stdin"])
        self.assertEqual(second["cwd"], str(folder))
        self.assertEqual(self.result(folder)["session"], {"id": "s-1"})
        self.assertEqual(self.result(folder)["continuation"], {
            "kind": "fresh", "earlier": "s-gone",
            "reason": "No conversation found with session ID: s-gone for <account>"})
        self.assertIn("s-gone", (folder / "harness.1.stderr").read_text())
        self.assertEqual(len((folder / "harness.1.jsonl").read_text().splitlines()), 2)
        self.assertNotIn("s-gone", (folder / "harness.stderr").read_text())

        later = self.task("Claude Code", "b.seat", continue_dir=str(self.run_dir / "tasks" / "c.seat"))
        earlier = self.task("Claude Code", "c.seat")
        (earlier / "session.json").write_text(gone)
        self.assertEqual(self.run_adapter(later).returncode, 0, self.result(later))
        self.assertNotIn("earlier work", self.calls()[-1]["stdin"])

    def test_a_session_whose_folder_is_gone_is_not_called_new(self):
        self.plan([INIT, RESULT])
        folder = self.task("Claude Code")
        (folder / "session.json").write_text(json.dumps(
            {"harness": "Claude Code", "session": "s-gone", "cwd": str(self.root / "nowhere")}))
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        continuation = self.result(folder)["continuation"]
        self.assertEqual((continuation["kind"], continuation["earlier"]), ("fresh", "s-gone"))
        self.assertIn("folder", continuation["reason"])

    def test_a_newer_out_is_not_overwritten_by_an_older_attempt(self):
        self.plan([INIT, RESULT])
        folder = self.task("Claude Code")
        self.run_adapter(folder)
        kept = folder / "attempts" / "1" / "out"
        kept.mkdir(parents=True)
        (kept / "half.txt").write_text("older")
        (folder / "out" / "half.txt").write_text("newer")
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        self.assertEqual((folder / "out" / "half.txt").read_text(), "newer")

    def test_a_later_task_goes_on_in_the_earlier_session(self):
        self.plan([INIT, RESULT])
        earlier = self.task("Claude Code", "a.seat")
        self.run_adapter(earlier)
        later = self.task("Claude Code", "b.seat", continue_dir=str(earlier), effort="unset")
        self.assertEqual(self.run_adapter(later).returncode, 0)
        call = self.calls()[1]
        self.assertEqual(after(call["argv"], "--resume"), "s-1")
        self.assertNotIn("--effort", call["argv"])
        self.assertEqual(call["cwd"], str(earlier))
        self.assertIn(str(later), call["argv"])
        self.assertIn(str(later), call["stdin"].splitlines()[0])

    def test_quota_with_the_named_time(self):
        limit = {"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": 2000000000}}
        self.plan([INIT, limit, {**RESULT, "is_error": True, "result": "You have hit your limit"}], exit=1)
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("quota", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["retry_at"], "2033-05-18T03:33:20+00:00")
        self.assertEqual(self.result(folder)["why"], "quota")

    def test_sign_in_from_stderr(self):
        self.plan([], stderr="Not logged in. Please run /login\n", exit=1)
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("signed in", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "sign_in")

    def test_the_model_text_is_never_read_for_quota(self):
        said = {"type": "assistant", "message": {"content": [{"type": "text", "text": "quota rate limit 401"}]}}
        self.plan([INIT, said, {**RESULT, "result": "quota exceeded, not logged in"}], stderr="rate limit\n")
        self.assertEqual(self.run_adapter(self.task("Claude Code")).returncode, 0)

    def test_an_ordinary_error_is_a_failure(self):
        address = "@".join(("someone", "b.example"))
        self.plan([INIT, {**RESULT, "is_error": True, "result": f"Something broke for {address}"}], exit=1)
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder).returncode, 1)
        self.assertIn("Something broke", self.result(folder)["reason"])
        self.assertNotIn(address, self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "error")

    def test_keys_are_withheld_unless_paid_by_use(self):
        keys = {"ANTHROPIC_API_KEY": "x", "ANTHROPIC_BASE_URL": "x", "CLAUDE_CODE_OAUTH_TOKEN": "x"}
        self.plan([INIT, RESULT])
        self.run_adapter(self.task("Claude Code"), **keys)
        self.run_adapter(self.task("Claude Code", "b.seat", cost="api"), **keys)
        plan, api = (call["env"] for call in self.calls())
        self.assertNotIn("ANTHROPIC_API_KEY", plan)
        self.assertNotIn("ANTHROPIC_BASE_URL", plan)
        self.assertIn("CLAUDE_CODE_OAUTH_TOKEN", plan)
        self.assertIn("ANTHROPIC_API_KEY", api)

    def test_a_reported_key_ends_it(self):
        os.mkfifo(self.bin / "release")
        self.plan([{**INIT, "apiKeySource": "ANTHROPIC_API_KEY"}], hang=True)
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("API key", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "paid_key")

    def test_what_the_harness_leaves_running_does_not_hold_the_adapter(self):
        os.mkfifo(self.bin / "release")
        release = os.open(self.bin / "release", os.O_RDWR)
        self.addCleanup(os.close, release)
        self.addCleanup(os.write, release, b"x")
        self.plan([INIT, RESULT], linger=True)
        folder = self.task("Claude Code")
        with open(self.root / "log", "w") as log:
            code = subprocess.run([sys.executable, str(ADAPTER), str(folder)], stdout=log, stderr=log,
                                  stdin=subprocess.DEVNULL,
                                  env={"PATH": str(self.bin), "FARO_HOME": str(self.home)}).returncode
        self.assertEqual(code, 0)

    def test_how_the_attempt_began_is_on_record_while_it_works(self):
        self.plan([INIT, RESULT])
        self.run_adapter(self.task("Claude Code"))
        self.assertEqual(json.loads(self.calls()[0]["recorded"])["continuation"]["kind"], "new")

    def test_missing_program_and_level(self):
        folder = self.task("Claude Code", effort="ultra")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("ultra", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "level")
        (self.bin / "claude").unlink()
        folder = self.task("Claude Code", "b.seat")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("claude", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "missing")
        self.assertEqual(self.calls(), [])


class Pi(Case):
    def test_without_full_access(self):
        folder = self.task("Pi")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn('"full_access": true', self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "access")
        self.assertEqual(self.calls(), [])

    def test_fresh_going_on_and_usage(self):
        self.settings(adapters={"Pi": {"full_access": True}})
        self.plan([{"type": "session", "id": "p-1"}, PI_END, PI_END])
        folder = self.task("Pi", model="prov/m")
        self.assertEqual(self.run_adapter(folder, OPENROUTER_API_KEY="x", HF_TOKEN="x").returncode, 0)
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        first, second = self.calls()
        self.assertEqual(after(first["argv"], "--mode"), "json")
        self.assertEqual(after(first["argv"], "--model"), "prov/m")
        self.assertEqual(after(first["argv"], "--thinking"), "high")
        self.assertEqual(after(first["argv"], "--session-dir"), str(folder / "session"))
        self.assertEqual(first["argv"][-2], "--")
        self.assertIn("Do it.", first["argv"][-1])
        self.assertNotIn("--continue", first["argv"])
        self.assertIn("--continue", second["argv"])
        self.assertNotIn("OPENROUTER_API_KEY", first["env"])
        self.assertNotIn("HF_TOKEN", first["env"])
        self.assertEqual(self.result(folder)["observed"]["model"], "prov/m")
        self.assertEqual(self.result(folder)["usage"], {"input": 4, "output": 2})

    def test_a_turn_without_usage_is_said(self):
        self.settings(adapters={"Pi": {"full_access": True}})
        silent = {"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}
        self.plan([{"type": "session", "id": "p-1"}, PI_END, silent])
        folder = self.task("Pi")
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        self.assertEqual(self.result(folder)["usage"], {"input": 2, "output": 1})
        self.assertEqual(self.result(folder)["usage_note"], "1 of 2 turns reported no usage")
        # Pi starts another session instead of saying that the earlier one is gone.
        self.plan([{"type": "session", "id": "p-2"}, PI_END])
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        continuation = self.result(folder)["continuation"]
        self.assertEqual((continuation["kind"], continuation["earlier"]), ("fresh", "p-1"))
        self.assertNotIn("usage_note", self.result(folder))

    def test_an_error_with_exit_0(self):
        self.settings(adapters={"Pi": {"full_access": True}})
        bad = {"type": "message_end", "message": {"role": "assistant", "stopReason": "error",
                                                  "errorMessage": "429 Too Many Requests"}}
        self.plan([bad, {"type": "auto_retry_end", "success": False, "finalError": "429 Too Many Requests"}])
        folder = self.task("Pi")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("quota", self.result(folder)["reason"])
        self.plan([bad, {"type": "auto_retry_end", "success": True}, PI_END])
        self.assertEqual(self.run_adapter(folder).returncode, 0)


class Muse(Case):
    def test_fresh_going_on_and_what_it_reports(self):
        end = {"payload_type": "run.terminal.ok", "payload": {"terminal": "completed"}}
        counts = {"input_tokens": 70, "cached_tokens": 30, "output_tokens": 5, "reasoning_tokens": 2, "calls": 1}
        used = {"payload_type": "run.usage", "payload": {
            "models": [{"model": "m-1", **counts}, {"model": "m-2", **counts}], "calls": 2,
            "reasoning_effort": "high"}}
        self.plan([{"kind": "session", "id": "u-1"}, used, end])
        folder = self.task("Muse Code")
        self.assertEqual(self.run_adapter(folder, META_API_KEY="x").returncode, 0)
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        first, second = (call["argv"] for call in self.calls())
        self.assertEqual(first[0], "exec")
        self.assertIn("--json", first)
        self.assertEqual(after(first, "--reasoning-effort"), "high")
        self.assertEqual(after(first, "--contributor-mode"), "off")
        self.assertEqual(after(first, "--workspace"), str(folder))
        self.assertEqual(after(first, "--approval-mode"), "never")
        self.assertIn("Do it.", Path(after(first, "--prompt-file")).read_text())
        self.assertNotIn("--session-id", first)
        self.assertEqual(after(second, "--session-id"), "u-1")
        self.assertNotIn("META_API_KEY", self.calls()[0]["env"])
        result = self.result(folder)
        self.assertEqual((result["observed"]["model"], result["observed"]["effort"]), ("m-1", "high"))
        self.assertEqual(result["usage"], {"calls": 2, "input_tokens": 140, "cached_tokens": 60,
                                           "output_tokens": 10, "reasoning_tokens": 4})
        # Its workspace tools cannot reach outside the task folder, so the vision is beside the work.
        self.assertEqual((folder / "vision" / "vision.md").read_text(), "v")
        self.assertIn("The shared vision is in vision:", Path(after(first, "--prompt-file")).read_text())

    def test_full_access_and_no_completed_end(self):
        self.settings(adapters={"Muse Code": {"full_access": True}})
        self.plan([{"kind": "session", "id": "u-1"}])
        self.assertEqual(self.run_adapter(self.task("Muse Code")).returncode, 1)
        self.assertIn("--yolo", self.calls()[0]["argv"])


class Grok(Case):
    def test_fresh_going_on_and_quota(self):
        self.plan([{"session_id": "g-1"}])
        folder = self.task("Grok CLI")
        self.assertEqual(self.run_adapter(folder, XAI_API_KEY="x").returncode, 0)
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        first, second = self.calls()
        argv = first["argv"]
        self.assertEqual(after(argv, "-m"), "m-1")
        self.assertEqual(after(argv, "--effort"), "high")
        self.assertEqual(after(argv, "--output-format"), "stream-json")
        self.assertEqual(after(argv, "--permission-mode"), "acceptEdits")
        self.assertIn("Do it.", Path(after(argv, "--prompt-file")).read_text())
        self.assertIn("--session-id", argv)
        self.assertEqual(after(second["argv"], "--resume"), "g-1")
        self.assertIn("GROK_DISABLE_AUTOUPDATER", first["env"])
        self.assertNotIn("XAI_API_KEY", first["env"])
        # It works only in its folder: no other one is named, and the vision is beside the work.
        self.assertNotIn("--add-dir", argv)
        self.assertEqual((folder / "vision" / "vision.md").read_text(), "v")
        self.assertIsNone(self.result(folder)["observed"])
        self.assertIsNone(self.result(folder)["usage"])
        self.plan([{"type": "error", "message": "usage limit reached"}], exit=1)
        self.assertEqual(self.run_adapter(folder).returncode, 75)


    def test_a_session_of_another_folder_cannot_be_continued(self):
        earlier = self.task("Grok CLI", "a.seat")
        self.plan([{"session_id": "g-1"}])
        self.assertEqual(self.run_adapter(earlier).returncode, 0)
        folder = self.task("Grok CLI", "b.seat", continue_dir=str(earlier))
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        self.assertNotIn("--resume", self.calls()[-1]["argv"])
        self.assertEqual(self.calls()[-1]["cwd"], str(folder))
        continuation = self.result(folder)["continuation"]
        self.assertEqual((continuation["kind"], continuation["earlier"]), ("fresh", "g-1"))
        self.assertIn("only in its folder", continuation["reason"])


class ClaudeSignIn(Case):
    def test_it_reaches_no_other_harness_even_when_paid_by_use(self):
        self.settings(adapters={"Pi": {"full_access": True}})
        for harness in ("Pi", "Muse Code", "Grok CLI", "Antigravity CLI"):
            for cost in ("plan", "api"):
                self.run_adapter(self.task(harness, f"{harness}-{cost}", cost=cost), CLAUDE_CODE_OAUTH_TOKEN="x")
                self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", self.calls()[-1]["env"], (harness, cost))
        self.assertEqual(len(self.calls()), 8)


class Antigravity(Case):
    def test_fresh_going_on_and_what_it_reports(self):
        init = {"event": "init", "conversation_id": "c-1", "init": {"model": "m-1"}}
        done = {"conversation_id": "c-1", "status": "SUCCESS", "usage": {"total": 5}}
        self.plan([init, {"event": "result", "result": done}])
        folder = self.task("Antigravity CLI")
        self.assertEqual(self.run_adapter(folder, GEMINI_API_KEY="x").returncode, 0)
        self.assertEqual(self.run_adapter(folder).returncode, 0)
        first, second = (call["argv"] for call in self.calls())
        self.assertIn("--no-server", first)
        self.assertEqual(after(first, "--mode"), "accept-edits")
        self.assertEqual(first[-2], "--print")
        self.assertIn("Do it.", first[-1])
        self.assertEqual(after(second, "--conversation"), "c-1")
        self.assertNotIn("GEMINI_API_KEY", self.calls()[0]["env"])
        self.assertEqual(self.result(folder)["observed"]["model"], "m-1")
        self.assertEqual(self.result(folder)["usage"], {"total": 5})
        self.plan([init, {"event": "result", "result": {"status": "ERROR", "error": "Please sign in"}}])
        self.assertEqual(self.run_adapter(folder).returncode, 75)


class Own(Case):
    def test_broken_settings_and_a_command_that_is_not_there(self):
        (self.home / "keeper.json").write_text("{")
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertEqual((self.result(folder)["why"], self.result(folder)["continuation"]), ("settings", None))
        self.settings(adapters={"Claude Code": {"command": ["not-there"]}})
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertEqual(self.result(folder)["why"], "missing")

    def test_the_stand_in_gets_no_input_from_the_test_run(self):
        read, write = os.pipe()
        os.write(write, b"x")
        os.close(write)
        saved = os.dup(0)
        self.addCleanup(os.close, saved)
        self.addCleanup(os.dup2, saved, 0)
        os.dup2(read, 0)
        os.close(read)
        self.settings(adapters={"Claude Code": {"command": ["mine"]}})
        self.run_adapter(self.task("Claude Code"))
        self.assertEqual(self.calls()[0]["stdin"], "")

    def test_your_command_takes_over(self):
        self.settings(adapters={"Claude Code": {"command": ["mine", "--x"]}})
        self.plan([], exit=3)
        folder = self.task("Claude Code")
        self.assertEqual(self.run_adapter(folder, ANTHROPIC_API_KEY="x").returncode, 3)
        self.assertEqual(self.calls()[0]["argv"], ["--x", str(folder)])
        self.assertIn("ANTHROPIC_API_KEY", self.calls()[0]["env"])

    def test_an_unknown_harness(self):
        folder = self.task("Other")
        self.assertEqual(self.run_adapter(folder).returncode, 75)
        self.assertIn("Other", self.result(folder)["reason"])
        self.assertEqual(self.result(folder)["why"], "no_adapter")

    def test_describe(self):
        (self.bin / "grok").unlink()
        self.settings(adapters={"My harness": {"command": ["mine"]}})
        done = self.run_adapter("--describe")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertNotIn("somebody", done.stdout)
        rows = {row["harness"]: row for row in map(json.loads, done.stdout.splitlines())}
        self.assertEqual(set(rows), {"Claude Code", "Pi", "Muse Code", "Grok CLI", "Antigravity CLI", "My harness"})
        claude = rows["Claude Code"]
        self.assertEqual((claude["schema"], claude["present"], claude["version"], claude["signed_in"]),
                         ("faro-adapter/1", True, "9.8.7", True))
        self.assertEqual(rows["Pi"]["access"], ["full"])
        self.assertIsNone(rows["Pi"]["signed_in"])
        self.assertFalse(rows["Grok CLI"]["present"])
        self.assertTrue(rows["My harness"]["present"])
        one = self.run_adapter("--describe", "Pi").stdout.splitlines()
        self.assertEqual([json.loads(line)["harness"] for line in one], ["Pi"])


class Settings(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def env(self, **env):
        return mock.patch.dict(os.environ, env, clear=True)

    def test_home(self):
        for env, expected in (({"FARO_HOME": str(self.root / "a")}, self.root / "a"),
                              ({"XDG_DATA_HOME": str(self.root / "x")}, self.root / "x" / "faro"),
                              ({"HOME": str(self.root / "h")}, self.root / "h" / ".local" / "share" / "faro")):
            with self.env(**env):
                self.assertEqual(keeper_config.home(), expected)
                self.assertEqual(stat.S_IMODE(expected.stat().st_mode), 0o700)

    def test_load(self):
        with self.env(FARO_HOME=str(self.root)):
            config = keeper_config.load()
            self.assertEqual((config["parallel"], config["notify"], config["adapters"]), (4, None, {}))
            path = self.root / "keeper.json"
            path.write_text('{"parallel": null, "builders": ["a"]}')
            self.assertEqual((keeper_config.load()["parallel"], keeper_config.load()["builders"]), (None, ["a"]))
            for bad, word in (('{"paralel": 2}', "paralel"), ('{"parallel": 0}', "parallel"),
                              ('{"runner": "x"}', "runner"), ('{"one_per_model": 1}', "one_per_model"),
                              ('{"adapters": {"pi": {"full_access": true}}}', "pi"),
                              ('{"adapters": {"Pi": {"full": true}}}', "full"),
                              ('{"schema": "other"}', "schema"), ("[]", "object"), ("{", "JSON")):
                path.write_text(bad)
                with self.assertRaises(keeper_config.ConfigError) as raised:
                    keeper_config.load()
                self.assertIn(word, str(raised.exception))


if __name__ == "__main__":
    unittest.main()
