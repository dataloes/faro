"""Hash-chained JSONL event log. One event per line; every event carries `seq` (0, 1, ...) and
`prev` = sha256 (hex) of the previous line's bytes without its newline (64 zeros for the first line).
Nothing is scored here: the log is raw facts for an evaluator."""
import hashlib, json, os, threading, time

ZERO = "0" * 64


def _h(b):
    return hashlib.sha256(b).hexdigest()


def verify(path):
    """Return (ok, number_of_lines, error_text)."""
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError as e:
        return False, 0, "cannot read: %s" % e
    if data and not data.endswith(b"\n"):
        return False, 0, "last line is not newline-terminated (truncated)"
    prev, n = ZERO, 0
    for i, line in enumerate(data.split(b"\n")[:-1]):
        try:
            ev = json.loads(line)
        except ValueError:
            return False, n, "line %d is not JSON" % i
        if ev.get("seq") != i:
            return False, n, "line %d has seq %r" % (i, ev.get("seq"))
        if ev.get("prev") != prev:
            return False, n, "line %d breaks the chain" % i
        prev, n = _h(line), n + 1
    return True, n, ""


class ChainLog:
    def __init__(self, path):
        self.path, self.cv = path, threading.Condition()
        self.prev, self.seq, self.events = ZERO, 0, []
        if os.path.exists(path) and os.path.getsize(path):  # resume an existing chain, refuse a broken one
            ok, n, err = verify(path)
            if not ok:
                raise ValueError("existing log is not a valid chain: " + err)
            with open(path, "rb") as f:
                self.prev, self.seq = _h(f.read().split(b"\n")[-2]), n
        self.f = open(path, "ab")

    def append(self, ev):
        with self.cv:
            ev = dict(ev, seq=self.seq, prev=self.prev, t=round(time.time(), 3))
            line = json.dumps(ev, sort_keys=True, separators=(",", ":")).encode()
            self.f.write(line + b"\n"); self.f.flush()
            self.prev, self.seq = _h(line), self.seq + 1
            self.events.append(ev)
            self.cv.notify_all()
            return ev

    def wait_for(self, kind, timeout):
        """Block (condition wait, no polling) until an event of this kind exists; return it or None."""
        with self.cv:
            self.cv.wait_for(lambda: any(e["kind"] == kind for e in self.events), timeout)
            return next((e for e in self.events if e["kind"] == kind), None)

    def close(self):
        self.f.close()
