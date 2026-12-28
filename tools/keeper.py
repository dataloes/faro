#!/usr/bin/env python3
"""FARO Keeper: runs a graph in the background, goes on after a restart and serves the Board (docs/KEEPER.md).

    keeper.py start <graph> [--name N] [--lens L]     keeper.py status [run] [--json]
    keeper.py stop <run> [task]                       keeper.py resume <run> [task ...]
    keeper.py up [--port P]                           keeper.py adapters
    keeper.py plan <folder> --out <graph>             keeper.py implement <beam folder>

It only joins the engine, the adapters, the Board and the orchestrator. Standard library only."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from collections import Counter
from pathlib import Path

import board
import board_close
import keeper_adapter
import keeper_config
import keeper_plan
import keeper_web
import lens
import lens_config
import lens_run

ERRORS = (lens_config.LensError, ValueError)
LOOK_EVERY = 30  # seconds between two looks of "up"
STARTING = threading.Lock()  # "up" has two that start engines: the look and the Implement button


def runs_folder():
    path = keeper_config.home() / "runs"
    path.mkdir(exist_ok=True)
    return path


def find_run(name):
    """The run folder of this name. A name is one folder name; nothing else is looked at."""
    if not board.SAFE.fullmatch(name):
        raise ValueError(f"'{name}' is not a run name.")
    path = runs_folder() / name
    if not (path / "run.json").is_file():
        raise ValueError(f"There is no run '{name}'.")
    return path


def runner_of(config):
    return config["runner"] or [sys.executable, str(Path(keeper_adapter.__file__).resolve())]


# --- the background engine --------------------------------------------------------------------------------------------

def spawn(out, again="cut-off", graph=None, lens_key=None):
    """Start an engine for this run folder. Returns when it holds the run; its error is raised when it cannot."""
    out.mkdir(parents=True, exist_ok=True)
    job = json.dumps({"again": again, "graph": graph, "lens": lens_key})
    read, write = os.pipe()
    with open(read, encoding="utf-8") as answer:
        try:
            with open(out / "keeper.log", "ab") as log:
                # Relative paths in the settings are from the FARO folder, whatever folder you are in.
                process = subprocess.Popen(
                    [sys.executable, str(Path(__file__).resolve()), "_engine", str(out), str(write), job],
                    pass_fds=[write], start_new_session=True, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                    cwd=lens_config.ROOT, env={**os.environ, "FARO_HOME": str(keeper_config.home())})
        finally:
            os.close(write)
        said = answer.read()
    threading.Thread(target=process.wait, daemon=True).start()  # reaps it under "up", which lives on
    if said != "ok":
        raise ValueError(said or f"The engine did not start; see {out / 'keeper.log'}.")


def rest_line(records):
    """What a run that rests is, in a few words. None when you stopped all that is left, so there is nothing to say."""
    states = Counter(record["state"] for record in records.values())
    failed = states["failed"] + states["unavailable"]
    if states[lens_run.OWNER_WAIT]:
        return "waiting for you"
    if failed:
        return f"{failed} task{'s' if failed > 1 else ''} failed"
    if states["running"]:
        return "cut off"
    return None if states["stopped"] else "ready to review"


def engine(out, ready, job):
    """The background process: the run, then the build that follows a finished plan."""
    pending = [ready]

    def say(words):
        if pending:
            os.write(pending[0], words.encode())
            os.close(pending.pop())

    print(f"keeper: engine {os.getpid()} for {out.name}", flush=True)
    try:
        config = keeper_config.load()
        runner = runner_of(config)
        graph = chosen = None
        if job["graph"]:
            graph, chosen, resolve, _ = lens.checked(job["graph"], job["lens"])
        else:
            resolve = keeper_plan.resolver()
        again = job["again"]
        while True:
            def changed(records):
                say("ok")  # the first record written means: the run is held and listens
                keeper_plan.report(out, records)

            records = lens_run.start(
                graph, chosen, resolve, out, runner, config["notify"], config["one_per_model"], again=again,
                at_rest=lambda records: keeper_plan.at_rest(out, records, config, runner), changed=changed,
                parallel=config["parallel"], wait_for_reset=config["wait_for_reset"])
            build = None if (out / "stopped").exists() else keeper_plan.after(out, config)
            if not build:
                break
            if (build / "stopped").exists() or lens_run.held(build) or not goes_on(build):
                return 0
            out, graph, chosen, again, resolve = build, None, None, "cut-off", keeper_plan.resolver()
    except (*ERRORS, OSError) as error:
        say(str(error))
        print(f"keeper: {error}", file=sys.stderr)
        return 1
    line = None if (out / "stopped").exists() else rest_line(records)
    if line and config["notify"]:
        try:
            subprocess.run([*config["notify"], f"{out.name}: {line}"])
        except OSError as error:
            print(f"keeper: the notification could not be sent: {error.strerror}.", file=sys.stderr)
    return 0


def questions(run):
    """The questions to the orchestrator that are not answered yet: one that works, or that was cut off."""
    return [folder for folder in board.numbered(run / "keeper")
            if (folder / "run.json").is_file() and lens_run.cut_off(lens_run.load_run(folder)[1])]


def goes_on(run):
    """Was something cut off here: a task, or a question to the orchestrator?"""
    return lens_run.cut_off(lens_run.load_run(run)[1]) or bool(questions(run))


# --- commands ---------------------------------------------------------------------------------------------------------

def new_run(title, name):
    """A run folder under this name, or under a free one made from the title."""
    runs = runs_folder()
    if name is not None:
        if not board.SAFE.fullmatch(name):
            raise ValueError(f"'{name}' is not a run name: use letters, digits, '.', '_' and '-'.")
        if (runs / name / "run.json").is_file():
            raise ValueError(f"There is already a run '{name}'; use resume, or another name.")
        (runs / name).mkdir(exist_ok=True)
        return runs / name
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:60] or "run"
    number = 1
    while True:
        path = runs / (slug if number == 1 else f"{slug}-{number}")
        try:
            path.mkdir()
            return path
        except FileExistsError:
            number += 1


def cmd_start(args):
    keeper_config.load()  # bad settings are said here, before anything is created
    graph = lens.checked(args.graph, args.lens)[0]
    out = new_run(graph["title"], args.name)
    spawn(out, "all", str(Path(args.graph).resolve()), args.lens)
    print(f"Started {out.name}. It goes on without this terminal; keeper.py status {out.name} shows it.")


def facts(folder):
    head, records = lens_run.load_run(folder)
    return {"name": folder.name, "engine": board.alive(folder), "run": head, "tasks": records}


def summary(folder, run):
    counts = Counter(record["state"] for record in run["tasks"].values())
    if run["engine"]:
        word = "working"
    elif (folder / "stopped").exists():
        word = "stopped"
    elif goes_on(folder):
        word = "cut off"
    else:
        word = rest_line(run["tasks"]) or "stopped"
    counted = ", ".join(f"{n} {state}" for state, n in counts.items())
    return f"{folder.name}: {word} ({counted}) {board.title_of(run['run'])}"


def task_lines(folder):
    """The engine's status, with why a task could not work and whether its conversation was lost."""
    records = lens_run.load_run(folder)[1]
    lines = []
    for line in lens_run.status_text(folder).splitlines():
        lines.append(line)
        key = line.split(": ")[0]
        record = records.get(key, {})
        if why := record.get("why"):
            hint = f" - sign in, then: keeper.py resume {folder.name}" if why == "sign_in" else ""
            lines.append(f"  why: {why}{hint}")
        if (record.get("continuation") or {}).get("kind") == "fresh":
            lines.append("  started a new conversation")
    return "\n".join(lines) + "\n"


def cmd_status(args):
    if args.run is not None:
        folder = find_run(args.run)
        if args.json:
            print(json.dumps(facts(folder), indent=2))
        else:
            sys.stdout.write(f"{summary(folder, facts(folder))}\n{task_lines(folder)}")
        return
    found = []
    for folder in board.found_runs(runs_folder()):
        try:
            run = facts(folder)
            found.append(run if args.json else summary(folder, run))
        except (*board.BAD_INPUT, KeyError) as error:  # one broken run must not hide the others
            print(f"keeper: {folder.name}: {error}", file=sys.stderr)
    print(json.dumps(found, indent=2) if args.json else "\n".join(found) or "No runs yet.")


def cmd_stop(args):
    folder = find_run(args.run)
    records = lens_run.load_run(folder)[1]
    if args.task and args.task not in records:
        raise ValueError(f"This run has no task '{args.task}'.")
    asking = [] if args.task else questions(folder)
    left = [records[args.task]] if args.task else records.values()
    if not (asking or any(r["state"] in ("waiting", "running") and not r["by"] for r in left)
            or not args.task and board.alive(folder)):
        states = ", ".join(dict.fromkeys(r["state"] for r in left))
        print(f"Nothing to stop: {args.task or args.run} is {states}.")
        return
    lens_run.stop(folder, args.task)
    for question in asking:  # after the run itself, which then ignores the answer
        lens_run.stop(question)
    print(f"Stopping {args.task or args.run}.")


def cmd_resume(args):
    folder = find_run(args.run)
    records = lens_run.load_run(folder)[1]
    if unknown := [key for key in args.tasks if key not in records]:
        raise ValueError(f"This run has no task '{unknown[0]}'.")
    if all(records[key]["state"] == "done" for key in args.tasks or records):
        build = keeper_plan.after(folder, keeper_config.load())  # a finished plan goes on as its build
        if not build or not goes_on(build):
            print(f"Nothing to run again: {', '.join(args.tasks) or args.run} is done.")
            return
    if board.alive(folder):
        # A working engine would run again whatever it is asked for, also a task that then ends well: send only
        # what has stopped working or waits for a reset.
        keys = [k for k in args.tasks or records
                if records[k]["state"] in ("failed", "unavailable", "stopped") or "retry_at" in records[k]
                and records[k]["state"] == "waiting" or records[k].get("stop")]
        if not keys:
            print("Nothing to run again: the engine is working on the rest.")
            return
        if lens_run.tell(folder, {"resume": keys}):
            print(f"Asked the engine to run again: {', '.join(keys)}.")
            return
    spawn(folder, args.tasks or "all")
    print(f"Resumed {args.run}.")


def take_implementation(folder, run):
    """Claim a Beam's implementation and start it. The same for the click and the command."""
    with STARTING:
        target = keeper_plan.implement(folder, run, keeper_config.load())
        spawn(target)
    return target


def cmd_implement(args):
    folder = Path(args.beam)
    n, _ = board_close.latest(folder)
    target = take_implementation(folder, board.run_id(folder, n))
    print(f"Started {target.name}: planning, then building. keeper.py status shows it.")


def history_size(run):
    """How far a run has come: the bytes of its history and of its questions' histories."""
    paths = [run, *board.numbered(run / "keeper")]
    return sum(path.stat().st_size for path in (p / "history.jsonl" for p in paths) if path.is_file())


def signed_in_again(run, config, seen, answers):
    """Tasks that could not work for want of a sign-in, whose harness said "no" before and says "yes" now."""
    keys = []
    for key, record in lens_run.load_run(run)[1].items():
        if record.get("state") != "unavailable" or record.get("why") != "sign_in":
            continue
        harness = record.get("harness")
        if harness not in answers:
            answers[harness] = keeper_adapter.describe(harness, config["adapters"])["signed_in"]
        if answers[harness] is True and seen.get((run, key)) is False:
            keys.append(key)
        if answers[harness] is not None:
            seen[run, key] = answers[harness]
    return keys


def look_again(config: dict, seen: dict) -> list[str]:
    """One pass over the runs: what was cut off gets an engine again, a renewed sign-in resumes its tasks. What you
    stopped or someone holds is left alone. seen is the memory between passes; returns what was done, a line each."""
    did, answers = [], {}

    def complain(text):
        if text not in seen.setdefault("said", set()):
            seen["said"].add(text)
            print(f"keeper: {text}", file=sys.stderr, flush=True)

    def each_run(step):
        for run in board.found_runs(runs_folder()):
            try:
                if not (run / "stopped").exists():
                    step(run)
            except (*board.BAD_INPUT, *ERRORS, OSError, KeyError) as error:  # one broken run must not hide the others
                complain(f"{run.name}: {error}")

    def lay_out(run):
        if not lens_run.held(run):
            keeper_plan.after(run, config)  # a build that a finished plan still lacks

    def go_on(run):
        keys = signed_in_again(run, config, seen, answers)
        said = f"signed in again: resumed {', '.join(keys)} in {run.name}"
        if lens_run.held(run):
            if keys and lens_run.tell(run, {"resume": keys}):
                did.append(said)
            else:
                seen.update({(run, key): False for key in keys})  # not heard: ask again next time
        elif keys or goes_on(run):
            size = history_size(run)
            # An engine that ended without writing anything new would end the same way again.
            if not keys and seen.get(run) == size:
                complain(f"{run.name}: its engine ended again before the run got further; not started again. "
                         f"See keeper.log, then: keeper.py resume {run.name}")
                return
            seen[run] = size
            spawn(run, keys or "cut-off")
            did.append(said if keys else f"going on with {run.name}")

    with STARTING:
        each_run(lay_out)
        each_run(go_on)
    return did


def cmd_up(args):
    config = keeper_config.load()
    runs = runs_folder()

    def beams():
        found = {}
        for folder in board.found_runs(runs):
            try:
                found[board_close.beam_key(folder)] = folder
            except board.BAD_INPUT:
                continue
        return found

    implement = take_implementation if config["orchestrator"] and config["builders"] else None
    with keeper_web.server(lambda: board.status(runs_dir=runs, review=True), args.port, beams, implement) as httpd:
        seen, ending = {}, threading.Event()

        def look():
            for line in look_again(config, seen):
                print(f"keeper: {line}", flush=True)

        def keep_looking():
            while not ending.wait(LOOK_EVERY):
                look()

        look()
        if not implement:
            print("No Implement button: set orchestrator and builders in keeper.json for it.")
        print(f"FARO Board: http://127.0.0.1:{httpd.server_address[1]}/  (Ctrl-C stops it; runs go on)", flush=True)
        looker = threading.Thread(target=keep_looking, daemon=True)
        looker.start()
        try:
            httpd.serve_forever()
        finally:
            ending.set()
            looker.join()  # not in the middle of starting an engine


def cmd_plan(args):
    config = keeper_config.load()
    vision, out = Path(args.folder).resolve(), Path(args.out).resolve()
    if not vision.is_dir():
        raise ValueError(f"'{args.folder}' is not a folder.")
    graph = keeper_plan.plan_graph(vision, config, f"Plan: {vision.name}")
    if out.exists() or out.name in graph["vision"]:
        raise ValueError(f"'{args.out}' is already there; give another name.")
    run = new_run(graph["title"], None)
    os.environ["FARO_HOME"] = str(keeper_config.home())
    os.chdir(lens_config.ROOT)  # as for an engine in the background, see spawn()
    record, = lens_run.start(graph, keeper_plan.NO_LENS, keeper_plan.resolver(), run, runner_of(config),
                             config["notify"]).values()
    if record["state"] != "done":
        raise ValueError(f"No plan: the task ended as {record['state']}: {record['reason']}")
    made, errors = keeper_plan.planned(run, config)
    if errors:
        raise ValueError(f"The plan is no good: {' '.join(errors)}")
    # A graph reads its vision from the folder it is in, so the files go beside it.
    copies = [(run / "vision" / name, out.parent / name) for name in made["vision"]]
    for source, target in copies:
        if target.exists() and (not target.is_file() or target.read_bytes() != source.read_bytes()):
            raise ValueError(f"'{target}' is there and differs; give --out in another folder. The plan is in {run}.")
    for source, target in copies:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    out.parent.mkdir(parents=True, exist_ok=True)
    del made["_dir"]
    out.write_text(json.dumps(made, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {args.out}. Nothing was started with it; keeper.py start runs it.")


def cmd_adapters(args):
    settings = keeper_config.load()["adapters"]

    def shown(value):
        if isinstance(value, bool):
            return "yes" if value else "no"
        return ", ".join(value) if isinstance(value, list) else value or "?"

    fields = ("harness", "present", "version", "signed_in", "access", "levels")
    rows = [[field.replace("_", " ") for field in fields]]
    for harness in dict.fromkeys([*keeper_adapter.TABLE, *settings]):
        described = keeper_adapter.describe(harness, settings)
        rows.append([shown(described[field]) for field in fields])
    widths = [max(map(len, column)) for column in zip(*rows)]
    for row in rows:
        print("  ".join(cell.ljust(width) for cell, width in zip(row, widths)).rstrip())


def _parser():
    parser = argparse.ArgumentParser(prog="keeper.py", description="FARO Keeper")
    commands = parser.add_subparsers(required=True, metavar="command")

    def command(name, function, help_text):
        sub = commands.add_parser(name, help=help_text, description=help_text)
        sub.set_defaults(function=function)
        return sub

    start = command("start", cmd_start, "run a graph in the background")
    start.add_argument("graph")
    start.add_argument("--name")
    start.add_argument("--lens")
    status = command("status", cmd_status, "all runs, or one")
    status.add_argument("run", nargs="?")
    status.add_argument("--json", action="store_true")
    stop = command("stop", cmd_stop, "stop a run, or one task of it")
    stop.add_argument("run")
    stop.add_argument("task", nargs="?")
    resume = command("resume", cmd_resume, "go on with a run, or with named tasks")
    resume.add_argument("run")
    resume.add_argument("tasks", nargs="*", metavar="task")
    command("up", cmd_up, "go on with what was cut off and serve the Board").add_argument("--port", type=int,
                                                                                        default=8765)
    plan = command("plan", cmd_plan, "ask the orchestrator for a graph; starts nothing with it")
    plan.add_argument("folder")
    plan.add_argument("--out", required=True, help="the graph to write")
    command("implement", cmd_implement, "what the Implement button does").add_argument("beam")
    command("adapters", cmd_adapters, "what works here; calls no model")
    return parser


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["_engine"]:  # spawn() only
        os.set_inheritable(int(argv[2]), False)
        return engine(Path(argv[1]), int(argv[2]), json.loads(argv[3]))
    args = _parser().parse_args(argv)
    try:
        return args.function(args) or 0
    except ERRORS as error:
        print(error, file=sys.stderr)
    except OSError as error:
        print(f"{error.filename}: {error.strerror}." if error.filename else f"{error}.", file=sys.stderr)
    except KeyboardInterrupt:
        return 130
    return 1


if __name__ == "__main__":
    sys.exit(main())
