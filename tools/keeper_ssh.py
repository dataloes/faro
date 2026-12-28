"""An example runner that works each task on another machine over SSH:

    keeper_ssh.py --hosts user@one,user@two --faro <FARO checkout on the workers> <task folder>

As "runner" in keeper.json: ["python3", "<here>/tools/keeper_ssh.py", "--hosts", "...", "--faro", "faro"]. Every worker needs
python3, this checkout and its own signed-in harness; ssh must get in without asking. A relative --faro is from the worker's
home. Exit codes and result files are keeper_adapter.py's. A lost connection stops the harness, its files stay on the worker,
and the next start of the task goes back to them. Standard library only.
"""

import argparse
import fcntl
import hashlib
import json
import os
import queue
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
from contextlib import suppress
from pathlib import Path

import keeper_config

UNAVAILABLE = 75
SENT = ("task.json", "brief.md", "session.json", "in", "out", "attempts")
BACK = ("out", "result.json", "session.json", "harness.jsonl", "harness.stderr", "harness.1.jsonl",
        "harness.1.stderr", "prompt.txt")
STARTED = b"faro-started\n"  # the worker has the task, so from here on something of it is there


def _remove(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def _pack(archive, path, name):
    """Plain files and folders only: a link is never followed and never sent."""
    if os.path.lexists(path):
        archive.add(path, name, filter=lambda member: member if member.isfile() or member.isdir() else None)


def _unpack(stream, into, allowed):
    """Write an archive into an empty folder. One bad member refuses all of it, before anything is written."""
    stream.seek(0)
    with tarfile.open(fileobj=stream, mode="r:") as archive:
        members = archive.getmembers()
        for member in members:
            parts = member.name.split("/")
            if not (member.isfile() or member.isdir()) or {"", ".", ".."} & set(parts) or not allowed(parts, member):
                raise tarfile.TarError(f"unsafe member {member.name!r}")
        for member in members:
            target = into / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with open(target, "xb") as file:
                shutil.copyfileobj(archive.extractfile(member), file)
            target.chmod(member.mode & 0o755 | 0o600)


# On the worker.

def work(key, mode):
    """Take the task from stdin, run the adapter, answer with the results on stdout. A closed stdin means stop.
    mode: "fresh" drops what is here, "keep" goes on from it, "unfinished" also keeps out/, which never got back."""
    size = int(sys.stdin.buffer.readline() or 0)
    payload = sys.stdin.buffer.read(size)
    if not size or len(payload) < size:
        return 1
    sys.stdout.buffer.write(STARTED)
    sys.stdout.buffer.flush()
    process, guard = [], threading.Lock()

    def end():
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(process[0].pid, signal.SIGTERM)

    def watch():
        while os.read(0, 4096):
            pass
        with guard:
            if not process:
                os._exit(1)  # stopped while waiting for an earlier run
        end()

    threading.Thread(target=watch, daemon=True).start()
    # shortcut: task folders stay on the worker, a session is found from them; clear the folder by hand when it grows
    root = Path.home() / ".cache" / "faro-ssh"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    folder, vision, earlier = root / key, root / f"{key}.vision", root / f"{key}.from"
    # One harness per task: the adapter inherits this lock, so it holds as long as the work does.
    lock = open(root / f"{key}.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("An earlier run of this task still works on this worker; waiting for it.", file=sys.stderr, flush=True)
        fcntl.flock(lock, fcntl.LOCK_EX)

    if mode == "fresh":
        _remove(folder)
    folder.mkdir(exist_ok=True, mode=0o700)
    kept = {"session.json"}
    if mode == "unfinished" and (folder / "out").is_dir() and any((folder / "out").iterdir()):
        kept.add("out")
    for path in [vision, earlier, *(folder / name for name in {*SENT, *BACK} - kept)]:
        _remove(path)
    with tempfile.TemporaryDirectory(dir=root) as stage, tempfile.TemporaryFile() as given:
        given.write(payload)
        _unpack(given, Path(stage), lambda parts, member: parts[0] in ("task", "vision", "from"))
        for path in (Path(stage) / "task").iterdir():
            if path.name == "out" and "out" in kept:
                continue
            _remove(folder / path.name)
            path.rename(folder / path.name)
        for name, target in (("vision", vision), ("from", earlier)):
            if (Path(stage) / name).exists():
                (Path(stage) / name).rename(target)

    task = json.loads((folder / "task.json").read_text(encoding="utf-8"))
    here = task.get("vision_dir")
    if here and vision.is_dir():
        brief = folder / "brief.md"
        brief.write_text(brief.read_text(encoding="utf-8").replace(here, str(vision)), encoding="utf-8")
        task["vision_dir"] = str(vision)
    if task.get("continue_dir"):
        task["continue_dir"] = str(earlier)
    (folder / "task.json").write_text(json.dumps(task), encoding="utf-8")

    with guard:
        process.append(subprocess.Popen(
            [sys.executable, str(Path(__file__).with_name("keeper_adapter.py")), str(folder)],
            stdin=subprocess.DEVNULL, stdout=sys.stderr, start_new_session=True, pass_fds=[lock.fileno()]))
    code = process[0].wait()
    end()  # what the adapter left running ends with it
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        for name in BACK:
            _pack(archive, folder / name, name)
    return code if code >= 0 else 1


# On this machine.

def _claim(hosts):
    """(host, its open lock file) for the first free one, waiting when all are busy."""
    locks = keeper_config.home() / "ssh"
    locks.mkdir(exist_ok=True)

    def take(host, how):
        lock = open(locks / (hashlib.sha256(host.encode()).hexdigest()[:24] + ".lock"), "a")
        try:
            fcntl.flock(lock, how)
        except BlockingIOError:
            lock.close()
            return None
        return lock

    for host in hosts:
        lock = take(host, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if lock:
            return host, lock
    print("All workers are busy; waiting for one.", file=sys.stderr, flush=True)
    won, first, guard = queue.SimpleQueue(), [], threading.Lock()

    def wait(host):
        lock = take(host, fcntl.LOCK_EX)
        with guard:
            if first:
                lock.close()
            else:
                first.append(host)
                won.put((host, lock))

    for host in hosts:
        threading.Thread(target=wait, args=(host,), daemon=True).start()
    return won.get()


def _take(folder, stream):
    """Put the returned files into the task folder. They come from another machine and are not trusted."""
    def allowed(parts, member):
        return parts[0] in BACK and (parts[0] == "out" and (len(parts) > 1 or member.isdir())
                                     or len(parts) == 1 and member.isfile())

    with tempfile.TemporaryDirectory(dir=folder) as stage:
        _unpack(stream, Path(stage), allowed)
        for path in Path(stage).iterdir():
            _remove(folder / path.name)
            path.rename(folder / path.name)


def run(folder, hosts, faro):
    folder = folder.resolve()
    task = json.loads((folder / "task.json").read_text(encoding="utf-8"))
    earlier = Path(task["continue_dir"]) if task.get("continue_dir") else None
    vision = task.get("vision_dir")

    def stop(code, reason, why="error"):
        result = {"reason": reason, "why": why, "continuation": None}
        (folder / "result.json").write_text(json.dumps(result) + "\n", encoding="utf-8")
        print(reason, file=sys.stderr)
        return code

    # A session lives on one worker, so a task that may have one goes back there.
    pinned = None
    for where in filter(None, (folder, earlier)):
        with suppress(OSError):
            host = (where / "ssh-host").read_text(encoding="utf-8").strip()
            if host in hosts or (where / "session.json").is_file():
                pinned = host
                break
    if pinned and pinned not in hosts:
        return stop(UNAVAILABLE, "The worker that holds this task's session is not in --hosts. Put it back, or, if it "
                                 f"is gone for good, delete {where / 'ssh-host'} and {where / 'session.json'} and "
                                 "resume: the task then starts afresh on another worker.", "settings")
    host, lock = _claim([pinned] if pinned else hosts)
    number = f"Worker {hosts.index(host) + 1} of --hosts"
    note, pending = folder / "ssh-host", folder / "ssh-open"  # ssh-open: what that worker has did not get back yet
    fresh = not (note.is_file() and note.read_text(encoding="utf-8").strip() == host)
    mode = "fresh" if fresh else "unfinished" if pending.exists() else "keep"
    note.write_text(host + "\n", encoding="utf-8")
    pending.touch()

    key = hashlib.sha256(f"{socket.gethostname()}:{folder}".encode()).hexdigest()[:24]
    script = shlex.quote(f"{faro.removeprefix('~/').rstrip('/')}/tools/keeper_ssh.py")
    stopped = []
    with lock, tempfile.TemporaryFile() as given, tempfile.TemporaryFile() as got:
        with tarfile.open(fileobj=given, mode="w") as archive:
            for name in SENT:
                if name != "attempts":
                    _pack(archive, folder / name, f"task/{name}")
            # Of earlier attempts only what was written goes along, never their logs or records.
            for out in (folder / "attempts").glob("*/out"):
                if not any(path.is_symlink() for path in (out.parent.parent, out.parent)):
                    _pack(archive, out, f"task/{out.relative_to(folder).as_posix()}")
            if vision and Path(vision).is_dir():
                _pack(archive, Path(vision), "vision")
            if earlier:
                _pack(archive, earlier / "session.json", "from/session.json")
        size = given.tell()
        given.seek(0)
        # A group of its own: a stop sent to ours must leave the connection up, so the results still come back.
        process = subprocess.Popen(
            ["ssh", "-o", "BatchMode=yes", "--", host,
             f"python3 {script} --worker {key} {mode}"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, process_group=0)

        def halt(got_signal, frame):
            stopped.append(got_signal)
            if not process.stdin.closed:
                with open(os.devnull, "wb") as null:  # closes our end of the pipe, which the worker reads as "stop"
                    os.dup2(null.fileno(), process.stdin.fileno())

        for each in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(each, halt)
        with suppress(OSError):
            process.stdin.write(f"{size}\n".encode())
            shutil.copyfileobj(given, process.stdin)
            process.stdin.flush()
        first = process.stdout.readline(len(STARTED))
        started = first == STARTED
        if not started:
            got.write(first)
        shutil.copyfileobj(process.stdout, got)
        code = process.wait()
        with suppress(OSError):
            process.stdin.close()
        process.stdout.close()

        problem = None
        if code == 255:
            problem = UNAVAILABLE, f"{number} could not be reached, or the connection to it was lost."
        else:
            try:
                if not got.tell():
                    problem = UNAVAILABLE, f"{number} returned nothing; check python3 and the FARO checkout there."
                else:
                    _take(folder, got)
            except (tarfile.TarError, OSError, ValueError):
                problem = 1, f"{number} sent back an unsafe or broken archive; nothing was taken from it."
        if code != 255 and got.tell():
            pending.unlink(missing_ok=True)  # it got here

    if code == 255 and not started and mode != "unfinished" and not (folder / "session.json").is_file():
        note.unlink(missing_ok=True)  # it never got there: nothing to go back to
        pending.unlink(missing_ok=True)
    if stopped:  # end the way the adapter itself would: by the signal
        signal.signal(stopped[0], signal.SIG_DFL)
        os.kill(os.getpid(), stopped[0])
    if problem:
        return stop(*problem)
    return code


def main(argv):
    if argv[:1] == ["--worker"]:
        return work(argv[1], argv[2])
    parser = argparse.ArgumentParser(prog="keeper_ssh.py")
    parser.add_argument("--hosts", required=True, help="user@machine, comma-separated")
    parser.add_argument("--faro", required=True, help="the FARO checkout on the workers")
    parser.add_argument("folder", type=Path)
    args = parser.parse_args(argv)
    hosts = list(dict.fromkeys(filter(None, (h.strip() for h in args.hosts.split(",")))))
    if not hosts:
        parser.error("--hosts names no worker.")
    signal.signal(signal.SIGINT, signal.SIG_DFL)  # until the worker starts there is nothing to clean up
    return run(args.folder, hosts, args.faro)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
