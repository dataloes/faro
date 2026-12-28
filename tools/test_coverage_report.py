#!/usr/bin/env python3
"""Tests for tools/coverage_report.py (fabricated traces only). Run: python3 tools/test_coverage_report.py"""
import contextlib, io, json, os, subprocess, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import coverage_report as cr

FILES = {"seed.md": 50, "submission-1/final-answer.md": 100, "submission-1/work/a.py": 400,
         "submission-1/work/b.py": 300, "submission-2/final-answer.md": 80, "submission-2/work/c.py": 20}


def make_root():
    root = os.path.join(tempfile.mkdtemp(prefix="faro-cov-"), "input")
    for rel, n in FILES.items():
        os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
        with open(os.path.join(root, rel), "wb") as f:
            f.write(b"x" * n)
    return root


def write(lines):
    p = os.path.join(tempfile.mkdtemp(prefix="faro-cov-tr-"), "trace.jsonl")
    with open(p, "w") as f:
        for l in lines:
            f.write((l if isinstance(l, str) else json.dumps(l)) + "\n")
    return p


def pi_call(cid, tool, args, text, **extra):
    return [{"type": "tool_execution_start", "toolCallId": cid, "toolName": tool, "args": args},
            {"type": "tool_execution_end", "toolCallId": cid, "toolName": tool, "isError": False,
             "result": {"content": [{"type": "text", "text": text}], "structuredContent": extra.get("sc", text)}}]


def pi_turn(i, o, cr_=0, cw=0):
    return {"type": "turn_end", "message": {"role": "assistant", "usage": {"input": i, "output": o, "cacheRead": cr_, "cacheWrite": cw}}}


def cls(rep, rel):
    for g in rep["groups"]:
        for f in g["files"]:
            if f["path"] == rel:
                return f
    raise KeyError(rel)


class T(unittest.TestCase):
    def test_pi_read_listed_and_untouched(self):
        root = make_root()
        ev = write(["not json at all"] +
                   pi_call("1", "bash", {"command": "ls -la && find . -maxdepth 3 -type f | head -100"},
                           "./input/submission-2/final-answer.md\n./input/seed.md\n") +
                   pi_call("2", "read", {"path": "input/submission-1/final-answer.md"}, "y" * 60) +
                   [pi_turn(10, 5, 3, 1), pi_turn(20, 6)])
        rep = cr.build_report(ev, root)
        self.assertEqual(cls(rep, "submission-1/final-answer.md")["class"], "read")
        self.assertEqual(cls(rep, "submission-1/final-answer.md")["returned_bytes"], 60)
        self.assertEqual(cls(rep, "submission-2/final-answer.md")["class"], "listed_only")
        self.assertEqual(cls(rep, "seed.md")["class"], "listed_only")
        self.assertEqual(cls(rep, "submission-1/work/a.py")["class"], "not_touched")
        g = {x["name"]: x for x in rep["groups"]}
        self.assertEqual((g["submission-1"]["present"]["files"], g["submission-1"]["present"]["bytes"]), (3, 800))
        self.assertEqual((g["submission-1"]["read"]["files"], g["submission-1"]["not_touched"]["files"]), (1, 2))
        self.assertEqual(rep["usage"]["requests"], 2)
        self.assertEqual(rep["usage"]["tokens"], {"input": 30, "output": 11, "cache_read": 3, "cache_write": 1})
        self.assertEqual(rep["formats"], ["pi"])

    def test_claude_stream(self):
        root = make_root()
        tu = lambda i, name, inp: {"type": "assistant", "message": {"id": "m" + i, "content": [{"type": "tool_use", "id": i, "name": name, "input": inp}]}}
        tr = lambda i, txt: {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": i, "content": txt}]}}
        ev = write([tu("a", "Read", {"file_path": "/h/x/input/submission-1/work/a.py", "limit": 10}), tr("a", "z" * 40),
                    tu("a2", "Bash", {"command": "ls /h/x/input/submission-2"}), tr("a2", [{"type": "text", "text": "c.py\nfinal-answer.md"}]),
                    tu("a3", "Grep", {"pattern": "foo", "path": "/h/x/input/submission-1/work"}), tr("a3", "none"),
                    tu("a4", "Bash", {"command": "cat /h/x/input/seed.md | head -5"}), tr("a4", "s" * 20 + " [output truncated]"),
                    {"type": "assistant", "message": {"id": "mz", "content": []}},
                    {"type": "result", "usage": {"input_tokens": 5, "output_tokens": 100, "cache_read_input_tokens": 7, "cache_creation_input_tokens": 2,
                                                 "output_tokens_details": {"thinking_tokens": 40}}},
                    {"type": "result", "usage": {"input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 1, "cache_creation_input_tokens": 1}}])
        rep = cr.build_report(ev, root)
        a = cls(rep, "submission-1/work/a.py")
        self.assertEqual((a["class"], a["returned_bytes"], a["bounded_by_call"]), ("read", 40, True))
        self.assertEqual(cls(rep, "submission-1/work/b.py")["class"], "listed_only")  # directory grep, no file named
        self.assertEqual(cls(rep, "submission-2/work/c.py")["class"], "listed_only")
        s = cls(rep, "seed.md")
        self.assertEqual((s["class"], s["truncation_markers"] > 0, s["bounded_by_call"]), ("read", True, True))
        self.assertEqual(rep["usage"]["requests"], 5)  # distinct assistant message ids
        self.assertEqual(rep["usage"]["tokens"], {"input": 6, "output": 101, "cache_read": 8, "cache_write": 3, "reasoning": 40})
        self.assertEqual(rep["formats"], ["claude"])

    def test_codex_events_and_rollout(self):
        root = make_root()
        done = lambda i, cmd, out: {"type": "item.completed", "item": {"id": i, "type": "command_execution", "command": cmd, "aggregated_output": out, "exit_code": 0}}
        ev = write([{"type": "item.started", "item": {"id": "x", "type": "command_execution", "command": "cat input/seed.md", "aggregated_output": ""}},
                    done("x", "/bin/bash -lc \"sed -n '1,20p' input/submission-2/final-answer.md\"", "w" * 33),
                    done("y", "/bin/bash -lc \"wc -c input/submission-1/final-answer.md input/submission-2/work/c.py\"", "100 a\n20 b"),
                    {"type": "turn.completed", "usage": {"input_tokens": 90, "cached_input_tokens": 80, "output_tokens": 9, "reasoning_output_tokens": 4}}])
        rep = cr.build_report(ev, root)
        f = cls(rep, "submission-2/final-answer.md")
        self.assertEqual((f["class"], f["returned_bytes"]), ("read", 33))
        self.assertEqual(cls(rep, "seed.md")["class"], "not_touched")  # a started item without completion is not evidence
        self.assertEqual(cls(rep, "submission-1/final-answer.md")["class"], "listed_only")  # wc is not a read
        self.assertEqual(rep["usage"]["tokens"], {"input": 90, "output": 9, "cache_read": 80, "reasoning": 4})
        self.assertIsNone(rep["usage"]["requests"])
        ro = write([{"type": "response_item", "payload": {"type": "custom_tool_call", "call_id": "c1", "name": "exec", "input": "text(await tools.exec_command({cmd:`cat input/seed.md`}))"}},
                    {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c1", "output": [{"type": "input_text", "text": "ab"}, {"type": "input_text", "text": "cde"}]}},
                    {"type": "response_item", "payload": {"type": "function_call", "call_id": "c2", "name": "exec_command", "arguments": json.dumps({"cmd": "head -3 input/submission-1/final-answer.md"})}},
                    {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "c2", "output": "hhhh"}},
                    {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 10, "cached_input_tokens": 8, "output_tokens": 2, "reasoning_output_tokens": 1}}},
                    {"type": "token_usage_record", "payload": {"usage": {"input_tokens": 5, "cached_input_tokens": 0, "output_tokens": 3, "reasoning_output_tokens": 0}}},
                    {"type": "event_msg", "payload": {"type": "token_count"}}])
        rep = cr.build_report(ro, root)
        self.assertEqual((cls(rep, "seed.md")["class"], cls(rep, "seed.md")["returned_bytes"]), ("read", 6))  # blocks joined by a newline
        self.assertEqual(cls(rep, "submission-1/final-answer.md")["returned_bytes"], 4)
        self.assertEqual(rep["usage"]["requests"], 2)
        self.assertEqual(rep["usage"]["tokens"]["input"], 15)
        self.assertEqual(rep["formats"], ["codex-rollout"])

    def test_boundaries_and_ambiguity(self):
        root = make_root()
        ev = write(pi_call("1", "bash", {"command": "cat /other/seed.md input/submission-1/work/a.pyc"}, "q") +  # other seed.md, a.pyc is not a.py
                   pi_call("2", "bash", {"command": "cat input/submission-1/work/a.py input/submission-1/work/b.py"}, "r" * 9))
        rep = cr.build_report(ev, root)
        self.assertEqual(cls(rep, "seed.md")["class"], "not_touched")
        a = cls(rep, "submission-1/work/a.py")
        self.assertEqual((a["class"], a["returned_bytes"]), ("read", None))  # two files named: bytes not attributable
        self.assertEqual(rep["unattributed_returned_bytes"], 9)

    def test_failed_and_unanswered_reads_are_not_read(self):
        root = make_root()
        pi = pi_call("1", "read", {"path": "input/seed.md"}, "ENOENT")
        pi[1]["isError"] = True
        pi += [{"type": "tool_execution_start", "toolCallId": "2", "toolName": "bash", "args": {"command": "cat input/submission-1/work/a.py"}}]
        claude = [{"type": "assistant", "message": {"id": "m", "content": [
                      {"type": "tool_use", "id": "1", "name": "Read", "input": {"file_path": "input/seed.md"}},
                      {"type": "tool_use", "id": "2", "name": "Bash", "input": {"command": "cat input/submission-1/work/a.py"}}]}},
                  {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "1", "content": "no", "is_error": True}]}}]
        item = lambda t, i, cmd, **kw: {"type": t, "item": {"id": i, "type": "command_execution", "command": cmd, **kw}}
        codex = [item("item.completed", "1", "cat input/seed.md", exit_code=1, status="failed"),
                 item("item.started", "2", "cat input/submission-1/work/a.py")]
        call = lambda i, cmd: {"type": "response_item", "payload": {"type": "function_call", "call_id": i, "name": "exec_command", "arguments": json.dumps({"cmd": cmd})}}
        rollout = [call("1", "cat input/seed.md"),
                   {"type": "response_item", "payload": {"type": "function_call_output", "call_id": "1", "output": "Process exited with code 1\nOutput:\nno"}},
                   call("2", "cat input/submission-1/work/a.py")]
        for name, trace in (("pi", pi), ("claude", claude), ("codex", codex), ("rollout", rollout)):
            with self.subTest(name):
                rep = cr.build_report(write(trace), root)
                self.assertEqual(cls(rep, "seed.md")["class"], "failed")
                self.assertEqual(cls(rep, "submission-1/work/a.py")["class"], "attempted")
                self.assertEqual((rep["total"]["read"]["files"], rep["total"]["failed"]["files"], rep["total"]["attempted"]["files"]), (0, 1, 1))

    def test_a_mentioned_file_is_not_read(self):
        root = make_root()
        for n in ("notes.md", "README.md", "other.txt"):
            with open(os.path.join(root, n), "w") as f:
                f.write("n")
        for cmd in ("echo notes.md", "ls notes.md | head", 'grep "notes.md" other.txt', "cd /elsewhere && cat README.md",
                    "cd docs; cat README.md", "sed -i s/a/b/ notes.md", "echo 'x; cat notes.md'", "cat > notes.md <<EOF\ncat README.md\nEOF",
                    "cat notes.md 'unterminated"):
            with self.subTest(cmd):
                rep = cr.build_report(write(pi_call("1", "bash", {"command": cmd}, "")), root)
                for n in ("notes.md", "README.md"):
                    self.assertNotEqual(cls(rep, n)["class"], "read")
        rep = cr.build_report(write(pi_call("1", "bash", {"command": "cd input && cat README.md"}, "n")), root)
        self.assertEqual(cls(rep, "README.md")["class"], "read")
        rep = cr.build_report(write(pi_call("1", "bash", {"command": "cat notes.md | head"}, "cat: notes.md: No such file or directory")), root)
        self.assertEqual(cls(rep, "notes.md")["class"], "failed")

    def test_each_part_of_a_compound_command_counts(self):
        root = make_root()
        rep = cr.build_report(write(pi_call("1", "bash", {"command": "cd input/submission-1 && cat final-answer.md work/a.py && sed -n 1,5p work/b.py"}, "t")), root)
        self.assertEqual(rep["total"]["read"]["files"], 3)

    def test_broken_lines_and_missing_usage(self):
        root = make_root()
        rep = cr.build_report(write(["{broken", "also broken", pi_turn(1, 2), {"type": "turn_end", "message": {"role": "assistant"}}]), root)
        self.assertEqual(rep["malformed_lines"], 2)
        u = rep["usage"]
        self.assertEqual((u["requests"], u["requests_without_usage"], u["partial"]), (2, 1, True))
        self.assertIn("pi", rep["token_semantics"])
        cut = cr.build_report(write([{"type": "assistant", "message": {"id": "m", "content": []}}]), root)["usage"]
        self.assertEqual((cut["requests"], cut["requests_without_usage"], cut["partial"]), (1, 1, True))
        codex = cr.build_report(write([{"type": "turn.started"}]), root)["usage"]
        self.assertEqual((codex["requests_without_usage"], codex["partial"]), (None, True))

    def test_named_files_and_cli_json_has_no_judgment(self):
        root = make_root()
        ev = write(pi_call("1", "read", {"path": "input/seed.md"}, "k"))
        out = os.path.join(tempfile.mkdtemp(), "cov.json")
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            rc = cr.main(["x", "--events", ev, "--input-root", root, "--file", "seed.md", "--file", "nope.md", "--json", out])
        self.assertEqual(rc, 0)
        self.assertIn("read", buf.getvalue())
        with open(out) as f:
            rep = json.load(f)
        self.assertEqual([(n["path"], n["class"]) for n in rep["named"]], [("seed.md", "read"), ("nope.md", "absent")])
        def keys(o):
            return {k for k, v in o.items()} | {k for v in o.values() for k in (keys(v) if isinstance(v, dict) else set().union(*[keys(i) for i in v if isinstance(i, dict)]) if isinstance(v, list) else set())}
        for k in keys(rep) - {"failed"}:  # a file class: the tool call failed, not the participant
            for word in ("pass", "fail", "grade", "quality", "score", "verdict"):
                self.assertNotIn(word, k)  # mechanical facts only: no key judges
        self.assertEqual(cr.main(["x"]), 2)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cr.main(["x", "--events", ev, "--input-root", "/nonexistent-dir"]), 1)


if __name__ == "__main__":
    unittest.main()
