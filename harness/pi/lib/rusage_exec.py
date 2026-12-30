#!/usr/bin/env python3
"""Run a command and report the kernel's own accounting for it (wait4 rusage), without touching its stdio.

  rusage_exec.py REPORT_FD -- cmd args...

fd REPORT_FD receives two JSON lines: {"pid": N} right after fork, and the exit/rusage record after the child is
reaped. SIGTERM/SIGINT/SIGHUP sent to this wrapper are forwarded to the child unchanged. All other inherited file
descriptors (stdin/stdout/stderr and e.g. the observer pipe) pass straight through to the child. Standard library only.
If the process that started the wrapper dies, the child is sent SIGTERM (Linux).
"""
import ctypes, json, os, signal, sys, time


def report(fd, obj):
    try:
        os.write(fd, (json.dumps(obj) + "\n").encode())
    except OSError:
        pass  # the controller is gone; the child must still be waited for


def main():
    parent = os.getppid()
    fd = int(sys.argv[1])
    assert sys.argv[2] == "--"
    cmd = sys.argv[3:]
    t0 = time.monotonic()
    started_unix = time.time()  # the child's own start: the controller's stamp would include this wrapper's startup
    # The controller starts this wrapper with PYTHONCOERCECLOCALE=0 so that Python does not add LC_CTYPE to the
    # environment (PEP 538). Remove the switch again: the child must see exactly the environment the controller chose.
    os.environ.pop("PYTHONCOERCECLOCALE", None)
    pid = os.fork()
    if pid == 0:
        os.close(fd)
        try:
            os.execvp(cmd[0], cmd)
        except OSError as e:
            sys.stderr.write("rusage_exec: exec failed: %s\n" % e)
            os._exit(127)
    report(fd, {"pid": pid, "wall_start_unix": time.time()})
    forwarded = []

    def fwd(sig, _frame):
        forwarded.append({"signal": signal.Signals(sig).name, "t_rel_ms": round((time.monotonic() - t0) * 1000, 3)})
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass

    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(s, fwd)
    # Ask for SIGTERM when the parent dies: only after the handlers, so that it can never end the wrapper alone.
    try:
        ctypes.CDLL(None).prctl(1, signal.SIGTERM)  # 1 = PR_SET_PDEATHSIG
    except (OSError, AttributeError):
        pass  # not Linux
    if os.getppid() != parent:  # it died before the request was in place
        fwd(signal.SIGTERM, None)
    while True:
        try:
            _, status, ru = os.wait4(pid, 0)
            break
        except InterruptedError:
            continue
    wall_ms = round((time.monotonic() - t0) * 1000, 3)
    rec = {
        "exit_code": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
        "term_signal": signal.Signals(os.WTERMSIG(status)).name if os.WIFSIGNALED(status) else None,
        "wall_ms": wall_ms,
        "started_unix": started_unix,
        "forwarded_signals": forwarded,
        # ru_* cover the child and every descendant it waited for (tool subprocesses included).
        "rusage": {
            "user_cpu_ms": round(ru.ru_utime * 1000, 3), "system_cpu_ms": round(ru.ru_stime * 1000, 3),
            "max_rss_kb": ru.ru_maxrss, "minor_faults": ru.ru_minflt, "major_faults": ru.ru_majflt,
            "block_in": ru.ru_inblock, "block_out": ru.ru_oublock,
            "voluntary_ctx_switches": ru.ru_nvcsw, "involuntary_ctx_switches": ru.ru_nivcsw,
        },
    }
    report(fd, rec)
    os.close(fd)
    sys.exit(rec["exit_code"] if rec["exit_code"] is not None else 128)  # 128 = "child was signalled"; the record above has the truth


if __name__ == "__main__":
    main()
