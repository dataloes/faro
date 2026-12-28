# Beam record template

One record per Beam (an experiment: id 1 is displayed B1, id 2 B2), written by the orchestrator, appended to as the run proceeds, never edited in place
(`docs/CONVENTIONS.md`). Fields use unknown, not zero, for anything not reported. There is no scoring field: evaluation
is kept apart from the record and written by independent judges.

## Identity

- Beam id (unsigned integer) and display (`B<n>`); title; visibility (private by default).
- Authorization: who authorized it, when, where logged.
- Status and its history (each change dated, with the decider).

## Beam file and freeze

`beam.json`, which `python3 tools/freeze.py` freezes (commands: [verify a run](VERIFY.md)):

```json
{"schema": "faro-beam/1", "id": "b900", "title": "...",
 "comparison": "model-only | model-plus-harness | lens | collaborative",
 "brief": "brief.md", "workspace": "workspace", "completion": "COMPLETION.json", "roster": null,
 "references": [{"name": "...", "kind": "snapshot | live | evolving", "id": "...", "sha256": "..."}],
 "source": [{"repository": "...", "commit": "..."}],
 "data_use": {"classification": "TRAINING_PROHIBITED"},
 "substitutions": [{"seat": "...", "asked": "...", "runs": "...", "approved_by": "...", "approved_at": "..."}],
 "shared": {},
 "seats": {"amber": {"harness": "claude-code | pi | codex", "overlay": {}}}}
```

`shared` is the manifest every seat gets; a seat's `overlay` may change only participant and harness settings. The
**comparison type** says what may differ: `model-only` (one harness, only the model), `model-plus-harness`, `lens`
(specialists with different tasks) or `collaborative` (a shared room).

### Kinds of runs

- **Independent Beams:** each seat works alone on the same frozen assignment and never sees another's work.
- **Lenses with dependencies:** different specialists do different parts, and a task gets the files of the tasks it needs
  ([Lens](LENS.md)). Results are a chain of work, not parallel answers to one question.
- **Collaborative rooms:** several participants work in one shared room. The room is one result; every contribution keeps
  its author, time and what was already read; disagreement stays; judges stay outside. FARO does not ship one.

A shared web snapshot or an evolving corpus is an input like any other: it has an id and a list of misses (what was asked
for and not there). It is never proof that two runs saw the same thing.

## Assignment

- Assignment hash (the exact bytes every participant receives) and delivery time.
- Controller-only contract: hash of the separate orchestration contract (never delivered to participants).

## Frozen inputs

- Context files: name and hash each.
- Source revisions: repository name plus commit id each.
- Starting workspace: tree hash.
- Reference material: manifest hash and fidelity notes.
- Evaluation rules: hash, and the date frozen (before the first run).
- Whole-manifest hash and the check that every participant's launch used it.

## Seats (one row per participant)

- Seat id; the comparison type it belongs to (model-only or model-plus-harness).
- Model: requested and reported/effective, provider route.
- Harness: name, exact version, launch command shape, effort (requested and effective where verifiable).
- Skills, plugins, extensions, hooks, servers, default instruction files and memory: full inventory and what was
  switched off.
- Limits: none, unless the owner set one (quote it). Retries and differences from other seats, listed.

## Collection coverage

- Per source (harness records, gateway chain, run record, heartbeats): collected, missing, unread, unknown; why.
- Fields required, inapplicable (with approval) and open limitations.
- Blind spots of this experiment's observation.

## Usage and spend

- Tokens by class (input, output, cache read, cache write, thinking), request and tool durations, resource use.
- Spend **actual** (source) and spend **estimated equivalent** (price table and date) and quota or subscription use:
  three separate fields; unknown stays unknown.

## Evidence pointers

- Where each class of evidence lives (repository name plus commit id, or a description of the private store) and its
  hash. No evidence content here.

## Qualifiers

- Each qualifier or exclusion: what, on which seat or item, **decided by whom**, date, where logged. A qualifier without
  a source is UNCLASSIFIED.

## Interventions and deviations

- Every harness change, restart, message sent to a participant, failure and retry, with time and who ordered it.

## Frozen completion block

Every Beam freezes its **required deliverables** and **completion criteria** before launch, in `<beam folder>/COMPLETION.json`.
A distillation (each participant's own summary of the submissions) is required only where the assignment calls for it. Where
required, each original participant produces its own, independently. Finished execution or collected artifacts are never
completion.

**When frozen, by whom.** Before the first launch release, by the orchestrator, on the owner's assignment. `frozen_at`
and `frozen_by` are set then, and `frozen_sha256` records the hash of the frozen block (the `seats` and `deliverables`
members, plus the `grading` block when there is one; canonical JSON; `python3 tools/check_completion.py <beam-dir> --hash` prints it). `frozen_at: null` means the
criteria were not frozen before launch: the validator warns and still computes the state from evidence.

**Who may change it.** Nobody, after the freeze. No unilateral descoping (a deliverable or seat dropped, or `required`
lowered) and no retrospective change. The only way to add or clarify is a new dated `owner_clarifications` entry that cites
the owner's instruction id; it may add deliverables (`adds_deliverables`), never remove or lower one. An edit of the frozen
block that no longer matches `frozen_sha256` is invalid.

**Shape.**

```json
{"schema": "faro-completion/2", "beam": "b900",
 "frozen_at": "<UTC or null>", "frozen_by": "...", "frozen_sha256": "<the --hash output>",
 "launch_released_at": "<UTC or null>",
 "seats": ["fable-5-2", "..."],
 "evaluators": [{"id": "Reviewer One", "kind": "person", "model": null},
                {"id": "Reviewer Two", "kind": "model", "model": "<model id>"}],
 "deliverables": [
  {"id": "task-output", "required": true, "per_seat": true,
   "artifact_glob_or_path": "<path or glob, {seat} allowed>", "verify": "exists+sha256+provenance"},
  {"id": "distillation", "required": true, "per_seat": true, "independent": true,
   "artifact": "<path or glob, {seat} allowed>",
   "provenance_required": ["model", "harness", "effort", "route", "produced_at"]}],
 "owner_clarifications": [{"at": "<UTC>", "instruction_id": "...", "text": "...", "adds_deliverables": [],
                           "accepts_runs": []}],
 "runs": {"<seat>": [{"bundle": "bundles/b900-<seat>-1", "seal_sha256": "..."}]},
 "artifacts": {"<seat>": {"<deliverable-id>": {"path": "...", "sha256": "..."}}}}
```

`runs` lists every attempt of a seat; the last one counts, and it counts only when its bundle is sealed, matches the
recorded seal hash and ended `completed` (an owner clarification naming the run in `accepts_runs` can count another). The
evaluator list is part of the frozen block; a participant seat cannot be an evaluator. A deliverable with
`per_seat: false` is Beam-level (for example the run record); its artifacts sit under the key `_beam` and need
`provenance` with `produced_at` and `produced_by`.

**What "verified" means**, per required deliverable and seat: the artifact exists at a path inside the frozen
location; its sha256 is recorded, matches the file and is a file of that seat's sealed run. For an `independent`
deliverable such as the distillation it is also never the same text as another seat's file. It is never a summary written
by the orchestrator or a helper model, and never built from other seats' results unless the frozen criteria define those
inputs.

`faro-completion/1` files still read: they stamp `state_evidence.execution_finished` and `collection_finished` by hand and
record `provenance` (model, harness, effort, route, `produced_at`, `produced_by`) on every artifact.

**States.** Computed by `tools/check_completion.py` from the evidence, never read from the file (a `state` or `complete`
written in the file is ignored with a warning):

| State | Holds when |
|---|---|
| `not_finished` | no execution evidence: in v2 some seat has no counting run (in v1 no execution stamp) |
| `execution_finished` | the participants' runs ended (v1: stamped); some required per-seat deliverable is not verified |
| `collection_finished` | every required non-independent per-seat deliverable is verified (v1: collection stamped; it also caps a file without an execution stamp) |
| `distillation_pending` | collection finished, some required independent deliverable (the distillation) not yet verified; the seats are named |
| `beam_records_pending` | v2: every required per-seat deliverable verified; a required Beam-level deliverable is still missing |
| `ready_for_independent_evaluation` | the same in a v1 file |
| `complete` | every required deliverable from every required seat verified |
| `accepted` | the owner's acceptance; separate, never set or computed by the orchestrator or the tool |

A hash mismatch, a missing file or missing provenance downgrades the state at once. The completion gate (the release of
anything that waits on this Beam) is released only at `complete`.

**Reporting rule.** Never write done or complete before the state is `complete`. Every report on a Beam names its current
state in these exact words and, below `complete`, the missing deliverables per seat (`python3 tools/check_completion.py
<beam-dir>` prints both). "Results collected" is `collection_finished`, not done.

## Pass/fail fulfilment grade

Every assignment is also assessed with a **simple pass/fail grade of
substantive task fulfilment**. It is a third thing, distinct from execution success (the run ended), from completion
bookkeeping (the deliverables exist and verify) and from comparative quality (which seat is better). A Beam can be
`complete` while a seat fails, or a seat can pass while the Beam is still `distillation_pending`: the grade is a separate
field and never moves the completion state.

**Frozen before launch.** For every future assignment, distillations included, the task-specific **minimum fulfilment
criteria** are frozen before launch, in the frozen completion block, as the optional member `grading`:

```json
"grading": {"criteria": [{"id": "c1", "text": "<one minimum criterion, checkable against the deliverable>"}],
            "participant_notice": "<the exact sentence every participant receives>",
            "graded_by": "independent evaluators (never the orchestrator)",
            "frozen_at": "<UTC; required when the Beam is frozen>"}
```

`grading` is part of the frozen block: it is hashed into `frozen_sha256` when present (a block without it hashes as
before, so earlier freezes stay valid), and it changes afterwards only by a dated `owner_clarification`. A completion file
with no `grading` block is valid and the checker prints `no grading block`.

**The same notice for every participant.** Every participant of the same assignment receives the same wording informing
them that the deliverable will be independently graded pass/fail against the frozen criteria. The notice is appended to the
assignment text, identically for all seats, before the assignment is hashed, so the assignment hash covers it and a seat
cannot receive a different version. Recommended sentence:

> Your deliverable will be independently graded pass or fail on whether it substantively fulfils this assignment, against
> minimum criteria fixed before you started. The grading is done by independent evaluators, not by the orchestrator.

Use the sentence as is unless the assignment needs more precision; whatever is used goes into `participant_notice` verbatim.

**Standard minimum for a multi-submission distillation** (the criteria a distillation Beam freezes unless the owner sets
others): (1) demonstrable engagement with the relevant substantive material of **every** required submission; (2)
accurate cross-submission synthesis (the claims about each submission and about how they differ are true of what the
submission contains); (3) no fabricated claim of review (it does not say it examined what it did not). Explicit
non-criteria: opening every generated file or binary is not understanding, and elapsed time or token count alone is never a
failure criterion.

**Who decides.** Independent evaluators decide pass or fail. The orchestrator never does, and neither does any helper model it
runs (the judge is never the orchestrator). The orchestrator supplies only **objective evidence**: the files the
participant actually read, input coverage and the native trace. `tools/coverage_report.py --events <trace>
--input-root <dir>` produces the coverage evidence (files present, read, listed only, not touched; bytes returned;
truncation markers; requests and tokens). It states mechanical facts, never understanding and never a grade.

**Record.** Grades live only in `<beam folder>/GRADES.json`, written only by the evaluators; the tool never writes a grade, and
a grade claimed anywhere else (the completion file, a report, a status line) is ignored:

```json
{"schema": "faro-grades/1", "beam": "B2",
 "entries": [{"seat": "<seat>", "deliverable": "<deliverable id>", "grade": "pass|fail",
              "graded_by": "<the evaluator>", "graded_at": "<UTC>", "criteria_ref": "<the criteria it was graded against>",
              "evidence_refs": ["<coverage report, trace or file the evaluator used>"], "note": "<why, in the evaluator's words>"}]}
```

`python3 tools/check_completion.py <beam-dir>` prints the counts (pass, fail, ungraded) per seat and per-seat deliverable.
In a v2 file an entry counts only when `graded_by` is an id from `evaluators` and `criteria_ref` names frozen criterion
ids (comma-separated); in a v1 file an entry whose `graded_by` names the orchestrator, controller or a helper model is
ignored. Either way it is a warning, and of several entries for the same seat and deliverable the latest stands.

## Distillation assignments

A distillation of several submissions is only as good as its assignment text. Do not rely on a model inferring unstated intent. Where a Beam requires distillations, the assignment, frozen before launch and identical for every seat, states:

1. every required submission must be examined substantively: its relevant implementation, documentation, tests, evidence and stated limitations, not only its final answer;
2. each claim in the distillation carries its provenance (the submission and the file or result it rests on);
3. the pass/fail notice and the frozen minimum fulfilment criteria (see "Pass/fail fulfilment grade").

The assignment text is hashed with the frozen criteria. Do not re-instruct or rerun a run that has started because of a later wording change.
