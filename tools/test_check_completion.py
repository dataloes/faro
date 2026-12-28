#!/usr/bin/env python3
"""Tests for tools/check_completion.py. Run: python3 tools/test_check_completion.py"""
import contextlib, copy, hashlib, io, json, os, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import check_completion as cc

SEATS = ["s1", "s2"]
PROV = {"model": "m", "harness": "h", "effort": "high", "route": "r", "produced_at": "2026-12-16T12:00:00Z"}
DELIV = [
    {"id": "task-output", "required": True, "per_seat": True, "artifact_glob_or_path": "out/{seat}.txt", "verify": "exists+sha256+provenance"},
    {"id": "distillation", "required": True, "per_seat": True, "independent": True, "artifact": "dist/{seat}.md",
     "provenance_required": ["model", "harness", "effort", "route", "produced_at"]},
]


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Beam:
    """A temp beam dir with artifacts for every seat; self.doc is the COMPLETION.json content."""
    def __init__(self, deliverables=None, seats=SEATS, stamps=("exec", "coll")):
        self.dir = tempfile.mkdtemp(prefix="faro-completion-")
        self.doc = {"schema": "faro-completion/1", "beam": "T", "frozen_at": "2026-12-16T10:00:00Z", "frozen_by": "Owner",
                    "launch_released_at": "2026-12-16T11:00:00Z", "seats": list(seats),
                    "deliverables": copy.deepcopy(deliverables or DELIV), "owner_clarifications": [],
                    "state_evidence": {}, "artifacts": {}}
        if "exec" in stamps:
            self.doc["state_evidence"]["execution_finished"] = "2026-12-16T12:00:00Z"
        if "coll" in stamps:
            self.doc["state_evidence"]["collection_finished"] = "2026-12-16T13:00:00Z"
        for s in seats:
            for d in self.doc["deliverables"]:
                self.put(s, d)
        self.doc["frozen_sha256"] = cc.frozen_hash(self.doc)

    def put(self, seat, d):
        rel = (d.get("artifact") or d["artifact_glob_or_path"]).replace("{seat}", seat)
        body = f"{d['id']} of {seat}".encode()
        full = os.path.join(self.dir, os.path.expanduser(rel))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as f:
            f.write(body)
        self.doc["artifacts"].setdefault(seat, {})[d["id"]] = {"path": rel, "sha256": sha(body),
                                                                "provenance": {**PROV, "produced_by": seat}}

    def write(self):
        with open(os.path.join(self.dir, "COMPLETION.json"), "w") as f:
            json.dump(self.doc, f)
        return self.dir

    def state(self):
        self.write()
        return cc.evaluate(self.dir)


class T(unittest.TestCase):
    def test_all_present_is_complete(self):
        r = Beam().state()
        self.assertEqual((r["state"], r["missing"], r["errors"]), ("complete", [], []))

    def test_missing_distillation_names_the_seat(self):
        b = Beam()
        del b.doc["artifacts"]["s2"]["distillation"]
        r = b.state()
        self.assertEqual(r["state"], "distillation_pending")
        self.assertEqual([(m[0], m[1]) for m in r["missing"]], [("s2", "distillation")])

    def test_not_required_distillation_is_ignored(self):
        b = Beam()
        b.doc["deliverables"][1]["required"] = False
        del b.doc["artifacts"]["s1"]["distillation"]
        b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
        self.assertEqual(b.state()["state"], "complete")

    def test_execution_only_and_collection_only(self):
        self.assertEqual(Beam(stamps=("exec",)).state()["state"], "execution_finished")
        r = Beam(stamps=("coll",)).state()
        self.assertEqual(r["state"], "collection_finished")  # capped: no execution stamp
        self.assertTrue(any("without" in w for w in r["warnings"]))
        self.assertEqual(Beam(stamps=()).state()["state"], "not_finished")

    def test_hash_mismatch_and_missing_provenance_downgrade(self):
        b = Beam()
        b.doc["artifacts"]["s1"]["distillation"]["sha256"] = "0" * 64
        r = b.state()
        self.assertEqual(r["state"], "distillation_pending")
        self.assertIn("sha256", r["missing"][0][2])
        b = Beam()
        del b.doc["artifacts"]["s2"]["task-output"]["provenance"]["route"]
        self.assertEqual(b.state()["state"], "execution_finished")  # collection not proven for s2
        b = Beam()
        b.doc["artifacts"]["s1"]["distillation"]["provenance"]["effort"] = ""
        self.assertEqual(b.state()["state"], "distillation_pending")
        b = Beam()
        os.remove(os.path.join(b.dir, "dist", "s1.md"))
        self.assertEqual(b.state()["state"], "distillation_pending")

    def test_not_produced_by_the_seat_or_different_route_or_copied(self):
        b = Beam()
        b.doc["artifacts"]["s1"]["distillation"]["provenance"]["produced_by"] = "controller"
        self.assertEqual(b.state()["state"], "distillation_pending")
        b = Beam()
        b.doc["artifacts"]["s1"]["distillation"]["provenance"]["model"] = "other"  # not the run's model
        self.assertEqual(b.state()["state"], "distillation_pending")
        b = Beam()
        b.doc["artifacts"]["s2"]["distillation"] = {**b.doc["artifacts"]["s1"]["distillation"],
                                                    "provenance": {**PROV, "produced_by": "s2"}}
        r = b.state()  # same bytes as seat s1: a shared summary
        self.assertEqual(r["state"], "distillation_pending")
        b = Beam()
        b.doc["artifacts"]["s1"]["distillation"]["path"] = "elsewhere.md"  # outside the frozen location
        self.assertEqual(b.state()["state"], "distillation_pending")

    def test_frozen_folder_with_angle_seat_accepts_a_file_inside(self):
        d = [{"id": "distillation", "required": True, "per_seat": True, "independent": True, "artifact": "dist/<seat>",
              "provenance_required": ["model", "harness", "effort", "route", "produced_at"]}]
        b = Beam(deliverables=d)
        for s in SEATS:
            rel = f"dist/{s}/final.md"
            os.makedirs(os.path.join(b.dir, f"dist/{s}"), exist_ok=True)
            with open(os.path.join(b.dir, rel), "wb") as f:
                f.write(b"x" + s.encode())
            b.doc["artifacts"][s]["distillation"] = {"path": rel, "sha256": sha(b"x" + s.encode()), "provenance": {**PROV, "produced_by": s}}
        self.assertEqual(b.state()["state"], "complete")
        b.doc["artifacts"]["s1"]["distillation"]["path"] = "dist/s2/final.md"  # another seat's folder
        self.assertEqual(b.state()["state"], "distillation_pending")

    def test_lowering_required_after_launch_is_invalid(self):
        b = Beam()
        b.doc["deliverables"][1]["required"] = False  # frozen_sha256 still the old one
        r = b.state()
        self.assertTrue(any("frozen" in e for e in r["errors"]))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cc.main(["x", b.dir]), 1)

    def test_fabricated_complete_is_ignored(self):
        b = Beam(stamps=())
        b.doc.update({"state": "complete", "status": "complete", "complete": True})
        b.doc["state_evidence"]["complete"] = "2026-12-16T14:00:00Z"
        b.doc["artifacts"] = {}
        r = b.state()
        self.assertEqual(r["state"], "not_finished")
        self.assertTrue(r["warnings"])

    def test_beam_level_deliverable_gives_ready_for_evaluation(self):
        b = Beam(deliverables=DELIV + [{"id": "run-record", "required": True, "per_seat": False, "artifact_glob_or_path": "RUN-RECORD.json"}])
        self.assertEqual(b.state()["state"], "ready_for_independent_evaluation")
        self.assertEqual([(m[0], m[1]) for m in b.state()["missing"]], [(None, "run-record")])
        with open(os.path.join(b.dir, "RUN-RECORD.json"), "w") as f:
            f.write("{}")
        b.doc["artifacts"]["_beam"] = {"run-record": {"path": "RUN-RECORD.json", "sha256": sha(b"{}"),
                                                       "provenance": {"produced_at": PROV["produced_at"], "produced_by": "controller"}}}
        self.assertEqual(b.state()["state"], "complete")

    def test_owner_clarification_can_add_never_lower(self):
        b = Beam()
        add = {"id": "extra", "required": True, "per_seat": True, "artifact_glob_or_path": "x/{seat}.txt"}
        b.doc["owner_clarifications"] = [{"at": "2026-12-16T15:00:00Z", "instruction_id": "abc", "text": "also x", "adds_deliverables": [add]}]
        r = b.state()
        self.assertEqual(r["errors"], [])
        self.assertIn("extra", {m[1] for m in r["missing"]})
        self.assertNotEqual(r["state"], "complete")
        b.doc["owner_clarifications"][0]["adds_deliverables"] = [{**DELIV[1], "required": False}]  # duplicate id
        self.assertTrue(b.state()["errors"])
        b.doc["owner_clarifications"] = [{"at": "2026-12-16T15:00:00Z", "text": "no instruction id"}]
        self.assertTrue(b.state()["errors"])

    def test_unfrozen_warns_and_require_flag(self):
        b = Beam()
        b.doc["frozen_at"] = None
        r = b.state()
        self.assertTrue(any("not frozen before launch" in w for w in r["warnings"]))
        self.assertEqual(r["state"], "complete")  # computed from evidence, not blocked
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cc.main(["x", b.dir, "--require", "complete"]), 0)
            del b.doc["artifacts"]["s1"]["distillation"]
            b.write()
            self.assertEqual(cc.main(["x", b.dir]), 0)  # structure valid
            self.assertEqual(cc.main(["x", b.dir, "--require", "complete"]), 1)

    def test_invalid_structure_and_missing_file(self):
        b = Beam()
        b.doc["schema"] = "nope"
        self.assertTrue(b.state()["errors"])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cc.main(["x", tempfile.mkdtemp()]), 1)
        b = Beam()
        b.doc["deliverables"] = []
        b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
        self.assertTrue(b.state()["errors"])  # nothing required: would be vacuously complete


GRADING = {"criteria": [{"id": "c1", "text": "engages the substantive material of every required submission"},
                        {"id": "c2", "text": "no fabricated claim of review"}],
           "participant_notice": "Your deliverable will be independently graded pass/fail against the task's minimum fulfilment criteria.",
           "graded_by": "independent evaluators (never the orchestrator)", "frozen_at": "2026-12-16T10:30:00Z"}


def entry(seat, deliv, grade, **kw):
    return {"seat": seat, "deliverable": deliv, "grade": grade, "graded_by": "evaluator-a", "graded_at": "2026-12-16T20:00:00Z",
            "criteria_ref": "c1,c2", "evidence_refs": ["coverage/s1.json"], "note": "", **kw}


class G(unittest.TestCase):
    """The optional grading block, GRADES.json, and the grade never changing the completion state."""

    def beam(self, grading=True):
        b = Beam()
        if grading:
            b.doc["grading"] = copy.deepcopy(GRADING)
            b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
        return b

    def grades(self, b, entries, **kw):
        with open(os.path.join(b.dir, "GRADES.json"), "w") as f:
            json.dump({"schema": "faro-grades/1", "beam": "T", "entries": entries, **kw}, f)
        return b.state()

    def test_missing_block_is_valid_info_and_hash_unchanged(self):
        b = Beam()
        r = b.state()
        self.assertEqual((r["state"], r["errors"]), ("complete", []))
        self.assertIn("no grading block (grading is optional and never retroactive)", r["info"])
        old = json.dumps({"seats": b.doc["seats"], "deliverables": b.doc["deliverables"]}, sort_keys=True, separators=(",", ":"))
        self.assertEqual(cc.frozen_hash(b.doc), hashlib.sha256(old.encode()).hexdigest())  # the hash from before grading existed
        self.assertNotIn("grades", r)

    def test_valid_block_is_in_the_hash_and_frozen(self):
        b = self.beam()
        r = b.state()
        self.assertEqual((r["state"], r["errors"], r["info"]), ("complete", [], []))
        self.assertNotEqual(cc.frozen_hash(b.doc), cc.frozen_hash(Beam().doc))
        b.doc["grading"]["criteria"][0]["text"] = "weaker"  # a change after the freeze
        self.assertTrue(any("frozen_sha256" in e for e in b.state()["errors"]))

    def test_invalid_blocks(self):
        for edit in (lambda g: g.update(criteria=[]), lambda g: g["criteria"][0].pop("id"), lambda g: g["criteria"].append(dict(g["criteria"][0])),
                     lambda g: g["criteria"][0].update(text=" "), lambda g: g.update(participant_notice=""), lambda g: g.pop("participant_notice"),
                     lambda g: g.update(graded_by=""), lambda g: g.pop("frozen_at"), lambda g: g.update(frozen_at="yesterday")):
            b = Beam()
            b.doc["grading"] = copy.deepcopy(GRADING)
            edit(b.doc["grading"])
            b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
            self.assertTrue(b.state()["errors"], edit)
        b = Beam()
        b.doc["grading"] = "criteria"
        self.assertTrue(b.state()["errors"])
        b = Beam()  # an unfrozen beam may leave grading.frozen_at null, like the beam itself
        b.doc["frozen_at"] = None
        b.doc["grading"] = {**GRADING, "frozen_at": None}
        b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
        self.assertEqual(b.state()["errors"], [])

    def test_grades_are_counted_and_never_change_the_state(self):
        b = self.beam()
        r = self.grades(b, [entry("s1", "distillation", "pass"), entry("s2", "distillation", "fail")])
        self.assertEqual(r["state"], "complete")  # a seat fails, the Beam is still complete
        self.assertEqual(r["grades"]["s1"]["distillation"], {"pass": 1, "fail": 0, "ungraded": 0})
        self.assertEqual(r["grades"]["s2"]["distillation"], {"pass": 0, "fail": 1, "ungraded": 0})
        self.assertEqual(r["grades"]["s1"]["task-output"], {"pass": 0, "fail": 0, "ungraded": 1})
        b = self.beam()
        del b.doc["artifacts"]["s2"]["distillation"]
        r = self.grades(b, [entry("s1", "distillation", "pass"), entry("s2", "distillation", "pass")])  # graded but not delivered
        self.assertEqual(r["state"], "distillation_pending")

    def test_grades_only_from_grades_json_and_only_from_evaluators(self):
        b = self.beam()
        b.doc["artifacts"]["s1"]["distillation"]["grade"] = "pass"
        b.doc.update({"grade": "pass", "grades": [entry("s1", "distillation", "pass")]})
        r = self.grades(b, [entry("s1", "distillation", "pass", graded_by="orchestrator"), entry("s2", "distillation", "pass", graded_by="Sonnet"),
                            entry("zz", "distillation", "pass"), entry("s1", "nope", "pass"), entry("s2", "task-output", "maybe"),
                            {"seat": "s1", "deliverable": "task-output", "grade": "pass"}])
        self.assertEqual(r["state"], "complete")
        self.assertEqual(r["grades"]["s1"]["distillation"], {"pass": 0, "fail": 0, "ungraded": 1})
        self.assertEqual(r["grades"]["s2"]["distillation"], {"pass": 0, "fail": 0, "ungraded": 1})
        self.assertEqual(r["grades"]["s1"]["task-output"], {"pass": 0, "fail": 0, "ungraded": 1})
        self.assertEqual(r["errors"], [])
        self.assertTrue(sum("ignored" in w for w in r["warnings"]) >= 3)

    def test_bad_grades_file_is_a_warning_and_a_regrade_counts_once(self):
        b = self.beam()
        with open(os.path.join(b.dir, "GRADES.json"), "w") as f:
            f.write("{nope")
        r = b.state()
        self.assertEqual((r["state"], r["errors"]), ("complete", []))
        self.assertTrue(any("GRADES.json" in w for w in r["warnings"]))
        r = self.grades(b, [entry("s1", "distillation", "fail"), entry("s1", "distillation", "pass", graded_at="2026-12-16T21:00:00Z")])
        self.assertEqual(r["grades"]["s1"]["distillation"], {"pass": 1, "fail": 0, "ungraded": 0})  # the latest grade stands
        r = self.grades(b, [], schema="other")
        self.assertTrue(any("schema" in w for w in r["warnings"]))

    def test_main_prints_info_and_grades_and_exit_code_ignores_grades(self):
        b = self.beam(grading=False)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(cc.main(["x", b.write()]), 0)
        self.assertIn("INFO no grading block (grading is optional and never retroactive)", buf.getvalue())
        b = self.beam()
        self.grades(b, [entry("s1", "distillation", "fail")])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(cc.main(["x", b.dir, "--require", "complete"]), 0)
        self.assertIn("grades: s1 distillation: pass 0 fail 1 ungraded 0", buf.getvalue())


def jdump(path, obj):
    with open(path, "w") as f:
        json.dump(obj, f)


def shapes(adapter, model, effort, asked="high"):
    """run-record.json as each adapter writes it (the parts the checker reads)."""
    o = lambda v: {"v": v, "p": "observed"}
    if adapter == "claude-code":
        return {"harness": "claude-code", "participant": {"requested_model": o("m"), "observed_model": o(model),
                                                          "requested_effort": o(asked), "observed_effort": o(effort)}}
    if adapter == "pi":
        return {"harness": {"name": "pi"}, "participant": {
            "model": {"requested": o("m"), "sent_on_wire": o([model]), "provider_declared": o(None)},
            "effort": {"requested": o(asked), "pi_effective": o([effort])}}}
    return {"harness": {"name": "faro-codex"}, "participant": {
        "model": {"requested": o("m"), "rollout_turn_context": o([model])},
        "effort": {"requested": o(asked), "rollout_turn_context": o([effort])},
        "config": {"route": o("r")}}}


class Sealed(Beam):
    """A v2 beam: one sealed bundle per seat whose work folder listing holds the seat's artifacts."""
    def __init__(self, adapters=("claude-code", "pi"), outcome=("completed", "completed"), model="m", effort="high",
                 deliverables=None):
        super().__init__(deliverables=deliverables, stamps=())
        self.doc.update({"schema": "faro-completion/2", "runs": {}})
        del self.doc["state_evidence"]
        for s, a, o in zip(SEATS, adapters, outcome):
            for rec in self.doc["artifacts"][s].values():
                del rec["provenance"]
            self.bundle(s, a, o, model, effort)
        self.freeze()

    def freeze(self):
        self.doc["frozen_sha256"] = cc.frozen_hash(self.doc)

    def bundle(self, seat, adapter="claude-code", outcome="completed", model="m", effort="high", n=1, listed=True, sealed=True,
               asked="high"):
        rid = f"b900-{seat}-{n}"
        d = os.path.join(self.dir, "bundles", rid)
        os.makedirs(d)
        work = [{"path": k, "sha256": r["sha256"]} for k, r in self.doc["artifacts"].get(seat, {}).items() if listed]
        with open(os.path.join(d, "controller.chain.jsonl"), "w") as f:
            f.write(json.dumps({"kind": "workdir_after", "files": []}) + "\n")
            f.write(json.dumps({"kind": "workdir_after", "files": work}) + "\n")
        jdump(os.path.join(d, "run-record.json"), {"run_id": rid, **shapes(adapter, model, effort, asked)})
        jdump(os.path.join(d, "manifest.json"), {"participant": {"route": "r"}})
        files = []
        for name in ("controller.chain.jsonl", "manifest.json", "run-record.json"):
            with open(os.path.join(d, name), "rb") as f:
                files.append({"path": name, "sha256": sha(f.read())})
        body = {"schema": "faro.pi.seal/v1", "sealed": sealed, "files": files, "note": "é"}
        if outcome:
            body["terminal"] = {"outcome": outcome}
        seal = sha(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
        jdump(os.path.join(d, "SEAL.json"), {**body, "seal_sha256": seal})
        jdump(os.path.join(d, "harness-run-status.json"), {"run_id": rid, "state": "completed", "seal_sha256": seal})
        self.doc["runs"].setdefault(seat, []).append({"bundle": f"bundles/{rid}", "seal_sha256": seal})
        return d


def why(r, seat="s1"):
    return " | ".join(w for s, _, w in r["missing"] if s == seat)


def run_main(*args):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = cc.main(["x", *args])
    return code, buf.getvalue()


class V2(unittest.TestCase):
    def test_sealed_runs_make_it_complete_and_none_is_not_finished(self):
        for adapters in (("claude-code", "pi"), ("codex", "claude-code")):
            r = Sealed(adapters=adapters).state()
            self.assertEqual((r["state"], r["errors"], r["missing"]), ("complete", [], []))
            self.assertEqual(r["runs"]["s1"], {"run": "b900-s1-1", "outcome": "completed", "sealed": True,
                                               "anchored": None, "mismatches": []})
        b = Sealed()
        del b.doc["runs"]
        self.assertEqual(b.state()["state"], "not_finished")

    def test_run_facts_reads_each_adapter(self):
        for adapter, harness in (("claude-code", "claude-code"), ("pi", "pi"), ("codex", "codex")):
            b = Sealed(adapters=(adapter, "pi"), model="ran", effort="low")
            f = cc.run_facts(os.path.join(b.dir, "bundles", "b900-s1-1"))
            self.assertEqual((f["run_id"], f["outcome"], f["sealed"], f["model"], f["harness"], f["effort"], f["route"], f["asked"]),
                             ("b900-s1-1", "completed", True, "ran", harness, "low", "r", {"model": "m", "effort": "high"}))
            self.assertIn(b.doc["artifacts"]["s1"]["distillation"]["sha256"], f["files"])
        f = cc.run_facts("/nonexistent/bundle")
        self.assertEqual((f["sealed"], f["outcome"], f["model"]), (False, "unknown", None))

    def test_unfinished_outcomes_and_the_owner_accepting_one(self):
        for outcome in ("refused", "partial", "unknown", "nonsense"):
            r = Sealed(outcome=(outcome, "completed")).state()
            self.assertEqual(r["state"], "not_finished")
            self.assertIn("run ended as " + ("unknown" if outcome == "nonsense" else outcome), why(r))
        b = Sealed(outcome=("partial", "completed"))
        b.doc["owner_clarifications"] = [{"at": "2026-12-16T15:00:00Z", "instruction_id": "abc", "text": "take it",
                                          "accepts_runs": ["b900-s1-1"]}]
        r = b.state()
        self.assertEqual(r["state"], "complete")
        self.assertTrue(any("b900-s1-1" in w for w in r["warnings"]))

    def test_the_last_attempt_counts_and_old_status_state_is_read(self):
        b = Sealed(outcome=("partial", "completed"))
        b.bundle("s1", n=2)
        self.assertEqual(b.state()["state"], "complete")
        self.assertEqual(Sealed(outcome=(None, None)).state()["state"], "complete")  # an old status: state completed

    def test_artifact_must_be_in_the_sealed_run(self):
        b = Sealed()
        with open(os.path.join(b.dir, "out", "s1.txt"), "wb") as f:
            f.write(b"written later")
        b.doc["artifacts"]["s1"]["task-output"]["sha256"] = sha(b"written later")
        r = b.state()
        self.assertEqual(r["state"], "execution_finished")
        self.assertIn("not in that seat's sealed run", why(r))

    def test_wrong_seal_changed_file_or_unsealed_falls_back(self):
        b = Sealed()
        b.doc["runs"]["s1"][0]["seal_sha256"] = "0" * 64
        r = b.state()
        self.assertEqual((r["state"], r["runs"]["s1"]["sealed"]), ("not_finished", False))
        b = Sealed()
        with open(os.path.join(b.dir, "bundles", "b900-s1-1", "run-record.json"), "a") as f:
            f.write(" ")
        self.assertFalse(b.state()["runs"]["s1"]["sealed"])
        b = Sealed()
        del b.doc["runs"]["s1"]
        b.bundle("s1", n=2, sealed=False)
        self.assertEqual(b.state()["state"], "not_finished")

    def test_provenance_comes_from_the_record_and_mismatches_are_listed(self):
        b = Sealed(model="other", effort="low")
        b.doc["artifacts"]["s1"]["task-output"]["provenance"] = {"harness": "typed"}
        r = b.state()
        self.assertEqual(r["state"], "complete")
        got = r["runs"]["s1"]["mismatches"]
        for line in ("model: asked m, ran other", "effort: asked high, ran low", "harness: typed typed, ran claude-code"):
            self.assertIn(line, got)

    def test_a_default_request_is_not_a_mismatch(self):
        b = Sealed()
        b.bundle("s1", n=2, asked="default")
        self.assertEqual(b.state()["runs"]["s1"]["mismatches"], [])

    def test_anchor_line_beside_the_bundles(self):
        b = Sealed()
        seal = b.doc["runs"]["s1"][0]["seal_sha256"]
        with open(os.path.join(b.dir, "bundles", "anchors.jsonl"), "w") as f:
            f.write(json.dumps({"run_id": "b900-s1-1", "seal_sha256": seal}) + "\n")
            f.write(json.dumps({"run_id": "b900-s2-1", "seal_sha256": "0" * 64}) + "\n")
        r = b.state()
        self.assertEqual((r["runs"]["s1"]["anchored"], r["runs"]["s2"]["anchored"]), (True, False))

    def test_beam_record_missing_has_its_own_word(self):
        d = DELIV + [{"id": "run-record", "required": True, "per_seat": False, "artifact_glob_or_path": "RUN-RECORD.json"}]
        b = Sealed(deliverables=DELIV)
        b.doc["deliverables"] = d
        b.freeze()
        self.assertEqual(b.state()["state"], "beam_records_pending")

    def test_frozen_at_needs_the_hash(self):
        b = Sealed()
        del b.doc["frozen_sha256"]
        self.assertTrue(b.state()["errors"])
        b = Beam()
        del b.doc["frozen_sha256"]
        r = b.state()
        self.assertEqual(r["errors"], [])
        self.assertTrue(any("frozen_sha256" in w for w in r["warnings"]))


class Freeze(unittest.TestCase):
    def test_outside_record(self):
        b = Sealed()
        d, good = b.write(), cc.frozen_hash(b.doc)
        start = os.path.join(tempfile.mkdtemp(), "start.json")
        jdump(start, {"schema": "faro-start/1", "freeze_sha256": "f" * 64, "completion_sha256": good})
        self.assertEqual(cc.evaluate(d)["freeze"], "unverified")
        self.assertEqual(cc.evaluate(d, anchor=good)["freeze"], "verified")
        self.assertEqual(cc.evaluate(d, start=start)["freeze"], "verified")
        b.doc["deliverables"].pop()
        b.freeze()  # dropped and re-hashed: only the outside record shows it
        b.write()
        self.assertEqual(cc.evaluate(d)["errors"], [])
        self.assertEqual(cc.evaluate(d, start=start)["freeze"], "changed")
        self.assertEqual(run_main(d, "--anchor", good)[0], 1)

    def test_the_freeze_hash_is_an_anchor_too(self):
        b = Sealed()
        d = b.write()
        body = {"schema": "faro-freeze/2", "completion_sha256": cc.frozen_hash(b.doc)}
        h = sha(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode())
        jdump(os.path.join(d, "FREEZE.json"), {**body, "made_at": "x", "freeze_sha256": h})
        self.assertEqual(cc.evaluate(d, anchor=h)["freeze"], "verified")

    def test_a_downgrade_to_v1_changes_the_hash(self):
        b = Sealed()
        good = cc.frozen_hash(b.doc)
        b.doc["schema"] = "faro-completion/1"
        self.assertNotEqual(cc.frozen_hash(b.doc), good)


class Paths(unittest.TestCase):
    def outside(self, b):
        self.assertIn("outside the frozen location", why(b.state()))

    def test_dotdot_links_and_absolute(self):
        for make in (Beam, Sealed):
            elsewhere = os.path.join(tempfile.mkdtemp(), "e.txt")
            with open(elsewhere, "wb") as f:
                f.write(b"task-output of s1")
            d = [{**DELIV[0], "artifact_glob_or_path": "out/{seat}*"}, DELIV[1]]
            b = make(deliverables=DELIV)
            b.doc["deliverables"] = d
            b.doc["frozen_sha256"] = cc.frozen_hash(b.doc)
            rec = b.doc["artifacts"]["s1"]["task-output"]
            rec["path"] = "out/s1/../../elsewhere.txt"
            self.outside(b)
            rec["path"] = os.path.join(b.dir, "out", "s1.txt")
            self.outside(b)
            rec["path"] = "out/s1.txt"
            os.remove(os.path.join(b.dir, "out", "s1.txt"))
            os.symlink(elsewhere, os.path.join(b.dir, "out", "s1.txt"))
            self.outside(b)
            b = make()
            os.rename(os.path.join(b.dir, "out"), os.path.join(b.dir, "real"))
            os.symlink("real", os.path.join(b.dir, "out"))
            self.outside(b)

    def test_home_relative_location_works(self):
        home = tempfile.mkdtemp()
        old = os.environ.get("HOME")
        os.environ["HOME"] = home
        try:
            b = Beam(deliverables=[{**DELIV[0], "artifact_glob_or_path": "~/drop/{seat}.txt"}])
            self.assertEqual(b.state()["state"], "complete")
        finally:
            os.environ["HOME"] = old


class Evaluators(unittest.TestCase):
    def graded(self, b, *names, ref="c1"):
        jdump(os.path.join(b.dir, "GRADES.json"), {"schema": "faro-grades/1", "beam": "T", "entries": [
            entry("s1", "distillation", "pass", graded_by=n, criteria_ref=ref) for n in names]})
        return b.state()["grades"]["s1"]["distillation"]["pass"]

    def test_v2_counts_only_the_frozen_list(self):
        b = Sealed()
        b.doc["grading"] = copy.deepcopy(GRADING)
        b.doc["evaluators"] = [{"id": "Claude Sonnet (independent judge)", "kind": "model", "model": None}]
        b.freeze()
        self.assertEqual(self.graded(b, "claude sonnet (independent judge)"), 1)
        self.assertEqual(self.graded(b, "Claude Sonnet"), 0)
        self.assertEqual(self.graded(b, "Claude Sonnet (independent judge)", ref="c9"), 0)
        b.doc["evaluators"].append({"id": "S1", "kind": "person"})
        b.freeze()
        self.assertTrue(b.state()["errors"])

    def test_v1_names(self):
        b = Beam()
        for name in ("Keeper", "Core", "the orchestrator", "S2"):
            self.assertEqual(self.graded(b, name), 0, name)
        self.assertEqual(self.graded(b, "Dr. Helper"), 1)


class Text(unittest.TestCase):
    def pair(self, one, two):
        b = Beam()
        for s, body in (("s1", one), ("s2", two)):
            with open(os.path.join(b.dir, "dist", f"{s}.md"), "w") as f:
                f.write(body)
            b.doc["artifacts"][s]["distillation"]["sha256"] = sha(body.encode())
        return b.state()

    def test_same_text_and_mostly_shared_text(self):
        words = " ".join(f"w{i}" for i in range(100))
        r = self.pair(words, words.upper().replace(" ", "\n  "))
        self.assertIn("same text as seat s1", why(r, "s2"))
        r = self.pair(words, words + " and one more line")
        self.assertEqual(r["state"], "complete")
        self.assertTrue(any("100%" in w and "s1" in w for w in r["warnings"]))
        r = self.pair(words, " ".join(f"x{i}" for i in range(100)))
        self.assertFalse(any("8-word" in w for w in r["warnings"]))


class Cli(unittest.TestCase):
    def test_stamps_hash_json_evidence_and_last_line(self):
        b = Beam()
        b.doc["state_evidence"] = {"execution_finished": "2026-12-16T13:00:00Z", "collection_finished": "2026-12-16T12:00:00Z"}
        self.assertTrue(any("earlier than" in w for w in b.state()["warnings"]))
        code, out = run_main(tempfile.mkdtemp(), "--hash")
        self.assertEqual((code, len(out.strip().splitlines())), (1, 1))
        self.assertEqual(run_main(b.dir)[1].splitlines()[-1], "file format: OK")
        self.assertEqual(run_main(tempfile.mkdtemp())[1].splitlines()[-1], "file format: FAIL")
        s = Sealed()
        d, out_file = s.write(), os.path.join(tempfile.mkdtemp(), "evidence.json")
        code, out = run_main(d, "--json", "--evidence-out", out_file, "--anchor", cc.frozen_hash(s.doc))
        self.assertEqual((code, json.loads(out)["freeze"]), (0, "verified"))
        with open(out_file) as f:
            ev = json.load(f)
        self.assertEqual((ev["schema"], ev["beam"], ev["state"], ev["freeze"]), ("faro-evidence/1", "T", "complete", "verified"))
        self.assertEqual(ev["seats"]["s1"]["run"], "b900-s1-1")
        self.assertIn("at", ev)


if __name__ == "__main__":
    unittest.main()
