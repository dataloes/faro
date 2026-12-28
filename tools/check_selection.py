#!/usr/bin/env python3
"""Check a Beam's selection.json against roster/available.json.

  python3 tools/check_selection.py <beam folder>/selection.json [roster/available.json]

Errors (exit 1): an id not in the roster, a duplicate, a selected entry without owner_approved_by and a valid
owner_approved_at, a selected entry whose roster status is not available/enabled, a requested_model_id that differs from the
roster entry's (silent substitution), a disclosed substitution not acknowledged. Proposed entries only get warnings.
A harness_version that differs from the roster's is a warning.
Config ids contain colons, so they are matched whole, never split. Standard library only.
"""
import datetime, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
OK_STATUS = ("available", "enabled")
PLACEHOLDERS = ("", "todo", "tbd", "x", "?")


def load(p):
    with open(p) as f:
        return json.load(f)


def _stamp_ok(s):
    try:
        datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")
        return True
    except (TypeError, ValueError):
        return False


def check(sel, roster):
    """Return (errors, warnings, rows). roster is the list of config entries."""
    by = {c["id"]: c for c in roster}
    errs, warns, rows = [], [], []
    for kind in ("selected", "proposed"):
        seen = set()
        for n, e in enumerate(sel.get(kind) or [], 1):
            cid = e.get("config")
            tag = f"{kind}[{n}] {cid}"
            c = by.get(cid)
            if c is None:
                errs.append(f"{tag}: not listed in the roster (no expansion)")
                continue
            if cid in seen:
                errs.append(f"{tag}: duplicate")
            seen.add(cid)
            if e.get("requested_model_id", c["requested_model_id"]) != c["requested_model_id"]:
                errs.append(f"{tag}: requested model id differs from the roster entry (silent substitution)")
            if c["status"] not in OK_STATUS:
                (errs if kind == "selected" else warns).append(f"{tag}: roster status is {c['status']} ({c['status_reason']})")
            if e.get("harness_version") not in (None, c.get("harness_version")):
                warns.append(f"{tag}: harness_version {e['harness_version']} differs from the roster's {c.get('harness_version')}")
            if kind == "selected":
                who = str(e.get("owner_approved_by") or "").strip()
                if who.lower() in PLACEHOLDERS or who.startswith("<"):
                    errs.append(f"{tag}: owner_approved_by missing")
                if not _stamp_ok(e.get("owner_approved_at")):
                    errs.append(f"{tag}: owner_approved_at missing or not UTC like 2026-12-14T09:00:00Z")
                if c["actual_id_status"] == "disclosed_substitution" and e.get("substitution_acknowledged") is not True:
                    errs.append(f"{tag}: runs {c['actual_model_id']} for {c['requested_model_id']}; set substitution_acknowledged to true")
                if type(e.get("repeats")) is not int or e["repeats"] < 1:
                    errs.append(f"{tag}: repeats must be a whole number of 1 or more")
            rows.append((kind, cid, e.get("wave"), e.get("repeats"), c["status"], c["actual_id_status"],
                         c["effort_requested"], c["cost_class"]))
    return errs, warns, rows


def table(rows):
    head = ("list", "config", "wave", "rep", "status", "id known", "effort", "cost")
    rows = [head] + [tuple("-" if v is None else str(v) for v in r) for r in rows]
    w = [max(len(r[i]) for r in rows) for i in range(len(head))]
    return "\n".join("  ".join(v.ljust(w[i]) for i, v in enumerate(r)).rstrip() for r in rows)


def main(argv):
    if not 2 <= len(argv) <= 3:
        print(__doc__)
        return 2
    sel = load(argv[1])
    roster = load(argv[2] if len(argv) == 3 else os.path.join(HERE, "..", "roster", "available.json"))["configs"]
    errs, warns, rows = check(sel, roster)
    ns = sum(r[0] == "selected" for r in rows)
    print(f"{sel.get('beam')}: {ns} selected, {len(rows) - ns} proposed (proposal only, not approved)")
    if rows:
        print(table(rows))
    for w in warns:
        print("WARN", w)
    for e in errs:
        print("ERROR", e)
    print("FAIL" if errs else "OK")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
