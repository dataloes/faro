#!/usr/bin/env python3
"""Four cases for tools/check_selection.py. Run: python3 tools/test_check_selection.py"""
import os, sys, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from check_selection import check

def cfg(i, status="available", how="confirmed", req="m", act="m"):
    return {"id": i, "requested_model_id": req, "actual_model_id": act, "actual_id_status": how, "status": status,
            "status_reason": "r", "effort_requested": "high", "cost_class": "free"}

R = [cfg("a:x:free:high:none"), cfg("b", "parked"), cfg("c", how="disclosed_substitution", req="old", act="new")]
OK = {"owner_approved_by": "Owner", "owner_approved_at": "2026-12-14T09:00:00Z", "repeats": 1, "wave": "first"}

def sel(*e, prop=()):
    return {"beam": "T", "selected": list(e), "proposed": list(prop)}

class T(unittest.TestCase):
    def test_empty_and_valid(self):  # colons in the id must not matter; proposed needs no approval
        self.assertEqual(check(sel(prop=[{"config": "a:x:free:high:none"}]), R)[0], [])
        self.assertEqual(check(sel({"config": "a:x:free:high:none", **OK}), R)[0], [])

    def test_missing_approval(self):
        self.assertEqual(len(check(sel({"config": "a:x:free:high:none", "repeats": 1}), R)[0]), 2)

    def test_parked_rejected_selected_only_warns_proposed(self):
        self.assertEqual(len(check(sel({"config": "b", **OK}), R)[0]), 1)
        e, w, _ = check(sel(prop=[{"config": "b"}]), R)
        self.assertEqual((e, len(w)), ([], 1))

    def test_duplicate_unlisted_substitution(self):
        self.assertEqual(len(check(sel({"config": "a:x:free:high:none", **OK}, {"config": "a:x:free:high:none", **OK}), R)[0]), 1)
        self.assertEqual(len(check(sel({"config": "zzz", **OK}), R)[0]), 1)
        self.assertEqual(len(check(sel({"config": "a:x:free:high:none", "requested_model_id": "other", **OK}), R)[0]), 1)
        self.assertEqual(len(check(sel({"config": "c", **OK}), R)[0]), 1)  # disclosed, not acknowledged
        self.assertEqual(check(sel({"config": "c", "requested_model_id": "old", "substitution_acknowledged": True, **OK}), R)[0], [])

    def test_placeholder_approver_and_boolean_repeats(self):
        for who in ("TODO", "tbd", "x", "?", "<name>", "  "):
            with self.subTest(who):
                self.assertEqual(len(check(sel({"config": "a:x:free:high:none", **OK, "owner_approved_by": who}), R)[0]), 1)
        self.assertEqual(len(check(sel({"config": "a:x:free:high:none", **OK, "repeats": True}), R)[0]), 1)

    def test_other_harness_version_warns(self):
        r = [dict(R[0], harness_version="1.0")]
        e, w, _ = check(sel({"config": "a:x:free:high:none", "harness_version": "2.0", **OK}), r)
        self.assertEqual((e, len(w)), ([], 1))
        self.assertEqual(check(sel({"config": "a:x:free:high:none", "harness_version": "1.0", **OK}), r)[1], [])

if __name__ == "__main__":
    unittest.main()
