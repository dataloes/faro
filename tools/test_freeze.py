#!/usr/bin/env python3
"""tools/freeze.py: one freeze for a Beam, one owner start, every seat compared with it."""
import contextlib, hashlib, io, json, os, shutil, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import freeze

BRIEF = "Build a lantern.\r\nUse æ and keep the last line open"


def canon(x):
    return json.dumps(x, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha(b):
    return hashlib.sha256(b if isinstance(b, bytes) else b.encode()).hexdigest()


def put(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes((value if isinstance(value, str) else json.dumps(value)).encode())


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        env = mock.patch.dict(os.environ, {"FARO_HOME": str(self.tmp / "home")})
        env.start()
        self.addCleanup(env.stop)
        self.beam = self.tmp / "b900"
        put(self.beam / "brief.md", BRIEF)
        put(self.beam / "workspace" / "src" / "a.txt", "start\n")
        put(self.beam / "roster.json", {"seats": ["amber", "birch"]})
        put(self.beam / "COMPLETION.json", {"seats": ["amber", "birch"], "deliverables": [{"id": "page"}]})
        self.doc = {
            "schema": "faro-beam/1", "id": "b900", "title": "Lantern", "comparison": "model-plus-harness",
            "brief": "brief.md", "workspace": "workspace", "references": [], "source": [],
            "completion": "COMPLETION.json", "roster": "roster.json",
            "data_use": {"classification": "TRAINING_PERMITTED"},
            "substitutions": [], "shared": {"billing": {"allowed_classes": ["subscription"]}},
            "seats": {
                "amber": {"harness": "claude-code", "overlay": {"participant": {"model": "m-a", "effort": "high"}}},
                "birch": {"harness": "pi", "overlay": {"participant": {"model": "m-b", "effort": "low"}}}}}
        self.save()

    def save(self):
        put(self.beam / "beam.json", self.doc)

    def load(self, name):
        return json.loads((self.beam / name).read_text())

    def cli(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = freeze.main([str(a) for a in args])
        return code, out.getvalue()

    def test_make_writes_manifests_and_freeze(self):
        made = freeze.make(self.beam)
        amber, birch = self.load("manifests/amber.json"), self.load("manifests/birch.json")
        self.assertEqual(amber["schema"], "faro.claude-code.manifest/v1")
        self.assertEqual(birch["schema"], "faro.pi.manifest/v1")
        self.assertEqual(amber["run_id"], "b900-amber-1")
        self.assertEqual(amber["task"], {"prompt": BRIEF, "workdir_template": "../workspace"})
        self.assertEqual(amber["task"]["prompt"], birch["task"]["prompt"])
        self.assertEqual(amber["data_use"], {"classification": "TRAINING_PERMITTED"})
        self.assertEqual(amber["participant"], {"model": "m-a", "effort": "high"})
        self.assertEqual(amber["billing"], {"allowed_classes": ["subscription"]})
        frozen = self.load("FREEZE.json")
        self.assertEqual(frozen, made)
        self.assertEqual(frozen["schema"], "faro-freeze/2")
        self.assertEqual(frozen["seats"]["amber"]["differs"], ["participant.effort", "participant.model"])
        self.assertEqual(frozen["seats"]["amber"]["manifest"], "manifests/amber.json")
        self.assertEqual(frozen["workspace"], {"src/a.txt": {"sha256": sha("start\n"), "bytes": 6}})
        body = {k: v for k, v in frozen.items() if k not in ("made_at", "freeze_sha256")}
        self.assertEqual(frozen["freeze_sha256"], sha(canon(body)))

    def test_refusals(self):
        for key in ("task", "data_use", "run_id"):
            self.doc["seats"]["amber"]["overlay"] = {key: "x"}
            self.save()
            code, out = self.cli("make", self.beam)
            self.assertEqual(code, 1)
            self.assertIn(f"'{key}'", out)
            self.assertIn("only participant and harness settings may differ", out)
        self.doc["seats"]["amber"]["overlay"] = {}
        unapproved = {"seat": "amber", "asked": "a", "runs": "b", "approved_at": "2026-12-28T10:00:00Z"}
        self.doc["substitutions"] = [unapproved]
        self.save()
        self.assertIn("approved_by", self.cli("make", self.beam)[1])
        self.doc["substitutions"] = []
        self.doc["comparison"] = "model-only"
        self.save()
        self.assertIn("say model-plus-harness", self.cli("make", self.beam)[1])

    def test_paths_and_links_stay_inside(self):
        put(self.tmp / "secret.txt", "s")
        link = self.beam / "workspace" / "out"
        link.symlink_to("../../secret.txt")
        self.assertEqual(self.cli("make", self.beam)[0], 1)
        link.unlink()
        link.symlink_to("src/a.txt")
        self.assertEqual(freeze.make(self.beam)["workspace"]["out"]["link"], "src/a.txt")
        self.doc["brief"] = "../secret.txt"
        self.save()
        self.assertIn("leaves", self.cli("make", self.beam)[1])

    def test_hash_is_stable_and_follows_every_input(self):
        first = freeze.make(self.beam)["freeze_sha256"]
        self.assertEqual(freeze.make(self.beam)["freeze_sha256"], first)
        for name, value in (("brief.md", BRIEF + "!"), ("workspace/src/a.txt", "Start\n"),
                            ("roster.json", '{"seats": ["amber"]}'),
                            ("COMPLETION.json", '{"seats": ["amber"], "deliverables": []}')):
            old = (self.beam / name).read_bytes()
            (self.beam / name).write_bytes(value.encode())
            self.assertNotEqual(freeze.make(self.beam)["freeze_sha256"], first, name)
            (self.beam / name).write_bytes(old)

    def test_start_is_recorded_once_outside_the_beam(self):
        made = freeze.make(self.beam)
        with self.assertRaises(freeze.Refused):
            freeze.start(self.beam, "Owner", self.beam / "start.json")
        code, out = self.cli("start", self.beam, "--by", "Owner")
        self.assertEqual(code, 0, out)
        self.assertIn(made["freeze_sha256"], out)
        path = self.tmp / "home" / "starts" / "b900.json"
        rec = json.loads(path.read_text())
        self.assertEqual((rec["schema"], rec["beam"], rec["by"]), ("faro-start/1", "b900", "Owner"))
        self.assertEqual(rec["completion_sha256"], made["completion_sha256"])
        self.assertEqual(self.cli("start", self.beam, "--by", "Other")[0], 1)
        self.assertEqual(json.loads(path.read_text()), rec)
        names = ["COMPLETION.json", "FREEZE.json", "beam.json", "brief.md", "manifests", "roster.json", "workspace"]
        self.assertEqual(sorted(p.name for p in self.beam.iterdir()), names)

    def test_check_unverified_verified_changed(self):
        freeze.make(self.beam)
        code, out = self.cli("check", self.beam)
        self.assertEqual(code, 0, out)
        self.assertIn("freeze: unverified", out)
        freeze.start(self.beam, "Owner")
        code, out = self.cli("check", self.beam)
        self.assertEqual(code, 0, out)
        self.assertIn("freeze: verified", out)
        put(self.beam / "brief.md", BRIEF + " changed")
        for _ in range(2):  # re-making the freeze does not make the change verified
            code, out = self.cli("check", self.beam)
            self.assertEqual(code, 1, out)
            self.assertIn("freeze: changed", out)
            freeze.make(self.beam)
        (self.beam / "brief.md").unlink()
        self.assertIn("freeze: changed", self.cli("check", self.beam)[1])

    def test_edited_manifest_is_changed_even_without_a_start(self):
        freeze.make(self.beam)
        put(self.beam / "manifests" / "amber.json", {})
        code, out = self.cli("check", self.beam)
        self.assertEqual(code, 1)
        self.assertIn("freeze: changed", out)

    def test_live_reference_note(self):
        self.doc["references"] = [{"name": "docs", "kind": "live", "id": "x", "sha256": None}]
        self.save()
        self.assertIn("seats may have seen different versions", self.cli("make", self.beam)[1])

    def bundle(self, seat, model, prompt=None, mismatch=False):
        """A made-up sealed bundle of the frozen seat; returns its seal hash."""
        out = self.tmp / "bundles" / f"b900-{seat}-1"
        manifest = self.load(f"manifests/{seat}.json")
        if prompt:
            manifest["task"]["prompt"] = prompt
        put(out / "manifest.json", manifest)
        started = {"kind": "run_start", "manifest_sha256": sha(canon(manifest))}
        put(out / "controller.chain.jsonl", canon(started) + "\n")
        put(out / "launch.json", {"workdir_before": [{"path": "src/a.txt", "bytes": 6, "sha256": sha("start\n")}]})
        seen = lambda v: {"v": v, "p": "observed" if v else "unavailable"}
        asked = manifest["participant"]
        record = {"data_use": {"classification": "TRAINING_PERMITTED"}}
        if seat == "amber":
            record["participant"] = {"observed_model": seen(model), "observed_effort": seen(asked["effort"]),
                                     "claude_code_version": seen("9.1")}
        else:
            record["participant"] = {"model": {"pi_message_model": seen([model] if model else None)},
                                     "effort": {"pi_effective": seen([asked["effort"]])}}
            record["runtime"] = {"pi": {"coding_agent_version": "9.2"}}
        put(out / "run-record.json", record)
        files = [{"path": p.name, "bytes": p.stat().st_size, "sha256": sha(p.read_bytes())}
                 for p in sorted(out.iterdir())]
        body = {"schema": "faro.pi.seal/v1", "sealed": True, "files": files}
        put(out / "SEAL.json", {**body, "seal_sha256": sha(canon(body))})
        return sha(canon(body))

    def test_check_bundles(self):
        freeze.make(self.beam)
        seals = {"amber": self.bundle("amber", "m-a"), "birch": self.bundle("birch", None)}
        anchors = self.tmp / "anchors.jsonl"
        put(anchors, "".join(json.dumps({"schema": "faro-anchor/1", "run_id": f"b900-{s}-1", "seal_sha256": h}) + "\n"
                             for s, h in seals.items()))
        args = ("check", self.beam, "--bundles", self.tmp / "bundles")
        code, out = self.cli(*args, "--anchors", anchors, "--json")
        self.assertEqual(code, 0, out)
        seats = json.loads(out)["seats"]
        for key in ("assignment", "manifest", "starting folder", "model", "effort", "data use", "seal"):
            self.assertEqual(seats["amber"]["lines"][key], "match", key)
        self.assertEqual(seats["birch"]["lines"]["model"], "unknown")
        self.assertEqual(seats["amber"]["lines"]["harness version"], "unknown")  # no other seat on that harness
        self.assertIn("amber: seal: unknown", self.cli(*args)[1])
        self.bundle("birch", "other", prompt="another assignment")
        code, out = self.cli(*args, "--anchors", anchors)
        self.assertEqual(code, 1, out)
        for line in ("birch: assignment: differs", "birch: manifest: differs", "birch: model: differs",
                     "birch: seal: differs", "amber: assignment: match"):
            self.assertIn(line, out)

    def test_missing_bundle_and_tampered_file(self):
        freeze.make(self.beam)
        self.bundle("amber", "m-a")
        put(self.tmp / "bundles" / "b900-amber-1" / "run-record.json", {})
        seats = freeze.check(self.beam, bundles=self.tmp / "bundles")["seats"]
        self.assertEqual(seats["amber"]["lines"]["seal"], "differs")
        self.assertEqual(set(seats["birch"]["lines"].values()), {"unknown"})


if __name__ == "__main__":
    unittest.main()
