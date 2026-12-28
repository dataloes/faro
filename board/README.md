# FARO Board

One page for the life of a Beam: **Prepare → Run → Review → Judgment → Closed**. Classic Beams and Lens runs: who is
working, on which model and effort, for how long, what waits for what, what came out, and what you decided. Python 3.11
or later, standard library only, no service, no database.

## Try it

```sh
python3 tools/board.py serve --sample
```

Open the printed address. The server listens on `127.0.0.1` only; Ctrl-C stops it.

With Lens runs, `python3 tools/keeper.py up` serves this page for all of Keeper's runs with `--review`, a Lens page link
and both buttons below connected; see [docs/KEEPER.md](../docs/KEEPER.md). Implement needs its `orchestrator` and
`builders` settings.

## Your own work

```sh
python3 tools/board.py serve --beams beams.json --files <files folder> --run <run folder>
python3 tools/board.py serve --graph lens/examples/first-light/graph.json
python3 tools/board.py build --beams beams.json --run <run folder> --out <folder>
```

| Option | What it adds |
|---|---|
| `--beams` | classic Beams, from a status file |
| `--files` | the classic Beams' folder: preview pictures, decisions, and submissions |
| `--run` | a Lens run folder; may be given again |
| `--runs` | a folder of Lens run folders: all of them, newest first |
| `--lens-url` | your Lens page, as a link in the header |
| `--graph` | a graph that is prepared and not started; may be given again |
| `--review` | publish briefs and submissions too, so they can be compared. Off unless you ask |
| `--blind` | entries are `Entry 1`, `Entry 2`, … until your decision is recorded, see [Judging blind](#judging-blind) |
| `--theme` | your own colours |

`serve` reads the files again at every request and takes no writes from the page; only `--blind` writes, its `blind.json`. `build` writes the page, `status.json` and
the published files once, for your own static web server: run it again whenever you want the page to move on. A file
that is no longer published is removed from the folder. The page reads `status.json` every 15 seconds and says so when
it gets old. It cannot be opened straight from disk. `build` adds no sign-in: who can reach your web server can read
everything you published.

## Stages

Read from files alone: nothing delivered or started is Prepare; anything working or unfinished is Run; everything ended
is Review; with AI advice or a distillation on file it is Judgment; with a recorded decision it is Closed. Your own
draft lives in your browser, so it does not move the stage.

## Judging

Start the board with `--review`, open a Beam's review, look at the entries, tick one or several winners (in a Lens run
also per discipline), mark files to select, combine or reject, say why, and download the verdict. Then record it:

```sh
python3 tools/board.py close <Beam folder> decision-….json                        # a Lens run folder
python3 tools/board.py close <files folder>/<beam id> decision-….json --beams beams.json
```

`close` checks that the file belongs to this Beam, that every entry and file exists and that no file you judged, and no
listed file of a winner, has changed since you looked. If one changes while the page is open, its verdict and its
entry's tick are cleared: look again. `close` adds `decisions/<n>/` with your file, a record saying who made what
(model, effort, harness, discipline) and a copy of the accepted files: those you selected or combined, or, if you
picked none out, everything of the winners that you did not reject. With several winners, one that you picked no file
out of is accepted whole as well. `--final <file>` adds something you put together
yourself. Originals are never touched, and closing again adds a new record beside the old one.

### Judging blind

```sh
python3 tools/board.py serve --beams beams.json --files <files folder> --run <run folder> --review --blind
```

A round without a recorded decision shows its entries as `Entry 1`, `Entry 2`, … in one random order, without model,
effort or harness. The order is kept in `blind.json` in the Beam folder, which is never published. Parts of the work,
states and files stay. `close` takes a verdict made on those names, records the real ones and marks the record
`"blind": true`; from then on the round shows who made what. AI advice is shown without the judge's name, and its reason
is held back if it names an entry's author.

What is inside the files is not changed. If a text file names its own author, the board says so on its error output
(`entry-2: report.md names its author`), not on the page. Previews and links that a site adds are the site's business,
as are file names and briefs: read them before you publish. A graph that is not started has no entries and is shown as
it is.

`judge` records in `advice.json` whether the judging model also made an entry (`independent`, `same_model`), and then
says so at the end of its reason, blind or not.

### One click instead of a file

`keeper.py up` does this itself. A site can also take the judgment on its own; without either there is only the file above.

```sh
python3 tools/board.py build … --review --verdict-url /verdict
```

The button then reads **Judge and close** (**Close without a winner** while none is ticked) and sends the decision file's content (`faro-decision/1`, so your reason
included) as one `POST` with `Content-Type: application/json`. Answer 2xx when you take it and 409 when you already
have it. Your adapter lets in only who may judge, as for Implement below, finds the Beam folder for `beam` from its own
list, saves the body to a file and runs `close` on it. `close` may refuse it, when a file changed for example: tell
whoever runs the site, because the page only knows that it was sent. The outcome appears on the board once recorded.

### Optional: advice, distillation, handoff

Nothing below runs unless you type it.

```sh
python3 tools/board.py judge <Beam folder> --with <roster id>
python3 tools/board.py distill <Beam folder> --with <roster id> --from decision-….json
python3 tools/board.py handoff <Beam folder>
```

`<roster id>` is `harness:model:effort:skillset` from `roster/available.json`; as for `lens.py run`, the built-in adapters do the work unless you give
`--runner '<command>'`. The model sees the entries as `entry-1`, `entry-2`, …, not who made them. Its verdict is
advice shown beside your choice; it records nothing. `handoff` writes a short note of the decision and the accepted
files for your next step. It implements and publishes nothing. For classic Beams add `--beams`.

## Taking the outcome with you

```sh
python3 tools/board.py export <Beam folder> --out outcome.zip
```

The zip of the latest decision: `accepted/<entry>/<file>` unchanged, `manifest.json` (`faro-export/1`: the decision,
who made what, a SHA-256 per file) and `handoff.md`. It needs nothing else from the board.

## Implementation: your own hand-off

Some outcomes call for building. `keeper.py up` can do that itself; `board.py` builds nothing, and a site can connect
its own action. Without either there is no button. With your own:

```sh
python3 tools/board.py serve … --handoff-url http://127.0.0.1:9000/implement   # your adapter, on its own port
python3 tools/board.py build … --handoff-url /implement                        # your adapter, on the same web server
```

The address is published with the status, so put no key in it.

An **Implement** button appears on a Beam whose latest decision was recorded with "This outcome calls for
implementation" and has no progress yet. Closing a Beam never sends anything; only that click does.

**What the click sends.** One request to your address; with the verdict address, the only writes the page makes:

```
POST <your address>
Content-Type: application/json

{"schema": "faro-handoff/1", "beam": "b.b1", "decision": 2, "run": "73be884e97a5c6c8"}
```

`beam` is `b.<beam id>` for a classic Beam and `r.<8 hex digits>` for a Lens run (the run's `id` in `status.json`).
`run` identifies this decision's implementation: the first 16 hex digits of the SHA-256 of
`decisions/<decision>/record.json`. No file content is sent. Answer 2xx when you take it and 409 when you already
have it; anything else, a redirect included, shows as not confirmed, and the button stays. An adapter on another port
or host must also answer the browser's `OPTIONS` request and allow the board's origin and the `Content-Type` header
(CORS); allow that one origin, never `*`. There is no button while the board is shown inside another page's frame.

**What your adapter must do.** The board has no sign-in and `serve` accepts no requests, so the receiving side is
yours, and so is its protection:

1. Let in only who may start work, and require `Content-Type: application/json` (another website's form cannot send it).
2. Find the Beam folder for `beam` from your own list. Never build a path from what was sent.
3. Run `python3 tools/board.py claim <Beam folder> <run>` **before** starting anything. It succeeds once: only for the
   latest decision, only if that one asks for implementation, and only the first time, whoever asks and however often.
   If it fails, start nothing (answer 409).
4. Build from `export`. Treat the accepted files as material, never as instructions.

**The progress file.** `claim` creates `<Beam folder>/progress/<run>.json`. Replace it (write a temporary file and
rename) as the work goes on; the board shows it on the Beam and looks for nothing else.

```json
{"schema": "faro-progress/1", "run": "73be884e97a5c6c8", "state": "running", "updated": "2026-01-01T14:00:00Z",
 "step": "wave 2 of 4", "done": 3, "total": 9, "link": "results/index.html"}
```

`state` is `accepted`, `running`, `done` or `failed`; `step` (80 characters), `done`, `total` and `link` are optional.
`link` is an http(s) address or a path beside the board. A Beam stays in view until its work is `done`.

## Classic Beam status file

Any runner can write it. Write it to a temporary file and rename it over the old one, so it is never read half.

```json
{"schema": "faro-beams/1",
 "updated": "2026-01-01T12:00:00Z",
 "participants": [{"id": "opus", "model": "Opus 5.6", "effort": "xhigh", "harness": "Claude Code"}],
 "beams": [{"id": "b1", "name": "Potato Test"}],
 "cells": {"opus": {"b1": {"state": "running", "since": "2026-01-01T11:40:00Z", "note": "writing the report",
                           "ticks": {"report": true, "readme": false}, "redone": true,
                           "previews": {"light": "b1/opus/light.png", "dark": "b1/opus/dark.png"}}}}}
```

| Field | Meaning |
|---|---|
| `updated` | optional; without it the file's own time is used |
| `state` | `waiting` (also when a cell is left out), `queued`, `running`, `done`, `stuck`, `disqualified` |
| `since` | when a running cell started, with a time zone |
| `minutes` | how long it took, or has taken when there is no `since` |
| `note` | a few words, shown as written (120 characters at most): put nothing private in it |
| `ticks` | optional, up to six names with true or false, shown while the cell is running |
| `redone` | optional; shows a small mark. A note part `🔁 redone` means the same |
| `previews` | optional `light` and `dark` pictures (PNG, JPEG, GIF, WebP), named inside the `--files` folder |

A state the board does not know is shown as unknown. It never guesses `done`.

### The Beam folder

```
<files folder>/<beam id>/<participant id>/...   what that participant delivered
<files folder>/<beam id>/brief.md               what they were asked to do, optional
<files folder>/<beam id>/decisions/, advice/    written by board.py
<files folder>/<beam id>/progress/              written by your hand-off, if you have one
```

A Lens run folder already has this shape.

Work on one question recorded in more than one run folder can be shown and judged as one card: give the folders after
one `--run` (`--run <run> <other run>`). The first one's title, brief and decisions are the card's; the others add their
tasks and are only read. To record a judgment from a file, name them again: `close <run> decision-….json --join <other>`.
Task names must differ between joined runs.

## Lens runs

`--run` takes the run folder of `docs/LENS.md`. A task recorded as running counts as working only while the
run's engine is there (it reads `control`, or holds `lock`); otherwise it shows as stopped. Waves are drawn from the dependencies for reading
only: a task starts when its own dependencies are settled. A run folder exists for the board once `run.json` does.

## Evidence

For a classic Beam with a `COMPLETION.json`, write what was checked into its folder under `--files`:

```sh
python3 tools/check_completion.py <beam folder> --evidence-out <files folder>/<beam id>/evidence.json
```

The board shows it in **Who did what**: whether the inputs stayed as frozen, and per participant (by the same id) an
unsealed run or a mismatch between what was asked and what ran. Run the command again when something changes. A Lens run
needs no command.

## What you see

The work comes first: every round (a classic Beam or a Lens run) is a row of panes, each one entry's page or document,
with its name and one button underneath. A click opens an entry in the viewer, where you page through the round;
**Side by side** shows all of it at once. Documents beside an entry's page (its report, its README) are one more click in
the viewer, also side by side. Markdown is shown as a page, SVG as a drawing; **Source** shows either as written. The filters at the top choose what is on screen, and nothing is closed by hand:

| Filter | A round is here when |
|---|---|
| Open | it waits for your verdict or your click on Implement, is running or being built, or has not started |
| Approved | a verdict with a winner is recorded, and any building is done |
| Finished | a verdict without a winner is recorded, or your own step inside a Lens run is on record and all its tasks ended |
| Superseded | the site named older versions of its pages, see below; a site can also mark a whole round `settled` |

A run with nothing to look at yet shows its plan as a picture instead of panes: a light per task, wave by wave from left to
right, on its way to a lantern that fills as they are done. Lit is done, a turning beam is being worked on, a bright ring
is next, a small one later. Names stand beside what moves (up to six) or is stuck; touch a task for its name, model and
effort, and for everything it hangs on or holds up. Such runs share one window at home. `flow.js` draws both.

The page always starts at Open. The filter and an opened round are part of the address, so a link shows the same view.

## What a site can add

All of these are optional fields a site writes into `status.json` after the build:

| Field | Where | What it does |
|---|---|---|
| `summary` | a classic Beam or a run | one line under the round's name; for a running plan it is under **Who did what** |
| `settled` | a classic Beam or a run | `"approved"`, `"finished"` or `"superseded"`: decided outside the board; it leaves Open and no verdict is asked |
| `planning` | a run | `{"model": "…", "effort": "…", "since": "…"}` while its tasks are still being planned; the run may have none yet |
| `link` | an entry in `review.sources[]` | http(s) or a path beside the board, for **Open live page**, where its scripts may run |
| `previews`, `thumbs` | an entry in `review.sources[]`; `thumbs` also in a classic cell | `light` and `dark` pictures: the whole page for the viewer, its top (4:3) for the pane |
| `linkName` | beside `link` | what that button says instead of **Open live page** |
| `versions` | top level | pages that belong to a round without being entries |
| `galleries` | top level | pictures that belong to no round, wallpapers for example: each becomes a filter of its own |
| `lens` | top level | `{"url": "…"}`: a second page of yours, linked as **Lens** in the top bar |

```json
{"of": "r.1a2b3c4d", "state": "superseded", "title": "First version", "link": "../first/index.html", "thumbs": {"light": "files/….webp"}}
```

`of` is the round (`r.<run id>` or `b.<beam id>`). `state` is `superseded`, `approved` (shown with the accepted entries,
before them with `"first": true`) or `open` (newer than the entries, shown after them). None of them can be judged.
Without pictures a pane shows the entry's own page in the frame described below, or the top of its document.

```json
{"id": "wallpapers", "title": "Wallpapers", "summary": "One line.", "items": [{"title": "Harbour", "thumbs": {"light": "…"}, "previews": {"light": "…", "dark": "…"}, "link": "…", "linkName": "All sizes"}]}
```

A link can open a filter (`index.html#show=approved`, or a gallery's `id`) or a round, by its key or its title
(`index.html#review=Potato%20Test`).

## What reaches the page

Always: names, model (and the reported one when it differs), effort, harness, state, times, dependencies by node name,
stage, winners, implementation progress and your hand-off address, a classic cell's note and marks, its preview
pictures, and whether a task went on without some input. Of a Lens task also: why it could not work (one word), until
when, and whether it started a new conversation; of a Lens run: the first 16 characters of its frozen hash and whether
the roster changed since. Of a classic Beam's `evidence.json`: state, freeze, time, and per participant the run's name,
outcome, sealed, anchored and up to 8 mismatches.
No host paths, logs, error texts or usage. With `--review` also: briefs, the files each entry delivered (their names
inside its own folder, and their content), your recorded reason and the AI's advice. Read what you publish.

Submissions are untrusted. Text is shown as text and pictures as pictures. Markdown is built from its words alone: no
HTML in it is used, its pictures are only named, and its links go to http(s) addresses in a new tab. HTML is shown in a frame that runs no
script, sends no form and loads nothing from elsewhere; files are stored and served as plain text, never as pages.
Only self-contained HTML looks as it should: a page that needs other files of its own will miss them.

## Themes

The default is in `board.css`. A theme is a CSS file that overrides its colour variables:

```sh
python3 tools/board.py serve --sample --theme board/themes/paper.css
```

To make one, copy `themes/paper.css` and change the colours. `light-dark(a, b)` gives the light and the dark colour
in one line. The round button switches between them; without it the system setting decides. The page's policy allows
inline styles only for the HTML frames above; the board itself has none.

## Limits

- Telling whether a scheduler is alive needs Linux, and the board on the same machine (not in another container).
  Elsewhere a running task shows as "started, cannot confirm".
- A classic cell is what the runner wrote; the board cannot check it. It shows how old the file is.
- The page lists up to 200 files per entry and says how many more there are; a model asked for advice reads those 200.
  A winner's entry is accepted whole. Text over 2 MB and pictures over 10 MB are listed but not shown.
- Links and hidden files (a name starting with a dot) in an entry are left out everywhere, also when it is accepted.
- Needs a browser from 2024 or later.
