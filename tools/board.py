#!/usr/bin/env python3
"""FARO Board: the life of a Beam on one page. Prepare, run, review, judgment, closed.

    board.py serve --sample                                   look at it
    board.py serve --beams beams.json --run <run folder>      watch your own work, on this machine only
    board.py build --out <folder> ...                         the same page and status as static files
    board.py close <Beam folder> <decision file>              record the decision you made on the page
    board.py judge | distill | handoff                        optional, only when you ask

Serving and building only read; --blind also writes blind.json, the order of the entries, into each Beam folder.
Only the fields named here reach the status file. Formats: board/README.md."""

import argparse
import errno
import hashlib
import json
import os
import random
import re
import shlex
import stat
import sys
import threading
from datetime import datetime, timezone
from graphlib import CycleError, TopologicalSorter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import count
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "board"
TYPES = {"index.html": "text/html", "board.css": "text/css", "board.js": "text/javascript",
         "review.js": "text/javascript", "viewer.js": "text/javascript", "words.js": "text/javascript",
         "flow.js": "text/javascript",
         "theme.css": "text/css"}
# submissions are only ever served as plain text or as a picture, never as a page of their own
FILE_TYPES = {"txt": "text/plain", "png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
SERVED = re.compile(r"[0-9a-f]{32}\.(?:txt|png|jpg|gif|webp)")
SAFE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,80}")  # one folder name
# 'unsafe-inline' for styles only, so that an HTML submission in its sandboxed frame keeps its own look
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; "
       "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
CLASSIC_STATES = {"waiting", "queued", "running", "done", "stuck", "disqualified"}
LENS_STATES = {"waiting": "waiting", "running": "running", "done": "done", "failed": "failed",
               "unavailable": "unavailable", "blocked": "blocked", "stopped": "stopped",
               "waiting for the owner": "owner"}
ENDED = {"done", "stuck", "failed", "unavailable", "blocked", "disqualified"}
WHY = {"quota", "sign_in", "missing", "level", "access", "settings", "paid_key", "no_adapter", "error"}
OUTCOMES = {"completed", "partial", "unavailable", "interrupted", "refused", "failed", "unknown"}
FREEZES = {"verified", "unverified", "changed"}
SHOW_TEXT, SHOW_PICTURE, MAX_FILES = 2_000_000, 10_000_000, 200
BAD_INPUT = (OSError, ValueError, RecursionError)


def text(value, limit=80):
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def prose(value, limit=4000):
    return value.strip()[:limit] if isinstance(value, str) else ""


def items(value):
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def mapping(value):
    return value if isinstance(value, dict) else {}


def number(value):
    ok = isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value < 1e11
    return value if ok else None


def moment(value):
    """A time with a zone, or seconds since 1970, else None."""
    try:
        if number(value) is not None:
            return datetime.fromtimestamp(value, timezone.utc)
        at = datetime.fromisoformat(value)
        return at.astimezone(timezone.utc) if at.tzinfo else None
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def stamp(at):
    return at.strftime("%Y-%m-%dT%H:%M:%SZ") if at else None


def read_json(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{Path(path).name} is not a JSON object")
    return data


# --- files of a Beam ------------------------------------------------------------------------------------------------

def inside(path, folder):
    try:
        return path.resolve().is_relative_to(folder.resolve())
    except (OSError, RuntimeError, ValueError):
        return False


def listing(folder, within):
    """[(name, path)] of one submission folder. No link is followed, and nothing outside is listed."""
    # the folder itself may have been swapped for a link, to another entry or to the run's own records
    if not folder.is_dir() or folder.resolve() != within.resolve() / folder.relative_to(within):
        return []
    found = []
    for path in sorted(folder.rglob("*")):
        rel = path.relative_to(folder)
        name = rel.as_posix()
        if (any(part.startswith(".") for part in rel.parts) or path.is_symlink() or not path.is_file()
                or not inside(path, folder) or not name.isprintable() or len(name) > 200):
            continue
        found.append((name, path))
    return found


def picture(head):
    for magic, kind in ((b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"), (b"GIF87a", "gif"), (b"GIF89a", "gif")):
        if head.startswith(magic):
            return kind
    return "webp" if head[:4] == b"RIFF" and head[8:12] == b"WEBP" else None


def digest(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def publish(path, files):
    """What the page may know of a file; adds it to files (served name -> path) when it can be shown."""
    size, mark = path.stat().st_size, digest(path)
    with open(path, "rb") as file:
        kind, ending = "other", picture(file.read(12))
    if ending:
        kind = "image" if size <= SHOW_PICTURE else "other"
    elif size <= SHOW_TEXT:
        try:
            path.read_bytes().decode("utf-8")
            kind, ending = "html" if path.suffix.lower() in (".html", ".htm") else "text", "txt"
        except UnicodeDecodeError:
            pass
    entry = {"sha256": mark, "size": size, "kind": kind}
    if kind != "other":
        name = f"{mark[:32]}.{ending}"
        files[name] = path
        entry["url"] = "files/" + name
    return entry


def numbered(folder):
    """The numbered sub-folders (decisions/1, advice/2, ...), oldest first."""
    if not folder.is_dir():
        return []
    return sorted((p for p in folder.iterdir() if p.name.isdigit() and p.is_dir()), key=lambda p: int(p.name))


def kept(folder, sub, name):
    """The readable records folder/sub/<n>/name as [(n, record)]."""
    found = []
    for path in numbered(folder / sub):
        try:
            found.append((int(path.name), read_json(path / name)))
        except BAD_INPUT:
            continue
    return found


# --- reading what happened ------------------------------------------------------------------------------------------

def classic(path):
    data = read_json(path)
    if data.get("schema") != "faro-beams/1":
        raise ValueError(f"{Path(path).name}: the schema must be 'faro-beams/1'")
    participants = [{"id": text(p.get("id")), "model": text(p.get("model")) or text(p.get("id")),
                     "effort": text(p.get("effort")), "harness": text(p.get("harness"))}
                    for p in items(data.get("participants")) if text(p.get("id"))]
    beams = [{"id": text(b.get("id")), "name": text(b.get("name")) or text(b.get("id"))}
             for b in items(data.get("beams")) if text(b.get("id"))]

    def cell(raw):
        state = raw.get("state", "waiting")
        minutes = number(raw.get("minutes"))
        previews = mapping(raw.get("previews"))
        # a runner that only has the note can write "🔁 redone" as one of its " · " parts; it is shown as the mark
        parts = text(raw.get("note"), 400).split(" · ")
        note = " · ".join(part for part in parts if part != "🔁 redone")[:120]
        return {"state": state if isinstance(state, str) and state in CLASSIC_STATES else "unknown",
                "since": stamp(moment(raw.get("since"))), "minutes": None if minutes is None else round(minutes),
                "note": note, "redone": raw.get("redone") is True or "🔁 redone" in parts,
                "ticks": {text(k, 20): v is True for k, v in list(mapping(raw.get("ticks")).items())[:6]},
                # names inside the --files folder here; status() turns them into published pictures or drops them
                "previews": {mode: previews[mode] for mode in ("light", "dark") if isinstance(previews.get(mode), str)}}

    cells = mapping(data.get("cells"))
    written = moment(data.get("updated")) or moment(Path(path).stat().st_mtime)
    return {"updated": stamp(written), "participants": participants, "beams": beams,
            "cells": {p["id"]: {b["id"]: cell(mapping(mapping(cells.get(p["id"])).get(b["id"]))) for b in beams}
                      for p in participants}}


def alive(folder):
    """Is an engine there? It reads <run>/control; without that pipe, a scheduler holds the run's lock.
    None when this system cannot tell.

    Reads /proc/locks and never takes the lock itself, so a starting run is never refused because of the board."""
    try:
        if stat.S_ISFIFO((folder / "control").lstat().st_mode):
            # opening a pipe to write, without waiting, works only while somebody reads it; nothing is written
            os.close(os.open(folder / "control", os.O_WRONLY | os.O_NONBLOCK))
            return True
    except OSError as error:
        if error.errno == errno.ENXIO:  # nobody reads it
            return False
    try:
        inode = str((folder / "lock").stat().st_ino)
    except OSError:
        return False
    try:
        locks = Path("/proc/locks").read_text().splitlines()
    except OSError:
        return None
    # shortcut: matched by inode number alone (btrfs shows another device here); compare devices if that ever collides
    return any("FLOCK" in line and line.split()[-3].rsplit(":", 1)[-1] == inode for line in locks)


def run_mark(title, started):
    """An id to remember a run by, made from what is shown anyway and never from the folder's name."""
    return hashlib.sha1(f"{title}|{stamp(started)}".encode()).hexdigest()[:8]


def other_model(record):
    """The model the harness reported, when it is another than the assigned one; a provider prefix is not another."""
    ran = text(mapping(record.get("observed")).get("model"))
    return ran if ran.rsplit("/", 1)[-1] != text(record.get("model")).rsplit("/", 1)[-1] else ""


def credit(record):
    """Who a task's work is from, as judged and recorded."""
    if record.get("by") == "owner":
        return "Owner"
    ran = other_model(record)
    return (text(record.get("label")) or text(record.get("model"))) + (f" (reported running {ran})" if ran else "")


def lens(title, records, active, started=None):
    """A run's task records, reduced to what the page shows."""
    needs = {}
    for record in records:
        needs.setdefault(text(record.get("node")), [])
        needs[text(record.get("node"))] += [text(n) for n in mapping(record.get("needs"))]
    needs = {name: sorted({n for n in wanted if n in needs}) for name, wanted in needs.items()}
    waves = {}
    try:
        for name in TopologicalSorter(needs).static_order():
            waves[name] = 1 + max((waves.get(n, 0) for n in needs[name]), default=0)
    except CycleError:
        waves = dict.fromkeys(needs, 1)

    tasks = []
    for record in records:
        node = text(record.get("node"))
        raw = record.get("state")
        state = LENS_STATES.get(raw, "unknown") if isinstance(raw, str) else "unknown"
        if state == "running" and not active:  # the record alone does not prove anything is still working
            state = "unconfirmed" if active is None else "stopped"
        start = moment(record.get("started_at"))
        end = moment(record.get("ended_at"))
        seconds = (end - start).total_seconds() if start and end else number(record.get("duration_s"))
        owner = record.get("by") == "owner"
        why = record.get("why")
        tasks.append({"id": text(record.get("id"), 120), "node": node, "state": state, "wave": waves[node],
                      "needs": needs[node], "optional": record.get("optional") is True,
                      "model": "Owner" if owner else text(record.get("label")) or text(record.get("model")),
                      "effort": text(record.get("effort")), "harness": text(record.get("harness")),
                      "ran": other_model(record),
                      "since": stamp(start) if state == "running" else None,
                      "minutes": None if seconds is None or seconds < 0 or state == "running" else round(seconds / 60),
                      "partial": bool(record.get("missing")),
                      "why": None if why is None else why if isinstance(why, str) and why in WHY else "error",
                      "until": stamp(moment(record.get("retry_at"))),
                      "fresh": mapping(record.get("continuation")).get("kind") == "fresh"})
    tasks.sort(key=lambda task: task["wave"])
    return {"id": run_mark(title, started), "title": title, "lens": "", "started": stamp(started),
            "active": active is True, "tasks": tasks}


def run_records(folder, head):
    names = head.get("tasks")
    if not isinstance(names, list):
        raise ValueError("run.json lists no tasks")
    records = []
    for name in names:
        if not isinstance(name, str) or not SAFE.fullmatch(name):  # one folder name, never a path out of the run
            continue
        try:
            records.append(read_json(folder / "tasks" / name / "task.json") | {"id": name})
        except BAD_INPUT:  # one broken record must not hide the run
            records.append({"id": name, "node": name.split(".")[0], "state": "unreadable"})
    return records


def title_of(head):
    return text(head.get("title")) or "Lens run"


def sources(folder, beams=None, beam=None, joined=()):
    """What can be judged in a Beam folder: a Lens run folder, or <files>/<beam> of a classic Beam.

    {source id: {model, effort, harness, discipline, state, files: [(name, path)], made}}. beams is a classic status
    file. joined are more Lens run folders whose tasks are judged with this run's.
    made is what tells who the author is, None for your own step; it never reaches the page."""
    folder = Path(folder)
    found = {}
    if (folder / "run.json").is_file():
        for home in (folder, *map(Path, joined)):
            for record in run_records(home, read_json(home / "run.json")):
                name = record["id"]
                if name in found:
                    raise ValueError(f"Two joined runs have a task called '{name}'.")
                found[name] = {"model": credit(record),
                               "effort": text(record.get("effort")), "harness": text(record.get("harness")),
                               "discipline": text(record.get("node")),
                               "state": LENS_STATES.get(str(record.get("state")), "unknown"),
                               "files": listing(home / "tasks" / name / "out", home),
                               "made": None if record.get("by") == "owner" else
                               made(record.get("config"), other_model(record) or record.get("model"),
                                    record.get("label"), record.get("model"), record.get("harness"),
                                    record.get("seat"))}
        order = list(dict.fromkeys(source["discipline"] for source in found.values()))
        found = dict(sorted(found.items(), key=lambda item: order.index(item[1]["discipline"])))  # same work, side by side
    else:
        if not beams:
            raise ValueError("Give --beams with the status file, so the record can say which model each entry is from.")
        data = classic(beams)
        beam = beam or folder.resolve().name
        if beam not in {b["id"] for b in data["beams"]}:
            raise ValueError(f"The status file has no Beam '{beam}'. A classic Beam folder is named after its Beam.")
        for who in data["participants"]:
            found[who["id"]] = {"model": who["model"], "effort": who["effort"], "harness": who["harness"],
                                "discipline": "", "state": data["cells"][who["id"]][beam]["state"],
                                "files": listing(folder / who["id"], folder) if SAFE.fullmatch(who["id"]) else [],
                                "made": made(who["id"], who["model"], who["id"], who["harness"])}
    for n, record in kept(folder, "advice", "advice.json"):
        if record.get("kind") == "distill":
            by = mapping(record.get("by"))
            found[f"distillation-{n}"] = {
                "model": text(by.get("model")), "effort": text(by.get("effort")), "harness": text(by.get("harness")),
                "discipline": "", "state": "done", "files": listing(folder / "advice" / str(n) / "files", folder),
                "made": made(None, "", by.get("model"), by.get("harness"))}
    return found


def made(config, model, *names):
    return {"config": config, "model": text(model), "names": [n for n in map(text, (model, *names)) if len(n) > 1]}


# --- blind review ---------------------------------------------------------------------------------------------------

ORDER = threading.Lock()  # two first requests at once must not shuffle twice
UNSAVED, SAID = {}, set()  # the order of a Beam that has no folder yet; files already reported


def read_blind(path):
    """{source id: alias} of a blind.json; empty when there is none."""
    if not path.is_file():
        return {}
    data = read_json(path)
    known = data.get("aliases")
    if data.get("schema") != "faro-blind/1" or not isinstance(known, dict) or not all(
            isinstance(v, str) and re.fullmatch(r"entry-[1-9][0-9]{0,5}", v) for v in known.values()):
        raise ValueError("blind.json is not a faro-blind/1 file")
    return known


def aliases(folder, ids, key=""):
    """{source id: entry-N}, kept in <folder>/blind.json so the order stays; that file is never served."""
    with ORDER:
        path = folder / "blind.json" if folder else None
        known = read_blind(path) if path else UNSAVED.setdefault(key, {})
        new = [name for name in ids if name not in known]
        if new:
            random.SystemRandom().shuffle(new)
            taken = {*known.values(), *known, *ids}  # never an alias that is also somebody's real name
            known.update(zip(new, (a for n in count(1) if (a := f"entry-{n}") not in taken)))
            if path:
                replace(path, json.dumps({"schema": "faro-blind/1", "aliases": known,
                                          "made_at": stamp(datetime.now(timezone.utc))}).encode())
        return dict(known)


def rank(alias):
    return int(alias[6:])


def label(alias):
    return f"Entry {rank(alias)}"


def unnamed(item, alias):
    hidden = {"id": alias, "model": label(alias), "effort": "", "harness": ""}
    return item | hidden | ({"ran": ""} if "ran" in item else {})


def words(names):
    """A pattern for any of these as whole words, the longest first; None for none."""
    wanted = "|".join(map(re.escape, sorted(set(names), key=len, reverse=True)))
    return rf"(?<![A-Za-z0-9])(?:{wanted})(?![A-Za-z0-9])" if wanted else None


def warn(found, known):
    """One line on stderr for an entry whose text names its own author. The page is not told."""
    for key, source in found.items():
        pattern = source["made"] and words(source["made"]["names"])
        for name, path in source["files"][:MAX_FILES] if pattern else []:
            try:
                if path in SAID or path.stat().st_size > SHOW_TEXT:
                    continue
                hit = re.search(pattern, path.read_bytes().decode("utf-8"), re.IGNORECASE)
            except (OSError, UnicodeDecodeError):
                continue
            if hit:
                SAID.add(path)
                print(f"{known[key]}: {name} names its author", file=sys.stderr)


def unsigned(advice, folder, known, found):
    """AI advice without its author, and with the judge's own entry numbers turned into the ones on the page."""
    secrets = words([*known, *(n for s in found.values() if s["made"] for n in s["made"]["names"])])
    for item, (_, raw) in zip(advice, kept(folder, "advice", "advice.json")):
        item["by"] = {"model": "AI judge", "effort": "", "harness": ""}
        item["winners"] = [known[w] for w in item["winners"] if w in known]
        if item["kind"] == "distill":
            item["reason"] = "A combined version is among the entries."
            continue
        theirs = {name: label(known[key]) for name, key in mapping(raw.get("entries")).items()
                  if isinstance(key, str) and key in known}
        swap = theirs | {key: label(alias) for key, alias in known.items()}
        reason = re.sub(rf"{words(known) or '(?!)'}|\b[Ee]ntry[- ]?(?P<n>[0-9]+)\b",
                        lambda m: swap.get(f"entry-{m['n']}" if m["n"] else m[0], m[0]), item["reason"])
        if secrets and re.search(secrets, reason, re.IGNORECASE):  # a name in free text cannot be cut out safely
            reason = "The reason is shown once your decision is recorded."
        item["reason"] = reason


def blind_run(run, folder, joined):
    """A card without a recorded decision, with every entry as Entry N in one random order."""
    found = sources(folder, joined=joined)
    known = aliases(folder, [key for key, source in found.items() if source["made"]])
    warn(found, known)
    place = {alias: rank(alias) for alias in known.values()}
    run["tasks"] = sorted((unnamed(t, known[t["id"]]) if t["id"] in known else t for t in run["tasks"]),
                          key=lambda t: (t["wave"], place.get(t["id"], 0)))
    if "review" in run:
        entries = [unnamed(e, known[e["id"]]) if e["id"] in known else e for e in run["review"]["sources"]]
        order = list(dict.fromkeys(e["discipline"] for e in entries))
        run["review"]["sources"] = sorted(entries, key=lambda e: (order.index(e["discipline"]), place.get(e["id"], 0)))
        unsigned(run["advice"], folder, known, found)


def blind_classic(seats, beams, homes):
    """Participants become places Entry 1..N, shuffled for each Beam on its own, so a decided Beam gives nothing away
    about the others. A decided Beam carries its real names in its own cells."""
    if all(beam["outcome"] for beam in seats["beams"]):
        return
    people = {p["id"]: p for p in seats["participants"]}
    cells = {}
    for beam in seats["beams"]:
        key, folder, decided = beam["id"], homes.get(beam["id"]), beam["outcome"]
        found = sources(folder, beams, key) if folder else {}
        aliases(folder, list(people), key)
        known = aliases(folder, [name for name in found if name not in people], key)
        for name, person in people.items():
            shown = {k: person[k] for k in ("model", "effort", "harness")} if decided else {"note": "", "ticks": {}}
            cells.setdefault(known[name], {})[key] = seats["cells"][name][key] | shown
        if "review" in beam:
            entries = [e | {"id": known[e["id"]]} if decided else unnamed(e, known[e["id"]])
                       for e in beam["review"]["sources"]]
            beam["review"]["sources"] = sorted(entries, key=lambda e: rank(e["id"]))
        if decided:
            for winner in decided["winners"]:
                winner["source"] = known.get(winner["source"], winner["source"])
            for item in beam["advice"]:
                item["winners"] = [known.get(w, w) for w in item["winners"]]
            if beam["evidence"]:
                beam["evidence"]["seats"] = {known.get(k, k): v for k, v in beam["evidence"]["seats"].items()}
        else:
            warn(found, known)
            beam["evidence"] = None  # names runs and models
            if folder:
                unsigned(beam["advice"], folder, known, found)
    slots = sorted(cells, key=rank)
    empty = {"state": "waiting", "since": None, "minutes": None, "note": "", "redone": False, "ticks": {},
             "previews": {}}
    seats["participants"] = [{"id": s, "model": label(s), "effort": "", "harness": ""} for s in slots]
    seats["cells"] = {s: {beam["id"]: cells[s].get(beam["id"], empty) for beam in seats["beams"]} for s in slots}


def stage(states, closed, judged):
    """Where a Beam is, from files alone."""
    if any(state in ("running", "queued") for state in states):
        return "run"
    if closed:
        return "closed"
    if not states or all(state == "waiting" for state in states):
        return "prepare"
    if all(state in ENDED for state in states):
        return "judgment" if judged else "review"
    return "run"


def run_id(folder, n):
    """The identity of one decision's implementation: a new decision is a new run."""
    return digest(folder / "decisions" / str(n) / "record.json")[:16]


def safe_link(value):
    """A link the page may offer: http(s), or a path beside the board. Never javascript: or the like."""
    if not isinstance(value, str) or len(value) > 500 or not re.fullmatch(r"[!-~]+", value):
        return ""
    try:
        parts = urlsplit(value)
    except ValueError:
        return ""
    return value if parts.scheme in ("http", "https") or (not parts.scheme and not parts.netloc) else ""


def progress(folder, run, n):
    """What the site reported about one implementation run, or None when it has reported nothing."""
    path = folder / "progress" / f"{run}.json"
    if not path.is_file() or not inside(path, folder):
        return None
    try:
        data = read_json(path)
        if data.get("schema") != "faro-progress/1" or data.get("run") != run:
            raise ValueError("not this run's progress")
    except BAD_INPUT:
        data = {"state": "unknown"}
    state = data.get("state")
    return {"run": run, "decision": n,
            "state": state if state in ("accepted", "running", "done", "failed") else "unknown",
            "updated": stamp(moment(data.get("updated"))), "step": text(data.get("step")),
            "done": number(data.get("done")), "total": number(data.get("total")),
            "link": safe_link(data.get("link"))}


def short(value, limit=120):
    """text(), with a long hash cut to 16 characters."""
    return re.sub(r"([0-9a-f]{16})[0-9a-f]+", r"\1", text(value, 1000))[:limit]


def evidence(folder):
    """The Beam's evidence.json (check_completion.py --evidence-out), only its listed fields, else None."""
    path = folder / "evidence.json"
    if path.is_symlink() or not path.is_file() or not inside(path, folder):
        return None
    try:
        data = read_json(path)
    except BAD_INPUT:
        return None
    if data.get("schema") != "faro-evidence/1":
        return None
    seats = {}
    for name, seat in mapping(data.get("seats")).items():
        seat, run = mapping(seat), mapping(seat).get("run")
        outcome, mismatches = seat.get("outcome"), seat.get("mismatches")
        seats[short(name, 80)] = {
            "run": short(run, 81) if isinstance(run, str) and SAFE.fullmatch(run) else "",
            "outcome": outcome if isinstance(outcome, str) and outcome in OUTCOMES else "unknown",
            **{k: seat[k] if isinstance(seat.get(k), bool) else None for k in ("sealed", "anchored")},
            "mismatches": [short(m) for m in mismatches if isinstance(m, str)][:8]
            if isinstance(mismatches, list) else []}
    freeze = data.get("freeze")
    return {"state": short(data.get("state"), 40),
            "freeze": freeze if isinstance(freeze, str) and freeze in FREEZES else None,
            "seats": seats, "at": stamp(moment(data.get("at")))}


def frozen(folder, head):
    """What a Lens run froze at its start, and whether the roster has said something else since."""
    mark = head.get("frozen_sha256")
    try:
        said = (folder / "history.jsonl").read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        said = []
    changed = False
    for line in said:
        try:
            changed |= mapping(json.loads(line)).get("event") == "roster_changed"
        except BAD_INPUT:  # a half line
            continue
    return {"sha": mark[:16] if isinstance(mark, str) and re.fullmatch(r"[0-9a-f]{64}", mark) else None,
            "roster_changed": changed}


def lifecycle(folder, states, review):
    """Stage, recorded outcome, implementation progress and AI advice of one Beam. folder may be None."""
    decisions = kept(folder, "decisions", "record.json") if folder else []
    advice = kept(folder, "advice", "advice.json") if folder else []
    outcome, reports = None, []
    if decisions:
        number_, latest = decisions[-1]
        outcome = {"at": stamp(moment(latest.get("recorded_at"))), "records": len(decisions), "decision": number_,
                   "implement": latest.get("implement") is True, "run": run_id(folder, number_),
                   "winners": [{"source": text(w.get("source"), 120), "discipline": text(w.get("discipline")),
                                "model": text(w.get("model"), 200)} for w in items(latest.get("winners"))]}
        reports = [report for n, _ in decisions if (report := progress(folder, run_id(folder, n), n))]
        if review:
            outcome["reason"] = prose(latest.get("reason"))
    shown = [{"kind": "distill" if a.get("kind") == "distill" else "judge", "at": stamp(moment(a.get("at"))),
              "by": {k: text(mapping(a.get("by")).get(k)) for k in ("model", "effort", "harness")},
              "winners": [text(w, 120) for w in a.get("winners", []) if isinstance(w, str)]
              if isinstance(a.get("winners"), list) else [],
              "reason": prose(a.get("reason"))} for _, a in advice]
    return {"stage": stage(states, bool(decisions), bool(advice)), "outcome": outcome, "progress": reports,
            "advice": shown if review else []}


def reviewable(found, brief, files):
    """The submissions and the brief, published for comparison."""
    entries = [{"id": key, **{k: v for k, v in source.items() if k not in ("files", "made")},
                # shortcut: the page lists the first MAX_FILES and says how many more there are; page it if that happens
                "files": [{"name": name, **publish(path, files)} for name, path in source["files"][:MAX_FILES]],
                "more": max(0, len(source["files"]) - MAX_FILES)}
               for key, source in found.items() if source["files"] or source["state"] != "waiting"]
    return {"brief": [{"name": name, **publish(path, files)} if isinstance(path, Path) else
                      {"name": name, "kind": "words", "words": prose(path)} for name, path in brief],
            "sources": entries}


def node_briefs(graph, folder):
    """[(name, words or file)] of a graph: every node's brief and the shared vision files."""
    brief = [(text(name), node["brief"]) for name, node in mapping(graph.get("nodes")).items()
             if isinstance(mapping(node).get("brief"), str)]
    for name in graph.get("vision", []) if isinstance(graph.get("vision"), list) else []:
        if isinstance(name, str) and (folder / name).is_file() and inside(folder / name, folder):
            brief.append((name, folder / name))
    return brief


def read_run(folders, review, files, blind=False):
    """One card: a run folder, or a list whose first is the card and whose others add their tasks to it.
    Title, brief, decisions and progress are the first one's."""
    folder, *joined = map(Path, [folders] if isinstance(folders, (str, Path)) else folders)
    head = read_json(folder / "run.json")
    records = run_records(folder, head)
    run = lens(title_of(head), records, alive(folder), moment(head.get("started_at")))
    run["lens"] = text(mapping(head.get("lens")).get("name"))
    waves = {task["node"]: task["wave"] for task in run["tasks"]}
    for other in joined:
        theirs = read_json(other / "run.json")
        added = run_records(other, theirs)
        records += added
        more = lens(title_of(theirs), added, alive(other))  # its own scheduler's lock
        run["active"] |= more["active"]
        run["tasks"] += [task | {"wave": waves.get(task["node"], task["wave"])} for task in more["tasks"]]
    run["tasks"].sort(key=lambda task: task["wave"])
    run["joined"] = len(joined)
    run["frozen"] = frozen(folder, head)
    # a task you stopped has ended, like a failed one; one that only lost its engine has not
    halted = {record["id"] for record in records if record.get("state") == "stopped"}
    run |= lifecycle(folder, ["failed" if task["id"] in halted else task["state"] for task in run["tasks"]], review)
    if review:
        graph = mapping(head.get("graph"))
        run["review"] = reviewable(sources(folder, joined=joined), node_briefs(graph, folder / "vision"), files)
    if blind and not run["outcome"]:
        blind_run(run, folder, joined)
    return run


def prepared(graph_path, review, files):
    """A graph that has not been started: who would do what, in which order. Starts nothing."""
    import lens_config
    import lens_graph
    graph = lens_graph.load_graph(graph_path)
    key = graph.get("lens")
    lenses = lens_config.load_lenses()
    nodes = mapping(graph.get("nodes")).values()
    if not key and not any("discipline" in mapping(node) for node in nodes):  # it says itself who does what
        chosen = {"configured": True, "disciplines": {}}
    elif isinstance(key, str) and key in lenses:
        chosen = lenses[key]
    else:
        raise ValueError(f"{Path(graph_path).name}: the graph names no lens that is there")
    roster = lens_config.load_roster()

    def resolve(config):
        return lens_config.resolve(config, roster)

    errors, _ = lens_graph.check_graph(graph, chosen, resolve)
    if errors:
        raise ValueError(" ".join(errors))
    records = [task | {"state": "waiting" if task["state"] == "ready" else "unavailable"}
               for task in lens_graph.tasks(graph, chosen, resolve).values()]
    run = lens(title_of(graph), records, False)
    run |= {"lens": text(chosen.get("name")), "stage": "prepare", "outcome": None, "progress": [], "advice": []}
    if review:
        run["review"] = reviewable({}, node_briefs(graph, Path(graph["_dir"])), files)
    return run


def origin_of(url):
    """Check the one address the page may POST to. Returns the origin to allow, or None for the board's own."""
    if safe_link(url) and not any(c in url for c in "\"';,<>\\"):
        parts = urlsplit(url)
        if not parts.scheme:
            return None
        if re.fullmatch(r"[A-Za-z0-9.\-\[\]:]+", parts.netloc):
            return f"{parts.scheme}://{parts.netloc}"
    raise ValueError("A hand-off or verdict address must be a path on the board's web server or an http(s) address.")


def policy(*urls, base=CSP):
    """The page's content policy, allowing the addresses it was given to POST to."""
    origins = dict.fromkeys(filter(None, (origin_of(url) for url in urls if url)))
    return base.replace("connect-src 'self'", " ".join(["connect-src 'self'", *origins])) if origins else base


def found_runs(folder):
    """The run folders in one folder, newest first."""
    folder = Path(folder)
    if not folder.is_dir():
        raise ValueError(f"{folder.name} is not a folder")

    def started(run):
        try:
            at = moment(read_json(run / "run.json").get("started_at"))
        except BAD_INPUT:
            at = None
        return at.timestamp() if at else 0

    return sorted((p for p in folder.iterdir() if (p / "run.json").is_file()), key=started, reverse=True)


def status(beams=None, runs=(), graphs=(), folders=None, review=False, sample=False, handoff=None, verdict=None,
           *, runs_dir=None, lens_url=None, blind=False):
    """(the status file's content, {served name: file}). folders is the --files folder of the classic Beams.
    runs_dir holds any number of run folders, shown beside runs."""
    policy(handoff, verdict)  # a bad address is refused before anything is written
    if lens_url and not safe_link(lens_url):
        raise ValueError("The Lens address must be a path on the board's web server or an http(s) address.")
    if sample:
        beams, folders, review = PAGE / "sample" / "beams.json", PAGE / "sample" / "files", True
        graphs = [ROOT / "lens" / "examples" / "first-light" / "graph.json"]
        runs, runs_dir = (), None
    files, seats, homes = {}, None, {}
    folders = Path(folders) if folders else None
    if folders and not folders.is_dir():
        raise ValueError(f"{folders.name} is not a folder")
    if beams:
        seats = classic(beams)
        for beam in seats["beams"]:
            folder = folders / beam["id"] if folders and SAFE.fullmatch(beam["id"]) else None
            folder = folder if folder and folder.is_dir() and inside(folder, folders) else None
            cells = [seats["cells"][p["id"]][beam["id"]] for p in seats["participants"]]
            beam |= lifecycle(folder, [cell["state"] for cell in cells], review)
            beam["evidence"] = evidence(folder) if folder else None
            if review and folder:
                brief = [("brief.md", folder / "brief.md")] if (folder / "brief.md").is_file() \
                    and inside(folder / "brief.md", folder) else []
                beam["review"] = reviewable(sources(folder, beams, beam["id"]), brief, files)
            for cell in cells:
                shown = {}
                for mode, name in cell["previews"].items():
                    path = folders / name if folders else None
                    if (path and inside(path, folders) and path.is_file()
                            and publish_is_picture(path)):
                        shown[mode] = publish(path, files)["url"]
                cell["previews"] = shown
            if folder and not sample:  # the sample's folder is part of FARO and is not written into
                homes[beam["id"]] = folder
        if blind:
            blind_classic(seats, beams, homes)
    shown = [read_run(folder, review, files, blind) for folder in runs]
    if runs_dir:
        named = {Path(p).resolve() for run in runs for p in ([run] if isinstance(run, (str, Path)) else run)}
        for folder in found_runs(runs_dir):
            if folder.resolve() in named:
                continue
            try:
                shown.append(read_run(folder, review, files, blind))
            except BAD_INPUT as error:  # one broken run must not hide the others
                print(f"board: {folder.name}: {error}", file=sys.stderr)
    shown += [prepared(graph, review, files) for graph in graphs]
    if sample:
        seats["updated"] = None  # the age of a made-up file says nothing
    return {"schema": "faro-board/1", "asOf": stamp(datetime.now(timezone.utc)), "sample": sample,
            "classic": seats, "runs": shown, "handoff": {"url": handoff} if handoff else None,
            "verdict": {"url": verdict} if verdict else None,
            **({"lens": {"url": lens_url}} if lens_url else {})}, files


def publish_is_picture(path):
    with open(path, "rb") as file:
        return bool(picture(file.read(12))) and path.stat().st_size <= SHOW_PICTURE


# --- the page -------------------------------------------------------------------------------------------------------

def asset(name, theme=None, *urls):
    if name == "theme.css":
        return Path(theme).read_bytes() if theme else b"/* the default theme: nothing to override */\n"
    body = (PAGE / name).read_bytes()
    if name == "index.html":  # the page's own policy must allow the configured addresses too
        body = policy(*urls, base=body.decode()).encode()
    return body


def replace(path, body):
    part = path.with_name(path.name + ".part")
    part.write_bytes(body)
    part.replace(path)  # a reader never sees half a file


def build(source, out, theme=None, *urls):
    data, files = source()  # first, so that bad input changes nothing
    bodies = {name: asset(name, theme, *urls) for name in TYPES} | {"status.json": json.dumps(data).encode()}
    out = Path(out)
    (out / "files").mkdir(parents=True, exist_ok=True)
    for name, path in files.items():
        replace(out / "files" / name, path.read_bytes())
    for name, body in bodies.items():
        replace(out / name, body)
    for old in (out / "files").iterdir():  # what is no longer shown must not stay published
        if SERVED.fullmatch(old.name) and old.name not in files:
            old.unlink()


class Handler(BaseHTTPRequestHandler):
    """GET only: the board has no way to write anything. Another module may extend it; server() sets what it reads."""

    def local(self):
        """Was this board asked by its own name? Refuses anything else (DNS rebinding)."""
        here = self.server.server_address[1]
        if self.headers.get("Host") in (f"127.0.0.1:{here}", f"localhost:{here}"):
            return True
        self.send_error(403)
        return False

    def do_GET(self):
        if not self.local():
            return
        name = self.path.split("?", 1)[0].removeprefix("/") or "index.html"
        rules = None
        try:
            if name == "status.json":
                data, self.server.files = self.server.source()
                body, kind = json.dumps(data).encode(), "application/json"
            elif name in TYPES:
                body, kind = asset(name, self.server.theme, *self.server.urls), TYPES[name]
            elif name.startswith("files/") and SERVED.fullmatch(name[6:]):
                path = self.server.files.get(name[6:])
                body = path.read_bytes() if path else b""
                if not path or hashlib.sha256(body).hexdigest()[:32] != name[6:38]:  # changed since it was listed
                    return self.send_error(404)
                kind, rules = FILE_TYPES[name.rsplit(".", 1)[1]], "sandbox; default-src 'none'"
            else:
                return self.send_error(404)
        except BAD_INPUT as error:
            print(f"board: {error}", file=sys.stderr)  # the detail stays here, the page gets none of it
            return self.send_error(500)
        self.reply(body, kind, rules)

    def reply(self, body, kind, rules=None):
        self.send_response(200)
        for key, value in (("Content-Type", kind + "; charset=utf-8"), ("Content-Length", str(len(body))),
                           ("Cache-Control", "no-store"),
                           ("Content-Security-Policy", rules or policy(*self.server.urls)),
                           ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")):
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass  # the browser went elsewhere

    def log_message(self, *args):
        pass


def server(source, port, theme=None, *urls, handler=Handler):
    httpd = ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.source, httpd.theme, httpd.urls, httpd.files = source, theme, urls, {}
    return httpd


def parser():
    top = argparse.ArgumentParser(prog="board.py", description="FARO Board")
    commands = top.add_subparsers(dest="command", required=True, metavar="command")
    for name, words in (("serve", "show the board on this machine"), ("build", "write it as static files")):
        sub = commands.add_parser(name, help=words)
        sub.add_argument("--beams", help="classic Beam status file (faro-beams/1)")
        sub.add_argument("--files", help="folder of the classic Beams: <beam>/<participant>/..., and preview pictures")
        sub.add_argument("--run", action="append", nargs="+", default=[],
                         help="Lens run folder, may be given again; more folders after the first add their tasks to its card")
        sub.add_argument("--runs", help="folder of Lens run folders: all of them, newest first")
        sub.add_argument("--lens-url", help="address of your Lens page, for a link in the header")
        sub.add_argument("--graph", action="append", default=[], help="graph that is prepared but not started")
        sub.add_argument("--review", action="store_true", help="also publish briefs and submissions, to compare them")
        sub.add_argument("--blind", action="store_true",
                         help="show entries as Entry 1, 2, … until your decision is recorded")
        sub.add_argument("--sample", action="store_true", help="show the made-up sample instead")
        sub.add_argument("--theme", help="CSS file that overrides the colours")
        sub.add_argument("--handoff-url", help="your own address for the Implement button; without it there is none")
        sub.add_argument("--verdict-url", help="your own address that records a judgment; without it the page "
                                              "gives you a decision file")
        if name == "build":
            sub.add_argument("--out", required=True, help="the folder to write")
        else:
            sub.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1")

    def beam_command(name, words):
        sub = commands.add_parser(name, help=words, description=words)
        sub.add_argument("folder", help="Lens run folder, or <files>/<beam> of a classic Beam")
        return sub

    close = beam_command("close", "record the decision you made on the page")
    close.add_argument("decision", help="the decision file the page gave you")
    close.add_argument("--final", action="append", default=[], help="a final file you put together yourself")
    for name, words in (("judge", "ask a model for advice; it decides nothing"),
                        ("distill", "ask a model to combine the entries into one")):
        sub = beam_command(name, words)
        sub.add_argument("--with", dest="config", required=True, help="roster id: harness:model:effort:skillset")
        sub.add_argument("--runner", help="command that runs one task, as for lens.py run; default: the built-in adapters")
        if name == "distill":
            sub.add_argument("--from", dest="chosen", help="decision file: use only what it selects or combines")
    handoff = beam_command("handoff", "write a handoff file for your next step; implements nothing")
    handoff.add_argument("--out", help="default: beside the recorded decision")
    export = beam_command("export", "pack the accepted files, and who made them, into one zip")
    export.add_argument("--out", help="default: beside the recorded decision")
    claim = beam_command("claim", "for a site's own adapter: take an implementation run, once, before starting it")
    claim.add_argument("run", help="the run identity the page sent")
    for name in ("close", "judge", "distill"):
        commands.choices[name].add_argument("--beams", help="classic Beams only: the status file")
        commands.choices[name].add_argument("--join", action="append", default=[],
                                            help="a run whose tasks are in this run's card, may be given again")
    return top


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        if args.command in ("serve", "build"):
            def source():
                return status(args.beams, args.run, args.graph, args.files, args.review, args.sample, *urls,
                              runs_dir=args.runs, lens_url=args.lens_url, blind=args.blind)

            urls = args.handoff_url, args.verdict_url
            if args.theme:
                asset("theme.css", args.theme)
            if args.command == "build":
                build(source, args.out, args.theme, *urls)
                return 0
            source()  # say at once what is wrong
            with server(source, args.port, args.theme, *urls) as httpd:
                print(f"FARO Board: http://127.0.0.1:{httpd.server_address[1]}/  (Ctrl-C stops it)", flush=True)
                httpd.serve_forever()
        import board_close
        if args.command == "close":
            print(board_close.close(args.folder, args.decision, args.beams, args.final, args.join))
        elif args.command == "handoff":
            print(board_close.handoff(args.folder, args.out))
        elif args.command == "export":
            print(board_close.export(args.folder, args.out))
        elif args.command == "claim":
            print(board_close.claim(args.folder, args.run))
        else:
            runner = [sys.executable, str(ROOT / "tools" / "keeper_adapter.py")] if args.runner is None \
                else shlex.split(args.runner)
            print(board_close.ask(args.folder, args.command, args.config, runner, args.beams,
                                  getattr(args, "chosen", None), args.join))
    except BAD_INPUT as error:
        print(f"board: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
