#!/usr/bin/env python3
"""Compute a Beam's completion state from <beam-dir>/COMPLETION.json and the artifacts it points to.

  python3 tools/check_completion.py <beam-dir> [--require complete] [--anchor HEX] [--start FILE] [--json] [--evidence-out FILE]
  python3 tools/check_completion.py <beam-dir> --hash

faro-completion/2 derives the state from each seat's last sealed run (`runs`); faro-completion/1 files still read, with their
`state_evidence` stamps. --anchor (a hash kept outside the Beam) and --start (the owner's start record) check the frozen block
against that outside copy; without either the freeze is `unverified`.

Rule: COMPLETION.json may carry an optional `grading` block (frozen criteria and the participant notice; hashed with the
frozen block only when present). If <beam-dir>/GRADES.json exists its grades are counted per seat and deliverable and printed,
and they never change the state; a grade anywhere else is ignored; the tool never writes one.

Prints the CURRENT STATE (the highest one the evidence supports; any state written in the file is never read) and the
required deliverables still missing, per seat. States: not_finished, execution_finished, collection_finished,
distillation_pending, beam_records_pending (v2), ready_for_independent_evaluation (v1), complete. `accepted` is the owner's
alone and is never computed.
Exit 0: the file format is valid. Exit 1: invalid or changed after the freeze (or, with --require complete, the state is not
complete). Exit 2: usage. --hash prints the frozen_sha256 to record at freeze time.
Shape and rules: docs/EXPERIMENT-TEMPLATE.md, Frozen completion block. Standard library only.
"""
import datetime, fnmatch, hashlib, json, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from check_selection import _stamp_ok

SCHEMA = "faro-completion/1"
SCHEMA2 = "faro-completion/2"
GRADES_SCHEMA = "faro-grades/1"
BEAM_KEY = "_beam"  # artifacts of deliverables with per_seat false
RUN_PROV = ("model", "harness", "effort", "route")
SEAT_PROV = RUN_PROV + ("produced_at",)
IGNORED = ("state", "status", "complete", "done", "accepted")
GRADE_KEYS = ("grade", "grades", "graded", "pass", "fail")  # a grade claimed in COMPLETION.json is ignored: only GRADES.json counts
NOT_EVALUATORS = {"core", "keeper", "the keeper", "orchestrator", "the orchestrator", "controller", "the controller", "coordinator",
                  "the coordinator", "sonnet", "helper"}
OUTCOMES = ("completed", "partial", "unavailable", "interrupted", "refused", "failed", "unknown")
OLD_STATES = {"completed": "completed", "partial": "partial", "model_failed": "failed", "infra_failed": "failed"}


def _canon_sha(doc, ascii_only=False):
    blob = json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=ascii_only)
    return hashlib.sha256(blob.encode("utf-8", "surrogatepass")).hexdigest()


def frozen_hash(doc):
    """sha256 of the frozen block: the seats, the deliverables, the grading block when present and, in v2, the schema and the
    evaluator list (clarifications are not part of it)."""
    frozen = {"seats": doc.get("seats"), "deliverables": doc.get("deliverables")}
    if "grading" in doc:  # only when present, so every hash frozen before grading existed stays valid
        frozen["grading"] = doc["grading"]
    if doc.get("schema") == SCHEMA2:  # else relabelling the file as v1 would drop the sealed-run rules unnoticed
        frozen["schema"] = SCHEMA2
        frozen["evaluators"] = doc.get("evaluators")
    return _canon_sha(frozen, ascii_only=True)


def _file_sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _filled(v):
    return isinstance(v, str) and v.strip() != ""


def _dict(v):
    return v if isinstance(v, dict) else {}


def _read_json(path):
    try:
        with open(path) as f:
            return _dict(json.load(f))
    except (OSError, ValueError):
        return {}


def _linked(root, path):
    """True when anything between root (itself trusted) and path is a link."""
    rel = os.path.relpath(path, root)
    cur = root
    for part in rel.split(os.sep):
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            return True
    return False


def _one(v):
    """A record's {"v": ...} value as one string, or None when nobody observed it."""
    v = _dict(v).get("v")
    if isinstance(v, list):
        v = ", ".join(str(x) for x in v if x not in (None, "")) or None
    return None if v in (None, "") else str(v)


def _first(*values):
    return next((v for v in map(_one, values) if v is not None), None)


def _sealed_files(bundle, seal):
    """{path: sha256} of the sealed files that are still on disk unchanged, and whether that is every one of them."""
    good, whole = {}, isinstance(seal.get("files"), list)
    for f in seal.get("files") if whole else []:
        rel = _dict(f).get("path")
        full = os.path.join(bundle, rel) if _filled(rel) else None
        if (full and not os.path.isabs(rel) and ".." not in rel.split("/") and not _linked(bundle, full)
                and os.path.isfile(full) and _file_sha(full) == f.get("sha256")):
            good[rel] = f["sha256"]
        else:
            whole = False
    return good, whole


def run_facts(bundle):
    """What one evidence bundle proves. Only files the seal lists (and that still match it) are read, plus the status file."""
    seal = _read_json(os.path.join(bundle, "SEAL.json"))
    status = _read_json(os.path.join(bundle, "harness-run-status.json"))
    body = {k: v for k, v in seal.items() if k != "seal_sha256"}
    digest = _canon_sha(body) if body else None
    listed, whole = _sealed_files(bundle, seal)
    sealed = (digest is not None and digest == seal.get("seal_sha256") and seal.get("sealed") is True and whole
              and status.get("seal_sha256", digest) == digest)

    def held(name):
        return _read_json(os.path.join(bundle, name)) if name in listed else {}

    rec, manifest = held("run-record.json"), held("manifest.json")
    after = []
    if "controller.chain.jsonl" in listed:
        with open(os.path.join(bundle, "controller.chain.jsonl"), encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if _dict(row).get("kind") == "workdir_after":
                    after = row.get("files") or []
    files = set(listed.values()) | {f["sha256"] for f in after if isinstance(f, dict) and _filled(f.get("sha256"))}

    harness = rec.get("harness")
    harness = harness.get("name") if isinstance(harness, dict) else harness
    harness = harness.removeprefix("faro-") if _filled(harness) else None
    p = _dict(rec.get("participant"))
    m, e = _dict(p.get("model")), _dict(p.get("effort"))
    # the three adapters' shapes: Claude Code (flat), Pi and Codex (nested under model and effort)
    model = _first(p.get("observed_model"), p.get("models_in_messages"), m.get("provider_declared"), m.get("sent_on_wire"),
                   m.get("pi_message_model"), m.get("pi_selected"), m.get("rollout_turn_context"), m.get("token_usage_record"),
                   m.get("thread_settings"))
    effort = _first(p.get("observed_effort"), e.get("provider_acknowledged"), e.get("pi_effective"),
                    e.get("rollout_turn_context"), e.get("thread_settings"))
    route = _first(_dict(p.get("config")).get("route")) or _dict(manifest.get("participant")).get("route")
    outcome = _dict(seal.get("terminal")).get("outcome") or status.get("outcome") or OLD_STATES.get(str(status.get("state")))
    return {"run_id": rec.get("run_id") or status.get("run_id"), "outcome": outcome if outcome in OUTCOMES else "unknown",
            "sealed": sealed, "seal_sha256": digest, "model": model, "harness": harness, "effort": effort, "route": route,
            "asked": {"model": _first(p.get("requested_model"), m.get("requested")),
                      "effort": _first(p.get("requested_effort"), e.get("requested"))},
            "audit": _dict(seal.get("terminal")).get("audit") or status.get("audit"), "files": sorted(files)}


def _anchored(bundle, facts):
    """True/False from the anchor line the runner appended beside the bundle; None when there is none."""
    found = None
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(bundle)), "anchors.jsonl"), errors="replace") as f:
            for line in f:
                try:
                    row = _dict(json.loads(line))
                except ValueError:
                    continue
                if row.get("run_id") == facts["run_id"] and facts["run_id"]:
                    found = row.get("seal_sha256") == facts["seal_sha256"]
    except OSError:
        pass
    return found


def _seat_run(beam_dir, seat, doc, warns):
    """The seat's last attempt: (summary for the report or None, facts, why it does not count or None)."""
    attempts = _dict(doc.get("runs")).get(seat)
    if not isinstance(attempts, list) or not attempts:
        return None, None, "no run recorded"
    last = _dict(attempts[-1])
    ref = last.get("bundle")
    if not _filled(ref) or ".." in ref.split("/"):
        return None, None, "the last run names no bundle inside the beam"
    bundle = os.path.join(beam_dir, os.path.expanduser(ref))
    facts = run_facts(bundle)
    name = facts["run_id"] or os.path.basename(ref.rstrip("/"))
    sealed = facts["sealed"] and last.get("seal_sha256") == facts["seal_sha256"]
    info = {"run": name, "outcome": facts["outcome"], "sealed": sealed, "anchored": _anchored(bundle, facts), "mismatches": []}
    for k in ("model", "effort"):
        asked, ran = facts["asked"][k], facts[k]
        # "default" asks for nothing in particular, so whatever ran matches it
        if asked and ran and asked.casefold() not in ("default", ran.casefold()):
            info["mismatches"].append(f"{k}: asked {asked}, ran {ran}")
    if info["anchored"] is False:
        warns.append(f"run {name}: its seal differs from the line in anchors.jsonl")
    if facts["audit"] == "inconsistent":
        warns.append(f"run {name}: its audit says inconsistent")
    if not sealed:
        return info, facts, "the run is not sealed, or its seal or files differ from the recorded hash"
    if facts["outcome"] != "completed":
        accepted = [c for c in doc.get("owner_clarifications") or [] if name in (c.get("accepts_runs") or [])]
        if not accepted:
            return info, facts, f"run ended as {facts['outcome']}"
        warns.append(f"run {name} ended as {facts['outcome']} and is counted: an owner clarification accepts it")
    return info, facts, None


def _check_deliverable(d, where, errs):
    if not isinstance(d, dict) or not _filled(d.get("id")):
        errs.append(f"{where}: needs an id")
        return
    if not isinstance(d.get("required"), bool) or not isinstance(d.get("per_seat"), bool):
        errs.append(f"{where} {d['id']}: required and per_seat must be true or false")
    if not _filled(d.get("artifact_glob_or_path") or d.get("artifact")):
        errs.append(f"{where} {d['id']}: needs artifact or artifact_glob_or_path")
    if d.get("independent") is True and d.get("per_seat") is not True:
        errs.append(f"{where} {d['id']}: independent needs per_seat true")


def _check_evaluators(ev, seats, errs):
    if not isinstance(ev, list) or not all(isinstance(e, dict) and _filled(e.get("id")) and e.get("kind") in ("person", "model")
                                           for e in ev):
        errs.append("evaluators must be a list of {id, kind: person or model, model}")
        return
    ids = [e["id"].strip().casefold() for e in ev]
    if len(set(ids)) != len(ids):
        errs.append("evaluators: duplicate id")
    for i in set(ids) & {s.casefold() for s in seats}:
        errs.append(f"evaluators: {i} is a seat id; a participant cannot evaluate")


def _check_grading(g, doc, errs, warns):
    if not isinstance(g, dict):
        errs.append("grading must be an object")
        return
    cr = g.get("criteria")
    if not isinstance(cr, list) or not cr:
        errs.append("grading.criteria must be a non-empty list")
    else:
        for n, c in enumerate(cr, 1):
            if not isinstance(c, dict) or not _filled(c.get("id")) or not _filled(c.get("text")):
                errs.append(f"grading.criteria[{n}]: needs id and text")
        cids = [c.get("id") for c in cr if isinstance(c, dict)]
        if len(set(cids)) != len(cids):
            errs.append("grading.criteria: duplicate id")
    for k in ("participant_notice", "graded_by"):
        if not _filled(g.get(k)):
            errs.append(f"grading.{k} missing")
    fa = g.get("frozen_at")
    if fa is None and doc.get("frozen_at") is not None:
        errs.append("grading.frozen_at missing: the Beam was frozen, so the grading criteria were too")
    elif fa is not None and not _stamp_ok(fa):
        errs.append("grading.frozen_at must be null or UTC like 2026-12-16T12:00:00Z")
    elif fa is not None and _stamp_ok(doc.get("launch_released_at")) and fa > doc["launch_released_at"]:
        warns.append("grading criteria were not frozen before launch (grading.frozen_at is after launch_released_at)")


def _read_grades(beam_dir, doc, seats, delivs, warns):
    """Counts from GRADES.json per seat and per-seat deliverable; None when there is no file. Never touches the state."""
    path = os.path.join(beam_dir, "GRADES.json")
    if not os.path.exists(path):
        return None
    try:
        with open(path) as f:
            gd = json.load(f)
        assert isinstance(gd, dict) and gd.get("schema") == GRADES_SCHEMA, f"schema must be {GRADES_SCHEMA}"
        assert isinstance(gd.get("entries"), list), "entries must be a list"
    except (OSError, ValueError, AssertionError) as e:
        warns.append(f"GRADES.json ignored: {e}")
        return None
    if gd.get("beam") != doc.get("beam"):
        warns.append("GRADES.json names another beam: ignored")
        return None
    if "grading" not in doc:
        warns.append("GRADES.json without a frozen grading block: grades of an earlier assignment, judged against its original task")
    pairs = {(s, d["id"]) for d in delivs if isinstance(d, dict) and d.get("per_seat") is True for s in seats}
    v2 = doc.get("schema") == SCHEMA2
    listed = {e["id"].strip().casefold() for e in doc.get("evaluators") or []} if v2 else set()
    criteria = {c["id"] for c in _dict(doc.get("grading")).get("criteria") or []}
    barred = NOT_EVALUATORS | {s.casefold() for s in seats}
    latest = {}
    for n, e in enumerate(gd["entries"], 1):
        ok = (isinstance(e, dict) and (e.get("seat"), e.get("deliverable")) in pairs and e.get("grade") in ("pass", "fail")
              and _filled(e.get("graded_by")) and _stamp_ok(e.get("graded_at")) and _filled(e.get("criteria_ref"))
              and isinstance(e.get("evidence_refs"), list))
        if not ok:
            warns.append(f"GRADES.json entries[{n}] ignored: unknown seat or deliverable, grade not pass or fail, or a field missing")
        elif (e["graded_by"].strip().casefold() not in listed) if v2 else (e["graded_by"].strip().casefold() in barred):
            warns.append(f"GRADES.json entries[{n}] ignored: graded_by {e['graded_by']!r} is not an independent evaluator")
        elif v2 and not all(c.strip() in criteria for c in e["criteria_ref"].split(",")):
            warns.append(f"GRADES.json entries[{n}] ignored: criteria_ref {e['criteria_ref']!r} is not a frozen criterion id")
        else:
            k = (e["seat"], e["deliverable"])
            if k not in latest or e["graded_at"] >= latest[k]["graded_at"]:
                latest[k] = e
    out = {}
    for s, d in sorted(pairs):
        g = latest.get((s, d))
        out.setdefault(s, {})[d] = {"pass": int(bool(g and g["grade"] == "pass")), "fail": int(bool(g and g["grade"] == "fail")),
                                    "ungraded": int(g is None)}
    return out


def _verify(seat, d, rec, base, ref, run=None):
    """None if the deliverable is verified for this seat, else the reason it is not. run (v2): the seat's sealed run facts."""
    if not isinstance(rec, dict) or not _filled(rec.get("path")):
        return "no artifact recorded"
    pattern = (d.get("artifact_glob_or_path") or d.get("artifact")).replace("{seat}", seat or "").replace("<seat>", seat or "")
    # a frozen location may name a folder: any file inside it matches
    outside = f"path {rec['path']} is outside the frozen location {pattern}"
    if ".." in rec["path"].split("/") or not (fnmatch.fnmatchcase(rec["path"], pattern)
                                              or fnmatch.fnmatchcase(rec["path"], pattern.rstrip("/") + "/*")):
        return outside
    pth = os.path.expanduser(rec["path"])   # a Dropbox ZIP is recorded as ~/Dropbox/... so no home name enters the repo
    # a relative path resolves under the beam folder, or under the repo root (frozen locations are written repo-relative)
    if rec["path"].startswith("~"):
        root, full = os.path.expanduser("~"), pth
    elif os.path.isabs(pth):
        if not os.path.isabs(pattern):
            return outside
        root, full = os.sep, pth
    else:
        root = next((r for r in (base, os.path.join(base, "..", "..")) if os.path.lexists(os.path.join(r, pth))), base)
        root = os.path.realpath(root)
        full = os.path.join(root, pth)
    if _linked(root, full):
        return outside + " (a link on the way)"
    if not os.path.isfile(full):
        return "file not found"
    if rec.get("sha256") != _file_sha(full):
        return "sha256 does not match the file"
    if run is not None:  # v2: the sealed run is the provenance
        return None if rec["sha256"] in run["files"] else "not in that seat's sealed run"
    prov = rec.get("provenance")
    if not isinstance(prov, dict):
        return "no provenance recorded"
    for k in d.get("provenance_required") or (SEAT_PROV if seat else ("produced_at", "produced_by")):
        if not _filled(prov.get(k)):
            return f"provenance missing {k}"
    if not _stamp_ok(prov.get("produced_at")):
        return "provenance produced_at is not UTC like 2026-12-16T12:00:00Z"
    if seat and prov.get("produced_by") != seat:
        return "not produced by the seat itself"
    for k in RUN_PROV if d.get("independent") and ref else ():
        if k in ref and prov.get(k) != ref[k]:
            return f"provenance {k} differs from the seat's run"
    return None


def _words(beam_dir, rec):
    """The words of a verified distillation, or None when it is not text (its sha256 still tells copies apart)."""
    pth = os.path.expanduser(rec["path"])
    full = next((c for c in (os.path.join(beam_dir, pth), os.path.join(beam_dir, "..", "..", pth)) if os.path.isfile(c)), pth)
    try:
        with open(full, encoding="utf-8") as f:
            return f.read().casefold().split()
    except (OSError, UnicodeDecodeError):
        return None


def _runs_of_8(words):
    return {tuple(words[i:i + 8]) for i in range(len(words) - 7)}


def _copied(seat, did, rec, words, earlier, warns):
    """Why this distillation repeats an earlier seat's, or None; a mostly shared text is only a warning."""
    for other, sha, theirs in earlier:
        if sha == rec["sha256"] or (words and words == theirs):
            return f"same text as seat {other}: not an independent distillation"
    for other, _, theirs in earlier:
        a, b = _runs_of_8(words or []), _runs_of_8(theirs or [])
        share = len(a & b) / min(len(a), len(b)) if a and b else 0
        if share >= 0.8:
            warns.append(f"{seat} {did} shares {share:.0%} of its 8-word runs with seat {other}")
    return None


def _check_freeze(res, doc, beam_dir, anchor, start):
    """'changed' when the frozen block differs from its own hash or from the copy kept outside; 'verified' needs that copy."""
    now = frozen_hash(doc)
    changed, verified = [], False
    if doc.get("frozen_sha256") is not None and doc["frozen_sha256"] != now:
        changed.append("frozen block (seats and deliverables) differs from frozen_sha256: criteria were changed after the freeze; "
                       "record a dated owner_clarification instead")
    freeze = _read_json(os.path.join(beam_dir, "FREEZE.json"))
    body = {k: v for k, v in freeze.items() if k not in ("freeze_sha256", "made_at")}
    freeze_sha = _canon_sha(body) if body else None
    if anchor is not None:
        if anchor == now or (anchor == freeze_sha and body.get("completion_sha256") == now):
            verified = True
        else:
            changed.append("the frozen block differs from the --anchor hash kept outside the beam")
    if start is not None:
        rec = _read_json(start)
        if not rec:
            res["errors"].append(f"start record unreadable: {start}")
        elif not rec.get("completion_sha256"):
            res["warnings"].append("the start record holds no completion hash: the freeze stays unverified")
        elif rec["completion_sha256"] != now or (freeze_sha and rec.get("freeze_sha256") != freeze_sha):
            changed.append("the beam differs from the owner's start record")
        else:
            verified = True
    res["errors"].extend(changed)
    res["freeze"] = "changed" if changed else "verified" if verified else "unverified"


def evaluate(beam_dir, anchor=None, start=None):
    res = {"beam": None, "state": "invalid", "freeze": "unverified", "runs": {}, "missing": [], "errors": [], "warnings": [], "info": []}
    errs, warns = res["errors"], res["warnings"]
    try:
        with open(os.path.join(beam_dir, "COMPLETION.json")) as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        errs.append(f"COMPLETION.json unreadable: {e}")
        return res
    if not isinstance(doc, dict) or doc.get("schema") not in (SCHEMA, SCHEMA2):
        errs.append(f"schema must be {SCHEMA} or {SCHEMA2}")
        return res
    v2 = doc["schema"] == SCHEMA2
    res["beam"] = doc.get("beam")
    seats, delivs = doc.get("seats"), doc.get("deliverables")
    if not isinstance(seats, list) or not seats or not all(_filled(s) for s in seats) or len(set(seats)) != len(seats):
        errs.append("seats must be a non-empty list of unique ids")
        seats = []
    if not isinstance(delivs, list):
        errs.append("deliverables must be a list")
        delivs = []
    for n, d in enumerate(delivs, 1):
        _check_deliverable(d, f"deliverables[{n}]", errs)
    ids = [d.get("id") for d in delivs if isinstance(d, dict)]
    if len(set(ids)) != len(ids):
        errs.append("deliverables: duplicate id")
    if not any(isinstance(d, dict) and d.get("required") is True for d in delivs):
        errs.append("no required deliverable frozen (a Beam with nothing required is never complete by default)")
    for k in ("frozen_at", "launch_released_at"):
        if doc.get(k) is not None and not _stamp_ok(doc[k]):
            errs.append(f"{k} must be null or UTC like 2026-12-16T12:00:00Z")
    if doc.get("frozen_at") is None:
        warns.append("criteria were not frozen before launch")
    else:
        if not _filled(doc.get("frozen_by")):
            errs.append("frozen_by missing")
        if _stamp_ok(doc["frozen_at"]) and _stamp_ok(doc.get("launch_released_at")) and doc["frozen_at"] > doc["launch_released_at"]:
            warns.append("criteria were not frozen before launch (frozen_at is after launch_released_at)")
        if doc.get("frozen_sha256") is None:
            (errs if v2 else warns).append("frozen_at is set without frozen_sha256: a later change cannot be seen")
    _check_freeze(res, doc, beam_dir, anchor, start)
    for k in IGNORED:
        if k in doc:
            warns.append(f"'{k}' in the file is ignored: state is computed from evidence, never read")
    if "grading" in doc:
        _check_grading(doc["grading"], doc, errs, warns)
    else:
        res["info"].append("no grading block (grading is optional and never retroactive)")
    if v2 and "evaluators" in doc:
        _check_evaluators(doc["evaluators"], seats, errs)
    recs = [r for held in _dict(doc.get("artifacts")).values() if isinstance(held, dict) for r in held.values() if isinstance(r, dict)]
    claimed = [k for k in GRADE_KEYS if k in doc or any(k in r for r in recs)]
    for k in claimed:
        warns.append(f"a grade claimed in COMPLETION.json ('{k}') is ignored: grades are read only from GRADES.json")
    ev = _dict(doc.get("state_evidence"))
    if v2:
        if ev:
            warns.append("state_evidence is ignored: faro-completion/2 derives it from the sealed runs")
    else:
        for k in ev:
            if k not in ("execution_finished", "collection_finished"):
                warns.append(f"state_evidence.{k} is ignored")
        for k in ("execution_finished", "collection_finished"):
            if ev.get(k) is not None and not _stamp_ok(ev[k]):
                errs.append(f"state_evidence.{k} must be UTC like 2026-12-16T12:00:00Z")
    for n, c in enumerate(doc.get("owner_clarifications") or [], 1):
        if not isinstance(c, dict) or not _stamp_ok(c.get("at")) or not _filled(c.get("instruction_id")) or not _filled(c.get("text")):
            errs.append(f"owner_clarifications[{n}]: needs at (UTC), instruction_id and text")
            continue
        for d in c.get("adds_deliverables") or []:
            _check_deliverable(d, f"owner_clarifications[{n}].adds_deliverables", errs)
            if isinstance(d, dict) and d.get("id") in ids:
                errs.append(f"owner_clarifications[{n}]: {d['id']} duplicates a frozen deliverable (a clarification only adds)")
            elif isinstance(d, dict):
                delivs = delivs + [d]
                ids.append(d.get("id"))
    if errs:
        return res
    arts = _dict(doc.get("artifacts"))
    runs = {}
    if v2:
        for seat in seats:
            info, facts, why = _seat_run(beam_dir, seat, doc, warns)
            runs[seat] = (facts, why)
            if info:
                res["runs"][seat] = info
    coll, ind, beam, texts = [], [], [], {}
    for d in delivs:
        if d["required"] is not True:
            continue
        for seat in seats if d["per_seat"] else [None]:
            held = arts.get(seat or BEAM_KEY) or {}
            rec = held.get(d["id"])
            ref = None
            facts, why = runs.get(seat, (None, None))
            if seat and not v2:  # the seat's own run: the first per-seat, non-independent deliverable
                first = next((x for x in delivs if x["per_seat"] and not x.get("independent")), None)
                ref = ((arts.get(seat) or {}).get(first["id"]) or {}).get("provenance") if first else None
            why = why or _verify(seat, d, rec, beam_dir, ref if isinstance(ref, dict) else None, facts)
            if facts and isinstance(rec, dict):
                for k in RUN_PROV:
                    typed, ran = _dict(rec.get("provenance")).get(k), facts[k]
                    line = f"{k}: typed {typed}, ran {ran}"
                    if _filled(typed) and ran and typed.casefold() != str(ran).casefold() and line not in res["runs"][seat]["mismatches"]:
                        res["runs"][seat]["mismatches"].append(line)
            if why is None and d.get("independent"):
                words = _words(beam_dir, rec)
                earlier = texts.setdefault(d["id"], [])
                why = _copied(seat, d["id"], rec, words, earlier, warns)
                earlier.append((seat, rec["sha256"], words))
            if why:
                res["missing"].append((seat, d["id"], why))
                (ind if d.get("independent") else coll if seat else beam).append(seat)
    if v2:
        ex = co = all(why is None for _, why in runs.values())
    else:
        ex, co = ev.get("execution_finished"), ev.get("collection_finished")
        if co and not ex:
            warns.append("collection_finished without execution_finished: state capped at collection_finished")
        if ex and co and co < ex:
            warns.append("collection_finished is earlier than execution_finished")
    if not co:
        state = "execution_finished" if ex else "not_finished"
    elif coll:
        state = "execution_finished" if ex else "not_finished"  # collection is stamped but not proven
    elif ind:
        state = "distillation_pending"
    elif beam:
        state = "beam_records_pending" if v2 else "ready_for_independent_evaluation"
    else:
        state = "complete"
    if not ex and state not in ("not_finished", "collection_finished"):
        state = "collection_finished"
    res["state"] = state
    grades = _read_grades(beam_dir, doc, seats, delivs, warns)
    if grades is not None:
        res["grades"] = grades
    return res


def main(argv):
    args = argv[1:]
    show_hash, as_json = "--hash" in args, "--json" in args
    args = [a for a in args if a not in ("--hash", "--json")]
    opts = {}
    for flag in ("--require", "--anchor", "--start", "--evidence-out"):
        if flag in args:
            i = args.index(flag)
            if i + 1 >= len(args):
                print(__doc__)
                return 2
            opts[flag] = args[i + 1]
            del args[i:i + 2]
    want = opts.get("--require")
    if len(args) != 1 or want not in (None, "complete"):
        print(__doc__)
        return 2
    if show_hash:
        try:
            with open(os.path.join(args[0], "COMPLETION.json")) as f:
                print(frozen_hash(json.load(f)))
        except (OSError, ValueError, AttributeError) as e:
            print(f"ERROR COMPLETION.json unreadable: {e}")
            return 1
        return 0
    res = evaluate(args[0], anchor=opts.get("--anchor"), start=opts.get("--start"))
    if "--evidence-out" in opts:
        evidence = {"schema": "faro-evidence/1", "beam": res["beam"], "state": res["state"], "freeze": res["freeze"],
                    "seats": res["runs"], "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        with open(opts["--evidence-out"], "w") as f:
            json.dump(evidence, f, indent=1)
            f.write("\n")
    code = 1 if res["errors"] or (want and res["state"] != want) else 0
    if as_json:
        print(json.dumps(res, indent=1))
        return code
    print(f"{res['beam']}: state {res['state']}")
    print(f"freeze: {res['freeze']}")
    for seat, r in res["runs"].items():
        anchored = {True: "yes", False: "no", None: "unknown"}[r["anchored"]]
        print(f"run: {seat} {r['run']}: {r['outcome']}, sealed {'yes' if r['sealed'] else 'no'}, anchored {anchored}")
        for m in r["mismatches"]:
            print(f"mismatch: {seat} {m}")
    for seat, did, why in res["missing"]:
        print(f"missing: {seat or 'beam'} {did}: {why}")
    for i in res["info"]:
        print("INFO", i)
    for seat, byd in sorted((res.get("grades") or {}).items()):
        for did, c in byd.items():
            print(f"grades: {seat} {did}: pass {c['pass']} fail {c['fail']} ungraded {c['ungraded']}")
    for w in res["warnings"]:
        print("WARN", w)
    for e in res["errors"]:
        print("ERROR", e)
    print("file format: FAIL" if res["errors"] else "file format: OK")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv))
