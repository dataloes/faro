#!/usr/bin/env python3
"""The sample Beam end to end, offline: what its files say, and that a changed file is seen. Needs node."""
import json, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import board, check_completion, freeze

SEATS = ("amber", "birch", "cedar", "dune")


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def verify(bundle, anchor):
    p = subprocess.run(["node", str(ROOT / "harness/verify/verify.mjs"), str(bundle), "--anchor", anchor],
                       capture_output=True, text=True)
    return json.loads(p.stdout)


class SampleBeam(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="faro-sample-")
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.out = Path(cls.tmp.name) / "out"
        p = subprocess.run([sys.executable, str(ROOT / "tools/sample_beam.py"), "--out", str(cls.out)],
                           capture_output=True, text=True)
        assert p.returncode == 0, p.stdout + p.stderr
        cls.said = p.stdout
        cls.beam = cls.out / "beam"
        cls.bundles = cls.beam / "bundles"
        rows = (cls.bundles / "anchors.jsonl").read_text().splitlines()
        cls.anchors = {r["run_id"]: r["seal_sha256"] for r in map(json.loads, rows)}

    def copy(self):
        to = Path(tempfile.mkdtemp(dir=self.tmp.name)) / "beam"
        shutil.copytree(self.beam, to, symlinks=True)
        return to

    def test_frozen_and_the_same_assignment(self):
        res = freeze.check(self.beam, self.bundles, self.out / "faro/starts/harbour.json", self.bundles / "anchors.jsonl")
        self.assertEqual(res["freeze"], "verified")
        for seat in SEATS:
            self.assertNotIn("differs", res["seats"][seat]["lines"].values(), res["seats"][seat])
            self.assertEqual(res["seats"][seat]["lines"]["assignment"], "match")
        launches = [load(self.bundles / f"harbour-{s}-1/launch.json") for s in SEATS]
        self.assertEqual(len({x["stdin"]["prompt_sha256"] for x in launches}), 1)
        self.assertEqual(len({json.dumps(x["workdir_before"]) for x in launches}), 1)

    def test_dune_first_run_is_partial_and_kept(self):
        first = self.bundles / "harbour-dune-1"
        self.assertEqual(load(first / "harness-run-status.json")["state"], "partial")
        self.assertTrue((first / "finalise.json").is_file())
        self.assertEqual(load(self.bundles / "harbour-dune-2/harness-run-status.json")["state"], "completed")
        report = verify(first, self.anchors["harbour-dune-1"])
        self.assertTrue(report["anchored"])
        # partial evidence is not consistent, and nothing but its being unfinished may say so
        failed = {c["name"] for c in report["checks"] if c["status"] == "fail"}
        self.assertLessEqual(failed, {"completeness", "audit"})

    def test_every_finished_run_is_consistent_and_anchored(self):
        for run in ("amber-1", "birch-1", "cedar-1", "dune-2"):
            report = verify(self.bundles / f"harbour-{run}", self.anchors[f"harbour-{run}"])
            self.assertEqual((report["overall"], report["anchored"]), ("consistent", True), report["checks"])

    def test_complete_and_grades_do_not_move_it(self):
        res = check_completion.evaluate(self.beam, start=self.out / "faro/starts/harbour.json")
        self.assertEqual((res["state"], res["freeze"], res["errors"]), ("complete", "verified", []))
        self.assertEqual(res["grades"]["cedar"]["answer"]["fail"], 1)
        (graded := self.copy()).joinpath("GRADES.json").unlink()
        self.assertEqual(check_completion.evaluate(graded)["state"], "complete")

    def test_one_changed_byte_in_an_answer(self):
        beam = self.copy()
        answer = beam / "bundles/harbour-birch-1/work/answer.md"
        answer.write_bytes(answer.read_bytes().replace(b"3.0", b"3.9"))
        self.assertNotEqual(check_completion.evaluate(beam)["state"], "complete")

    def test_a_changed_brief(self):
        beam = self.copy()
        with open(beam / "brief.md", "a") as f:
            f.write("And the low tides.\n")
        self.assertEqual(freeze.check(beam, start=self.out / "faro/starts/harbour.json")["freeze"], "changed")

    def test_a_changed_stream_line(self):
        beam = self.copy()
        stream = beam / "bundles/harbour-amber-1/claude-stream.jsonl"
        stream.write_bytes(stream.read_bytes().replace(b"written", b"changed"))
        self.assertEqual(verify(stream.parent, self.anchors["harbour-amber-1"])["overall"], "inconsistent")

    def test_the_lantern_room_reads_it(self):
        data, _ = board.status(self.out / "board/beams.json", folders=self.out / "board/files", review=True)
        beam = data["classic"]["beams"][0]
        self.assertEqual((beam["evidence"]["state"], beam["evidence"]["freeze"]), ("complete", "verified"))
        self.assertEqual(sorted(beam["evidence"]["seats"]), list(SEATS))
        self.assertIn("board.py serve --beams", self.said)


if __name__ == "__main__":
    unittest.main()
