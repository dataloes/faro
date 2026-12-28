#!/usr/bin/env python3
"""Tests of public_scan.py. Every planted string is assembled at run time, so this file scans clean."""
import hashlib
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("public_scan.py")
WORD = "Zebra" + "quux"


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + b"\0\0\0\0"


def png(*extra):
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", b"\0" * 13) + b"".join(extra) + chunk(b"IEND", b"")


def webp(kind):
    body = b"WEBP" + kind + struct.pack("<I", 4) + b"abcd"
    return b"RIFF" + struct.pack("<I", len(body)) + body


def jpeg(marker):
    data = marker + b"abcd"
    return b"\xff\xd8\xff\xe1" + struct.pack(">H", len(data) + 2) + data + b"\xff\xd9"


class ScanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.tree = self.tmp / "tree"
        self.tree.mkdir()
        self.words = self.tmp / "words.txt"
        self.words.write_text(WORD + "\n\n")

    def put(self, name, data):
        path = self.tree / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if isinstance(data, bytes) else data.encode())
        return path

    def assets(self, **files):
        import json

        listed = {n: {"sha256": h, "licence": "MIT", "origin": "made here"} for n, h in files.items()}
        path = self.tmp / "assets.json"
        path.write_text(json.dumps(listed))
        return ["--assets", str(path)]

    def run_scan(self, *args, script=SCRIPT, words=True):
        extra = ["--words", str(self.words)] if words else []
        p = subprocess.run([sys.executable, str(script), str(self.tree), *extra, *args], capture_output=True, text=True)
        return p.returncode, p.stdout + p.stderr

    def found(self, rule, planted, name="a.txt", args=()):
        self.put(name, "first line\n" + planted + "\n")
        code, out = self.run_scan(*args)
        self.assertEqual(code, 1, out)
        self.assertIn(f"{name}:2: {rule}", out)
        self.assertNotIn(planted, out)

    def test_clean(self):
        self.put("a.txt", "/home/" + "you/x /home/" + "faro /home/" + "agent/y\n")
        self.put("b.txt", "me@" + "example.com you@" + "example.org noreply@" + "vendor.dev v1.2.3\n")
        self.put(".git/x", "D-" + "12\n")
        self.assertEqual(self.run_scan()[0], 0, self.run_scan()[1])

    def test_private_key(self):
        self.found("private-key", "-----BEGIN " + "OPENSSH PRIVATE KEY-----")

    def test_provider_keys(self):
        for prefix, n in [("sk-ant-api03-", 40), ("sk-proj-", 40), ("sk-or-v1-", 40), ("sk-", 40), ("xai-", 40),
                          ("AIza", 35), ("AKIA", 16), ("glpat-", 20), ("xoxb-", 30), ("gsk_", 40), ("hf_", 34),
                          ("ghp_", 36)]:
            body = "A1B2C3D4E5" * 4
            self.found("provider-key", "key " + prefix + body[:n])

    def test_jwt(self):
        self.found("jwt", ".".join(["eyJ" + "a" * 12, "eyJ" + "b" * 12, "c" * 12]))

    def test_private_ipv4(self):
        for head, tail in [("10", "1.2.3"), ("172", "16.0.9"), ("172", "31.255.1"), ("192", "168.1.1"),
                           ("100", "64.0.1"), ("100", "127.9.9")]:
            self.found("private-ip", "host " + head + "." + tail + ".")

    def test_public_ipv4_is_fine(self):
        self.put("a.txt", " ".join(["172." + "32.0.1", "100." + "128.0.1", "8.8.8.8", "1.10." + "1.2.3"]))
        self.assertEqual(self.run_scan()[0], 0, self.run_scan()[1])

    def test_mac(self):
        self.found("mac-address", ":".join(["aa", "bb", "cc", "dd", "ee", "0f"]))

    def test_home_paths(self):
        self.found("home-path", "/home/" + "someone/x")
        self.found("home-path", "/Users/" + "Someone/x")
        self.found("home-path", "/home/" + "farouk/x")

    def test_email(self):
        self.found("email", "mail someone@" + "vendor.dev")

    def test_decision_number(self):
        self.found("decision-number", "see D-" + "950")

    def test_word_in_any_case(self):
        self.found("private-word", "at " + WORD.upper())

    def test_word_in_file_name_is_not_shown(self):
        self.put(WORD + ".txt", "x\n")
        code, out = self.run_scan()
        self.assertEqual(code, 1, out)
        self.assertIn("private-word", out)
        self.assertNotIn(WORD, out)

    def test_link(self):
        os.symlink("/etc", self.tree / "out")
        code, out = self.run_scan()
        self.assertEqual(code, 1, out)
        self.assertIn("out:0: link", out)

    def test_binaries(self):
        data = b"\0\1\2\3"
        self.put("b.bin", data)
        code, out = self.run_scan()
        self.assertEqual(code, 1, out)
        self.assertIn("b.bin:0: binary-not-listed", out)
        self.assertEqual(self.run_scan(*self.assets(**{"b.bin": hashlib.sha256(data).hexdigest()}))[0], 0)
        code, out = self.run_scan(*self.assets(**{"b.bin": "0" * 64}))
        self.assertEqual(code, 1, out)
        self.assertIn("b.bin:0: asset-hash", out)

    def test_image_metadata(self):
        cases = {"a.png": (png(chunk(b"tEXt", b"Author\0x")), "png-text"), "b.jpg": (jpeg(b"Exif\0\0"), "image-metadata"),
                 "c.jpg": (jpeg(b"http://ns.adobe.com/xap/1.0/\0"), "image-metadata"),
                 "d.webp": (webp(b"EXIF"), "image-metadata"), "e.webp": (webp(b"XMP "), "image-metadata")}
        for name, (data, _) in cases.items():
            self.put(name, data)
        self.put("ok.png", png())
        hashes = {n: hashlib.sha256((self.tree / n).read_bytes()).hexdigest() for n in [*cases, "ok.png"]}
        code, out = self.run_scan(*self.assets(**hashes))
        self.assertEqual(code, 1, out)
        for name, (_, rule) in cases.items():
            self.assertIn(f"{name}:0: {rule}", out)
        self.assertNotIn("ok.png", out)

    def test_could_not_check(self):
        self.put("a.txt", "x\n")
        self.assertEqual(self.run_scan("--words", str(self.tmp / "missing"), words=False)[0], 2)
        self.assertEqual(self.run_scan("--assets", str(self.tmp / "missing"))[0], 2)
        self.assertEqual(self.run_scan("--git")[0], 2)
        if os.geteuid():
            self.put("locked", "x\n").chmod(0)
            code, out = self.run_scan()
            self.assertEqual(code, 2, out)
            self.assertIn("locked:0: unreadable", out)

    def test_git_history(self):
        def git(*args):
            env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
            who = ["-c", "user.name=a", "-c", "user.email=noreply@" + "vendor.dev"]
            subprocess.run(["git", "-C", str(self.tree), *who, *args], check=True, capture_output=True, env=env)

        git("init", "-q")
        self.put("a.txt", "x\n")
        git("add", "a.txt")
        git("commit", "-qm", "clean")
        self.assertEqual(self.run_scan("--git")[0], 0, self.run_scan("--git")[1])
        git("commit", "-q", "--allow-empty", "-m", "about " + WORD.lower())
        code, out = self.run_scan("--git")
        self.assertEqual(code, 1, out)
        self.assertIn("private-word", out)
        self.assertNotIn(WORD.lower(), out)
        git("remote", "add", "origin", "ssh://git@10." + "1.2.3/x.git")
        self.assertIn("remotes:1: private-ip", self.run_scan("--git")[1])

    def test_git_skips_what_git_ignores_but_not_what_it_tracks(self):
        def git(*args):
            subprocess.run(["git", "-C", self.tree, *args], check=True, capture_output=True,
                           env={**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})

        git("init", "-q")
        self.put(".gitignore", "__pycache__/\n")
        self.put("__pycache__/a.pyc", b"\0compiled")
        self.assertEqual(self.run_scan("--git")[0], 0, self.run_scan("--git")[1])
        self.assertEqual(self.run_scan()[0], 1)
        git("add", "-f", "__pycache__/a.pyc")
        code, out = self.run_scan("--git")
        self.assertEqual(code, 1, out)
        self.assertIn("__pycache__/a.pyc:0: binary-not-listed", out)

    def test_public_ok_waives_one_line_but_never_a_word(self):
        own = self.tmp / "scanner"
        own.mkdir()
        shutil.copy(SCRIPT, own)
        line = "see D-" + "950"
        key = hashlib.sha256(("decision-number\0" + line).encode()).hexdigest()[:16]
        word_key = hashlib.sha256(("private-word\0" + WORD).encode()).hexdigest()[:16]
        (own / "public-ok.txt").write_text(f"# comment\n{key}  made up\n{word_key}  made up\n")
        self.put("a.txt", line + "\n")
        self.assertEqual(self.run_scan(script=own / SCRIPT.name)[0], 0)
        self.put("a.txt", line + "\n" + WORD + "\n")
        code, out = self.run_scan(script=own / SCRIPT.name)
        self.assertEqual(code, 1, out)
        self.assertIn("a.txt:2: private-word", out)

    def test_public_ok_waives_a_word_only_for_one_line_of_one_file(self):
        own = self.tmp / "scanner"
        own.mkdir()
        shutil.copy(SCRIPT, own)
        line = "Copyright " + WORD
        key = hashlib.sha256(("private-word\0LICENSE\0" + line).encode()).hexdigest()[:16]
        (own / "public-ok.txt").write_text(f"{key}  made up\n")
        self.put("LICENSE", line + "\n")
        self.assertEqual(self.run_scan(script=own / SCRIPT.name)[0], 0)
        self.put("LICENSE", line + "\n" + line + " too\n")
        self.put("b.txt", line + "\n")
        code, out = self.run_scan(script=own / SCRIPT.name)
        self.assertEqual(code, 1, out)
        self.assertIn("LICENSE:2: private-word", out)
        self.assertIn("b.txt:1: private-word", out)
        self.assertNotIn("LICENSE:1:", out)

    def test_own_files_scan_clean(self):
        for name in ["public_scan.py", "test_public_scan.py", "public-ok.txt"]:
            self.put("scan/" + name, SCRIPT.with_name(name).read_bytes())
        code, out = self.run_scan(words=False)
        self.assertEqual(code, 0, out)


if __name__ == "__main__":
    unittest.main()
