#!/usr/bin/env python3
"""Freeze a Beam once, record the owner's one start outside it, and compare every seat's bundle with it.

  python3 tools/freeze.py make <beam>
  python3 tools/freeze.py start <beam> --by NAME [--record FILE]
  python3 tools/freeze.py check <beam> [--bundles DIR] [--start FILE] [--anchors FILE] [--json]

`make` reads <beam>/beam.json and writes manifests/<seat>.json and FREEZE.json. `start` writes the start record to
$FARO_HOME/starts/<id>.json and starts nothing. Exit 0: nothing changed or differs ("unknown" is reported, not failed).
Exit 1: refused, changed or differs. Exit 2: usage. Standard library only.
"""
import argparse, copy, hashlib, json, os, re, stat, sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import keeper_config
from check_completion import frozen_hash

SCHEMAS = {h: f"faro.{h}.manifest/v1" for h in ("claude-code", "pi", "codex")}
COMPARISONS = ("model-only", "model-plus-harness", "lens", "collaborative")
CLASSIFICATIONS = ("TRAINING_PERMITTED", "TRAINING_PROHIBITED")
OWNED = ("schema", "run_id", "data_use")  # written by this tool; a seat may not touch `task` either
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,35}")
LINES = ("assignment", "manifest", "starting folder", "model", "effort", "harness version", "data use", "seal")
NOTE = "seats may have seen different versions"


class Refused(Exception):
    """One plain sentence for the user."""


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _sha(data):
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).hexdigest()


def _number(text):  # JavaScript writes 2.0 as 2, so the harness's canonical hashes do too
    value = float(text)
    return int(value) if value.is_integer() else value


def _json(data):
    return json.loads(data, parse_float=_number)


def _read(path):
    """The JSON in a file, or None when there is none to be had."""
    try:
        return _json(Path(path).read_bytes())
    except (OSError, ValueError):
        return None


def _dict(value):
    return value if isinstance(value, dict) else {}


def _inside(beam, name, what):
    if not isinstance(name, str) or not name:
        raise Refused(f"{what}: a path inside the Beam folder is needed")
    path = beam / name
    if beam.resolve() not in path.resolve().parents:
        raise Refused(f"{what}: {name} leaves the Beam folder")
    return path


def _bytes(beam, name, what):
    try:
        return _inside(beam, name, what).read_bytes()
    except OSError as e:
        raise Refused(f"{what}: cannot read {name}: {e.strerror}")


def _workspace(beam, name):
    """Every file and link in the starting folder, by path. No link is followed."""
    root = _inside(beam, name, "workspace")
    if not root.is_dir():
        raise Refused(f"workspace: {name} is not a folder")
    real, out = root.resolve(), {}

    def stop(error):
        raise Refused(f"workspace: cannot list {error.filename}")
    for folder, dirs, files in os.walk(root, onerror=stop):
        for entry in dirs + files:
            path = Path(folder, entry)
            rel, mode = path.relative_to(root).as_posix(), path.lstat().st_mode
            if stat.S_ISLNK(mode):
                target = os.readlink(path)
                end = path.resolve()
                if os.path.isabs(target) or (end != real and real not in end.parents):
                    raise Refused(f"workspace: the link {rel} leaves the folder")
                out[rel] = {"sha256": _sha(os.fsencode(target)), "bytes": len(os.fsencode(target)), "link": target}
            elif stat.S_ISREG(mode):
                data = path.read_bytes()
                out[rel] = {"sha256": _sha(data), "bytes": len(data)}
            elif not stat.S_ISDIR(mode):
                raise Refused(f"workspace: {rel} is not a file, folder or link")
    return dict(sorted(out.items()))


def _merge(base, over):
    out = copy.deepcopy(base)
    for key, value in over.items():
        out[key] = _merge(out[key], value) if isinstance(value, dict) and isinstance(out.get(key), dict) else value
    return out


def _leaves(value, prefix=""):
    for key, item in value.items():
        if isinstance(item, dict) and item:
            yield from _leaves(item, f"{prefix}{key}.")
        else:
            yield prefix + key


def _build(beam_dir):
    """(freeze, manifests) as the Beam folder stands now; writes nothing."""
    beam = Path(beam_dir)
    doc = _read(beam / "beam.json")
    if not isinstance(doc, dict) or doc.get("schema") != "faro-beam/1":
        raise Refused("beam.json: unreadable, or its schema is not faro-beam/1")
    bid, seats, shared = doc.get("id"), doc.get("seats"), _dict(doc.get("shared"))
    if not isinstance(bid, str) or not ID.fullmatch(bid):
        raise Refused("beam.json: id must be letters, digits, . _ - (at most 36)")
    if not isinstance(seats, dict) or not seats:
        raise Refused("beam.json: seats are needed")
    if doc.get("comparison") not in COMPARISONS:
        raise Refused(f"beam.json: comparison is one of {', '.join(COMPARISONS)}")
    data_use = doc.get("data_use") or {"classification": "TRAINING_PROHIBITED"}
    if _dict(data_use).get("classification") not in CLASSIFICATIONS:
        raise Refused(f"beam.json: data_use.classification is one of {', '.join(CLASSIFICATIONS)}")
    for sub in doc.get("substitutions") or []:
        for key in ("seat", "asked", "runs", "approved_by", "approved_at"):
            if not str(_dict(sub).get(key) or "").strip():
                raise Refused(f"substitution {_dict(sub).get('seat')!r}: {key} is missing")
    for key in OWNED:
        if key in shared:
            raise Refused(f"shared touches '{key}': the freeze writes it")
    for key in ("prompt", "workdir_template"):
        if key in _dict(shared.get("task")):
            raise Refused(f"shared touches 'task.{key}': the freeze writes it")
    brief = _bytes(beam, doc.get("brief"), "brief")
    try:
        prompt = brief.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("brief: not UTF-8")
    workspace, template = {}, None
    if doc.get("workspace") is not None:
        workspace = _workspace(beam, doc["workspace"])
        template = os.path.relpath((beam / doc["workspace"]).resolve(), beam.resolve() / "manifests")
    completion = roster = None
    if doc.get("completion") is not None:
        try:
            held = _json(_bytes(beam, doc["completion"], "completion"))
        except ValueError:
            held = None
        if not isinstance(held, dict):
            raise Refused("completion: not a JSON object")
        completion = frozen_hash(held)  # the criteria only: runs and artifacts are filled in after the start
    if doc.get("roster") is not None:
        roster = _sha(_bytes(beam, doc["roster"], "roster"))
    manifests, frozen_seats = {}, {}
    for name, seat in sorted(seats.items()):
        harness, overlay = _dict(seat).get("harness"), _dict(seat).get("overlay") or {}
        if not ID.fullmatch(name) or harness not in SCHEMAS or not isinstance(overlay, dict):
            raise Refused(f"seat {name!r}: needs a plain name, a harness ({', '.join(SCHEMAS)}) and an overlay object")
        for key in OWNED + ("task",):
            if key in overlay:
                raise Refused(f"overlay of seat {name} touches '{key}': "
                              "only participant and harness settings may differ")
        manifest = _merge(shared, overlay)
        manifest.update(schema=SCHEMAS[harness], run_id=f"{bid}-{name}-1", data_use=data_use)
        manifest["task"] = {**_dict(manifest.get("task")), "prompt": prompt}
        if template:
            manifest["task"]["workdir_template"] = template
        manifests[name] = manifest
        frozen_seats[name] = {"harness": harness, "manifest": f"manifests/{name}.json",
                              "manifest_sha256": _sha(_canonical(manifest)), "differs": sorted(_leaves(overlay))}
    if doc["comparison"] == "model-only" and len({s["harness"] for s in frozen_seats.values()}) > 1:
        raise Refused("comparison model-only with more than one harness: say model-plus-harness")
    frozen = {"schema": "faro-freeze/2", "beam": bid, "title": doc.get("title"), "comparison": doc["comparison"],
              "files": {doc["brief"]: {"sha256": _sha(brief), "bytes": len(brief)}}, "workspace": workspace,
              "references": doc.get("references") or [], "source": doc.get("source") or [],
              "completion_sha256": completion, "roster_sha256": roster, "data_use": data_use,
              "substitutions": doc.get("substitutions") or [], "seats": frozen_seats}
    frozen["freeze_sha256"] = _sha(_canonical(frozen))
    return frozen, manifests


def _self_hash(frozen):
    return _sha(_canonical({k: v for k, v in frozen.items() if k not in ("freeze_sha256", "made_at")}))


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def make(beam_dir):
    beam = Path(beam_dir)
    frozen, manifests = _build(beam)
    frozen["made_at"] = _now()
    if (beam / "manifests").is_symlink():
        raise Refused("manifests is a link")
    (beam / "manifests").mkdir(exist_ok=True)
    written = [(beam / "manifests" / f"{n}.json", m) for n, m in manifests.items()]
    for path, value in written + [(beam / "FREEZE.json", frozen)]:
        if path.is_symlink():
            raise Refused(f"{path.name} is a link")
        path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return frozen


def _not_as_made(beam, frozen):
    """What on disk is no longer the freeze of the folder as it stands."""
    held = _read(beam / "FREEZE.json")
    out = []
    if not isinstance(held, dict) or not held.get("freeze_sha256") == frozen["freeze_sha256"] == _self_hash(held):
        out.append("FREEZE.json is not the freeze of this folder")
    for name, seat in frozen["seats"].items():
        manifest = _read(beam / seat["manifest"])
        if manifest is None or _sha(_canonical(manifest)) != seat["manifest_sha256"]:
            out.append(f"{seat['manifest']} is not the frozen manifest of {name}")
    return out


def _default_record(bid):
    return keeper_config.home() / "starts" / f"{bid}.json"


def start(beam_dir, by, record=None):
    beam = Path(beam_dir)
    frozen, _ = _build(beam)
    if _not_as_made(beam, frozen):
        raise Refused("the folder is not what was frozen: run make and look at it first")
    if not str(by).strip():
        raise Refused("--by: the owner's name is needed")
    path = Path(record) if record else _default_record(frozen["beam"])
    if beam.resolve() in path.resolve().parents:
        raise Refused("the start record must be outside the Beam folder")
    rec = {"schema": "faro-start/1", "beam": frozen["beam"], "freeze_sha256": frozen["freeze_sha256"],
           "completion_sha256": frozen["completion_sha256"], "by": by, "at": _now()}
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with open(path, "x", encoding="utf-8") as f:
            f.write(json.dumps(rec, indent=2, ensure_ascii=False) + "\n")
    except FileExistsError:
        raise Refused(f"already started: {path} is never overwritten")
    return rec


def _seen(record, *keys):
    """What a run record says was observed, as a list; [] when nothing was."""
    for key in keys:
        record = _dict(record).get(key)
    held = _dict(record)
    value = held.get("v") if held.get("p") == "observed" else None
    return [] if value is None else value if isinstance(value, list) else [value]


def _asked(asked, seen):
    if not seen or asked in (None, "default"):
        return "unknown"
    return "match" if all(x == asked for x in seen) else "differs"


def _observed(harness, record):
    """(models, efforts, harness versions) a bundle's run record observed."""
    p = ("participant",)
    if harness == "claude-code":
        return (_seen(record, *p, "observed_model") + _seen(record, *p, "models_in_messages"),
                _seen(record, *p, "observed_effort"), _seen(record, *p, "claude_code_version"))
    if harness == "pi":
        version = _dict(_dict(_dict(record).get("runtime")).get("pi")).get("coding_agent_version")
        models = _seen(record, *p, "model", "pi_selected") + _seen(record, *p, "model", "pi_message_model")
        if _dict(_dict(_dict(record).get("participant")).get("model")).get("substitution_detected") is True:
            models.append(None)  # the wire named another model
        return models, _seen(record, *p, "effort", "pi_effective"), [version] if version else []
    return (_seen(record, *p, "model", "rollout_turn_context") + _seen(record, *p, "model", "token_usage_record"),
            _seen(record, *p, "effort", "rollout_turn_context"),
            _seen(record, "harness_version", "rollout_cli_version"))


def _sealed(bundle, anchors, run):
    seal = _read(bundle / "SEAL.json")
    if not isinstance(seal, dict):
        return "unknown"
    body = {k: v for k, v in seal.items() if k != "seal_sha256"}
    listed = {f.get("path"): f.get("sha256") for f in seal.get("files") or [] if isinstance(f, dict)}
    now = {}
    for folder, _, files in os.walk(bundle):
        for entry in files:
            path = Path(folder, entry)
            rel = path.relative_to(bundle).as_posix()
            if rel not in ("SEAL.json", "harness-run-status.json") and stat.S_ISREG(path.lstat().st_mode):
                now[rel] = _sha(path.read_bytes())
    if seal.get("sealed") is not True or seal.get("seal_sha256") != _sha(_canonical(body)) or listed != now:
        return "differs"
    kept = [a.get("seal_sha256") for a in anchors if a.get("run_id") == run]
    if not kept:
        return "unknown"
    return "match" if all(k == seal["seal_sha256"] for k in kept) else "differs"


def _compare(beam, frozen, name, bundle, anchors):
    """The seat's lines against the freeze, and the harness versions its bundle observed."""
    lines = dict.fromkeys(LINES, "unknown")
    if bundle is None:
        return lines, []
    seat, run = frozen["seats"][name], bundle.name
    same = lambda ok: "match" if ok else "differs"
    expected = _read(beam / seat["manifest"])
    if expected is not None and _sha(_canonical(expected)) != seat["manifest_sha256"]:
        expected = None
    stored = _read(bundle / "manifest.json")
    prompt = _dict(_dict(stored).get("task")).get("prompt")
    if prompt is not None:  # private-data runs keep the prompt as its hash
        got = prompt.get("sha256") if isinstance(prompt, dict) else _sha(str(prompt))
        lines["assignment"] = same(got == next(iter(frozen["files"].values()))["sha256"])
    try:
        rows = [_json(x) for x in (bundle / "controller.chain.jsonl").read_bytes().split(b"\n") if x]
    except (OSError, ValueError):
        rows = []
    started = next((r.get("manifest_sha256") for r in rows if _dict(r).get("kind") == "run_start"), None)
    if expected is not None and started:
        expected = {**expected, "run_id": run}
        ok = started == _sha(_canonical(expected))
        task = _dict(stored).get("task")
        if ok and not any(isinstance(v, dict) for v in _dict(task).values()):
            ok = stored is None or _canonical(stored) == _canonical(expected)
        lines["manifest"] = same(ok)
    before = _dict(_read(bundle / "launch.json")).get("workdir_before")
    if isinstance(before, list):
        got = {f.get("path"): ("link", f["symlink"]) if "symlink" in f else f.get("sha256") for f in before}
        want = {p: ("link", f["link"]) if "link" in f else f["sha256"] for p, f in frozen["workspace"].items()}
        lines["starting folder"] = same(got == want)
    record = _dict(_read(bundle / "run-record.json"))
    models, efforts, versions = _observed(seat["harness"], record)
    participant = _dict(_dict(expected).get("participant"))
    lines["model"] = _asked(participant.get("model"), models)
    lines["effort"] = _asked(participant.get("effort"), efforts)
    used = _dict(record.get("data_use")).get("classification")
    if used:
        lines["data use"] = same(used == frozen["data_use"]["classification"])
    lines["seal"] = _sealed(bundle, anchors, run)
    return lines, versions


def _last_run(bundles, bid, name):
    """The seat's last attempt, `<beam>-<seat>-<n>`; None when there is none."""
    found = {}
    for path in Path(bundles).iterdir():
        match = re.fullmatch(re.escape(f"{bid}-{name}-") + r"(\d+)", path.name)
        if match and path.is_dir():
            found[int(match[1])] = path
    return found[max(found)] if found else None


def check(beam_dir, bundles=None, start=None, anchors=None):
    beam = Path(beam_dir)
    held = _read(beam / "FREEZE.json")
    try:
        current, why = _build(beam)[0], []
    except Refused as e:
        current, why = None, [str(e)]
    bid = (current or _dict(held)).get("beam") or _dict(_read(beam / "beam.json")).get("id")
    if not isinstance(bid, str) or not ID.fullmatch(bid):
        raise Refused(why[0] if why else "no Beam id")
    path = Path(start) if start else _default_record(bid)
    rec = None
    if start or os.path.lexists(path):
        rec = _read(path)
        if _dict(rec).get("schema") != "faro-start/1" or rec.get("beam") != bid:
            raise Refused(f"{path} is not a start record of {bid}")
    if current and (rec or held is not None):
        why = _not_as_made(beam, current)
        if rec and rec.get("freeze_sha256") != current["freeze_sha256"]:
            why.insert(0, "the folder is not what the owner started")
    state = "changed" if why and (rec or held is not None) else "verified" if rec else "unverified"
    notes = why
    if any(_dict(r).get("kind") in ("live", "evolving") for r in (current or _dict(held)).get("references") or []):
        notes.append(NOTE)
    out = {"schema": "faro-freeze-check/1", "beam": bid, "freeze": state, "notes": notes, "seats": {}}
    if bundles:
        if not isinstance(held, dict) or held.get("freeze_sha256") != _self_hash(held):
            raise Refused("no intact FREEZE.json to compare the bundles with")
        if not Path(bundles).is_dir():
            raise Refused(f"{bundles} is not a folder")
        kept = []
        if anchors:
            try:
                text = Path(anchors).read_text(encoding="utf-8", errors="replace")
            except OSError as e:
                raise Refused(f"anchors: cannot read {anchors}: {e.strerror}")
            for line in text.split("\n"):
                try:
                    kept.append(_dict(json.loads(line)))
                except ValueError:
                    pass
        versions = {}
        for name, seat in held["seats"].items():
            bundle = _last_run(bundles, bid, name)
            lines, seen = _compare(beam, held, name, bundle, kept)
            out["seats"][name] = {"run": bundle and bundle.name, "lines": lines, "harness_version": seen}
            versions.setdefault(seat["harness"], {})[name] = sorted(map(str, set(seen)))
        # the freeze names no version, so seats on one harness are compared with each other
        for group in versions.values():
            known = [v for v in group.values() if v]
            for name, mine in group.items():
                if mine and len(known) > 1:
                    agree = all(v == mine for v in known)
                    out["seats"][name]["lines"]["harness version"] = "match" if agree else "differs"
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(prog="freeze.py", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("make").add_argument("beam")
    p = sub.add_parser("start")
    p.add_argument("beam")
    p.add_argument("--by", required=True)
    p.add_argument("--record")
    p = sub.add_parser("check")
    p.add_argument("beam")
    for flag in ("--bundles", "--start", "--anchors"):
        p.add_argument(flag)
    p.add_argument("--json", action="store_true")
    a = parser.parse_args(argv)
    try:
        if a.command == "make":
            frozen = make(a.beam)
            print(f"{frozen['beam']}: frozen {frozen['freeze_sha256']}")
            if any(_dict(r).get("kind") in ("live", "evolving") for r in frozen["references"]):
                print(NOTE)
        elif a.command == "start":
            rec = start(a.beam, a.by, a.record)
            print(f"{rec['beam']}: start recorded for {rec['by']}. Keep this hash: {rec['freeze_sha256']}")
        else:
            res = check(a.beam, a.bundles, a.start, a.anchors)
            if a.json:
                print(json.dumps(res, indent=2, ensure_ascii=False))
            else:
                print(f"{res['beam']}: freeze: {res['freeze']}")
                for note in res["notes"]:
                    print(note)
                for name, seat in res["seats"].items():
                    seen = seat["harness_version"] or "none"
                    print(f"{name}: run {seat['run'] or 'none'}, harness version seen: {seen}")
                    for key, value in seat["lines"].items():
                        print(f"{name}: {key}: {value}")
            bad = res["freeze"] == "changed" or any("differs" in s["lines"].values() for s in res["seats"].values())
            return 1 if bad else 0
    except (Refused, keeper_config.ConfigError) as e:
        print(f"refused: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
