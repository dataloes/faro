<p><picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/studio/hero-phone-dark.webp">
  <source media="(max-width: 600px)" srcset="docs/assets/studio/hero-phone-light.webp">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/assets/studio/hero-still-dark.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/studio/hero-still-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/hero-dark.webp">
  <img src="docs/assets/studio/hero-light.webp" width="100%" alt="FARO. A red and white lighthouse on a small rock lights the four letters of its name one by one. In front of each letter a little buoy waits in its own boat: a sailing boat, a paper boat, a tug and a raft.">
</picture></p>

<p align="center"><a href="README.md">← Back to the harbour: the short overview</a></p>

<h1 align="center">One question. Several answers. You choose.</h1>

<p align="center">
  <b>FARO</b>, the Framework for Agent Research and Observability, puts the same work in front of several AI agents,
  keeps what each one did, and lays the results side by side for you to judge.
</p>

<p align="center">
  <a href="#come-ashore"><b>Try it without a model</b></a> ·
  <a href="#run-it-with-real-models">Run it with real models</a> ·
  <a href="#documents">Documents</a>
</p>

One agent gives you one answer, and no way to tell how good it is. FARO is for a design, a bug, a plan or a piece of
research where that is not enough. It runs on your own machine, needs Python and Node but no packages, and publishes
nothing by itself.

## The house

Start at the light and climb down.

<table align="center">
  <tr>
    <td align="center"><a href="#the-beam"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/floor-beam-dark.webp"><img src="docs/assets/studio/floor-beam-light.webp" width="220" alt="The Beam"></picture></a></td>
    <td><a href="#the-beam"><b>The Beam</b></a><br>One question for everyone. Nobody is handed the others' work.</td>
  </tr>
  <tr>
    <td align="center"><a href="#the-lens"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/floor-lens-dark.webp"><img src="docs/assets/studio/floor-lens-light.webp" width="220" alt="The Lens"></picture></a></td>
    <td><a href="#the-lens"><b>The Lens</b></a><br>Who looks at what, in which order, and where it waits for you.</td>
  </tr>
  <tr>
    <td align="center"><a href="#the-lantern-room"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/floor-lantern-dark.webp"><img src="docs/assets/studio/floor-lantern-light.webp" width="220" alt="The Lantern Room"></picture></a></td>
    <td><a href="#the-lantern-room"><b>The Lantern Room</b></a><br>The work side by side, and one empty chair. It is yours.</td>
  </tr>
  <tr>
    <td align="center"><a href="#the-keeper"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/floor-keeper-dark.webp"><img src="docs/assets/studio/floor-keeper-light.webp" width="220" alt="The Keeper"></picture></a></td>
    <td><a href="#the-keeper"><b>The Keeper</b></a><br>Stays up with a long run, so that you can go to bed.</td>
  </tr>
  <tr>
    <td align="center"><a href="#the-cellar"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/floor-cellar-dark.webp"><img src="docs/assets/studio/floor-cellar-light.webp" width="220" alt="The cellar"></picture></a></td>
    <td><a href="#the-cellar"><b>The cellar</b></a><br>Every attempt, sealed. And the one boat that leaves.</td>
  </tr>
</table>

## Come ashore

No model, no sign-in. You need Python 3.11 or later; the sample Beam also needs Node 22.19 or later, and Linux. Clone or
download this repository and run these from its folder:

```sh
python3 tools/sample_beam.py             # a whole Beam, from frozen question to verdict
python3 tools/board.py serve --sample    # the Lantern Room with made-up rounds; Ctrl-C stops it
```

Four stand-ins get three days of water levels from a made-up harbour and work out the next high tides. One of them is cut
off halfway, on purpose. Afterwards this is on the shelf:

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/assets/studio/bottle-amber-1.webp" width="170" alt=""><br><b>amber-1</b><br>completed, sealed</td>
    <td align="center" width="33%"><img src="docs/assets/studio/bottle-birch-1.webp" width="170" alt=""><br><b>birch-1</b><br>completed, sealed</td>
    <td align="center" width="33%"><img src="docs/assets/studio/bottle-cedar-1.webp" width="170" alt=""><br><b>cedar-1</b><br>completed, sealed,<br><b>wrong</b></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/assets/studio/bottle-dune-1.webp" width="170" alt=""><br><b>dune-1</b><br><b>cut off</b>,<br>sealed as partial</td>
    <td align="center" width="33%"><img src="docs/assets/studio/bottle-dune-2.webp" width="170" alt=""><br><b>dune-2</b><br>completed, sealed</td>
    <td align="center" width="33%">The interrupted run is still there, and so is the wrong answer.<br><b>That is the point.</b></td>
  </tr>
</table>

<details>
<summary>What it prints, shortened</summary>

```text
harbour: frozen b65fc4ea…
harbour-amber-1: completed, sealed
harbour-birch-1: completed, sealed
harbour-cedar-1: completed, sealed
cut off halfway: the controller and the participant are gone, nothing is sealed
harbour-dune-1: sealed as partial, and kept
harbour-dune-2: completed, sealed
freeze verified, no seat differs
state complete, cedar's answer graded fail
```

</details>

## The Beam

**One question, several independent answers.**

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/beam-dark.webp">
  <img src="docs/assets/studio/beam-light.webp" width="740" alt="A round room in the lighthouse. One lamp in the middle shines into four stalls with walls between them. The same sealed envelope hangs over every bench, and on each bench a buoy has built a different boat.">
</picture></p>

A Beam is one experiment. The question and the starting files are fixed and hashed before anyone starts, and every agent
gets the same ones. Each works in its own folder and is not handed what the others made. An attempt that fails or is cut
off is kept beside the next one.

| You wonder | Send out a Beam | You end up with |
|---|---|---|
| Which design should we build? | Four agents design the same page | Four real pages, side by side |
| Why does this crash? | Three agents hunt the same bug | Three explanations: where they agree, and what only one saw |
| Is more effort worth it? | One model at two effort levels | Two answers, with the time and usage each harness reported |

[Write and verify a Beam](docs/VERIFY.md) · [Look inside the sample](examples/beam/README.md)

## The Lens

**Who looks at what, and in which order.**

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/lens-dark.webp">
  <img src="docs/assets/studio/lens-light.webp" width="740" alt="An optical bench. Light passes two coloured glasses, then a signal arm where somebody has to say yes, then two more glasses, and draws a boat on a board. Spare glasses stand on two shelves.">
</picture></p>

A Lens gives each discipline its specialists: a model, the harness it runs in, and how hard it should think. Swap one like
a piece of glass; the work stays the same. A graph then says what depends on what, and where a person steps in:

```mermaid
flowchart LR
    D1["design<br>Opus 5.6, high"] --> C(["choice<br>you"])
    D2["design<br>Astra 6.3, medium"] --> C
    C --> R1["review<br>Sonnet 5.6, medium"]
    C --> R2["review<br>Muse Ember 1.1, medium"]
    classDef you fill:#e2431d,stroke:#10263c,stroke-width:2px,color:#ffffff
    class C you
```

Two designers work at once, the run waits for you, and two reviewers check what you chose. `python3 tools/lens.py preview
<graph>` lists every task before anything starts. Four lenses ship set up, from five models to eight; make your own
with `lens.py new`, or in the browser with `lens.py page`.

<details>
<summary>The same graph as a file</summary>

```json
{"schema": "faro-graph/1", "title": "A small example", "lens": "balanced-6-mx",
 "nodes": {
  "design": {"discipline": "ux", "brief": "Propose the design. Work alone.", "produces": ["design.md"]},
  "choice": {"by": "owner", "brief": "Choose one design.", "needs": {"design": ["design.md"]},
             "produces": ["choice.md"]},
  "review": {"discipline": "verification", "brief": "Check the chosen design. Work alone.",
             "needs": {"choice": ["choice.md"]}, "produces": ["review.md"]}}}
```

</details>

[Write a graph](docs/LENS.md#write-a-graph) · [The lenses that ship](docs/LENS.md#the-lenses-that-ship) ·
[An eight-model graph](lens/examples/narrow-8-mx/graph.json)

## The Lantern Room

**Look at the work, then decide.**

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/lantern-dark.webp">
  <img src="docs/assets/studio/lantern-light.webp" width="740" alt="Four boats stand on plinths under a hanging lantern, each with its name card turned round. In front of them an empty armchair, an open notebook and a rosette that nobody has won yet.">
</picture></p>

One local page follows every round, from prepared to closed: who is working, what waits for what, and what came out.

- **Compare** the entries side by side, blind if you like: names stay hidden until your decision is recorded.
- **Choose** one winner or several, and say why.
- **Combine** the best parts. Mark what to keep from each entry, or have a model distil them into one answer that says
  which entry each part came from.
- **Keep** everything. A verdict is added beside the work. The originals are not touched.

An AI judge can advise. Its opinion is shown next to yours and decides nothing.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/verdict-dark.webp">
  <img src="docs/assets/verdict-light.webp" width="100%" alt="The Lantern Room judging a round. Three designs of a welcome card stand side by side, the first is ticked as the winner, and the reason says to take the floor plan from the second.">
</picture>

<sub>The real page with example data. The cards were made for this picture; they are not results from a run.</sub>

[Judge, distil and export](board/README.md#judging)

## The Keeper

**Start it, close the terminal, come back.**

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/keeper-dark.webp">
  <img src="docs/assets/studio/keeper-light.webp" width="740" alt="A room in the tower. Somebody sleeps under a patchwork quilt, slippers by the bed, laptop closed. The Keeper stands by the logbook in yellow oilskins with a lantern. Four of six lamps on the wall are lit, and the pieces of a broken one are kept in a box.">
</picture></p>

The Keeper is optional. It runs a graph in the background and, while `keeper.py up` is running, picks up what a crash or a
restart cut off. Finished tasks stay finished. An interrupted one gets a new attempt, in the same conversation when the
harness still has it. If a plan runs out of quota, that task waits for you to resume it and independent work goes on.

<img src="docs/assets/graph.webp" align="right" width="300" alt="The Lantern Room's picture of a run: finished tasks are lit, one is being worked on, two are still to come, and a lantern fills up at the end.">

```sh
python3 tools/keeper.py start <graph>
python3 tools/keeper.py status
python3 tools/keeper.py up
python3 tools/keeper.py resume <run>
```

It does not care which harness does the work. Five are built in, and your own is
[any command](docs/KEEPER.md#your-own-adapter).

<sub>The dots: a run as the Lantern Room draws it. The engine is real, the workers were stand-in programs.</sub>

[Run it as a service](docs/KEEPER.md#keep-up-running) ·
[Workers on other machines](docs/KEEPER.md#workers-on-other-machines)

<br clear="right">

## The cellar

**What stays, and what leaves.**

<p align="center"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/cellar-dark.webp">
  <img src="docs/assets/studio/cellar-light.webp" width="740" alt="A cellar in the rock under the lighthouse. Five boats stand on a shelf in sealed bottles: one lies on its side, one was never finished, and there is room for the next. Outside, a rowing boat with a crate and a few envelopes is tied to the jetty.">
</picture></p>

| On the shelf | In the boat | Only if you carry it out |
|---|---|---|
| Questions, runs, evidence and verdicts are files on your disk. The Lantern Room listens on `127.0.0.1` only. No account, no telemetry. | The model provider gets what the harness sends: the brief and the files the agent reads. The provider's terms apply, and some routes may train on it. | `board.py build` writes a folder for your own web server. It has no sign-in, so whoever reaches it can read all of it. |

A graph can say `"data_use": "TRAINING_PROHIBITED"`. Then only seats marked as verified for that will run. The shipped
roster marks none: checking the terms and marking them is [up to you](docs/LENS.md#write-a-graph).

## Run it with real models

> [!WARNING]
> `run`, `start` and `resume` call real models through the harnesses you are signed in to, and so does `up` when it picks
> up cut-off work. They use your plan or your money, and several agents use several times as much. `preview` and
> `adapters` call no model.

```sh
python3 tools/keeper.py adapters                                     # which harnesses work here
python3 tools/lens.py preview lens/examples/first-light/graph.json   # what would run: three small tasks
python3 tools/keeper.py start lens/examples/first-light/graph.json   # calls models
python3 tools/keeper.py up                                           # follow it in the Lantern Room
```

| Harness | Lens and Keeper | Sealed evidence for a Beam |
|---|:---:|:---:|
| Claude Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| Muse Code | ✓ | |
| Grok CLI | ✓ | |
| Antigravity CLI | ✓ | |
| Codex | | ✓ tested with a stand-in only |
| Your own command | ✓ | |

A value a harness does not report is recorded as unknown, never as zero. [What each one reports](docs/HARNESSES.md)

> [!CAUTION]
> **FARO is not a sandbox.** Agents run as you, on your machine. By default the Lens and Keeper adapters let a harness
> read and edit files but not run commands; Pi has no such mode and needs full access. Read
> [access and its risk](docs/KEEPER.md#access-and-its-risk) before you turn that on or run a graph somebody else wrote.

## Documents

| To | Read |
|---|---|
| choose specialists and write graphs | [Lens](docs/LENS.md) |
| run in the background, resume, add your own harness | [Keeper](docs/KEEPER.md) |
| follow and judge | [Lantern Room](board/README.md) |
| freeze, seal and verify a run | [Verify a run](docs/VERIFY.md) · [Second verifier](harness/verify/README.md) |
| know what each harness can tell you | [Harnesses](docs/HARNESSES.md) |
| set up an experiment others can trust | [Provenance rules](docs/CONVENTIONS.md) · [Experiment record](docs/EXPERIMENT-TEMPLATE.md) |
| keep it safe | [Security](docs/SECURITY.md) · [Architecture](docs/ARCHITECTURE.md) |

FARO ships the tools in this repository. Isolated machines, a network gateway or a hosted gallery are yours to build;
[Architecture](docs/ARCHITECTURE.md) describes how a lab can do that. `npm test` runs the tests. They use stand-in programs and call no model. This page shows examples and stand-ins, not
measurements: there are no benchmark results in it.

<picture>
  <img src="docs/assets/studio/shore.webp" width="100%" alt="">
</picture>

<p align="center">
  <a href="README.md"><b>← Back to the harbour</b></a><br>
  <a href="LICENSE">MIT</a> · <i>Faro</i> is Italian and Spanish for lighthouse · <a href="https://datalos.dk/">Dataløs Studios</a>
</p>
