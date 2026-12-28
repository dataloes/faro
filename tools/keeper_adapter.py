"""One runner for every harness: keeper_adapter.py <task folder>, or --describe [harness] (docs/KEEPER.md).

Exit 0 done, 75 the harness cannot be used now, anything else failed. Standard library only.
"""

import json
import os
import re
import select
import shutil
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

import keeper_config

UNAVAILABLE = 75
# Looked for only in a harness's own error fields and on its stderr, never in what the model said.
QUOTA = re.compile(r"usage limit|rate.?limit|quota|too many requests|\b429\b|limit reached|allowance|"
                   r"credit balance|insufficient.{0,20}(credit|balance|funds)", re.I)
SIGN_IN = re.compile(r"not (logged|signed) in|(please|must) (run )?/?(log|sign).?in|unauthori[sz]ed|authenticat|"
                     r"\b401\b|invalid api key|no api key|oauth token", re.I)
# The harness was told to go on in a session it does not have: cut off before it saved one.
NO_SESSION = re.compile(r"no (conversation|session) found|"
                        r"(conversation|session)\b[^.\n]{0,60}\b(not found|does not exist|could not be found)", re.I)
BAD_LEVEL = re.compile(r"(invalid|unsupported|unknown).{0,30}(effort|thinking level)|"
                       r"(effort|thinking level).{0,40}(not supported|not available|invalid)", re.I)


def _dict(value):
    return value if isinstance(value, dict) else {}


# Start and go on: (context) -> arguments. A context has folder, prompt_file, prompt, model, level, full, extra,
# vision, session (None when fresh) and cwd.

def _claude(c):
    session = ["--resume", c["session"]] if c["session"] else ["--session-id", str(uuid.uuid4())]
    return ["-p", *c["extra"], "--output-format", "stream-json", "--verbose", *session, "--model", c["model"],
            *(["--effort", c["level"]] if c["level"] else []), "--safe-mode", "--strict-mcp-config",
            "--permission-mode", "bypassPermissions" if c["full"] else "acceptEdits",
            "--add-dir", c["vision"], c["folder"]]  # takes all that follows, so it is last


def _pi(c):
    return [*c["extra"], "--mode", "json", "--session-dir", str(Path(c["cwd"]) / "session"), "--model", c["model"],
            *(["--thinking", c["level"]] if c["level"] else []), *(["--continue"] if c["session"] else []),
            "--", c["prompt"]]


def _muse(c):
    going_on = ["--session-id", c["session"]] if c["session"] else []
    if c["session"] and c["cwd"] != c["folder"]:
        going_on.append("--allow-workspace-switch")
    return ["exec", *c["extra"], "--model", c["model"], *(["--reasoning-effort", c["level"]] if c["level"] else []),
            "--contributor-mode", "off", "--workspace", c["folder"], "--json", "--prompt-file", c["prompt_file"],
            *(["--yolo"] if c["full"] else ["--approval-mode", "never"]), *going_on]


def _grok(c):
    session = ["--resume", c["session"]] if c["session"] else ["--session-id", str(uuid.uuid4())]
    return [*c["extra"], "--prompt-file", c["prompt_file"], "-m", c["model"],
            *(["--effort", c["level"]] if c["level"] else []), "--output-format", "stream-json", *session,
            *(["--always-approve"] if c["full"] else ["--permission-mode", "acceptEdits"])]


def _agy(c):
    return [*c["extra"], "--no-server", "--model", c["model"], *(["--effort", c["level"]] if c["level"] else []),
            "--output-format", "stream-json", *(["--conversation", c["session"]] if c["session"] else []),
            *(["--dangerously-skip-permissions"] if c["full"] else ["--mode", "accept-edits"]),
            "--add-dir", c["vision"], "--add-dir", c["folder"], "--print", c["prompt"]]


# Reading one line of output into what was seen.

def _read_claude(line, seen):
    kind = line.get("type")
    if kind == "system" and line.get("subtype") == "init":
        seen.update(session=line.get("session_id"), model=line.get("model"),
                    version=line.get("claude_code_version"), key=line.get("apiKeySource"))
    elif kind == "rate_limit_event":
        info = _dict(line.get("rate_limit_info"))
        if info.get("status") == "rejected":
            seen["errors"].append("rate limit reached")
            if isinstance(info.get("resetsAt"), (int, float)):
                seen["retry_at"] = datetime.fromtimestamp(info["resetsAt"], timezone.utc).isoformat()
    elif kind == "result":
        seen.update(ended=True, usage=line.get("usage"), failed=line.get("is_error") is not False)
        if seen["failed"]:
            seen["errors"] += [str(e) for e in [line.get("api_error_status"), line.get("result"),
                                                *(line.get("errors") or [])] if e]


def _read_pi(line, seen):
    kind, message = line.get("type"), _dict(line.get("message"))
    if kind == "session":
        seen["session"] = line.get("id")
    elif kind == "message_end" and message.get("role") == "assistant":
        seen["session"] = seen["session"] or "latest"
        if message.get("model"):
            seen["model"] = "/".join(filter(None, (message.get("provider"), message["model"])))
        seen["turns"] += 1
        usage = {k: v for k, v in _dict(message.get("usage")).items() if type(v) is int}
        if usage:
            total = seen["usage"] or {}
            seen["usage"] = {**total, **{k: total.get(k, 0) + v for k, v in usage.items()}}
        else:
            seen["silent"] += 1
        seen["failed"] = message.get("stopReason") in ("error", "aborted")
        if seen["failed"]:
            seen["errors"].append(str(message.get("errorMessage") or message["stopReason"]))
    elif kind == "auto_retry_end":
        seen["failed"] = not line.get("success")
        if seen["failed"] and line.get("finalError"):
            seen["errors"].append(str(line["finalError"]))


def _read_muse(line, seen):
    if line.get("kind") == "session":
        seen["session"] = line.get("id")
    payload = _dict(line.get("payload"))
    models = payload.get("models")
    if isinstance(models, (list, dict)) and models:
        first = next(iter(models))
        seen["model"] = _dict(first).get("model") or _dict(first).get("id") or (first if isinstance(first, str) else None)
    seen["effort"] = payload.get("reasoning_effort") or seen["effort"]
    if payload.get("calls") is not None:
        seen["usage"] = {"calls": payload["calls"]}
        for one in filter(None, map(_dict, models if isinstance(models, list) else [])):
            for name, value in one.items():
                if name.endswith("_tokens") and type(value) is int:
                    seen["usage"][name] = seen["usage"].get(name, 0) + value
    if str(line.get("payload_type", "")).startswith("run.terminal."):
        seen.update(ended=True, failed=payload.get("terminal") != "completed")
        if seen["failed"]:
            seen["errors"] += [str(payload[k]) for k in ("terminal", "error", "message") if payload.get(k)]


def _read_grok(line, seen):
    seen["session"] = line.get("session_id") or seen["session"]
    if line.get("type") == "error":
        seen["errors"] += [str(line[k]) for k in ("error", "message") if line.get(k)]


def _read_agy(line, seen):
    kind = line.get("event")
    data = line[kind] if isinstance(line.get(kind), dict) else line
    seen["session"] = data.get("conversation_id") or line.get("conversation_id") or seen["session"]
    if kind == "init":
        seen["model"] = data.get("model")
    elif kind == "result":
        seen.update(ended=True, usage=data.get("usage"), failed=data.get("status") != "SUCCESS")
        if data.get("error"):
            seen["errors"].append(str(data["error"]))


# levels None: the program does not list them. ends: success needs the program's own closing event.
TABLE = {
    "Claude Code": {
        "program": "claude", "args": _claude, "read": _read_claude, "ends": True,
        "levels": ["low", "medium", "high", "xhigh", "max"],
        "withhold": r"^ANTHROPIC_|^CLAUDE_CODE_USE_|^AWS_BEARER_TOKEN",
        "sign_in": ["auth", "status"],
        "reports": {"model": True, "level": False, "usage": True, "reset_time": True}},
    "Pi": {
        "program": "pi", "args": _pi, "read": _read_pi, "ends": False, "full_only": True,
        "levels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        "withhold": r"(_API_KEY|_TOKEN|_BASE_URL|_ENDPOINT)$|^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE)",
        "reports": {"model": True, "level": False, "usage": True, "reset_time": False}},
    "Muse Code": {
        "program": "muse", "args": _muse, "read": _read_muse, "ends": True, "confined": True,
        "levels": ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        "withhold": r"^(META|MUSE)_.*(KEY|TOKEN|URL)",
        "reports": {"model": True, "level": False, "usage": True, "reset_time": False}},
    "Grok CLI": {
        "program": "grok", "args": _grok, "read": _read_grok, "ends": False, "levels": None, "confined": True,
        "cwd_only": True,  # it refuses any other folder, so a session of another folder cannot be continued
        "withhold": r"^(XAI|GROK)_.*(KEY|TOKEN|URL)", "env": {"GROK_DISABLE_AUTOUPDATER": "1"},
        "reports": {"model": None, "level": None, "usage": None, "reset_time": None}},
    "Antigravity CLI": {
        "program": "agy", "args": _agy, "read": _read_agy, "ends": True,
        "levels": ["none", "low", "medium", "high", "xhigh", "max"],
        "withhold": r"^(GEMINI|GOOGLE|ANTIGRAVITY)_.*(KEY|TOKEN|URL|CREDENTIALS|VERTEXAI)",
        "reports": {"model": True, "level": False, "usage": True, "reset_time": False}},
}


def _write(path, data):
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temp, path)


def _load(path):
    try:
        return _dict(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}


def _environment(row, cost):
    env = dict(os.environ)
    if cost != "api":
        env = {k: v for k, v in env.items() if not re.search(row["withhold"], k)}
    if row["program"] != "claude":
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)  # a Claude sign-in is for Claude Code alone, paid by use or not
    return {**env, **row.get("env", {})}


def _lines(process):
    """The harness's output lines until it ends, even if something it left running still holds the pipe."""
    out = process.stdout.fileno()
    ended, end = os.pipe()
    threading.Thread(target=lambda: (process.wait(), os.close(end)), daemon=True).start()
    rest = b""
    while True:
        ready = select.select([out, ended], [], [])[0]
        if out not in ready:
            break
        chunk = os.read(out, 65536)
        if not chunk:
            break
        *lines, rest = (rest + chunk).split(b"\n")
        yield from lines
    os.close(ended)
    if rest:
        yield rest


def _restore(folder):
    """Bring the latest set-aside out/ of this task back. An out/ that already has files is newer."""
    attempts = [p for p in (folder / "attempts").glob("*") if p.name.isdigit() and (p / "out").is_dir()]
    if attempts and not any((folder / "out").iterdir()):
        latest = max(attempts, key=lambda p: int(p.name))
        shutil.copytree(latest / "out", folder / "out", symlinks=True, dirs_exist_ok=True)


def _clean(text):
    """A harness's line as it may be recorded: one line, short, no accounts."""
    return re.sub(r"\S+@\S+\.\w+", "<account>", " ".join(text.split()))[:300]


def run(folder: Path, lost=None) -> int:
    """lost: the continuation of a second try, after the harness no longer had the earlier session."""
    folder = folder.resolve()
    task = _load(folder / "task.json")
    harness = task.get("harness")

    def stop(why, reason):
        _write(folder / "result.json", {"reason": reason, "why": why, "continuation": None})
        return UNAVAILABLE

    try:
        settings = keeper_config.load()["adapters"].get(harness, {})
    except keeper_config.ConfigError as error:
        return stop("settings", str(error))
    if "command" in settings:
        command = [*settings["command"], str(folder)]
        try:
            os.execvp(command[0], command)
        except OSError:
            return stop("missing", f"The adapter command for {harness} could not be started: {command[0]}.")
    row = TABLE.get(harness)
    if row is None:
        return stop("no_adapter",
                    f"There is no adapter for {harness}; give it a command in keeper.json under adapters.")
    program = shutil.which(row["program"])
    if not program:
        return stop("missing", f"{harness} is not installed: '{row['program']}' is not on PATH.")
    level = task.get("effort") if task.get("effort") != "unset" else None
    if level and row["levels"] and level not in row["levels"]:
        return stop("level", f"{harness} does not offer the level '{level}'; it offers {', '.join(row['levels'])}.")
    full = settings.get("full_access", False)
    if row.get("full_only") and not full:
        return stop("access", f'{harness} only works with full access: add '
                    f'"adapters": {{"{harness}": {{"full_access": true}}}} to keeper.json.')

    session_file = folder / "session.json"
    own = _load(session_file)
    earlier = own or (_load(Path(task["continue_dir"]) / "session.json") if task.get("continue_dir") else {})
    if lost:
        own = earlier = {}
    going_on = earlier.get("harness") == harness and Path(earlier.get("cwd") or "").is_dir()
    elsewhere = going_on and row.get("cwd_only") and earlier["cwd"] != str(folder)
    going_on = going_on and not elsewhere
    # A session is found again from the folder it began in; Muse is told about a new one instead.
    cwd = earlier["cwd"] if going_on else str(folder)

    (folder / "out").mkdir(exist_ok=True)
    brief = (folder / "brief.md").read_text(encoding="utf-8")
    vision = task.get("vision_dir") or str(folder)
    if row.get("confined") and Path(vision).is_dir() and vision != str(folder):
        shutil.copytree(vision, folder / "vision", dirs_exist_ok=True)
        brief = brief.replace(vision, "vision")
    lines = [f"Your task folder is {folder}: every path below is relative to it, and you write nothing anywhere else."]
    if going_on and own:
        _restore(folder)
        why = own.get("stopped") or "it was cut off before it ended"
        lines.append(f"You go on with this task. You stopped because {why.rstrip('.')}. "
                     "What you had written is back in out/.")
    elif going_on:
        lines.append("This is a new task in the session where you did earlier work.")
    prompt = "\n".join(lines) + "\n\n" + brief
    prompt_file = folder / "prompt.txt"
    prompt_file.write_text(prompt, encoding="utf-8")

    context = {"folder": str(folder), "cwd": cwd, "prompt": prompt, "prompt_file": str(prompt_file),
               "model": task.get("model"), "level": level, "full": full, "extra": settings.get("args", []),
               "vision": vision, "session": earlier.get("session") if going_on else None}
    continuation = lost or {"kind": "new", "earlier": None, "reason": None}
    if context["session"]:
        continuation = {"kind": "native", "earlier": context["session"], "reason": None}
    elif not lost and not going_on and earlier.get("harness") == harness and earlier.get("session"):
        continuation = {"kind": "fresh", "earlier": earlier["session"],
                        "reason": f"{harness} works only in its folder, and the earlier session began in another."
                        if elsewhere else "The folder the earlier session began in is gone."}
    seen = {"turns": 0, "silent": 0, "session": None, "model": None, "effort": None, "version": None,
            "usage": None, "key": None, "ended": False, "failed": False, "errors": [], "retry_at": None}
    record = {"harness": harness, "session": context["session"], "cwd": cwd}
    if going_on:
        _write(session_file, record)
    paid_key = False
    # On record before the harness starts, so an attempt that is cut off still says how it began.
    _write(folder / "result.json", {"reason": None, "why": None, "continuation": continuation})
    with open(folder / "harness.jsonl", "wb") as log, open(folder / "harness.stderr", "w+b") as errors, \
            open(prompt_file, "rb") as stdin:
        try:
            process = subprocess.Popen([program, *row["args"](context)], cwd=cwd, stdout=subprocess.PIPE,
                                       stderr=errors, env=_environment(row, task.get("cost")),
                                       stdin=stdin if row["program"] == "claude" else subprocess.DEVNULL)
        except OSError as error:
            return stop("missing", f"{harness} could not be started: {error.strerror}.")
        for raw in _lines(process):
            log.write(raw + b"\n")
            log.flush()
            try:
                line = json.loads(raw)
            except (ValueError, RecursionError):
                continue
            if not isinstance(line, dict):
                continue
            row["read"](line, seen)
            if seen["session"] and seen["session"] != record["session"]:
                record["session"] = seen["session"]
                _write(session_file, record)
            if not paid_key and task.get("cost") != "api" and seen["key"] not in (None, "none"):
                paid_key = True
                process.terminate()
        code = process.wait()
        errors.seek(0)
        stderr = errors.read().decode("utf-8", "replace")

    # Pi does not say that a session is gone: --continue quietly starts another one.
    if harness == "Pi" and context["session"] not in (None, "latest", seen["session"]) and seen["session"]:
        continuation = {"kind": "fresh", "earlier": context["session"],
                        "reason": "Pi started a session with another id."}
    result = {"reason": None, "why": None, "continuation": continuation,
              "observed": {"model": seen["model"], "effort": seen["effort"], "harness_version": seen["version"]}
              if seen["model"] or seen["version"] else None,
              "usage": seen["usage"],
              "usage_source": None if seen["usage"] is None else f"{harness} output"
              + (", summed over its turns" if harness == "Pi" else ""),
              "session": {"id": record["session"]} if record["session"] else {}}
    if seen["silent"]:
        result["usage_note"] = f"{seen['silent']} of {seen['turns']} turns reported no usage"
    status = 0
    if paid_key:
        status, result["why"] = UNAVAILABLE, "paid_key"
        result["reason"] = f"{harness} reports that an API key is in use; this entry may only use your signed-in plan."
    elif code != 0 or seen["failed"] or (row["ends"] and not seen["ended"]):
        said = "\n".join([*seen["errors"], stderr])
        if context["session"] and NO_SESSION.search(said):
            session_file.unlink(missing_ok=True)
            for suffix in ("jsonl", "stderr"):
                os.replace(folder / f"harness.{suffix}", folder / f"harness.1.{suffix}")
            line = next(text for text in said.splitlines() if NO_SESSION.search(text))
            return run(folder, lost={"kind": "fresh", "earlier": context["session"], "reason": _clean(line)})
        status = UNAVAILABLE
        if QUOTA.search(said):
            result["why"] = "quota"
            result["reason"] = f"{harness} says its quota or rate limit is used up."
            if seen["retry_at"]:
                result["retry_at"] = seen["retry_at"]
        elif SIGN_IN.search(said):
            result["why"] = "sign_in"
            result["reason"] = f"{harness} is not signed in, or the sign-in was refused."
        elif level and BAD_LEVEL.search(said):
            result["why"] = "level"
            result["reason"] = f"{harness} does not offer the level '{level}' for this model."
        else:
            status, result["why"] = 1, "error"
            last = next((text for text in reversed([*stderr.splitlines(), *seen["errors"]]) if text.strip()), "")
            last = _clean(last)
            result["reason"] = f"{harness}: {last}" if last else f"{harness} ended without finishing (exit {code})."
    _write(folder / "result.json", result)
    if record["session"]:
        _write(session_file, {**record, **({"stopped": result["reason"]} if status else {})})
    return status


def _ask(command, env):
    try:
        return subprocess.run(command, env=env, capture_output=True, text=True, errors="replace",
                              stdin=subprocess.DEVNULL)
    except OSError:
        return None


def describe(harness: str, settings: dict) -> dict:
    """What an adapter can do here. None means it cannot tell. No model is called."""
    own = settings.get(harness, {}).get("command")
    row = None if own else TABLE.get(harness)
    facts = {"schema": "faro-adapter/1", "harness": harness, "present": False, "version": None, "signed_in": None,
             "levels": None, "resume": None, "access": None,
             "reports": dict.fromkeys(("model", "level", "usage", "reset_time"))}
    if row is None:
        facts["present"] = bool(own and shutil.which(own[0]))
        return facts
    facts.update(levels=row["levels"], resume=True, reports=row["reports"],
                 access=["full"] if row.get("full_only") else ["edits", "full"])
    program = shutil.which(row["program"])
    if not program:
        return facts
    env = _environment(row, None)
    done = _ask([program, "--version"], env)
    found = done and re.search(r"\d+\.\d+(\.\d+)?", done.stdout)
    facts.update(present=True, version=found.group() if found else None)
    if "sign_in" in row:
        done = _ask([program, *row["sign_in"]], env)
        try:
            state = _dict(json.loads(done.stdout)).get("loggedIn")  # nothing else of it is kept
        except (AttributeError, ValueError):
            state = None
        facts["signed_in"] = state if isinstance(state, bool) else None
    return facts


def main(argv) -> int:
    if argv[:1] == ["--describe"] and len(argv) <= 2:
        try:
            settings = keeper_config.load()["adapters"]
        except keeper_config.ConfigError as error:
            print(error, file=sys.stderr)
            return 1
        for harness in argv[1:] or dict.fromkeys([*TABLE, *settings]):
            print(json.dumps(describe(harness, settings)))
        return 0
    if len(argv) != 1 or argv[0].startswith("-"):
        print("usage: keeper_adapter.py <task folder> | --describe [harness]", file=sys.stderr)
        return 2
    return run(Path(argv[0]))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
