#!/usr/bin/env python3
"""Objective input-coverage evidence from a native trace. Mechanical facts only: never a judgment of understanding or
quality, never a pass or fail (the grade is the independent evaluators', docs/EXPERIMENT-TEMPLATE.md, Pass/fail fulfilment grade).

  python3 tools/coverage_report.py --events <trace.jsonl> --input-root <dir> [--file <relpath>]... [--json <out.json>]

Trace: Pi pi-events.jsonl, Claude claude-stream.jsonl, Codex codex-events.jsonl or a rollout (detected per event).
Per top-level folder of the input root (root files and --file names are listed one by one) it prints the files present
(count, bytes) split strictly into: read (a read tool, or a reader command such as cat, head, tail, sed, grep taking the
file as an argument, with a result that is not an error), failed (the call reading it returned an error), attempted (no
result, or a command that cannot be parsed), listed_only (mentioned by another command, a directory-level search, or listed
in a listing's output) and not_touched; plus bytes the tool results returned, truncation markers, and requests and tokens as the harness reported them.
Read is inferred from the command and its result; it is an upper bound and says nothing about understanding.
Never reads input content (sizes only). Blind spots, also in the output: a shell command that reads through a glob, a
variable or a script is not seen as a read; a cd only counts within its own command; a command that exits non-zero (also a
grep without a match) marks every file it read as failed; Claude Read results include line-number formatting; token fields are not
normalized across harnesses (Codex input includes cached input; Pi and Claude input excludes cache).
Exit 0 ok, 1 unreadable events or input root, 2 usage. Standard library only.
"""
import hashlib, json, os, posixpath, re, shlex, sys

NOTE = ("Mechanical facts about one native trace against one input root; no judgment of understanding or quality and no "
        "outcome verdict. File class read is inferred from the command and its result; it is an upper bound and says nothing "
        "about understanding. A command that reads through a glob, variable or script is not seen as a read. Listed-only "
        "includes directory-level searches (their matches are not attributed to files).")
READ_TOOLS = {"read", "view", "open"}
SEARCH_TOOLS = {"grep", "rg"}
LIST_TOOLS = {"glob", "ls", "find", "list"}
SHELL_TOOLS = {"bash", "exec", "exec_command", "shell", "command_execution"}
READERS = {"cat", "head", "tail", "sed", "awk", "nl", "less", "more", "grep", "egrep", "rg", "strings", "xxd", "od", "hexdump",
           "bat", "zcat", "jq", "cut"}
READER = re.compile(r"(?<![\w.-])(" + "|".join(sorted(READERS)) + r")(?![\w.-])")
SHELLS = {"bash", "sh", "zsh"}
WRAPPERS = {"sudo", "env", "time", "nice", "command", "nohup", "stdbuf", "timeout", "do", "then", "else", "if", "while", "{"}
# Options whose next word is a value, not a file.
VALUED = {"grep": {"-e", "-f", "-m", "-A", "-B", "-C", "--regexp", "--file"},
          "rg": {"-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "--regexp", "--file", "--glob", "--type"},
          "sed": {"-e", "-f"}, "awk": {"-f", "-F", "-v"}, "jq": {"-f"}, "cut": {"-d", "-f", "-c", "-b"}}
# Readers whose first plain word is a pattern or program unless one of these options gave it.
SCRIPTED = {"grep": ("-e", "-f", "--regexp", "--file"), "egrep": ("-e", "-f", "--regexp", "--file"),
            "rg": ("-e", "-f", "--regexp", "--file"), "sed": ("-e", "-f"), "awk": ("-f",), "jq": ("-f",)}
HEREDOC = re.compile(r"(<<-?[ \t]*(['\"]?)(\w+)\2[^\n]*)\n.*?^[ \t]*\3[ \t]*$", re.S | re.M)
JS_CMD = re.compile(r"""\bcmd\s*:\s*(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')""")
LISTER = re.compile(r"(?<![\w.-])(ls|find|tree|wc|stat|du|file|fd)(?![\w.-])")
BOUND = re.compile(r"(?<![\w.-])(head|tail)(?![\w.-])|sed\s+-n|\bgrep\b|\brg\b")
RANK = {"not_touched": 0, "listed_only": 1, "attempted": 2, "failed": 3, "read": 4}
SEMANTICS = {"pi": "input excludes cache reads and writes", "claude": "input excludes cache reads and writes",
             "codex-events": "input includes cached input", "codex-rollout": "input includes cached input"}
TRUNC = re.compile(r"(?i)\btruncated\b|\[showing lines|\(truncated\)|more lines? (?:in file|not shown)")


def _text(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return "\n".join(_text(x.get("text") if isinstance(x, dict) else x) for x in c)
    return "" if c is None else str(c)


def _commands(tool, raw):
    """The shell command lines inside a tool call's input, each with its starting directory; empty if none can be found."""
    if raw.lstrip().startswith("{"):
        try:
            a = json.loads(raw)
            cmd = a.get("cmd") or a.get("command")
            cmd = shlex.join(map(str, cmd)) if isinstance(cmd, list) else cmd
            return [(cmd, str(a.get("workdir") or ""))] if isinstance(cmd, str) else []
        except ValueError:
            pass
    if tool == "exec" and "exec_command" in raw:
        return [(re.sub(r"\\(.)", lambda m: "\n" if m[1] == "n" else m[1], q[1:-1]), "") for q in JS_CMD.findall(raw)]
    return [(raw, "")]


def _parts(cmd):
    """Split at | && || ; & newline and parentheses -> [(separator before, words, words read by <)]; ValueError if unparsable."""
    lex = shlex.shlex(HEREDOC.sub(r"\1", cmd), posix=True, punctuation_chars="();<>|&\n")
    lex.whitespace, lex.whitespace_split, lex.commenters = " \t\r", True, ""
    out, words, inputs, sep, redirect, comment = [], [], [], "", None, False
    for t in lex:
        punct = bool(t) and not t.strip("();<>|&\n")
        if comment and "\n" not in t:
            continue
        comment = False
        if punct and ("<" in t or ">" in t):
            redirect = t
        elif punct:
            out.append((sep, words, inputs))
            words, inputs, sep, redirect = [], [], t, None
        elif redirect:
            if redirect == "<":
                inputs.append(t)
            redirect = None
        elif t.startswith("#"):
            comment = True
        else:
            words.append(t)
    out.append((sep, words, inputs))
    return out


def _resolve(word, cwd):
    """-> (path, sure). After a cd to somewhere unknown a relative path cannot be placed."""
    if word.startswith("/"):
        return posixpath.normpath(word), True
    return posixpath.normpath(posixpath.join(cwd or "", word)), cwd is not None


def _shell(cmd, cwd, depth=0):
    """-> (reads [(word, path, sure)], mentioned paths, has a reader). ValueError if the command cannot be parsed."""
    reads, mentions, reader, stack = [], [], False, []
    for sep, words, inputs in _parts(cmd):
        for ch in sep:
            if ch == "(":
                stack.append(cwd)
            elif ch == ")" and stack:
                cwd = stack.pop()
        while words and (words[0] in WRAPPERS or re.match(r"\w+=|-|\d+[smhd]?$", words[0])):
            words = words[1:]
        if not words:
            continue
        name, args = posixpath.basename(words[0]), words[1:]
        if name == "cd":
            d = args[-1] if args else "~"
            path, sure = _resolve(d, cwd)
            cwd = path if sure and not d.startswith(("-", "~")) and "$" not in d else None
            continue
        if name in SHELLS and depth < 3:
            flag = next((i for i, a in enumerate(args) if re.fullmatch(r"-\w*c", a)), None)
            if flag is not None and flag + 1 < len(args):
                r, m, has = _shell(args[flag + 1], cwd, depth + 1)
                reads, mentions, reader = reads + r, mentions + m, reader or has
                continue
        mentions += [_resolve(w, cwd)[0] for w in args + inputs]
        in_place = name == "sed" and any(re.match(r"-[a-zA-Z]*i|--in-place", a) for a in args)
        if name not in READERS or in_place:
            continue
        reader = True
        files, script, skip = [], name in SCRIPTED, False
        for a in args:
            if skip:
                skip = False
            elif a.startswith("-") and len(a) > 1:
                opt = a if a.startswith("--") else "-" + a[-1]
                skip = opt in VALUED.get("grep" if name == "egrep" else name, ())
                if opt.split("=")[0] in SCRIPTED.get(name, ()):
                    script = False
                if name == "jq" and a in ("--arg", "--argjson"):
                    files.append(None)  # marks two value words to drop
            else:
                files.append(a)
        while None in files:
            i = files.index(None)
            del files[i:i + 3]
        reads += [(w, *_resolve(w, cwd)) for w in files[1 if script else 0:] + inputs]
    return reads, mentions, reader


def _exit_failed(out):
    """Codex rollout outputs carry the exit code in a JSON wrapper or in the header before "Output:"."""
    text = _text(out)
    try:
        return json.loads(text)["metadata"]["exit_code"] != 0
    except (ValueError, KeyError, TypeError):
        head = text.split("Output:", 1)[0]
        return bool(re.search(r"(?m)^(?:Process exited with code|Exit code:) [1-9]|^Script (?:failed|error)", head))


def _calls_and_usage(path):
    """-> (calls, usage, formats, sha, malformed). A call: tool, command, path, out, error (None: no result), bounded."""
    calls, pending, fmts, seen_ids = [], {}, set(), set()
    tok = {}
    req = [0]
    reqs_known = [False]
    no_usage, open_turns, uncovered, bad = 0, 0, set(), 0

    def add(k, v):
        if isinstance(v, (int, float)):
            tok[k] = tok.get(k, 0) + int(v)

    def start(cid, tool, cmd, bounded=False, target=None):
        c = {"tool": tool, "command": cmd, "path": target, "out": "", "bounded": bounded, "error": None}
        calls.append(c)
        pending[cid] = c

    def finish(cid, out, trunc=False, error=False):
        c = pending.get(cid)
        if c is not None:
            c["out"] = out
            c["trunc_flag"] = trunc
            c["error"] = bool(error)

    h = hashlib.sha256()
    with open(path, "rb") as f:
        for raw in f:
            h.update(raw)
            if not raw.strip():
                continue
            try:
                e = json.loads(raw)
            except ValueError:
                e = None
            if not isinstance(e, dict):
                bad += 1
                continue
            t, p = e.get("type"), e.get("payload") if isinstance(e.get("payload"), dict) else {}
            if t == "tool_execution_start":
                fmts.add("pi")
                a = e.get("args") or {}
                start(e.get("toolCallId"), str(e.get("toolName")).lower(), a.get("path") or a.get("command") or json.dumps(a),
                      target=a.get("path"))
            elif t == "tool_execution_end":
                r = e.get("result") if isinstance(e.get("result"), dict) else {}
                sc = r.get("structuredContent")
                finish(e.get("toolCallId"), _text(r.get("content")), isinstance(sc, dict) and sc.get("truncated") is True,
                       e.get("isError") or r.get("isError"))
            elif t == "turn_start":
                fmts.add("pi")
                open_turns += 1
            elif t == "turn_end":
                fmts.add("pi")
                u = (e.get("message") or {}).get("usage")
                reqs_known[0] = True
                req[0] += 1
                open_turns -= 1
                if not isinstance(u, dict):
                    no_usage += 1
                else:
                    for k, n in (("input", "input"), ("output", "output"), ("cache_read", "cacheRead"), ("cache_write", "cacheWrite")):
                        add(k, u.get(n))
            elif t == "assistant" and isinstance(e.get("message"), dict):
                fmts.add("claude")
                m = e["message"]
                if m.get("id") not in seen_ids:
                    uncovered.add(m.get("id"))
                seen_ids.add(m.get("id"))
                for b in m.get("content") if isinstance(m.get("content"), list) else []:
                    if isinstance(b, dict) and b.get("type") == "tool_use":
                        i = b.get("input") or {}
                        cmd = i.get("file_path") or i.get("command") or " ".join(str(i.get(k)) for k in ("path", "pattern") if i.get(k)) or json.dumps(i)
                        start(b.get("id"), str(b.get("name")).lower(), cmd, bool(i.get("limit") or i.get("offset")),
                              i.get("file_path") or i.get("path"))
            elif t == "user" and isinstance(e.get("message"), dict) and isinstance(e["message"].get("content"), list):
                fmts.add("claude")
                for b in e["message"]["content"]:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        finish(b.get("tool_use_id"), _text(b.get("content")), error=b.get("is_error"))
            elif t == "result" and isinstance(e.get("usage"), dict):
                fmts.add("claude")
                uncovered.clear()
                u = e["usage"]
                for k, n in (("input", "input_tokens"), ("output", "output_tokens"), ("cache_read", "cache_read_input_tokens"), ("cache_write", "cache_creation_input_tokens")):
                    add(k, u.get(n))
                add("reasoning", (u.get("output_tokens_details") or {}).get("thinking_tokens"))
            elif t in ("item.started", "item.completed") and isinstance(e.get("item"), dict):
                fmts.add("codex-events")
                it = e["item"]
                if it.get("type") == "command_execution":
                    cid, cmd = ("item", it.get("id")), it.get("command") or ""
                    if t == "item.started":
                        start(cid, "command_execution", cmd)
                    else:
                        if cid not in pending:
                            start(cid, "command_execution", cmd)
                        pending[cid]["command"] = cmd
                        finish(cid, it.get("aggregated_output") or "",
                               error=it.get("exit_code") not in (0, None) or it.get("status") == "failed")
                        del pending[cid]  # item ids repeat across turns
            elif t == "turn.started":
                fmts.add("codex-events")
                open_turns += 1
            elif t == "turn.completed":
                fmts.add("codex-events")
                open_turns -= 1
                u = e.get("usage")
                if not isinstance(u, dict):
                    open_turns += 1
                    u = {}
                for k, n in (("input", "input_tokens"), ("output", "output_tokens"), ("cache_read", "cached_input_tokens"), ("reasoning", "reasoning_output_tokens")):
                    add(k, u.get(n))
            elif t == "response_item":
                pt = p.get("type")
                if pt == "custom_tool_call":
                    fmts.add("codex-rollout")
                    start(p.get("call_id"), str(p.get("name")).lower(), str(p.get("input") or ""))
                elif pt == "function_call":
                    fmts.add("codex-rollout")
                    start(p.get("call_id"), str(p.get("name")).lower(), str(p.get("arguments") or ""))
                elif pt in ("custom_tool_call_output", "function_call_output"):
                    finish(p.get("call_id"), _text(p.get("output")),
                           error=p.get("success") is False or _exit_failed(p.get("output")))
            elif t == "token_usage_record" and isinstance(p.get("usage"), dict):
                fmts.add("codex-rollout")
                reqs_known[0] = True
                req[0] += 1
                u = p["usage"]
                for k, n in (("input", "input_tokens"), ("output", "output_tokens"), ("cache_read", "cached_input_tokens"), ("reasoning", "reasoning_output_tokens")):
                    add(k, u.get(n))
    if "claude" in fmts:
        reqs_known[0], req[0] = True, len(seen_ids - {None})
        no_usage = len(uncovered - {None})
    requests = req[0] if reqs_known[0] else None
    # A rollout only shows requests that have a usage record, so what is missing there cannot be counted.
    without = None if requests is None or "codex-rollout" in fmts else no_usage
    partial = bool(no_usage or open_turns > 0 or not tok)
    if not partial and without is None and "codex-events" not in fmts:
        partial = None
    usage = {"requests": requests, "requests_without_usage": without, "partial": partial, "tokens": tok}
    return calls, usage, sorted(fmts), h.hexdigest(), bad


def _pat(rel, root_name):
    """A path as the trace would write it: <root>/<rel>, or <rel> relative to the root; never another folder's same name."""
    r = re.escape(rel)
    return re.compile(r"(?<![\w.-])" + re.escape(root_name) + "/" + r + r"(?![\w.-])|(?<![\w./-])(?:\./)?" + r + r"(?![\w.-])")


def build_report(events, input_root, named=()):
    root = os.path.abspath(input_root)
    rn = os.path.basename(root)
    files = {}
    for d, _, fs in os.walk(root):
        for n in fs:
            full = os.path.join(d, n)
            if os.path.isfile(full) and not os.path.islink(full):
                files[os.path.relpath(full, root).replace(os.sep, "/")] = os.path.getsize(full)
    calls, usage, fmts, sha, bad = _calls_and_usage(events)
    pats, dirpats = {}, {}
    for rel in files:
        pats[rel] = _pat(rel, rn)
        parts = rel.split("/")[:-1]
        for i in range(1, len(parts) + 1):
            dirpats.setdefault("/".join(parts[:i]), _pat("/".join(parts[:i]), rn))
    info = {rel: {"path": rel, "size": sz, "class": "not_touched", "via": [], "returned_bytes": 0, "returned_known": True,
                  "truncation_markers": 0, "bounded_by_call": False} for rel, sz in files.items()}
    unattributed, by_kind, by_tool, touching = 0, {}, {}, 0

    def rank(rec, cls):
        if RANK[cls] > RANK[rec["class"]]:
            rec["class"] = cls

    def under(p):
        """The input files a trace path names: <rel>, or anything ending in <root>/<rel>."""
        found = {p} if p in files else set()
        seg = "/" + p
        i = seg.find("/" + rn + "/")
        while i >= 0:
            if seg[i + len(rn) + 2:] in files:
                found.add(seg[i + len(rn) + 2:])
            i = seg.find("/" + rn + "/", i + 1)
        return found

    for c in calls:
        tool, cmd, out = c["tool"], c["command"], c["out"] or ""
        shell = tool in SHELL_TOOLS
        reads, mentions, unparsed, reader = [], [], "", not shell and tool in READ_TOOLS | SEARCH_TOOLS
        if shell:
            found = _commands(tool, cmd)
            unparsed = "" if found else cmd
            for line, cwd in found:
                try:
                    r, m, has = _shell(line, cwd)
                except ValueError:
                    unparsed += line + "\n"
                    continue
                reads, mentions, reader = reads + r, mentions + m, reader or has
        else:
            target = str(c["path"] or cmd)
            path = _resolve(target, "")[0]
            if reader:
                reads.append((target, path, True))
            else:
                mentions.append(path)
        reader = reader or bool(READER.search(unparsed))
        lister = bool(LISTER.search(cmd)) if shell else tool in LIST_TOOLS
        kind = "read" if reader else "list" if lister else "other"
        by_kind[kind] = by_kind.get(kind, 0) + 1
        by_tool[tool] = by_tool.get(tool, 0) + 1
        status = "attempted" if c["error"] is None else "failed" if c["error"] else "read"
        got = {}
        for word, p, sure in reads:
            for rel in under(p):
                missing = any(f"{word}: {why}" in out for why in ("No such file or directory", "Permission denied"))
                cls = "failed" if missing else status if sure else "attempted"
                got[rel] = max(cls, got.get(rel, cls), key=RANK.get)
        for rel in files:
            if unparsed and os.path.basename(rel) in unparsed and pats[rel].search(unparsed):
                got.setdefault(rel, "attempted" if READER.search(unparsed) else "listed_only")
        listed = {rel for p in mentions for rel in under(p)} - got.keys()
        trunc = int(bool(c.get("trunc_flag"))) + len(TRUNC.findall(out))
        n_read = sum(cls == "read" for cls in got.values())
        hit = bool(got or listed)
        for rel, cls in got.items():
            rec = info[rel]
            rank(rec, cls)
            rec["via"].append(tool)
            if cls != "read":
                continue
            rec["bounded_by_call"] |= bool(c["bounded"] or (shell and BOUND.search(cmd)) or tool in SEARCH_TOOLS)
            rec["truncation_markers"] += trunc
            if n_read == 1:
                rec["returned_bytes"] += len(out.encode())
            else:
                rec["returned_known"] = False
        for rel in listed:
            rank(info[rel], "listed_only")
            info[rel]["via"].append(tool + ":named")
        if n_read > 1:
            unattributed += len(out.encode())
        if not got and not listed:
            for d, dp in dirpats.items():
                if d.split("/")[-1] in cmd and dp.search(cmd):
                    for rel in files:
                        if rel.startswith(d + "/") and info[rel]["class"] == "not_touched":
                            info[rel]["class"] = "listed_only"
                            info[rel]["via"].append(tool + ":dir")
                            hit = True
        if lister and out:
            for rel in files:
                if info[rel]["class"] == "not_touched" and os.path.basename(rel) in out and pats[rel].search(out):
                    info[rel]["class"] = "listed_only"
                    info[rel]["via"].append(tool + ":in-output")
                    hit = True
        touching += hit
    for rec in info.values():
        rec["via"] = sorted(set(rec["via"]))
        if not rec["returned_known"]:
            rec["returned_bytes"] = None
        del rec["returned_known"]

    def agg(items):
        r = {"present": {"files": len(items), "bytes": sum(i["size"] for i in items)}}
        for k in ("read", "failed", "attempted", "listed_only", "not_touched"):
            sub = [i for i in items if i["class"] == k]
            r[k] = {"files": len(sub), "bytes": sum(i["size"] for i in sub)}
        r["returned_bytes_known"] = sum(i["returned_bytes"] or 0 for i in items)
        r["truncation_markers"] = sum(i["truncation_markers"] for i in items)
        return r

    names = sorted({rel.split("/")[0] if "/" in rel else "(root files)" for rel in files})
    groups = []
    for n in names:
        items = [info[rel] for rel in sorted(files) if (rel.split("/")[0] if "/" in rel else "(root files)") == n]
        groups.append({"name": n, **agg(items), "files": items})
    return {"schema": "faro-coverage/1", "note": NOTE, "events_sha256": sha, "input_root_name": rn, "formats": fmts,
            "calls": {"total": len(calls), "touching_input": touching, "by_kind": by_kind, "by_tool": by_tool},
            "malformed_lines": bad, "usage": usage, "token_semantics": {f: SEMANTICS[f] for f in fmts},
            "unattributed_returned_bytes": unattributed,
            "total": agg(list(info.values())), "groups": groups,
            "named": [info.get(n, {"path": n, "class": "absent"}) for n in named]}


def main(argv):
    a, ev, root, js, named = argv[1:], None, None, None, []
    try:
        while a:
            k, v = a[0], a[1]
            if k == "--events": ev = v
            elif k == "--input-root": root = v
            elif k == "--json": js = v
            elif k == "--file": named.append(v)
            else: raise IndexError
            a = a[2:]
    except IndexError:
        ev = None
    if not ev or not root:
        print(__doc__)
        return 2
    if not os.path.isdir(root):
        print(f"ERROR input root is not a directory")
        return 1
    try:
        rep = build_report(ev, root, named)
    except OSError as e:
        print(f"ERROR events unreadable: {e}")
        return 1
    if js:
        with open(js, "w") as f:
            json.dump(rep, f, indent=1)
    t = rep["total"]
    print(f"trace {','.join(rep['formats']) or 'unrecognised'} sha256 {rep['events_sha256'][:16]}; calls {rep['calls']['total']} "
          f"({rep['calls']['touching_input']} touch the input); malformed lines {rep['malformed_lines']}; "
          f"requests {rep['usage']['requests']} (without usage {rep['usage']['requests_without_usage']}, "
          f"usage partial {rep['usage']['partial']}); tokens {rep['usage']['tokens']}")
    for g in [*rep["groups"], {"name": "TOTAL", **t}]:
        print(f"{g['name']}: present {g['present']['files']} files {g['present']['bytes']} B | read {g['read']['files']} ({g['read']['bytes']} B) | "
              f"failed {g['failed']['files']} | attempted {g['attempted']['files']} | listed_only {g['listed_only']['files']} | not_touched {g['not_touched']['files']} ({g['not_touched']['bytes']} B) | "
              f"returned {g['returned_bytes_known']} B | truncation markers {g['truncation_markers']}")
    for n in rep["named"]:
        print(f"named {n['path']}: {n['class']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
