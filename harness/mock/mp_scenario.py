"""Scenario files (JSON). A scenario scripts what the mock does, call by call. Nothing is scored.

Top level keys (all optional except nothing; unknown keys are refused):
  name        string, recorded in the log
  models      list of model ids the mock accepts; others get a clean 400 model_not_found. Absent = any model.
  efforts     {model: [efforts]}; a request effort (reasoning_effort) outside the list gets a clean 400.
  quota       {"after_calls": N, "retry_after": seconds|absent, "message": text}: call N+1 and later get 429
              insufficient_quota. Calls are counted over every completion request, valid or not.
  defaults    a step (below) used for every call that has no scripted step.
  steps       list of steps; the i-th completion request uses steps[i-1]; later calls use defaults.

A step (all keys optional; a step overrides defaults key by key):
  text           reply text (streamed word by word)
  usage          {input_tokens, output_tokens, reasoning_tokens, cache_read_tokens}. reasoning_tokens is part of
                 output_tokens, cache_read_tokens is part of input_tokens. Reported as the provider style does.
  tool_calls     [{name, arguments(object)}]: the reply is a tool call (finish_reason tool_calls / tool_use)
  delay_ms       wait before any response byte
  chunk_delay_ms wait between stream frames
  omit_usage     true: leave usage out of the reply
  error          {status, retry_after (seconds), message, code, type}: reply with this error instead
  stream_fault   {kind: "malformed"|"disconnect", after_chunks: N}: after N good frames send broken JSON and end
                 the body cleanly (malformed), or drop the connection without the terminator (disconnect)
"""
import json, os

STEP_KEYS = {"text", "usage", "tool_calls", "delay_ms", "chunk_delay_ms", "omit_usage", "error", "stream_fault"}
TOP_KEYS = {"name", "models", "efforts", "quota", "defaults", "steps"}
USAGE_KEYS = {"input_tokens", "output_tokens", "reasoning_tokens", "cache_read_tokens"}
ERR_KEYS = {"status", "retry_after", "message", "code", "type"}


class ScenarioError(ValueError):
    pass


def _bad(keys, allowed, where):
    extra = set(keys) - allowed
    if extra:
        raise ScenarioError("%s: unknown key(s) %s" % (where, sorted(extra)))


def _step(s, where):
    if not isinstance(s, dict):
        raise ScenarioError(where + ": a step is an object")
    _bad(s, STEP_KEYS, where)
    _bad(s.get("usage", {}), USAGE_KEYS, where + ".usage")
    _bad(s.get("error", {}), ERR_KEYS, where + ".error")
    f = s.get("stream_fault")
    if f is not None and (f.get("kind") not in ("malformed", "disconnect") or not isinstance(f.get("after_chunks", 0), int)):
        raise ScenarioError(where + ".stream_fault: kind malformed|disconnect, after_chunks integer")
    if "error" in s and not isinstance(s["error"].get("status"), int):
        raise ScenarioError(where + ".error.status is required (integer)")


def repo_root(start):
    d = os.path.realpath(start)
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return d
        if os.path.dirname(d) == d:
            return None
        d = os.path.dirname(d)


def load(path, held_out=False):
    """Load and validate. held_out=True refuses a file that lives inside the repo holding this code."""
    real = os.path.realpath(path)
    if held_out:
        root = repo_root(os.path.dirname(os.path.abspath(__file__)))
        if root and (real == root or real.startswith(root + os.sep)):
            raise ScenarioError("held-out scenarios must live outside the repo")
    with open(real, "rb") as f:
        raw = f.read()
    try:
        sc = json.loads(raw)
    except ValueError as e:
        raise ScenarioError("not JSON: %s" % e)
    if not isinstance(sc, dict):
        raise ScenarioError("a scenario is an object")
    _bad(sc, TOP_KEYS, "scenario")
    _step(sc.get("defaults", {}), "defaults")
    for i, s in enumerate(sc.get("steps", [])):
        _step(s, "steps[%d]" % i)
    _bad(sc.get("quota", {}), {"after_calls", "retry_after", "message"}, "quota")
    import hashlib
    sc["_sha256"], sc["_held_out"] = hashlib.sha256(raw).hexdigest(), held_out
    sc.setdefault("name", os.path.basename(real))
    return sc
