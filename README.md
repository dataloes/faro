<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/harbour-dark.webp">
  <img width="100%" src="docs/assets/harbour-light.webp" alt="Dataløs Studios · FARO, Framework for Agent Research and Observability. A lighthouse sweeps the harbour as a little boat comes home.">
</picture>

<h3 align="center">One question. Several AI agents. You make the call.</h3>

<p align="center">Give each agent the same starting files and a separate place to work.<br>FARO keeps every attempt so you can compare the answers and see how each one got there.</p>

<p align="center">
  <a href="#the-harbour-experiment">Try it without a model</a> &nbsp; · &nbsp;
  <a href="#plan-a-run">Plan a run</a> &nbsp; · &nbsp;
  <a href="#the-keeper">Keeper</a> &nbsp; · &nbsp;
  <a href="ADVANCED.md"><b>Advanced: climb the lighthouse →</b></a>
</p>

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/instruments-dark.webp">
  <img width="100%" src="docs/assets/instruments-light.webp" alt="Three instruments: a beacon for the Beam, a telescope for the Lens and a lantern for the Lantern Room.">
</picture></p>

**The Beam** is one experiment. FARO freezes the brief and files before the first agent starts. Each works in its own folder and is not handed the others’ answers.

**The Lens** assigns a model, harness and effort level to each discipline. Try a different reviewer without rewriting the task.

**The Lantern Room** is your local web workspace. Compare entries side by side, hide the names until you decide, or combine the best parts. Your verdict sits beside the originals.

## The harbour experiment

Four stand-ins get three days of water levels from a fictional harbour. Can they predict the next high tides? One run is interrupted on purpose. A different one finishes with the wrong answer.

The sample needs Linux, Python 3.11+ and Node 22.19+. No packages, sign-in or model calls. Clone or download this repository and run it from its folder:

```sh
python3 tools/sample_beam.py
python3 tools/board.py serve --sample
```

The first command runs the experiment. The second opens a local server with separate example rounds for judging. Stop it with `Ctrl-C`.

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/record-dark.webp">
  <img width="100%" src="docs/assets/record-light.webp" alt="Sample record: Amber and Birch sealed. Cedar sealed but graded fail. Dune partial, then sealed on retry.">
</picture></p>

**Sealed doesn’t mean correct.** Cedar’s wrong answer is preserved. So is Dune’s unfinished attempt, even after the retry succeeds.

## Plan a run

A graph sets the order. For a design review, two designers can start together. Then the graph waits for you. Only your choice goes forward to the reviewers.

| Step | Waits for | Hands on |
| --- | --- | --- |
| Design independently | Starting brief | `design.md` from each designer |
| Choose by hand | Both designs | `choice.md` |
| Review independently | Your choice | `review.md` from each reviewer |

[See the graph behind it](ADVANCED.md#the-lens)

## The Keeper

<p><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/keeper-dark.webp">
  <img width="100%" src="docs/assets/keeper-light.webp" alt="The Keeper. Leave the terminal. Keep the run going. Three lamps mark a wooden pier.">
</picture></p>

The Keeper is optional. While `keeper.py up` is running, interrupted tasks get a fresh attempt. Finished tasks stay finished. If a task runs out of quota, independent work can continue while it waits for you.

Check your adapters and preview a small graph without calling models:

```sh
python3 tools/keeper.py adapters
python3 tools/lens.py preview lens/examples/first-light/graph.json
```

> [!CAUTION]
> **FARO is not a sandbox.** Agents run as you, on your machine, and real runs use your plan or your money. Read [Run it with real models](ADVANCED.md#run-it-with-real-models) before you start one.

## Climb the lighthouse

<p align="center"><a href="ADVANCED.md"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/studio/lantern-dark.webp">
  <img src="docs/assets/studio/lantern-light.webp" width="560" alt="Inside the lighthouse. Four boats stand on plinths under a hanging lantern, and an armchair waits for you.">
</picture></a></p>

<p align="center"><a href="ADVANCED.md"><b>Advanced FARO, floor by floor →</b></a><br>Every room, real models, supported harnesses, limits and all the documents.</p>

---

<p align="center"><img src="docs/assets/mark.png" width="52" alt="A smiling lighthouse"></p>
<p align="center"><strong>FARO</strong> &nbsp;·&nbsp; <a href="https://datalos.dk/">Dataløs Studios</a> &nbsp;·&nbsp; <a href="LICENSE">MIT</a> &nbsp;·&nbsp; <a href="https://faro.datalos.dk/">Website</a></p>
