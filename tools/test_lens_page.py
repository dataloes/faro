"""Checks for the Lens page: the data cannot break it and nothing is loaded from outside."""

import json
import re
import unittest

import lens_page

HOSTILE = "</script><b>x & y"
LENSES = [
    {"schema": "faro-lens/1", "key": "a", "name": HOSTILE, "description": "d", "configured": True,
     "disciplines": {"ux": {"name": "UX", "assign": ["pi:m:medium:none"]}}, "_path": "/somewhere/a.json", "_preset": True},
    {"schema": "faro-lens/1", "key": "b", "name": "Dataløs Swift 3", "description": "Fast.", "configured": False,
     "disciplines": {}, "_preset": False},
]
SEATS = [{"config": "pi:m:medium:none", "state": "ready", "reason": None, "label": "M", "harness": "Pi", "effort": "medium"}]


def data_of(page):
    return json.loads(re.search(r'<script id="data" type="application/json">(.*?)</script>', page, re.S).group(1))


class PageTest(unittest.TestCase):
    def test_hostile_name_stays_inside_the_data(self):
        page = lens_page.build(LENSES, SEATS)
        self.assertNotIn("<b>x", page)
        self.assertEqual([x["name"] for x in data_of(page)["lenses"]], [HOSTILE, "Dataløs Swift 3"])

    def test_local_paths_are_not_written_into_the_page(self):
        page = lens_page.build(LENSES, SEATS)
        self.assertNotIn("/somewhere", page)
        self.assertEqual([x["preset"] for x in data_of(page)["lenses"]], [True, False])

    def test_nothing_is_loaded_from_outside(self):
        page = lens_page.build(LENSES, SEATS).replace("http://www.w3.org/2000/svg", "")
        for needle in ("http://", "https://", "src=", "@import"):
            self.assertNotIn(needle, page)

    def test_no_config_id_in_the_template(self):
        self.assertIsNone(re.search(r"\b(claude-code|pi|agy|muse-code|codex):[a-z]", lens_page.TEMPLATE.read_text("utf-8")))

    def test_mark_is_inlined_unchanged(self):
        self.assertIn(lens_page.MARK.read_text("utf-8").strip(), lens_page.build(LENSES, SEATS))

    def test_graph_is_optional(self):
        self.assertIsNone(data_of(lens_page.build(LENSES, SEATS))["graph"])
        graph = {"title": "T", "tasks": {}, "steps": {}, "mermaid": "flowchart LR\n  a --> b"}
        self.assertEqual(data_of(lens_page.build(LENSES, SEATS, graph))["graph"], graph)


if __name__ == "__main__":
    unittest.main()
