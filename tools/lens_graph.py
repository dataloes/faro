"""FARO Lens: the graph. Which work a Beam has and what it depends on (docs/LENS.md)."""

import json
import re
from graphlib import CycleError, TopologicalSorter
from pathlib import Path, PurePosixPath

GRAPH_FIELDS = {"schema", "title", "lens", "vision", "nodes", "data_use", "_dir"}
NODE_FIELDS = {"discipline", "assign", "by", "brief", "needs", "produces", "optional", "enabled", "continue_from"}
NODE_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,23}")
DATA_USE = ("TRAINING_PROHIBITED", "TRAINING_PERMITTED")
UNVERIFIED_ROUTE = "This graph forbids training on its material, and nobody has verified that for this route."


def load_graph(path):
    path = Path(path)

    def unique(pairs):
        # A repeated key would silently drop a node or a dependency.
        keys = [k for k, _ in pairs]
        for key in keys:
            if keys.count(key) > 1:
                raise ValueError(f"'{key}' is written twice")
        return dict(pairs)

    try:
        graph = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)
        if not isinstance(graph, dict):
            raise ValueError("not a graph")
    except ValueError as error:
        raise ValueError(f"{path.name}: {error}") from error
    graph["_dir"] = str(path.resolve().parent)
    return graph


def _safe(path):
    if not isinstance(path, str):
        return False
    pure = PurePosixPath(path)
    return bool(pure.parts) and not pure.is_absolute() and ".." not in pure.parts


def _strings(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _enabled(graph):
    """Enabled nodes in dependency order, each with its needs limited to enabled nodes."""
    nodes = {name: node for name, node in graph["nodes"].items() if node.get("enabled", True)}
    needs = {name: {k: v for k, v in node.get("needs", {}).items() if k in nodes} for name, node in nodes.items()}
    sorter = TopologicalSorter()
    for name in nodes:
        sorter.add(name, *needs[name])
    return {name: (nodes[name], needs[name]) for name in sorter.static_order()}


def _assigned(node, lens):
    if "assign" in node:
        return node["assign"]
    if "discipline" in node:
        return lens["disciplines"][node["discipline"]]["assign"]
    return []


def _seat(graph, resolve, config):
    """The seat as this graph may use it."""
    seat = resolve(config)
    if (graph.get("data_use") == DATA_USE[0] and seat["state"] == "ready"
            and seat.get("training") != "none_verified"):
        return {**seat, "state": "unavailable", "reason": UNVERIFIED_ROUTE}
    return seat


def assigned_ids(graph, lens):
    """The roster ids the enabled nodes of a checked graph give work to."""
    return list(dict.fromkeys(i for node, _ in _enabled(graph).values() for i in _assigned(node, lens)))


def check_graph(graph, lens, resolve):
    errors, warnings = [], []
    for field in graph.keys() - GRAPH_FIELDS:
        errors.append(f"The graph has an unknown field '{field}'.")
    if graph.get("schema") != "faro-graph/1":
        errors.append("The graph schema must be 'faro-graph/1'.")
    if not isinstance(graph.get("title"), str) or not graph["title"].strip():
        errors.append("The graph needs a title.")
    if "data_use" in graph and graph["data_use"] not in DATA_USE:
        errors.append(f"The graph's data_use must be '{DATA_USE[0]}' or '{DATA_USE[1]}'.")
    if not isinstance(graph.get("lens", ""), str):
        errors.append("The graph's lens must be a lens key.")
    vision = graph.get("vision", [])
    if not _strings(vision):
        errors.append("The graph's vision must be a list of files.")
        vision = []
    for name in vision:
        if not _safe(name):
            errors.append(f"Vision file '{name}' must be a relative path inside the graph's folder.")
        elif not (Path(graph.get("_dir", ".")) / name).is_file():
            errors.append(f"The vision file '{name}' is missing.")
    configured = bool(lens.get("configured"))
    if not configured:
        errors.append("The lens is not set up, so nothing runs with it.")
    nodes = graph.get("nodes")
    if not isinstance(nodes, dict) or not nodes:
        errors.append("The graph needs nodes.")
        return errors, warnings

    shaped = True  # false when the dependencies cannot be followed at all
    for name, node in nodes.items():
        where = f"Node '{name}'"
        if not NODE_NAME.fullmatch(name):
            errors.append(f"'{name}' is not a node name: lower case letters, digits and '-', 24 at most.")
        if not isinstance(node, dict):
            errors.append(f"{where} must be an object.")
            shaped = False
            continue
        for field in node.keys() - NODE_FIELDS:
            errors.append(f"{where} has an unknown field '{field}'.")
        if not isinstance(node.get("brief"), str) or not node["brief"].strip():
            errors.append(f"{where} needs a brief.")
        for flag in ("optional", "enabled"):
            if not isinstance(node.get(flag, False), bool):
                errors.append(f"{where}: {flag} must be true or false.")
        if node.get("enabled") is False and node.get("optional") is not True:
            errors.append(f"{where} is switched off but not optional.")
        produces = node.get("produces")
        if not _strings(produces) or not produces:
            errors.append(f"{where}: produces must be a list of at least one file.")
        else:
            for item in produces:
                if not _safe(item):
                    errors.append(f"{where}: '{item}' must be a relative path inside the task's folder.")

        needs = node.get("needs", {})
        if not isinstance(needs, dict) or not all(_strings(v) for v in needs.values()):
            errors.append(f"{where}: needs must map a node to a list of its files.")
            shaped = False
            continue
        for other, wanted in needs.items():
            source = nodes.get(other)
            if not isinstance(source, dict):
                errors.append(f"{where} needs an unknown node '{other}'.")
                shaped = shaped and other in nodes
                continue
            made = source.get("produces")
            for item in wanted:
                if not _strings(made) or item not in made:
                    errors.append(f"{where} needs '{item}', which '{other}' does not produce.")

        before = node.get("continue_from")
        if before is not None:
            if not isinstance(before, str) or before not in needs:
                errors.append(f"{where}: continue_from must name a node in its needs.")
            if node.get("discipline") == "verification":
                errors.append(f"{where}: verification never continues an earlier session, so no continue_from.")

        if sum(field in node for field in ("discipline", "assign", "by")) != 1:
            errors.append(f"{where} needs exactly one of discipline, assign or by.")
            continue
        if "by" in node:
            if node["by"] != "owner":
                errors.append(f"{where}: by can only be 'owner'.")
            continue
        if "discipline" in node:
            discipline = node["discipline"]
            if not configured:
                continue
            if not isinstance(discipline, str) or discipline not in lens["disciplines"]:
                errors.append(f"{where}: the lens has no discipline '{discipline}'.")
                continue
        assigned = _assigned(node, lens)
        if not _strings(assigned) or not assigned:
            errors.append(f"{where}: assign must be a list of at least one roster id.")
            continue
        seats = {}
        for config in assigned:
            seat = _seat(graph, resolve, config)
            if seat["seat"] in seats:
                errors.append(f"{where} has the seat '{seat['seat']}' twice.")
            seats[seat["seat"]] = seat
            if seat["state"] != "ready":
                warnings.append(f"{where}: {config} is {seat['state']} ({seat['reason']}).")

    if not shaped:
        return errors, warnings
    sorter = TopologicalSorter({name: [n for n in node.get("needs", {}) if n in nodes] for name, node in nodes.items()})
    try:
        sorter.prepare()
    except CycleError as error:
        errors.append("The graph has a cycle: " + " -> ".join(error.args[1]) + ".")

    if not errors:
        for name, (node, needs) in _enabled(graph).items():
            before = node.get("continue_from")
            if before is None:
                continue
            earlier = _assigned(nodes[before], lens) if before in needs else []
            for config in _assigned(node, lens):
                if config not in earlier:
                    warnings.append(f"Node '{name}': {config} has no earlier session in '{before}' to continue, "
                                    "so it starts fresh.")
    return errors, warnings


def tasks(graph, lens, resolve):
    """The tasks of a graph that passed check_graph, in dependency order."""
    result = {}
    for name, (node, needs) in _enabled(graph).items():
        common = {"node": name, "brief": node["brief"], "needs": needs, "produces": node["produces"],
                  "optional": node.get("optional", False), "continue_from": None, "by": node.get("by")}
        if "by" in node:
            result[name] = {"id": name, "seat": "owner", "config": None, "lane": None, "state": "ready",
                            "reason": None, "label": "Owner", "model": None, "harness": None, "effort": None,
                            "route": None, **common}
            continue
        for config in _assigned(node, lens):
            seat = _seat(graph, resolve, config)
            task = {"id": f"{name}.{seat['seat']}", "lane": seat["label"], **seat, **common}
            before = node.get("continue_from")
            if before in needs:
                task["continue_from"] = next((t["id"] for t in result.values()
                                              if t["node"] == before and t["config"] == config), None)
            result[task["id"]] = task
    return result


def steps(graph):
    """Node to earliest step, from 1. For display only; scheduling never waits on a step."""
    result = {}
    for name, (_, needs) in _enabled(graph).items():
        result[name] = 1 + max((result[n] for n in needs), default=0)
    return result


def _quote(text):
    for char, code in (("#", "#35;"), ('"', "#quot;"), ("<", "#lt;"), (">", "#gt;")):
        text = text.replace(char, code)
    return text


def mermaid(graph, lens, resolve, states=None):
    """Mermaid text, one box per node. states maps a task id to its state."""
    all_tasks = tasks(graph, lens, resolve).values()
    boxes, arrows = [], []
    for name, (node, needs) in _enabled(graph).items():
        lines = [name]
        for task in (t for t in all_tasks if t["node"] == name):
            line = ", ".join(filter(None, (task["label"], task["effort"])))
            if states and task["id"] in states:
                line += f" ({states[task['id']]})"
            lines.append(line)
        text = '"' + "<br/>".join(map(_quote, lines)) + '"'
        # The prefix keeps a node called "end" from breaking the drawing.
        boxes.append(f"  n_{name}({text})" if "by" in node else f"  n_{name}[{text}]")
        for other in needs:
            arrow = "-.->" if graph["nodes"][other].get("optional") else "-->"
            arrows.append(f"  n_{other} {arrow} n_{name}")
    return "\n".join(["flowchart LR", *boxes, *arrows]) + "\n"
