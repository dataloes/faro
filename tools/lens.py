"""FARO Lens, the command (docs/LENS.md). It only joins the lens, graph, run and page modules."""

import argparse
import shlex
import sys
from collections import Counter
from pathlib import Path

import lens_config
import lens_graph
import lens_page
import lens_run

ADAPTER = lens_config.ROOT / "tools" / "keeper_adapter.py"
NO_LENS = {"configured": True, "disciplines": {}}  # for a graph that says itself who does what


def _lenses():
    return lens_config.load_lenses(lens_config.PRESETS, lens_config.CUSTOM)


def _resolver(roster):
    return lambda config: lens_config.resolve(config, roster)


def _lens(lenses, key):
    if key is None:
        return NO_LENS
    if key not in lenses:
        raise ValueError(f"There is no lens {key}.")
    return lenses[key]


def _lens_key(graph, given):
    """The lens to use, or None when the graph needs none."""
    key = given or graph.get("lens")
    if isinstance(key, str) and key:
        return key
    nodes = graph.get("nodes")
    if isinstance(nodes, dict) and not any(isinstance(n, dict) and "discipline" in n for n in nodes.values()):
        return None
    raise ValueError("The graph names no lens; give one with --lens.")


def checked(path, key=None):
    """A graph file that passed check_graph, its lens, the resolver and the warnings."""
    graph = lens_graph.load_graph(path)
    lens = _lens(_lenses(), _lens_key(graph, key))
    resolve = _resolver(lens_config.load_roster())
    errors, warnings = lens_graph.check_graph(graph, lens, resolve)
    if errors:
        raise ValueError(" ".join(errors))
    return graph, lens, resolve, warnings


def _who(seat):
    return ", ".join(filter(None, (seat["label"], seat["effort"], seat["harness"])))


def cmd_list(args):
    for key, lens in _lenses().items():
        notes = [] if lens["configured"] else ["not set up yet"]
        notes += [] if lens["_preset"] else ["yours"]
        print(f"{key}: {lens['name']}" + (f" ({', '.join(notes)})" if notes else ""))


def cmd_show(args):
    lens = _lens(_lenses(), args.key)
    resolve = _resolver(lens_config.load_roster())
    print(f"{lens['name']}\n{lens['description']}")
    if not lens["configured"]:
        print("Not set up yet. Nothing runs with it.")
    for discipline in lens["disciplines"].values():
        print(f"\n{discipline['name']}")
        for seat in map(resolve, discipline["assign"]):
            state = "" if seat["state"] == "ready" else f" ({seat['state']}: {seat['reason']})"
            print(f"  {_who(seat)}{state}")


def cmd_new(args):
    path = lens_config.copy_lens(args.source, args.key, args.name, _lenses(), lens_config.CUSTOM)
    print(f"Created {path}")


def cmd_export(args):
    text = lens_config.dump_lens(_lens(_lenses(), args.key))
    if args.file:
        Path(args.file).write_text(text, encoding="utf-8")
        print(f"Wrote {args.file}")
    else:
        sys.stdout.write(text)


def cmd_import(args):
    path = lens_config.import_lens(args.file, lens_config.load_roster(), args.replace,
                                   lens_config.PRESETS, lens_config.CUSTOM)
    print(f"Imported {path}")


def cmd_page(args):
    lenses, roster = _lenses(), lens_config.load_roster()
    resolve = _resolver(roster)
    ids = dict.fromkeys(roster)
    for lens in lenses.values():
        ids.update(dict.fromkeys(i for d in lens["disciplines"].values() for i in d["assign"]))
    drawn = None
    if args.graph:
        graph, lens, _, _ = checked(args.graph)
        drawn = {"title": graph["title"], "tasks": lens_graph.tasks(graph, lens, resolve),
                 "steps": lens_graph.steps(graph), "mermaid": lens_graph.mermaid(graph, lens, resolve)}
    Path(args.out).write_text(lens_page.build(list(lenses.values()), [resolve(i) for i in ids], drawn),
                              encoding="utf-8")
    print(f"Wrote {args.out}")


def cmd_preview(args):
    graph, lens, resolve, _ = checked(args.graph, args.lens)
    tasks = lens_graph.tasks(graph, lens, resolve)
    named = f"{lens['name']} ({lens['key']})" if "key" in lens else "none"
    print(f"{graph['title']}\nLens: {named}")
    print(f"Data use: {graph.get('data_use') or 'not declared; a provider may train on what this graph sends'}")
    print(f"Vision: {', '.join(graph.get('vision', [])) or 'none'}\n\nTasks, in dependency order:")
    for key, task in tasks.items():
        who = "Owner, a person's step" if task["by"] else _who(task)
        line = f"  {key}: {who}, after {', '.join(task['needs']) or 'nothing'}"
        if graph["nodes"][task["node"]].get("continue_from"):
            line += f", continues {task['continue_from']}" if task["continue_from"] else ", starts a fresh session"
        print(line)
    at_once = [k for k, t in tasks.items() if not t["needs"] and not t["by"] and t["state"] == "ready"]
    print(f"\nCan start at once: {', '.join(at_once) or 'nothing'}")
    unready = [f"  {k}: {t['state']}, {t['reason']}" for k, t in tasks.items() if t["state"] != "ready"]
    print("\n".join(["Seats not ready:", *unready]) if unready else "Seats not ready: none")
    models = Counter(t["label"] for t in tasks.values() if not t["by"])
    print(f"Tasks: {len(tasks)}, {sum(models.values())} of them for a model")
    for label, count in models.most_common():
        print(f"  {label}: {count}")
    depth = lens_graph.steps(graph)
    needs = {t["node"]: t["needs"] for t in tasks.values()}
    chain = [max(depth, key=depth.get)]
    while needs[chain[0]]:
        chain.insert(0, max(needs[chain[0]], key=depth.get))
    print(f"Longest chain ({len(chain)} steps): {' -> '.join(chain)}")
    print("Quota and sign-in are only known when a task starts.\nNothing was started.")


def cmd_graph(args):
    if Path(args.source).is_dir():
        if args.lens:
            raise ValueError("A run folder keeps its own lens; leave out --lens.")
        run, records = lens_run.load_run(args.source)
        graph, lens = run["graph"], run["lens"]
        resolve = lens_run.frozen_resolve(run.get("seats", {}), _resolver(lens_config.load_roster()))
        states = {key: record["state"] for key, record in records.items()}
    else:
        graph, lens, resolve, _ = checked(args.source, args.lens)
        states = None
    sys.stdout.write(lens_graph.mermaid(graph, lens, resolve, states))


def cmd_run(args):
    runner = [sys.executable, str(ADAPTER)] if args.runner is None else shlex.split(args.runner)
    notify = shlex.split(args.notify or "")
    if not runner:
        raise ValueError("The runner command is empty.")
    out = Path(args.out)
    graph = lens_graph.load_graph(args.graph)
    key = _lens_key(graph, args.lens)
    lenses = _lenses()
    if (out / "run.json").is_file():
        frozen = lens_run.load_run(out)[0]
        print("Resuming: the graph, lens and vision frozen in this folder are used.")
        lens = lenses.get(key, {}) if key else NO_LENS
        given = ({k: v for k, v in graph.items() if k != "_dir"},
                 {k: v for k, v in lens.items() if not k.startswith("_")})
        if given != (frozen["graph"], frozen["lens"]):
            print("The graph or lens you gave differs from the frozen one and is ignored.")
    else:
        lens = _lens(lenses, key)
    sys.stdout.flush()  # before the runner writes to the same output
    records = lens_run.start(graph, lens, _resolver(lens_config.load_roster()), out, runner, notify or None,
                             args.one_per_model)
    sys.stdout.write(lens_run.status_text(out))
    for key, record in records.items():
        if record["state"] == lens_run.OWNER_WAIT:
            print(f"Put the files of {key} in {out / 'tasks' / key / 'out'} and give the same command again.")
    # A run that stops for the owner went well; one with undelivered work must not look like it did.
    return int(any(r["state"] in ("failed", "unavailable", "blocked", "stopped", "running") for r in records.values()))


def cmd_status(args):
    sys.stdout.write(lens_run.status_text(args.folder))


def _parser():
    parser = argparse.ArgumentParser(prog="lens.py", description="Focus the Lens.")
    commands = parser.add_subparsers(required=True, metavar="command")

    def command(name, function, help_text):
        sub = commands.add_parser(name, help=help_text, description=help_text)
        sub.set_defaults(function=function)
        return sub

    command("list", cmd_list, "every lens")
    command("show", cmd_show, "who does what").add_argument("key")
    new = command("new", cmd_new, "your own copy of a lens")
    new.add_argument("key")
    new.add_argument("--from", dest="source", required=True, metavar="KEY")
    new.add_argument("--name", required=True)
    export = command("export", cmd_export, "write a lens to a file or the screen")
    export.add_argument("key")
    export.add_argument("file", nargs="?")
    imported = command("import", cmd_import, "keep a lens file as your own")
    imported.add_argument("file")
    imported.add_argument("--replace", action="store_true")
    page = command("page", cmd_page, "write the Lens page")
    page.add_argument("--graph")
    page.add_argument("--out", default="lens.html")
    preview = command("preview", cmd_preview, "the dry run; starts nothing")
    preview.add_argument("graph")
    preview.add_argument("--lens")
    drawing = command("graph", cmd_graph, "Mermaid text of a graph or a run folder")
    drawing.add_argument("source")
    drawing.add_argument("--lens")
    run = command("run", cmd_run, "start or resume a run")
    run.add_argument("graph")
    run.add_argument("--out", required=True, help="the run folder")
    run.add_argument("--runner", help="command that runs one task; without it the built-in adapters")
    run.add_argument("--lens")
    run.add_argument("--notify", help="command that gets one line when a model is unavailable")
    run.add_argument("--one-per-model", action="store_true")
    command("status", cmd_status, "what a run folder holds").add_argument("folder")
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        return args.function(args) or 0
    except (lens_config.LensError, ValueError) as error:
        print(error, file=sys.stderr)
    except OSError as error:
        print(f"{error.filename}: {error.strerror}." if error.filename else f"{error}.", file=sys.stderr)
    except KeyboardInterrupt:
        print("Stopped. The same command goes on from here.", file=sys.stderr)
        return 130
    return 1


if __name__ == "__main__":
    sys.exit(main())
