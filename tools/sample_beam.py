#!/usr/bin/env python3
"""The sample Beam in examples/beam from freeze to verdict, with the real commands and no model.

  python3 tools/sample_beam.py [--out FOLDER]     FOLDER must be empty or absent; without it, a new temporary folder

No network and no real sign-in: it has its own HOME, FARO_HOME and a dummy token. Exit 0 only when every step says what it
should; 1 when one does not. Needs node and Linux. Standard library only.
"""
import argparse, hashlib, json, os, select, shlex, shutil, signal, subprocess, sys, tempfile, threading
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SAMPLE = ROOT / "examples" / "beam"
CLAUDE = ROOT / "harness" / "claude-code" / "bin" / "faro-claude.mjs"
VERIFY = ROOT / "harness" / "verify" / "verify.mjs"
BID = "harbour"
SEATS = ("amber", "birch", "cedar", "dune")


class Wrong(Exception):
    """A step did not say what it should."""


def expect(ok, what):
    if not ok:
        raise Wrong(what)


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write(path, value):
    Path(path).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def stamp():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def show(cmd):
    print("$ " + shlex.join([str(c) for c in cmd]))


def run(cmd, env, code=0):
    show(cmd)
    p = subprocess.run([str(c) for c in cmd], env=env, capture_output=True, text=True)
    expect(p.returncode == code, f"exit {p.returncode}, expected {code}:\n{p.stdout}{p.stderr}")
    return p.stdout


def claude(env, bundles, *args):
    return ["node", CLAUDE, *args, "--anchor-log", bundles / "anchors.jsonl"]


def cut_off(cmd, env, home, bundle):
    """Start a run, wait until the participant says it is halfway, then end the whole run as a power cut would."""
    pipe = home / "halfway"
    os.mkfifo(pipe)
    show(cmd)
    proc = subprocess.Popen([str(c) for c in cmd], env=env, start_new_session=True,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def ended():  # a run that ends before halfway must not leave the read below waiting
        proc.wait()
        try:
            os.close(os.open(pipe, os.O_WRONLY | os.O_NONBLOCK))
        except OSError:
            pass
    watcher = threading.Thread(target=ended)
    watcher.start()
    with open(pipe, "rb") as f:
        f.read()
    expect(proc.poll() is None, "dune's run ended on its own instead of stopping halfway")
    rows = [json.loads(x) for x in (bundle / "controller.chain.jsonl").read_text().splitlines()]
    child = os.pidfd_open(next(r["child"]["pid"] for r in rows if r["kind"] == "spawn"))
    os.killpg(proc.pid, signal.SIGKILL)  # the group this run started, by its recorded number
    watcher.join()
    select.select([child], [], [])  # finalise refuses while any of the run still lives
    os.close(child)
    pipe.unlink()
    print("  cut off halfway: the controller and the participant are gone, nothing is sealed")


def walk(out):
    beam, home, faro = out / "beam", out / "home", out / "faro"
    bundles, checks = beam / "bundles", out / "checks"
    for folder in (beam, home, faro, checks):
        folder.mkdir(mode=0o700)
    for name in ("beam.json", "brief.md", "COMPLETION.json"):
        shutil.copyfile(SAMPLE / name, beam / name)
    shutil.copytree(SAMPLE / "workspace", beam / "workspace")
    env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": str(home), "FARO_HOME": str(faro), "LANG": "C.UTF-8",
           "CLAUDE_CODE_OAUTH_TOKEN": "sample-dummy-sign-in-opens-nothing"}
    py = sys.executable
    freeze, completion = ROOT / "tools" / "freeze.py", ROOT / "tools" / "check_completion.py"
    started = faro / "starts" / f"{BID}.json"

    print("\n# One freeze for all four seats, and the owner's one start")
    print("  " + run([py, freeze, "make", beam], env).strip())
    print("  " + run([py, freeze, "start", beam, "--by", "the sample owner"], env).strip())

    print("\n# The runs")

    def command(manifest):
        return claude(env, bundles, "run", manifest, "--claude-bin", SAMPLE / "participant.mjs", "--out", bundles)

    def finish(manifest, run_id):
        res = json.loads(run(command(manifest), env))
        expect(res["state"] == "completed" and res["sealed"], f"{run_id}: {res}")
        print(f"  {run_id}: completed, sealed")

    runs = {}
    for seat in SEATS:
        first = f"{BID}-{seat}-1"
        manifest = beam / "manifests" / f"{seat}.json"
        runs[seat] = [first]
        if seat != "dune":
            finish(manifest, first)
            continue
        cut_off(command(manifest), env, home, bundles / first)
        res = json.loads(run(claude(env, bundles, "finalise", bundles / first, "--by", "the sample walk-through"), env))
        expect(res["state"] == "partial" and res["sealed"], f"{first}: {res}")
        print(f"  {first}: sealed as partial, and kept")
        again = beam / "manifests" / "dune-2.json"
        write(again, {**load(manifest), "run_id": f"{BID}-dune-2"})
        runs[seat].append(f"{BID}-dune-2")
        finish(again, runs[seat][-1])

    print("\n# A second verifier, against the hash kept outside each run")
    anchors = {r["run_id"]: r["seal_sha256"]
               for r in map(json.loads, (bundles / "anchors.jsonl").read_text().splitlines())}
    for seat in SEATS:
        for run_id in runs[seat]:
            cut = seat == "dune" and run_id.endswith("-1")
            said = run(["node", VERIFY, bundles / run_id, "--anchor", anchors[run_id]], env, code=1 if cut else 0)
            report = json.loads(said)
            (checks / f"{run_id}.json").write_text(said, encoding="utf-8")
            failed = {c["name"] for c in report["checks"] if c["status"] == "fail"}
            expect(report["anchored"] and (failed <= {"completeness", "audit"} if cut else not failed),
                   f"{run_id}: {report}")
            print(f"  {run_id}: anchored, " + (f"partial evidence ({', '.join(sorted(failed))})" if cut
                                               else report["overall"]))

    print("\n# Every run against the freeze")
    said = run([py, freeze, "check", beam, "--bundles", bundles, "--start", started,
                "--anchors", bundles / "anchors.jsonl", "--json"], env)
    res = json.loads(said)
    expect(res["freeze"] == "verified", said)
    (checks / "freeze.json").write_text(said, encoding="utf-8")
    print(f"  freeze {res['freeze']}, no seat differs")

    print("\n# What each seat delivered, from its sealed runs")
    doc = load(beam / "COMPLETION.json")
    doc["runs"] = {seat: [{"bundle": f"bundles/{r}", "seal_sha256": anchors[r]} for r in runs[seat]] for seat in SEATS}
    doc["artifacts"] = {}
    for seat in SEATS:
        for did in ("answer", "distillation"):
            rel = f"bundles/{runs[seat][-1]}/work/{did}.md"
            digest = hashlib.sha256((beam / rel).read_bytes()).hexdigest()
            doc["artifacts"].setdefault(seat, {})[did] = {"path": rel, "sha256": digest}
    write(beam / "COMPLETION.json", doc)
    decide = [py, completion, beam, "--start", started, "--require", "complete"]
    run(decide, env)
    print("  state complete")

    print("\n# The evaluator grades (made up); a fail does not move the state")
    write(beam / "GRADES.json", {"schema": "faro-grades/1", "beam": BID, "entries": [
        {"seat": seat, "deliverable": did, "grade": "fail" if (seat, did) == ("cedar", "answer") else "pass",
         "graded_by": "Reviewer One", "graded_at": stamp(), "criteria_ref": "tides", "evidence_refs": []}
        for seat in SEATS for did in ("answer", "distillation")]})
    room = out / "board"
    shown = room / "files" / BID
    shown.mkdir(parents=True)
    said = run(decide + ["--evidence-out", shown / "evidence.json"], env)
    expect("grades: cedar answer: pass 0 fail 1" in said, said)
    print("  state complete, cedar's answer graded fail")

    # the same result, in the shapes the Lantern Room reads
    shutil.copyfile(beam / "brief.md", shown / "brief.md")
    for seat in SEATS:
        (shown / seat).mkdir()
        for did in ("answer", "distillation"):
            shutil.copyfile(beam / doc["artifacts"][seat][did]["path"], shown / seat / f"{did}.md")
    write(room / "beams.json", {
        "schema": "faro-beams/1",
        "participants": [{"id": s, "model": f"sample-{s}", "harness": "claude-code"} for s in SEATS],
        "beams": [{"id": BID, "name": load(beam / "beam.json")["title"]}],
        "cells": {s: {BID: {"state": "done"}} for s in SEATS}})
    print("\nOpen it in the Lantern Room:")
    print(shlex.join(["python3", str(ROOT / "tools" / "board.py"), "serve", "--beams", str(room / "beams.json"),
                      "--files", str(room / "files"), "--review"]))


def main(argv=None):
    parser = argparse.ArgumentParser(prog="sample_beam.py", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    out = Path(args.out or tempfile.mkdtemp(prefix="faro-sample-")).resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(out.iterdir()):
        print(f"refused: {out} is not empty", file=sys.stderr)
        return 1
    try:
        walk(out)
    except Wrong as e:
        print(f"wrong: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
