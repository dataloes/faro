"""Where FARO Keeper keeps its files, and its settings (docs/KEEPER.md). Standard library only."""

import json
import os
from pathlib import Path

SCHEMA = "faro-keeper/1"
BUILT_IN = ("Claude Code", "Pi", "Muse Code", "Grok CLI", "Antigravity CLI")


class ConfigError(ValueError):
    """One plain sentence for the user."""


def home() -> Path:
    env = os.environ
    if env.get("FARO_HOME"):
        path = Path(env["FARO_HOME"])
    elif env.get("XDG_DATA_HOME"):
        path = Path(env["XDG_DATA_HOME"]) / "faro"
    else:
        path = Path.home() / ".local" / "share" / "faro"
    path = path.expanduser().resolve()
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def _words(value):
    return isinstance(value, list) and all(isinstance(item, str) and item for item in value)


def _command(value):
    return value is None or (_words(value) and len(value) > 0)


def _flag(value):
    return isinstance(value, bool)


# field -> (default, check, what it must be)
FIELDS = {
    "schema": (SCHEMA, lambda v: v == SCHEMA, f"{SCHEMA!r}"),
    "parallel": (4, lambda v: v is None or (type(v) is int and v > 0), "a whole number above 0, or null"),
    "one_per_model": (False, _flag, "true or false"),
    "wait_for_reset": (False, _flag, "true or false"),
    "notify": (None, _command, "a command as a list of words, or null"),
    "runner": (None, _command, "a command as a list of words, or null"),
    "orchestrator": (None, lambda v: v is None or isinstance(v, str), "a roster id, or null"),
    "builders": ([], _words, "a list of roster ids"),
    "adapters": ({}, lambda v: isinstance(v, dict), "an object"),
}
ADAPTER = {
    "full_access": (_flag, "true or false"),
    "args": (_words, "a list of words"),
    "command": (lambda v: _words(v) and len(v) > 0, "a command as a list of words"),
}


def load() -> dict:
    path = home() / "keeper.json"
    try:
        given = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        given = {}
    except (OSError, ValueError, RecursionError) as error:
        raise ConfigError(f"{path} cannot be read as JSON: {error}") from error

    def bad(message):
        raise ConfigError(f"{path}: {message}")

    if not isinstance(given, dict):
        bad("the settings are one JSON object.")
    for name, value in given.items():
        if name not in FIELDS:
            bad(f"unknown field {name!r}.")
        if not FIELDS[name][1](value):
            bad(f"{name} must be {FIELDS[name][2]}.")
    for name, entry in given.get("adapters", {}).items():
        if not isinstance(entry, dict):
            bad(f"adapters.{name} must be an object.")
        for field, value in entry.items():
            if field not in ADAPTER:
                bad(f"unknown field {field!r} in adapters.{name}.")
            if not ADAPTER[field][0](value):
                bad(f"adapters.{name}.{field} must be {ADAPTER[field][1]}.")
        if name not in BUILT_IN and "command" not in entry:
            bad(f"adapters.{name}: there is no built-in harness of that name, so it needs a command.")
    return {**{name: default for name, (default, _, _) in FIELDS.items()}, **given}
