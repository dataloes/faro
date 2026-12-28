#!/usr/bin/env python3
"""Leak check for a tree that is to be public. Standard library only.

  public_scan.py <folder> [--words FILE] [--assets FILE] [--git]
Exit 0 clean, 1 found, 2 could not check. A finding is "file:line: rule"; the matched text is never printed.
--words: private words, one per line, kept outside the repository. --assets: {"<path>": {"sha256","licence","origin"}}.
--git: also the author, committer, message, refs and remotes of the folder's repository; files git ignores are
left out, since a push never carries them.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import struct
import subprocess
import sys
from pathlib import Path

KEYS = (r"sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|sk-or-[A-Za-z0-9_-]{16,}"
        r"|\bsk-[A-Za-z0-9]{32,}|\bxai-[A-Za-z0-9]{24,}|\bAIza[A-Za-z0-9_-]{35}|\bAKIA[A-Z0-9]{16}"
        r"|\bglpat-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bgsk_[A-Za-z0-9]{32,}|\bhf_[A-Za-z0-9]{30,}"
        r"|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}|\bBearer\s+[A-Za-z0-9._~+/-]{20,}")
OCTET = r"(?:\.\d{1,3})"
RULES = [
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY")),
    ("provider-key", re.compile(KEYS)),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}")),
    ("private-ip", re.compile(rf"(?<![\d.])(?:10{OCTET}{{3}}|(?:192\.168|172\.(?:1[6-9]|2\d|3[01])"
                              rf"|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])){OCTET}{{2}})(?!\.?\d)")),
    ("mac-address", re.compile(r"(?<![0-9A-Fa-f:-])(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:-])")),
    ("home-path", re.compile(r"/(?:Users/|home/(?!(?:you|faro|agent)(?![\w.-])))\w[\w.-]*")),
    ("email", re.compile(r"(?<![\w.%+-])(?!noreply@)[\w.%+-]+@(?!example\.(?:com|org)(?![\w-]|\.\w))"
                         r"(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}")),
    ("decision-number", re.compile(r"\bD-\d+\b")),
]


def text_hits(text, words, ok=frozenset(), path=""):
    """(line number, rule) for every rule a line of text breaks."""
    for number, line in enumerate(text.split("\n"), 1):
        line = line.rstrip("\r")
        for rule, pattern in RULES:
            if pattern.search(line) and hashlib.sha256(f"{rule}\0{line}".encode()).hexdigest()[:16] not in ok:
                yield number, rule
        if any(word in line.casefold() for word in words):
            # a word is waived only for one whole line of one named file
            if hashlib.sha256(f"private-word\0{path}\0{line}".encode()).hexdigest()[:16] not in ok:
                yield number, "private-word"


def image_hits(data):
    """Metadata that can name a person, a machine or a place."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        at = 8
        while at + 8 <= len(data):
            size, kind = struct.unpack_from(">I4s", data, at)
            if kind in (b"tEXt", b"zTXt", b"iTXt", b"eXIf"):
                yield "png-text"
                return
            at += 12 + size
    elif data.startswith(b"\xff\xd8"):
        if b"Exif\0\0" in data or b"http://ns.adobe.com/x" in data:
            yield "image-metadata"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        at = 12
        while at + 8 <= len(data):
            kind, size = struct.unpack_from("<4sI", data, at)
            if kind in (b"EXIF", b"XMP "):
                yield "image-metadata"
                return
            at += 8 + size + (size & 1)


def ok_lines():
    path = Path(__file__).with_name("public-ok.txt")
    if not path.is_file():
        return frozenset()
    return frozenset(line.split()[0] for line in path.read_text().splitlines() if line.strip() and line[0] != "#")


def scan(folder, words=(), assets=None, skip=frozenset()):
    """Findings as "path:line: rule" (line 0: the file as a whole). "unreadable" means it was not checked."""
    words = [w.casefold() for w in words]
    assets, ok, found = assets or {}, ok_lines(), []

    def shown(rel):
        # a file name that is itself a finding must not be printed
        if any(text_hits(rel, words)):
            return "(name hidden %s)" % hashlib.sha256(os.fsencode(rel)).hexdigest()[:12]
        return rel

    def unreadable(error):
        found.append(f"{shown(os.path.relpath(error.filename, folder))}:0: unreadable")

    for top, dirs, files in os.walk(folder, onerror=unreadable):
        links = [d for d in dirs if os.path.islink(os.path.join(top, d))]
        dirs[:] = sorted(d for d in dirs if d != ".git")
        for name in sorted(files + links):
            if name == ".git":
                continue
            path = os.path.join(top, name)
            rel = os.path.relpath(path, folder).replace(os.sep, "/")
            if rel in skip:
                continue
            label = shown(rel)
            found += [f"{label}:0: {rule}" for _, rule in text_hits(rel, words)]
            try:
                mode = os.lstat(path).st_mode
                if stat.S_ISLNK(mode):
                    found.append(f"{label}:0: link")
                    continue
                if not stat.S_ISREG(mode):
                    found.append(f"{label}:0: unreadable")
                    continue
                with open(path, "rb") as handle:
                    data = handle.read()
            except (OSError, UnicodeError):
                found.append(f"{label}:0: unreadable")
                continue
            try:
                binary = b"\0" in data
                text = data.decode()
            except UnicodeDecodeError:
                binary, text = True, data.decode(errors="replace")
            if rel in assets:
                if assets[rel].get("sha256") != hashlib.sha256(data).hexdigest():
                    found.append(f"{label}:0: asset-hash")
            elif binary:
                found.append(f"{label}:0: binary-not-listed")
            found += [f"{label}:0: {rule}" for rule in image_hits(data)]
            found += [f"{label}:{number}: {rule}" for number, rule in text_hits(text, words, ok, rel)]
    return found


def scan_git(folder, words=()):
    """The same text rules over what a push would carry besides files. Raises if git cannot say."""
    words, ok, found = [w.casefold() for w in words], ok_lines(), []
    if not os.path.exists(os.path.join(folder, ".git")):
        raise OSError("not the top of a git repository")

    def git(*args):
        run = subprocess.run(["git", "-C", folder, *args], check=True, capture_output=True)
        return run.stdout.decode(errors="replace")

    def check(label, text):
        found.extend(f"{label}:{number}: {rule}" for number, rule in text_hits(text, words, ok))

    for record in git("log", "--all", "-z", "--format=%H%n%an <%ae>%n%cn <%ce>%n%B").split("\0"):
        if record:
            sha, _, text = record.partition("\n")
            check(f"commit {sha[:12]}", text)
    check("refs", git("for-each-ref", "--format=%(refname)%0a%(taggername) %(taggeremail)%0a%(contents)"))
    check("remotes", git("remote", "-v"))
    return found


def git_ignored(folder):
    """Files git ignores and does not track: a push never carries them (caches a used checkout holds)."""
    run = subprocess.run(["git", "-C", folder, "ls-files", "-z", "--others", "--ignored", "--exclude-standard"],
                         check=True, capture_output=True)
    return frozenset(map(os.fsdecode, run.stdout.split(b"\0")))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folder")
    parser.add_argument("--words")
    parser.add_argument("--assets")
    parser.add_argument("--git", action="store_true")
    args = parser.parse_args(argv)
    try:
        if not os.path.isdir(args.folder):
            raise OSError("not a folder")
        words = []
        if args.words:
            words = [w.strip() for w in Path(args.words).read_text(encoding="utf-8").splitlines() if w.strip()]
        assets = json.loads(Path(args.assets).read_text(encoding="utf-8")) if args.assets else {}
        if not all(isinstance(entry, dict) for entry in assets.values()):
            raise ValueError("assets entries must be objects")
        history = scan_git(args.folder, words) if args.git else []
        found = scan(args.folder, words, assets, git_ignored(args.folder) if args.git else frozenset()) + history
    except (OSError, ValueError, AttributeError, subprocess.CalledProcessError) as error:
        # the error's text can hold a path or a word, so only its kind is printed
        print(f"public-scan: could not check ({type(error).__name__})", file=sys.stderr)
        return 2
    for finding in found:
        print(finding)
    print(f"public-scan: {len(found)} finding(s)", file=sys.stderr)
    if any(f.endswith(": unreadable") for f in found):
        return 2
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
