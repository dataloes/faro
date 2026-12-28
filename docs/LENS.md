# FARO Lens

A **Beam** is the question and the product vision, a **Lens** says which specialists cover which discipline, and a
**Graph** says which work exists and what it depends on. A classic Beam uses none of this.

The tests and the examples below use stand-in runners and call no model. To run in the background and go on after a restart, see
[KEEPER.md](KEEPER.md).

Every command is run from the FARO folder with Python 3; nothing else is installed.

## Your own lens

```sh
python3 tools/lens.py list
python3 tools/lens.py show balanced-6-mx
python3 tools/lens.py new mine --from balanced-6-mx --name "My lens"
python3 tools/lens.py export mine mine.json
python3 tools/lens.py import mine.json --replace
```

`new` writes `lens/custom/mine.json`, which Git ignores. Edit that file: each discipline has a `name` and a list
`assign` of ids from [the roster](../roster/available.json), written `harness:model:effort:skillset`. Another model or
effort level needs a roster entry first; put your own in `roster/custom.json` (Git-ignored, same shape). An id that is not in the roster is shown as `unresolved`, a parked one as
`unavailable` with the roster's reason, and neither is replaced by something else. `export` and `import` move a lens
between copies of FARO. A shipped lens is never overwritten, and your own only with `--replace`.

The same can be done in a browser: `python3 tools/lens.py page` writes `lens.html`, one file with no server. There you
change specialists, download the lens and open one somebody sent. The page starts nothing, and a change is kept only
after you download the file and import it.

## The lenses that ship

| Lens | Key | What it is |
|---|---|---|
| Dataløs Balanced 6 M–X | `balanced-6-mx` | the default: six models, in the table below |
| Dataløs Balanced 5 M–X | `balanced-5-mx` | the same without Grok; stays for graphs and runs that name it |
| Dataløs Balanced 8 M–X | `balanced-8-mx` | adds MiniMax M4 and DeepSeek V4.1 Flash; two seats need an edit first, see below |
| Dataløs Narrow 8 M–X | `narrow-8-mx` | eight models: one specialist per discipline, six for Creative Intelligence |
| Precision 2, Swift 3, Creative 5, Deep 5 | `precision-2`, `swift-3`, `creative-5`, `deep-5` | placeholders: not set up, nothing runs with them |

Balanced 6 M–X, discipline by discipline:

| Discipline | Specialists |
|---|---|
| UX; Architecture | Opus 5.6 high, Astra 6.3 medium |
| Performance and calibration; Security | Gemini Helium high, Sonnet 5.6 xhigh |
| Creative Intelligence | Opus 5.6, Astra 6.3, Sonnet 5.6, Gemini Helium, Muse Ember 1.1 and Grok 4.7, each medium |
| Testing and verification; Documentation | Sonnet 5.6 medium, Muse Ember 1.1 medium |

In Balanced 8 M–X, MiniMax M4 takes Gemini Helium's performance seat and joins Creative Intelligence, and DeepSeek V4.1
Flash is named at Medium for Creative Intelligence and verification. It has no Medium, so those two seats are
`unavailable` until you edit a copy; Muse Ember is not in its verification.

A lens holds no order of work. To use Narrow 8 M–X, copy [its graph](../lens/examples/narrow-8-mx/graph.json), where UX
is the last research and design task, and add your vision. DeepSeek runs at High there.

## Write a graph

Save this as `example/graph.json`:

```json
{"schema": "faro-graph/1", "title": "A small example", "lens": "balanced-6-mx",
 "nodes": {
  "design": {"discipline": "ux", "brief": "Propose the design. Work alone.", "produces": ["design.md"]},
  "choice": {"by": "owner", "brief": "Choose one design.", "needs": {"design": ["design.md"]},
             "produces": ["choice.md"]},
  "review": {"discipline": "verification", "brief": "Check the chosen design. Work alone.",
             "needs": {"choice": ["choice.md"]}, "produces": ["review.md"]}}}
```

The graph has `schema`, `title`, `nodes`, and optionally `lens` (else give `--lens`; not needed when no node uses `discipline`) and `vision`, a list of files beside
the graph. A node name is lower case letters, digits and `-`, 24 at most.

| Node field | Meaning |
|---|---|
| `discipline`, `assign` or `by` | exactly one: the lens decides; a list of roster ids; or `"owner"`, a person's step |
| `brief` | the task in plain words (required) |
| `produces` | files to deliver, at least one; a name ending in `/` is a folder |
| `needs` | node to the files of it that are handed over |
| `optional` | `true`: later nodes go on without it |
| `enabled` | `false` leaves an optional node out |
| `continue_from` | a node in `needs`: the same roster id is pointed to its earlier task; not for `verification` |

A node becomes one task per assigned specialist, named `<node>.<seat>`. Seats of one node do not get each other's work.
An unknown field, a repeated key, a cycle or a file nobody produces is an error.

A graph may say `"data_use": "TRAINING_PROHIBITED"` or `"TRAINING_PERMITTED"`; any other word is an error. When
training is prohibited, only a seat whose roster entry says `"training": "none_verified"` is ready; every other seat is
`unavailable`. Without the field nothing is restricted, and `preview` says that a provider may train on what is sent.

## Preview

```sh
python3 tools/lens.py preview example/graph.json
python3 tools/lens.py graph example/graph.json
```

`preview` is the dry run: tasks in dependency order, what can start at once, seats that are not ready, tasks per model
and the longest chain. It ends:

```
Can start at once: design.opus-5-6-high, design.astra-6-3-medium
Seats not ready: none
Tasks: 5, 4 of them for a model
  Opus 5.6: 1
  Astra 6.3: 1
  Sonnet 5.6: 1
  Muse Ember 1.1: 1
Longest chain (3 steps): design -> choice -> review
Quota and sign-in are only known when a task starts.
Nothing was started.
```

`graph` prints Mermaid text, of a graph or of a run folder.

## Start, resume and status

To try it without any model, save this as `example/stand-in.sh`. It is a stand-in runner that only writes files:

```sh
echo stand-in > "$1/out/design.md"
echo stand-in > "$1/out/review.md"
```

```sh
python3 tools/lens.py run example/graph.json --out example/run --runner 'sh example/stand-in.sh'
```

A task starts as soon as each node it needs has ended for all its seats. The run stops at the person's step:

```
A small example
design.opus-5-6-high: done (Opus 5.6, high, 0.0 s)
  usage: not reported
design.astra-6-3-medium: done (Astra 6.3, medium, 0.0 s)
  usage: not reported
choice: waiting for the owner (Owner)
  reason: Ended without 'choice.md'.
review.sonnet-5-6-medium: waiting (Sonnet 5.6, medium)
review.muse-ember-1-1-medium: waiting (Muse Ember 1.1, medium)
Put the files of choice in example/run/tasks/choice/out and give the same command again.
```

Write `example/run/tasks/choice/out/choice.md` and give the same command again: finished tasks stay, the rest run.

```sh
python3 tools/lens.py status example/run
```

Resuming uses the graph, lens, vision and seats frozen at the first start. A seat keeps its model, harness, effort,
route, cost and training word; today's roster only says whether it can work, and an id that left the roster is
`unavailable`. A run folder made before seats were frozen takes them from what its tasks say they were started with.
Every task that is not `done` gets a new attempt, and nothing is retried unless you give the command. Ctrl-C ends the running runners. A second
start in the same folder is refused while the first is alive.

- `--lens <key>` uses another lens than the graph names.
- `--notify <command>` gets one line per model and reason when a runner reports it unavailable.
- `--one-per-model` keeps one model from running two tasks at once.

`run` exits 1 if any task is `failed`, `unavailable`, `blocked`, `stopped` or left `running`, and 0 otherwise, also when it
waits for a person.

## The runner contract

A runner starts a harness. Without `--runner` it is FARO's `tools/keeper_adapter.py`, with built-in adapters for Claude
Code, Pi, Muse Code, Grok CLI and Antigravity CLI ([KEEPER.md](KEEPER.md) has their settings). Your own belongs to the
site that runs it ([SECURITY.md](SECURITY.md)). It is called as `<command> <absolute task folder>`, without a shell, and returns when the
task has ended: exit 0 ended, 75 unavailable (quota or sign-in), anything else failed.

It reads `brief.md` (the task, where the vision is, what was handed over and what is missing) and `task.json`
(`model`, `harness`, `effort`, `route`, `vision_dir`, and `continue_dir` and `session` when there is earlier work). The
brief names the vision by its absolute path on this machine, so a runner that works elsewhere puts its own path there.
Go on in an earlier session only when `continue_dir` is set; `continue_from` alone means that task did not deliver. It
writes the declared files into `out/` and may write `result.json`:

```json
{"reason": null, "why": null, "continuation": {"kind": "new", "earlier": null, "reason": null},
 "observed": {"model": "...", "effort": null, "harness_version": "..."},
 "usage": {"input_tokens": 1}, "usage_source": "where the harness reported it", "session": {}}
```

`why` is the reason as one word: `quota`, `sign_in`, `missing`, `level`, `access`, `settings`, `paid_key`,
`no_adapter`, `error` or null. `continuation` says which conversation the attempt used: `new`, `native` (the earlier
one, `earlier` is its id) or `fresh` (the harness no longer had the earlier one, so a new one was started, and `reason`
says why). Both are copied to `task.json`.

## What is recorded

```
<out>/run.json           title, lens, graph, vision files with sha256, seats, frozen_sha256, start time, task ids
<out>/history.jsonl      one line per event, only ever added to
<out>/vision/            the one frozen copy
<out>/tasks/<task>/      task.json, brief.md, in/, out/, result.json, attempts/<n>/
```

`frozen_sha256` is the sha256 of the graph, lens, vision list and seats. A line of `history.jsonl` is
`{"at", "event", "task", "attempt", "state", "note"}`; the events are `frozen`, `started`, `ended`, `stop`, `resume`
(a task tried before is up again; `note` is what the orchestrator wrote) and `roster_changed` (`note` names the id).

`attempts/<n>/` is an earlier attempt, whole: `record.json` (its state, reason and usage), `brief.md`, `prompt.txt`,
`out/`, `result.json`, `exit.json`, `harness.jsonl` and `harness.stderr`, whichever exist. A new attempt starts without
them. `session.json` stays in the task folder.

`task.json` holds what was asked for and what was observed, inputs with sha256, missing inputs, outputs with sha256 and
size, start, end, duration, state, reason, and usage as the harness reported it, or null. Usage is never added up:
harnesses count differently. States are `waiting`, `running`, `done`, `failed`, `unavailable`, `blocked`, `stopped`
and `waiting for the owner`.

A task that ends without a declared file is `failed`. A later node goes on when at least one seat of each node it needs
delivered, and records whose work it did not get. When none delivered it is `blocked`, unless that node is `optional`.
The content of a delivery is not judged.

## Limits

- Quota and sign-in are known only when a task starts; the preview shows what the roster says.
- No automatic retries, priorities, cost estimates or graph editor. For a live page use the
  [Board](../board/README.md).
- A lens does not use the Codex harness: a `codex:` roster id is `unavailable` there.

How the shipped Balanced 6 M–X resolves:

| Model | Harness and route | Levels used |
|---|---|---|
| Opus 5.6 `claude-opus-5-6` | Claude Code, Anthropic plan | high, medium |
| Astra 6.3 `gpt-6.3-astra` | Pi, GitHub Copilot plan | medium |
| Sonnet 5.6 `claude-sonnet-5-6` | Claude Code, Anthropic plan | xhigh, medium |
| Gemini Helium `gemini-helium-<level>` | Antigravity, Google plan | high, medium |
| Muse Ember 1.1 `muse-ember-1.1` | Muse Code, Meta plan | medium |
| Grok 4.7 `grok-4.7` | Grok CLI, Grok plan | medium |

Whether your own plan offers a model and level is only known when a task starts.
