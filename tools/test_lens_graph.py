import copy
import json
import tempfile
import unittest
from pathlib import Path

import lens_graph as lg

LENS = {"configured": True, "disciplines": {
    "ux": {"assign": ["h:m1:high:none", "h:m2:medium:none"]},
    "verification": {"assign": ["h:m1:high:none", "h:m2:medium:none"]}}}


def resolve(cid):
    model, effort = cid.split(":")[1:3]
    state = "unresolved" if model == "nope" else "ready"
    return {"config": cid, "state": state, "reason": "not in the roster" if state != "ready" else None,
            "seat": f"{model}-{effort}", "label": model.upper(), "model": model, "harness": "h",
            "effort": effort, "route": "plan"}


def node(name, *needs, **extra):
    return {"discipline": "ux", "brief": "do " + name, "produces": [name + ".md"],
            "needs": {n: [n + ".md"] for n in needs}, **extra}


class GraphTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / "vision.md").write_text("v\n")
        self.graph = {"schema": "faro-graph/1", "title": "T", "lens": "k", "vision": ["vision.md"], "_dir": tmp.name,
                      "nodes": {"a": node("a"), "b": node("b", "a"), "c": node("c", "a"), "d": node("d", "b", "c")}}

    def check(self, change=None, lens=LENS):
        graph = copy.deepcopy(self.graph)
        if change:
            change(graph, graph["nodes"])
        return lg.check_graph(graph, lens, resolve)

    def assertError(self, text, change=None, lens=LENS):
        errors, _ = self.check(change, lens)
        self.assertTrue(any(text in e for e in errors), f"{text!r} not in {errors}")

    def test_good_graph(self):
        self.assertEqual(self.check(), ([], []))

    def test_load(self):
        path = self.dir / "graph.json"
        path.write_text(json.dumps({"nodes": {}}))
        self.assertEqual(lg.load_graph(path)["_dir"], str(self.dir.resolve()))
        for bad in ("{", "[]", '{"nodes": {"a": {}, "a": {}}}'):
            path.write_text(bad)
            with self.assertRaisesRegex(ValueError, "graph.json"):
                lg.load_graph(path)

    def test_cycle_named_in_order(self):
        def change(g, n):
            g["nodes"] = {"a": node("a", "b"), "b": node("b", "a")}
        errors, _ = self.check(change)
        self.assertTrue("a -> b -> a" in errors[0] or "b -> a -> b" in errors[0], errors)

        def three(g, n):
            g["nodes"] = {"a": node("a", "c"), "b": node("b", "a"), "c": node("c", "b")}
        errors, _ = self.check(three)
        self.assertTrue(any(s in errors[0] for s in ("a -> b -> c -> a", "b -> c -> a -> b", "c -> a -> b -> c")), errors)

    def test_errors(self):
        self.assertError("unknown node 'x'", lambda g, n: n["b"]["needs"].update(x=[]))
        self.assertError("does not produce", lambda g, n: n["b"]["needs"].update(a=["other.md"]))
        self.assertError("unknown field 'need'", lambda g, n: n["b"].update(need={}))
        self.assertError("unknown field 'node'", lambda g, n: g.update(node={}))
        self.assertError("exactly one", lambda g, n: n["a"].pop("discipline"))
        self.assertError("exactly one", lambda g, n: n["a"].update(by="owner"))
        self.assertError("no discipline 'art'", lambda g, n: n["a"].update(discipline="art"))
        self.assertError("not set up", lens={"configured": False, "disciplines": {}})
        self.assertError("vision file", lambda g, n: g.update(vision=["gone.md"]))
        self.assertError("not optional", lambda g, n: n["d"].update(enabled=False))
        for bad in ("/x.md", "../x.md", "a/../x.md", ""):
            self.assertError("relative path", lambda g, n: n["d"].update(produces=[bad]))
            self.assertError("relative path", lambda g, n: g.update(vision=[bad]))
        for bad in ("A", "-a", "a_b", "x" * 25, "a\n"):
            self.assertError("node name", lambda g, n: n.update({bad: node("z")}))
        self.assertError("twice", lambda g, n: n.update(a={"assign": ["h:m1:high:none"] * 2, "brief": "x",
                                                           "produces": ["a.md"]}))
        self.assertError("continue_from", lambda g, n: n["d"].update(continue_from="a"))
        self.assertError("verification", lambda g, n: n["b"].update(discipline="verification", continue_from="a"))

    def test_wrong_types_are_errors_not_crashes(self):
        self.assertError("nodes", lambda g, n: g.update(nodes=[]))
        self.assertError("must be", lambda g, n: n.update(a="x"))
        self.assertError("needs", lambda g, n: n["b"].update(needs=["a"]))
        self.assertError("needs", lambda g, n: n["b"].update(needs={"a": "a.md"}))
        self.assertError("produces", lambda g, n: n["a"].update(produces="a.md"))
        self.assertError("enabled", lambda g, n: n["a"].update(enabled="false"))
        self.assertError("assign", lambda g, n: (n["a"].pop("discipline"), n["a"].update(assign=[])))
        self.assertError("owner", lambda g, n: (n["a"].pop("discipline"), n["a"].update(by="me")))

    def test_unresolved_is_a_warning(self):
        def change(g, n):
            n["a"].pop("discipline")
            n["a"]["assign"] = ["h:nope:high:none"]
        errors, warnings = self.check(change)
        self.assertEqual(errors, [])
        self.assertIn("unresolved", warnings[0])
        change(self.graph, self.graph["nodes"])
        self.assertEqual(lg.tasks(self.graph, LENS, resolve)["a.nope-high"]["state"], "unresolved")

    def test_data_use_forbidding_training_needs_a_verified_route(self):
        def today(cid):
            return {**resolve(cid), "training": "none_verified" if ":m1:" in cid else "unverified"}

        self.graph["data_use"] = "TRAINING_PROHIBITED"
        errors, warnings = lg.check_graph(self.graph, LENS, today)
        self.assertEqual(errors, [])
        self.assertTrue(warnings)
        got = lg.tasks(self.graph, LENS, today)
        self.assertEqual(got["a.m1-high"]["state"], "ready")
        self.assertEqual((got["a.m2-medium"]["state"], got["a.m2-medium"]["reason"]),
                         ("unavailable", "This graph forbids training on its material, and nobody has verified "
                                         "that for this route."))
        self.graph["data_use"] = "TRAINING_PERMITTED"
        self.assertEqual(lg.tasks(self.graph, LENS, today)["a.m2-medium"]["state"], "ready")
        for bad in ("no", "", 1, None):
            self.assertError("data_use", lambda g, n: g.update(data_use=bad))

    def test_tasks(self):
        n = self.graph["nodes"]
        n["c"].update(optional=True, enabled=False)
        n["o"] = {"by": "owner", "brief": "decide", "needs": {"b": ["b.md"]}, "produces": ["o.md"]}
        got = lg.tasks(self.graph, LENS, resolve)
        self.assertEqual(list(got), ["a.m1-high", "a.m2-medium", "b.m1-high", "b.m2-medium",
                                     "d.m1-high", "d.m2-medium", "o"])
        self.assertEqual(got["d.m1-high"]["needs"], {"b": ["b.md"]})
        self.assertEqual(got["b.m1-high"]["lane"], "M1")
        self.assertEqual(got["b.m1-high"]["config"], "h:m1:high:none")
        owner = got["o"]
        self.assertEqual((owner["label"], owner["by"], owner["state"]), ("Owner", "owner", "ready"))
        self.assertEqual([owner[k] for k in ("config", "lane", "model", "harness", "effort", "route")], [None] * 6)
        self.assertEqual(lg.steps(self.graph), {"a": 1, "b": 2, "d": 3, "o": 3})

    def test_continue_from(self):
        n = self.graph["nodes"]
        n["a"] = {"assign": ["h:m1:high:none"], "brief": "x", "produces": ["a.md"]}
        n["b"]["continue_from"] = "a"
        got = lg.tasks(self.graph, LENS, resolve)
        self.assertEqual(got["b.m1-high"]["continue_from"], "a.m1-high")
        self.assertIsNone(got["b.m2-medium"]["continue_from"])
        errors, warnings = self.check()
        self.assertEqual(errors, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("continue", warnings[0])

    def test_mermaid(self):
        n = self.graph["nodes"]
        n["c"]["optional"] = True
        n["d"] = {"by": "owner", "brief": "x", "produces": ["d.md"], "needs": {"b": ["b.md"], "c": ["c.md"]}}
        text = lg.mermaid(self.graph, LENS, resolve)
        lines = [line.strip() for line in text.splitlines()]
        self.assertEqual(lines[0], "flowchart LR")
        self.assertIn('n_a["a<br/>M1, high<br/>M2, medium"]', lines)
        self.assertIn('n_d("d<br/>Owner")', lines)
        self.assertIn("n_a --> n_b", lines)
        self.assertIn("n_c -.-> n_d", lines)
        self.assertEqual(sum("->" in line for line in lines), 4)
        states = lg.mermaid(self.graph, LENS, resolve, {"a.m1-high": "done"})
        self.assertIn("M1, high (done)", states)
        quoted = lg.mermaid(self.graph, LENS, lambda c: {**resolve(c), "label": 'say "hi" <b>'})
        self.assertIn("say #quot;hi#quot; #lt;b#gt;", quoted)


if __name__ == "__main__":
    unittest.main()
