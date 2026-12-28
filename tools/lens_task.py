"""FARO Lens: the process of one attempt. lens_task.py <task folder> <attempt> <lock fd> <command...>

It holds the task's lock exactly as long as the work lasts, whatever happens to the engine that started it, and leaves
exit.json behind. The engine starts it as the leader of its own process group."""

import os
import signal
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path

from lens_run import now, write_json


def main(folder, attempt, lock, *command):
    received = []
    # A Python handler, not SIG_IGN: the command still gets the default.
    for number in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(number, lambda got, frame: received.append(got))
    os.write(int(lock), f"{os.getpid()}\n".encode())
    started_at, started = now(), time.monotonic()
    code = died = error = None
    if not received:
        try:
            child = subprocess.Popen([*command, folder])  # close_fds keeps the lock from the command
        except OSError as problem:
            error = problem.strerror
        else:
            if received:  # it arrived before there was a child to get it
                child.send_signal(received[0])
            code = child.wait()
            if code < 0:
                code, died = None, -code
    # A command that caught the signal and exited was still ended by it.
    ended_by = died or (received[0] if received else None)
    with suppress(ProcessLookupError):
        os.killpg(os.getpid(), signal.SIGTERM)  # what the command left running ends with it
    write_json(Path(folder) / "exit.json", {
        "attempt": int(attempt), "code": code, "signal": ended_by, "error": error, "started_at": started_at,
        "ended_at": now(), "duration_s": round(time.monotonic() - started, 1)})


if __name__ == "__main__":
    main(*sys.argv[1:])
