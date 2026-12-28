"""Reading, checking and copying lens files (docs/LENS.md). Standard library only."""
import json, os, re, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ROSTER = ROOT / "roster" / "available.json"
PRESETS = ROOT / "lens" / "presets"
CUSTOM = ROOT / "lens" / "custom"
SCHEMA = "faro-lens/1"
FIELDS = {"schema", "key", "name", "description", "configured", "disciplines"}


class LensError(Exception):
    """One plain sentence for the user."""


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, RecursionError) as e:
        raise LensError(f"{path} cannot be read as JSON: {e}") from e


def load_roster(path=ROSTER) -> dict[str, dict]:
    """The shipped roster, and your own entries from custom.json beside it."""
    roster = {c["id"]: c for c in _read(path)["configs"]}
    custom = Path(path).with_name("custom.json")
    if custom.exists():
        try:
            own = {c["id"]: c for c in _read(custom)["configs"]}
            if not all(isinstance(i, str) for i in own):
                raise TypeError("an id is not text")
        except (KeyError, TypeError) as e:
            raise LensError(f'{custom} must be {{"configs": [...]}}, each entry with a text "id".') from e
        for i in own.keys() & roster.keys():
            raise LensError(f"{custom}: {i} is a shipped roster id; give yours another.")
        roster.update(own)
    return roster


def resolve(config_id: str, roster: dict) -> dict:
    e = roster.get(config_id)
    if e is None:
        state, reason, e = "unresolved", "not in the roster", {}
    elif config_id.startswith("codex:") or "codex" in str(e.get("harness")).lower():
        state, reason = "unavailable", "the Codex harness is not used"
    elif e.get("status") not in ("available", "enabled"):
        state, reason = "unavailable", e.get("status_reason") or e.get("status")
    else:
        state, reason = "ready", None
    return {"config": config_id, "state": state, "reason": reason,
            "seat": e.get("seat") or re.sub(r"[^a-z0-9]+", "-", config_id.lower()).strip("-"),
            "label": e.get("label") or e.get("actual_model_id") or config_id,
            "model": e.get("actual_model_id"), "harness": e.get("harness"),
            "effort": e.get("effort_requested"), "route": e.get("provider_route"), "cost": e.get("cost_class"),
            "training": e.get("training", "unverified")}


def _text(value):
    return isinstance(value, str) and value.strip() != ""


def check_lens(lens: dict, roster: dict) -> tuple[list[str], list[str]]:
    if not isinstance(lens, dict):
        return ["A lens is a JSON object."], []
    errors, warnings = [], []
    if lens.get("schema") != SCHEMA:
        errors.append(f"The schema must be {SCHEMA}.")
    if not (isinstance(lens.get("key"), str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", lens["key"])):
        errors.append("The key must be 1 to 41 of a-z, 0-9 and -, not starting with -.")
    if not _text(lens.get("name")):
        errors.append("The name is empty.")
    if not isinstance(lens.get("description"), str):
        errors.append("The description must be text.")
    for field in sorted(set(lens) - FIELDS - {"_path", "_preset"}):
        errors.append(f"Unknown field {field!r}.")
    configured, disciplines = lens.get("configured"), lens.get("disciplines")
    if not isinstance(configured, bool):
        errors.append("configured must be true or false.")
    if not isinstance(disciplines, dict):
        return errors + ["disciplines must be an object."], warnings
    if configured is False and disciplines:
        errors.append("A lens that is not configured has no disciplines.")
    if configured is True and not disciplines:
        errors.append("A configured lens needs at least one discipline.")
    for key, d in disciplines.items():
        if not (isinstance(d, dict) and _text(d.get("name")) and isinstance(d.get("assign"), list)
                and all(_text(i) for i in d["assign"])):
            errors.append(f"Discipline {key!r} needs a name and a list of roster ids in assign.")
            continue
        for field in sorted(set(d) - {"name", "assign"}):
            errors.append(f"Unknown field {field!r} in discipline {key!r}.")
        if len(set(d["assign"])) != len(d["assign"]):
            errors.append(f"Discipline {key!r} has the same id twice.")
        if not d["assign"]:
            warnings.append(f"Discipline {key!r} has no specialist.")
        for i in d["assign"]:
            seat = resolve(i, roster)
            if seat["state"] != "ready":
                warnings.append(f"{key}: {i} is {seat['state']} ({seat['reason']}).")
    return errors, warnings


def _checked(path, roster):
    lens = _read(path)
    errors = check_lens(lens, roster)[0]
    if errors:
        raise LensError(f"{path}: {errors[0]}")
    return lens


def _folder(folder, preset):
    found = {}
    for path in sorted(Path(folder).glob("*.json")):
        lens = _checked(path, {})  # errors never depend on the roster
        if lens["key"] in found:
            raise LensError(f"{path}: another file here already has the key {lens['key']}.")
        found[lens["key"]] = {**lens, "_path": str(path), "_preset": preset}
    return found


def load_lenses(presets=PRESETS, custom=CUSTOM) -> dict[str, dict]:
    shipped, own = _folder(presets, True), _folder(custom, False)
    for key in own.keys() & shipped.keys():
        raise LensError(f"{own[key]['_path']}: {key} is the key of a shipped lens; give yours another.")
    return {**shipped, **own}


def dump_lens(lens: dict) -> str:
    return json.dumps({k: v for k, v in lens.items() if not k.startswith("_")}, indent=2, ensure_ascii=False) + "\n"


def _write(path, lens):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(dump_lens(lens))
    os.replace(tmp, path)  # never half a file, and never through a symbolic link
    return path


def import_lens(path, roster, replace=False, presets=PRESETS, custom=CUSTOM) -> Path:
    lens = _checked(path, roster)
    key = lens["key"]
    if key in _folder(presets, True):
        raise LensError(f"{key} is a shipped lens and is never replaced; give yours another key.")
    own = _folder(custom, False)
    if key in own:
        if not replace:
            raise LensError(f"You already have a lens {key}; use replace to overwrite it.")
        return _write(Path(own[key]["_path"]), lens)
    target = Path(custom) / f"{key}.json"
    if target.exists():
        raise LensError(f"{target} holds another lens; rename that file first.")
    return _write(target, lens)


def copy_lens(key, new_key, name, lenses, custom=CUSTOM) -> Path:
    if key not in lenses:
        raise LensError(f"There is no lens {key}.")
    lens = {**lenses[key], "key": new_key, "name": name}
    errors = check_lens(lens, {})[0]
    if errors:
        raise LensError(errors[0])
    target = Path(custom) / f"{new_key}.json"
    if new_key in lenses or target.exists():
        raise LensError(f"A lens {new_key} already exists.")
    return _write(target, lens)
