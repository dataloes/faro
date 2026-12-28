"""FARO Lens: running a graph. A run is a folder; the site's runner starts the harness (docs/LENS.md)."""

import fcntl
import hashlib
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import threading
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from lens_graph import assigned_ids, check_graph, tasks

UNAVAILABLE_EXIT = 75
OWNER_WAIT = "waiting for the owner"
SCHEMA = "faro-run/1"
TASK_PROCESS = Path(__file__).with_name("lens_task.py")
SETTLED = {"done", "failed", "unavailable", "blocked", "stopped"}
STOPPED = "Stopped by you."
CUT = "It was cut off before it ended."
# Who a seat is. It is frozen with the run; whether it can work is asked of today's roster.
IDENTITY = ("seat", "label", "model", "harness", "effort", "route", "cost", "training")
# What one attempt leaves in its task folder. session.json is the task's, not the attempt's.
ATTEMPT = ("record.json", "brief.md", "prompt.txt", "out", "result.json", "exit.json", "harness.jsonl",
           "harness.stderr", "harness.1.jsonl", "harness.1.stderr")
# What a shutdown or an outside kill sends. A crash (SIGSEGV, SIGABRT) is the task's own failure.
CUT_SIGNALS = {signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGKILL}


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, data):
    temp = path.with_name(path.name + ".tmp")
    with open(temp, "w", encoding="utf-8") as file:
        file.write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        file.flush()
        os.fsync(file.fileno())
    os.replace(temp, path)


def note(out, event, **fields):
    """One line of the run's history. A single write, so a killed engine leaves whole lines."""
    line = {"at": now(), "event": event, "task": None, "attempt": None, "state": None, "note": None, **fields}
    with open(Path(out) / "history.jsonl", "ab", buffering=0) as file:
        file.write((json.dumps(line, ensure_ascii=False) + "\n").encode())
        os.fsync(file.fileno())


def _keep_record(folder, record):
    """What the latest attempt came to; a record that is up for a new one must not overwrite it."""
    if record.get("started_at"):
        write_json(folder / "record.json", record)


def _save(out, records, key, changed):
    _keep_record(out / "tasks" / key, records[key])
    write_json(out / "tasks" / key / "task.json", records[key])
    if changed:
        changed(records)


def _hash(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _collect(folder, item):
    """The files of one artifact in a task's out/, as ([(relative name, real path)], problem or None)."""
    root = folder.resolve() / "out"
    files = []

    def walk(path, name, above):
        real = path.resolve()
        if not real.is_relative_to(root):
            raise ValueError(f"'{name}' is a link that leads outside out/.")
        if real.is_dir() and real not in above:
            for child in sorted(path.iterdir()):
                walk(child, f"{name}/{child.name}", above | {real})
        elif real.is_file():
            files.append((name, real))

    start = folder / "out" / item
    try:
        walk(start, str(PurePosixPath(item)), frozenset())
    except ValueError as error:
        return [], str(error)
    except (OSError, RuntimeError) as error:
        return [], f"'{item}' could not be read: {error}"
    if not files or start.is_dir() != item.endswith("/"):
        return [], f"Ended without '{item}'."
    return files, None


def _outputs(folder, produces):
    """What was delivered of the declared artifacts, and what is wrong with the rest."""
    outputs, problems = [], []
    for item in produces:
        files, problem = _collect(folder, item)
        problems += [problem] if problem else []
        outputs += [{"path": name, "sha256": _hash(path), "size": path.stat().st_size} for name, path in files]
    return outputs, " ".join(problems) or None


def _settled(records, node):
    return all(record["state"] in SETTLED for record in records.values() if record["node"] == node)


def _ready(records, record):
    return all(_settled(records, node) for node in record["needs"])


def cut_off(records) -> bool:
    """Something was running, or could have started and did not."""
    return any(r["state"] == "running" or r["state"] == "waiting" and not r["by"] and _ready(records, r)
               for r in records.values())


def _hand_over(out, records, key):
    """Rebuild the task's in/ from what is done, note what is missing, and write brief.md."""
    record = records[key]
    folder = out / "tasks" / key
    shutil.rmtree(folder / "in", ignore_errors=True)
    inputs, missing = [], []
    for node, wanted in record["needs"].items():
        for other_key, other in records.items():
            if other["node"] != node:
                continue
            gap = {"node": node, "seat": other["seat"], "state": other["state"], "reason": other["reason"]}
            if other["state"] != "done":
                missing.append(gap)
                continue
            for item in wanted:
                files, problem = _collect(out / "tasks" / other_key, item)
                if problem:
                    missing.append({**gap, "reason": problem})
                for name, path in files:
                    target = folder / "in" / node / other["seat"] / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(path, target)
                    inputs.append({"node": node, "seat": other["seat"], "path": name, "sha256": _hash(target)})
    record["inputs"], record["missing"] = inputs, missing

    run = _read(out / "run.json")
    lines = [record["brief"], "", f"The shared vision is in {record['vision_dir']}:",
             *(f"- {item['path']}" for item in run["vision"])]
    if inputs:
        lines += ["", "Handed to you, as in/<from which work>/<from whom>/<file>:",
                  *(f"- in/{i['node']}/{i['seat']}/{i['path']}" for i in inputs)]
    if missing:
        lines += ["", "You did not get:",
                  *(f"- {m['node']} from {m['seat']}: {m['state']}, {m['reason'] or 'no reason given'}"
                    for m in missing)]
    lines += ["", "Write into out/:", *(f"- out/{item}" for item in record["produces"])]
    if record.get("note"):
        lines += ["", record["note"]]
    (folder / "brief.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def _settle(out, records, changed):
    # Records are in dependency order, so one pass carries "blocked" all the way down.
    for key, record in records.items():
        if record["state"] not in ("waiting", OWNER_WAIT):
            continue
        folder = out / "tasks" / key
        ready = _ready(records, record)
        if record["by"]:
            outputs, problem = _outputs(folder, record["produces"])
            if not problem:
                if ready:
                    _hand_over(out, records, key)
                record.update(state="done", reason=None, outputs=outputs, ended_at=now())
                _save(out, records, key, changed)
                continue
        for node in record["needs"]:
            seats = [other for other in records.values() if other["node"] == node]
            if (_settled(records, node) and not seats[0]["optional"]
                    and not any(seat["state"] == "done" for seat in seats)):
                record.update(state="blocked", reason=f"No seat of '{node}' delivered.")
                _save(out, records, key, changed)
                break
        else:
            if record["by"] and ready:
                _hand_over(out, records, key)
                record.update(state=OWNER_WAIT, reason=problem)
                _save(out, records, key, changed)


def _set_aside(folder, attempt):
    """Move what an earlier attempt left under attempts/<n>/."""
    out = folder / "out"
    if attempt or (folder / "result.json").exists() or (out.is_dir() and any(out.iterdir())):
        number = max(attempt, 1)
        while (folder / "attempts" / str(number)).exists():
            number += 1
        kept = folder / "attempts" / str(number)
        kept.mkdir(parents=True)
        for path in (folder / name for name in ATTEMPT):
            if path.exists():
                path.rename(kept / path.name)
    out.mkdir(exist_ok=True)


def held(folder):
    """Does the process of an attempt still hold this task?"""
    with open(folder / "lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def _await(folder, process):
    """Return when the attempt is over. The same for one we started and one an earlier engine left."""
    with open(folder / "lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
    if process:
        process.wait()


def _exit(folder, attempt):
    """exit.json of this attempt, or None."""
    try:
        end = _read(folder / "exit.json")
    except (OSError, ValueError):
        return None
    return end if end.get("attempt") == attempt else None


def _cut(end):
    """Did the attempt end without the work having had its say?"""
    return end is None or end["code"] != 0 and end["signal"] in CUT_SIGNALS


def _stop(out, records, keys, changed, followed=None):
    """Stop these tasks. followed is {task id: pid or None} of those an engine waits for; they end through it."""
    followed = followed or {}
    for key in keys:
        record, folder = records[key], out / "tasks" / key
        if record["state"] not in ("waiting", "running") or record["by"]:
            continue
        works = record["state"] == "running" and held(folder)
        asked_before = record.get("stop")
        if key in followed:
            record["stop"] = True
        elif record["state"] == "running" and not works and not _cut(_exit(folder, record["attempt"])):
            continue  # it finished while no engine was there; the next start takes the result
        else:
            record.update(state="stopped", reason=STOPPED, ended_at=now())
        _save(out, records, key, changed)  # on record before the signal, so it holds if we die now
        if not asked_before:
            note(out, "stop", task=key, attempt=record["attempt"], state=record["state"])
        if works:
            with suppress(OSError, ValueError):  # it ended just now, or has not written its pid yet
                os.killpg(followed.get(key) or int((folder / "lock").read_text()), signal.SIGTERM)


def tell(out, request) -> bool:
    """Hand the engine of this run one request. False when none reads."""
    path = Path(out) / "control"
    try:
        if not stat.S_ISFIFO(os.lstat(path).st_mode):
            return False
        pipe = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
        try:
            os.write(pipe, (json.dumps(request) + "\n").encode())
        finally:
            os.close(pipe)
    except OSError:
        return False
    return True


def stop(out, task=None) -> None:
    """Stop the run, or one task of it, with or without an engine."""
    out = Path(out).resolve()
    _, records = load_run(out)
    if task is not None and task not in records:
        raise ValueError(f"This run has no task '{task}'.")
    if tell(out, {"stop": task}):
        return
    with open(out / "lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("An engine holds this run but does not listen yet.") from None
        _, records = load_run(out)
        if task is None:
            (out / "stopped").touch()
        _stop(out, records, list(records) if task is None else [task], None)


def _delay(record):
    """Seconds until the reset this task waits for; 0 when it waits for none."""
    if not record.get("retry_at"):
        return 0
    left = datetime.fromisoformat(record["retry_at"]) - datetime.now(timezone.utc)
    return min(max(left.total_seconds(), 0), threading.TIMEOUT_MAX)


def _zoned(value):
    try:
        return datetime.fromisoformat(value).tzinfo is not None
    except (TypeError, ValueError):
        return False


def _launch(out, records, key, runner, changed):
    """Start one task. Returns its process, or None when it could not be started."""
    record = records[key]
    folder = out / "tasks" / key
    with open(folder / "lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock.truncate(0)
        _set_aside(folder, record["attempt"])
        _hand_over(out, records, key)
        earlier = record["continue_from"]
        if earlier and records[earlier]["state"] == "done":
            record["continue_dir"] = str(out / "tasks" / earlier)
        record.update(state="running", reason=None, attempt=record["attempt"] + 1, started_at=now())
        _save(out, records, key, changed)
        note(out, "started", task=key, attempt=record["attempt"], state="running")
        try:
            # The lock goes with the process: it stays taken when this one is closed, or when the engine dies.
            return subprocess.Popen(
                [sys.executable, str(TASK_PROCESS), str(folder), str(record["attempt"]), str(lock.fileno()), *runner],
                pass_fds=[lock.fileno()], start_new_session=True)
        except OSError as error:
            record.update(state="failed", reason=f"The runner could not be started: {error.strerror}.",
                          ended_at=now())
            _save(out, records, key, changed)
            _note_end(out, key, record)
            return None


def _note_end(out, key, record):
    note(out, "ended", task=key, attempt=record["attempt"], state=record["state"], note=record["reason"])


def _finish(out, records, key, end, changed, notify, told, wait_for_reset):
    """Record how an attempt ended. end is its exit.json, None when its process left none."""
    record = records[key]
    folder = out / "tasks" / key
    try:
        result = _read(folder / "result.json")
        result = result if isinstance(result, dict) else {}
    except (OSError, ValueError):
        result = {}
    stopped = record.pop("stop", False) and (end is None or end["signal"] or end["code"] != 0)
    if not stopped and _cut(end):
        # Stays "running", as when the engine died with it, so that a "cut-off" start runs it again.
        record.update(reason=CUT, session=result.get("session") or record["session"],
                      continuation=result.get("continuation"))
        _save(out, records, key, changed)
        _note_end(out, key, record)
        return
    outputs, problem = _outputs(folder, record["produces"])
    end = end or {"code": None, "signal": None, "error": None, "ended_at": now(), "duration_s": None}
    code = end["code"] if end["code"] is not None else -end["signal"] if end["signal"] else None
    if stopped:
        state, reason = "stopped", STOPPED
    elif end["error"]:
        state, reason = "failed", f"The runner could not be started: {end['error']}."
    elif code is None:
        state, reason = "failed", "The task's process ended without saying how."
    elif (code == UNAVAILABLE_EXIT and wait_for_reset and _zoned(result.get("retry_at"))
          and result["retry_at"] != record.get("retry_at")):  # the same time twice would spin
        state, reason = "waiting", result.get("reason") or "quota or sign-in"
        record["retry_at"] = result["retry_at"]
    elif code == UNAVAILABLE_EXIT:
        state, reason = "unavailable", result.get("reason") or "quota or sign-in"
    elif code != 0:
        state, reason = "failed", result.get("reason") or f"The runner exited {code}."
    else:
        state, reason = ("failed", problem) if problem else ("done", None)
    record.update(state=state, reason=reason, outputs=outputs, observed=result.get("observed"),
                  why=result.get("why"), continuation=result.get("continuation"),
                  usage=result.get("usage"), usage_source=result.get("usage_source"),
                  session=result.get("session") or record["session"], ended_at=end["ended_at"],
                  duration_s=end["duration_s"])
    _save(out, records, key, changed)
    _note_end(out, key, record)
    cause = (record["label"], reason)
    if notify and code == UNAVAILABLE_EXIT and cause not in told:
        told.add(cause)
        line = " ".join(f"{cause[0]} is unavailable: {cause[1]}".split())
        try:
            subprocess.run([*notify, line])
        except OSError as error:
            print(f"The notification could not be sent: {error.strerror}.", file=sys.stderr)


def _rerun(out, records, defs, keys, changed, notes):
    """A new attempt for these tasks; what was blocked is looked at again."""
    for key, record in records.items():
        if key in keys or record["state"] == "blocked":
            records[key] = _fresh(out, defs[key], record, notes.get(key))
            _save(out, records, key, changed)
            _note_resume(out, key, records[key])


def _note_resume(out, key, record):
    """A task that was tried before is up again. Nothing for one that never started."""
    if record["attempt"]:
        note(out, "resume", task=key, attempt=record["attempt"], state=record["state"], note=record["note"])


def _request(out, records, line, followed, pending, changed):
    """One line from the control pipe. What is unknown or broken is ignored."""
    try:
        request = json.loads(line)
    except ValueError:
        return
    if not isinstance(request, dict):
        return
    if "stop" in request:
        task = request["stop"]
        keys = list(records) if task is None else [k for k in records if k == task]
        if task is None:
            (out / "stopped").touch()
        pending.difference_update(keys)
        _stop(out, records, keys, changed, followed)
    elif isinstance(request.get("resume"), list):
        # One that works is left alone; one you stopped and that is still ending starts again when it has ended.
        keys = [k for k, r in records.items() if k in request["resume"] and r["state"] != "done"
                and (r["state"] != "running" or r.get("stop"))]
        if keys:
            (out / "stopped").unlink(missing_ok=True)
            pending.update(keys)


def _schedule(out, records, defs, adopted, pending, control, runner, notify, told, one_per_model, at_rest, changed,
              parallel, wait_for_reset):
    running = {}  # future -> (task id, process, or None for one an earlier engine started)

    def followed():
        return {key: process.pid if process else None for key, process in running.values()}

    with ThreadPoolExecutor(max_workers=len(records) + 1) as pool:
        def follow(key, process):
            running[pool.submit(_await, out / "tasks" / key, process)] = (key, process)

        def hear():
            """Take one request, and listen for the next."""
            nonlocal listening
            line = listening.result()
            listening = pool.submit(control.readline)
            _request(out, records, line, followed(), pending, changed)
            return line

        listening = None
        try:
            for key in adopted:
                follow(key, None)
            listening = pool.submit(control.readline)
            # An adopted task that was to be stopped gets the signal again.
            _stop(out, records, [k for k in adopted if records[k].get("stop")], changed, followed())
            while True:
                if ready := pending - set(followed()):
                    pending -= ready
                    if ready := {key for key in ready if records[key]["state"] != "done"}:  # it ended well after all
                        _rerun(out, records, defs, ready, changed, {})
                _settle(out, records, changed)
                delays = []
                for key, record in records.items():
                    if record["state"] != "waiting" or record["by"] or not _ready(records, record):
                        continue
                    if wait_for_reset and (delay := _delay(record)):
                        delays.append(delay)
                        continue
                    if parallel and len(running) >= parallel:
                        continue
                    if one_per_model and any(records[k]["lane"] == record["lane"] for k, _ in running.values()):
                        continue
                    process = _launch(out, records, key, runner, changed)
                    if process:
                        follow(key, process)
                if not running and not delays:
                    # A runner that could not start leaves its successors to be settled.
                    _settle(out, records, changed)
                    if any(r["state"] == "waiting" and not r["by"] and _ready(records, r) for r in records.values()):
                        continue
                    notes = at_rest(records) if at_rest and not (out / "stopped").exists() else {}
                    # What was asked meanwhile comes first: everything in the pipe before this empty line. Two, so that a
                    # line somebody left unfinished cannot swallow it.
                    # shortcut: a request written after it is lost; the sender sees it in status.
                    os.write(control.fileno(), b"\n\n")
                    while hear() != b"\n":
                        pass
                    if (out / "stopped").exists():
                        notes = {}
                    again = [k for k in notes if k in records and records[k]["state"] not in ("done", "stopped")]
                    if again:
                        _rerun(out, records, defs, again, changed, notes)
                    elif not pending:
                        return
                    continue
                done = wait([*running, listening], timeout=min(delays, default=None),
                            return_when=FIRST_COMPLETED).done
                for future in done - {listening}:
                    key, process = running.pop(future)
                    future.result()
                    end = _exit(out / "tasks" / key, records[key]["attempt"])
                    _finish(out, records, key, end, changed, notify, told, wait_for_reset)
                if listening in done:
                    hear()
        except KeyboardInterrupt:  # Ctrl-C stops the run
            (out / "stopped").touch()
            _stop(out, records, list(records), changed)
            raise
        finally:
            # Only on Ctrl-C or a crash is anything left; what a crash leaves stays "running" for the next start.
            for future, (key, process) in running.items():
                if not future.done():
                    with suppress(OSError, ValueError):  # it ended just now, or has not written its pid yet
                        os.killpg(process.pid if process else int((out / "tasks" / key / "lock").read_text()),
                                  signal.SIGTERM)
            if listening:
                os.write(control.fileno(), b"\n")  # lets the reading thread go


def _check(graph, lens, resolve):
    errors, _ = check_graph(graph, lens, resolve)
    if errors:
        raise ValueError(" ".join(errors))


def frozen_resolve(seats, resolve):
    """resolve, with the identity of every frozen seat in place of what the roster says today."""
    return lambda config: {**resolve(config), **seats.get(config, {})}


def _identity(seat):
    return {name: seat.get(name) for name in IDENTITY}


def _sum(run):
    text = json.dumps({k: run[k] for k in ("graph", "lens", "vision", "seats")}, sort_keys=True,
                      separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def _add_seats(out, run, resolve):
    """Give a run folder from before seats were frozen its seats: what its records say it was started with."""
    seats = {i: _identity(resolve(i)) for i in assigned_ids(run["graph"], run["lens"])}
    for key in run["tasks"]:
        with suppress(OSError, ValueError):
            record = _read(out / "tasks" / key / "task.json")
            if record.get("config") in seats:
                seats[record["config"]].update({k: record[k] for k in IDENTITY if k in record})
    run["seats"] = seats
    run["frozen_sha256"] = _sum(run)
    note(out, "frozen", note="Seats taken from a run folder made without them.")


def _note_roster(out, seats, resolve):
    """Say once what the roster now says differently about a frozen seat."""
    try:
        said = (out / "history.jsonl").read_text(encoding="utf-8")
    except FileNotFoundError:
        said = ""
    for config, frozen in seats.items():
        today = resolve(config)
        if today["state"] == "unresolved":
            text = f"{config}: no longer in the roster"
        else:
            differs = [name for name in IDENTITY if today.get(name) != frozen.get(name)]
            text = differs and f"{config}: the roster now differs in {', '.join(differs)}"
        if text and json.dumps(text, ensure_ascii=False) not in said:
            note(out, "roster_changed", note=text)


def _freeze(out, graph, lens, resolve):
    vision = []
    for name in graph.get("vision", []):
        target = out / "vision" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(graph.get("_dir", ".")) / name, target)
        vision.append({"path": name, "sha256": _hash(target)})
    run = {"title": graph["title"], "lens": {k: v for k, v in lens.items() if not k.startswith("_")},
           "graph": {k: v for k, v in graph.items() if k != "_dir"}, "vision": vision, "started_at": now(),
           "seats": {i: _identity(resolve(i)) for i in assigned_ids(graph, lens)}}
    run["frozen_sha256"] = _sum(run)
    note(out, "frozen")
    return run


def _fresh(out, task, old, note):
    """A record that is up for a new attempt."""
    seat_ready = task["state"] == "ready"
    return {**task, "state": "waiting" if seat_ready else "unavailable",
            "reason": None if seat_ready else task["reason"], "attempt": old.get("attempt", 0),
            "session": old.get("session"), "vision_dir": str(out / "vision"), "continue_dir": None, "note": note,
            # What an owner was already handed stays on record.
            "inputs": old.get("inputs", []) if task["by"] else [],
            "missing": old.get("missing", []) if task["by"] else [],
            "outputs": [], "observed": None, "why": None, "continuation": None, "usage": None, "usage_source": None,
            "started_at": None, "ended_at": None, "duration_s": None}


def lay_out(folder, graph, lens, resolve, home):
    """Write a run into folder without starting it. home is where that folder will be when it is started."""
    folder.mkdir(parents=True, exist_ok=True)
    head = _freeze(folder, graph, lens, resolve)
    defs = tasks(graph, lens, resolve)
    for key, task in defs.items():
        (folder / "tasks" / key / "out").mkdir(parents=True)
        write_json(folder / "tasks" / key / "task.json", _fresh(home, task, {}, None))
    write_json(folder / "run.json", {"schema": SCHEMA, **head, "tasks": list(defs)})


def _stays(key, record, again):
    """Is this record left as it is by this start?"""
    state = record.get("state")
    if state == "done":
        return True
    if _asked(key, again):
        return False
    return state in ("failed", "unavailable", "stopped") or state == "waiting" and "retry_at" in record


def _asked(key, again):
    return again == "all" or again != "cut-off" and key in again


def start(graph, lens, resolve, out: Path, runner: list[str], notify: list[str] | None = None,
          one_per_model: bool = False, *, again="all", at_rest=None, changed=None, parallel: int | None = None,
          wait_for_reset: bool = False) -> dict[str, dict]:
    """Start or resume the run in out. On a resume the frozen graph, lens and vision are used.

    again says which tasks get a new attempt: "all" that are not done, "cut-off" (only those that were running and are
    gone), or those and a list of task ids. A task an earlier engine left working is waited for, never started twice."""
    out = Path(out).resolve()
    if not (out / "run.json").is_file():
        _check(graph, lens, resolve)  # before anything is created
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("Another start is still running in this folder.") from None
        if (out / "run.json").is_file():
            run = _read(out / "run.json")
            graph, lens = {**run["graph"], "_dir": str(out / "vision")}, run["lens"]
            if "seats" in run:
                _note_roster(out, run["seats"], resolve)
            else:
                _check(graph, lens, resolve)
                _add_seats(out, run, resolve)
            resolve = frozen_resolve(run["seats"], resolve)
            _check(graph, lens, resolve)
        else:
            run = _freeze(out, graph, lens, resolve)
        defs = tasks(graph, lens, resolve)
        if again not in ("all", "cut-off") and (unknown := [key for key in again if key not in defs]):
            raise ValueError(f"This run has no task '{unknown[0]}'.")
        if again != "cut-off":
            (out / "stopped").unlink(missing_ok=True)  # you started it
        pipe = out / "control"
        if not pipe.is_fifo():
            pipe.unlink(missing_ok=True)
            os.mkfifo(pipe, 0o600)
        # Open for writing too: it never reaches its end, and requests wait in it until they are read.
        with open(os.open(pipe, os.O_RDWR), "rb") as control:
            records, adopted, pending, ended = {}, [], set(), {}
            for key in defs:
                folder = out / "tasks" / key
                (folder / "out").mkdir(parents=True, exist_ok=True)
                records[key] = record = (_read(folder / "task.json") if (folder / "task.json").is_file() else {})
                if record.get("state") not in ("running", "stopped"):
                    continue
                if held(folder):
                    adopted.append(key)
                    if record["state"] == "stopped":
                        record.update(state="running", stop=True)
                    if record.get("stop") and _asked(key, again):
                        pending.add(key)
                elif record["state"] == "running" and (record.get("stop") or record["reason"] != CUT):
                    ended[key] = _exit(folder, record["attempt"])  # one already noted as cut off is left as it is
            told = set()
            for key, end in ended.items():  # it ended while no engine was there
                _finish(out, records, key, end, None, notify, told, wait_for_reset)
            for key, task in defs.items():
                old = records[key]
                if key not in adopted:
                    kept_note = old.get("note") if again == "cut-off" else None
                    if _stays(key, old, again):
                        if old["state"] != "done":
                            old["note"] = kept_note
                    else:
                        _keep_record(out / "tasks" / key, old)
                        records[key] = _fresh(out, task, old, kept_note)
                        _note_resume(out, key, records[key])
                write_json(out / "tasks" / key / "task.json", records[key])
            write_json(out / "run.json", {"schema": SCHEMA, **run, "tasks": list(records)})
            if changed:
                changed(records)
            _schedule(out, records, defs, adopted, pending, control, runner, notify, told, one_per_model, at_rest,
                      changed, parallel, wait_for_reset)
    return records


def load_run(out: Path) -> tuple[dict, dict[str, dict]]:
    out = Path(out)
    try:
        run = {"schema": SCHEMA, **_read(out / "run.json")}
        return run, {key: _read(out / "tasks" / key / "task.json") for key in run["tasks"]}
    except FileNotFoundError:
        raise ValueError(f"'{out.name}' is not a run folder.") from None


def status_text(out: Path) -> str:
    """One block per task. Usage is shown as each harness reported it and never added up."""
    run, records = load_run(out)
    lines = [run["title"]]
    for key, record in records.items():
        who = ", ".join(filter(None, (record["label"], record["effort"])))
        took = "" if record["duration_s"] is None else f", {record['duration_s']} s"
        lines.append(f"{key}: {record['state']} ({who}{took})")
        if record["reason"]:
            lines.append(f"  reason: {record['reason']}")
        for gap in record["missing"]:
            lines.append(f"  did not get: {gap['node']} from {gap['seat']}")
        if record["attempt"]:
            usage = record["usage"]
            lines.append("  usage: not reported" if usage is None else
                         f"  usage: {json.dumps(usage)} ({record['usage_source'] or 'source not given'})")
    return "\n".join(lines) + "\n"
