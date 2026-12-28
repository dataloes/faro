#!/usr/bin/env python3
"""Lens files: resolving, checking, loading, importing, copying. Run: python3 tools/test_lens_config.py"""
import json, os, sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lens_config import LensError, check_lens, copy_lens, dump_lens, import_lens, load_lenses, load_roster, resolve


def entry(i, **over):
    return {"id": i, "actual_model_id": "m-1", "effort_requested": "high", "harness": "Pi", "provider_route": "a plan",
            "status": "available", "status_reason": "ran", **over}


ROSTER = {e["id"]: e for e in (entry("pi:m-1:high:none", seat="m-1-high", label="M 1"),
                               entry("pi:old:high:none", status="parked", status_reason="allowance used up"),
                               entry("codex:gpt-6.3-astra:high:none"))}


def lens(key="mine", **over):
    return {"schema": "faro-lens/1", "key": key, "name": "Mine", "description": "d", "configured": True,
            "disciplines": {"ux": {"name": "UX", "assign": ["pi:m-1:high:none"]}}, **over}


class T(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.presets, self.custom = self.root / "presets", self.root / "custom"
        self.presets.mkdir()
        (self.presets / "shipped.json").write_text(json.dumps(lens("shipped")))
        self.dirs = {"presets": self.presets, "custom": self.custom}

    def file(self, data, name="in.json"):
        p = self.root / name
        p.write_text(data if isinstance(data, str) else json.dumps(data))
        return p

    def test_resolve(self):
        s = resolve("pi:m-1:high:none", ROSTER)
        self.assertEqual(s, {"config": "pi:m-1:high:none", "state": "ready", "reason": None, "seat": "m-1-high",
                             "label": "M 1", "model": "m-1", "harness": "Pi", "effort": "high", "route": "a plan",
                             "cost": None, "training": "unverified"})
        s = resolve("pi:old:high:none", ROSTER)
        self.assertEqual((s["state"], s["reason"], s["seat"], s["label"]),
                         ("unavailable", "allowance used up", "pi-old-high-none", "m-1"))
        s = resolve("pi:m-1:max:none", ROSTER)
        self.assertEqual((s["state"], s["label"], s["model"]), ("unresolved", "pi:m-1:max:none", None))
        s = resolve("codex:gpt-6.3-astra:high:none", ROSTER)
        self.assertEqual((s["state"], s["reason"]), ("unavailable", "the Codex harness is not used"))

    def test_load_roster(self):
        p = self.file({"configs": [entry("a")]})
        self.assertEqual(list(load_roster(p)), ["a"])

    def test_the_codex_harness_is_refused_under_any_id(self):
        for harness in ("Codex", "codex CLI"):
            own = {"mine:a": {"id": "mine:a", "harness": harness, "status": "available"}}
            s = resolve("mine:a", own)
            self.assertEqual((s["state"], s["reason"]), ("unavailable", "the Codex harness is not used"))

    def test_resolve_gives_the_training_word(self):
        self.assertEqual(resolve("a", {"a": entry("a", training="none_verified")})["training"], "none_verified")

    def test_resolve_gives_the_cost(self):
        self.assertEqual(resolve("a", {"a": entry("a", cost_class="api")})["cost"], "api")

    def test_custom_roster_adds_entries(self):
        p = self.file({"configs": [entry("a")]}, "available.json")
        self.file({"configs": [entry("mine:b")]}, "custom.json")
        self.assertEqual(list(load_roster(p)), ["a", "mine:b"])

    def test_custom_roster_refusals(self):
        p = self.file({"configs": [entry("a")]}, "available.json")
        for bad in ({"configs": [entry("a")]}, {"configs": [{}]}, {"configs": [{"id": 1}]}, {}, [], "{"):
            self.file(bad, "custom.json")
            with self.assertRaisesRegex(LensError, "custom.json"):
                load_roster(p)

    def test_check_errors(self):
        ux = {"name": "UX", "assign": ["pi:m-1:high:none"]}
        self.assertEqual(check_lens(lens(), ROSTER), ([], []))
        self.assertEqual(check_lens(lens(configured=False, disciplines={}), ROSTER), ([], []))
        for bad in (lens(schema="faro-lens/2"), lens("../x"), lens("a\n"), lens(name=" "), lens(extra=1),
                    lens(disciplines={"ux": {**ux, "extra": 1}}),
                    lens(disciplines={"ux": {**ux, "assign": ux["assign"] * 2}}),
                    lens(configured=False), lens(disciplines={}),
                    lens(disciplines=[]), lens(disciplines={"ux": {**ux, "assign": "pi"}}), []):
            self.assertTrue(check_lens(bad, ROSTER)[0], bad)

    def test_unready_is_a_warning(self):
        errors, warnings = check_lens(lens(disciplines={"ux": {"name": "UX", "assign": ["pi:old:high:none", "no:such"]}}), ROSTER)
        self.assertEqual((errors, len(warnings)), ([], 2))

    def test_import_refusals_write_nothing(self):
        for bad in (lens("shipped"), lens("../x"), "{"):
            for replace in (False, True):
                with self.assertRaises(LensError):
                    import_lens(self.file(bad), ROSTER, replace, **self.dirs)
        self.assertFalse(self.custom.exists())
        out = import_lens(self.file(lens()), ROSTER, **self.dirs)
        before = out.read_text()
        with self.assertRaises(LensError):
            import_lens(self.file(lens(name="Other")), ROSTER, **self.dirs)
        self.assertEqual(out.read_text(), before)
        import_lens(self.file(lens(name="Other")), ROSTER, True, **self.dirs)
        self.assertEqual(json.loads(out.read_text())["name"], "Other")
        self.assertEqual(os.listdir(self.custom), ["mine.json"])

    def test_import_keeps_another_lens_in_the_target_file(self):
        self.custom.mkdir()
        (self.custom / "mine.json").write_text(json.dumps(lens("theirs")))
        with self.assertRaises(LensError):
            import_lens(self.file(lens()), ROSTER, True, **self.dirs)
        self.assertEqual(list(load_lenses(**self.dirs)), ["shipped", "theirs"])

    def test_export_then_import_is_equal(self):
        shipped = load_lenses(**self.dirs)["shipped"]
        self.assertTrue(shipped["_preset"])
        self.assertNotIn('"_', dump_lens(shipped))
        self.assertTrue(dump_lens(shipped).endswith("}\n"))
        out = import_lens(self.file(dump_lens(lens(name="Æ"))), ROSTER, **self.dirs)
        got = load_lenses(**self.dirs)["mine"]
        self.assertEqual((got.pop("_path"), got.pop("_preset")), (str(out), False))
        self.assertEqual(got, lens(name="Æ"))

    def test_load_names_the_broken_file(self):
        self.custom.mkdir()
        for bad in ("{", json.dumps(lens("shipped")), json.dumps([1])):
            (self.custom / "broken.json").write_text(bad)
            with self.assertRaisesRegex(LensError, "broken.json"):
                load_lenses(**self.dirs)

    def test_copy(self):
        lenses = load_lenses(**self.dirs)
        out = copy_lens("shipped", "mine", "My copy", lenses, custom=self.custom)
        got = json.loads(out.read_text())
        self.assertEqual((got["key"], got["name"], got["disciplines"]), ("mine", "My copy", lens()["disciplines"]))
        self.assertEqual(lenses["shipped"]["key"], "shipped")
        for args in (("nope", "a", "A"), ("shipped", "shipped", "A"), ("shipped", "mine", "A"), ("shipped", "../a", "A"),
                     ("shipped", "a", "")):
            with self.assertRaises(LensError):
                copy_lens(*args, load_lenses(**self.dirs), custom=self.custom)
        self.assertEqual(os.listdir(self.custom), ["mine.json"])


if __name__ == "__main__":
    unittest.main()
