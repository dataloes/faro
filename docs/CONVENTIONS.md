# Conventions (provenance rules)

Every record in an experiment follows these. They exist so a later reader can tell what was known, measured, decided
and assumed.

1. **Unknown is not zero.** A field the tool did not report is recorded as unknown with the reason. It is never filled
   with 0, an empty string or a default. Required fields are listed before the run; a field is either required,
   genuinely inapplicable (with the reason and the owner's approval) or an open limitation. No measurement
   requirement is waived silently.
2. **Actual charge, estimate and subscription use are three things.** Money and quota are recorded in separate fields:
   actual charge (billed or metered, with the source), estimated equivalent (computed from list prices, with the price
   table and date) and subscription or quota use. A plan is not free: its allowance is used up. Never add one class to
   another.
3. **Model-only is not model-plus-harness.** A comparison states which it is. The exact model, provider route,
   harness name and version, effort setting, and the full skill, plugin, extension, hook, server and instruction
   inventory are recorded for every participant. Effort has three levels of evidence, kept apart: **asked** (the
   manifest), **set by the program** (what the harness says it ran at) and **confirmed by the provider** (seen on the
   wire or in the provider's answer). A lower level never stands in for a higher one. If the harness differs, the
   comparison is model-plus-harness, and it says so.
4. **Frozen inputs are identified by hash.** The assignment bytes, the context files, the source revisions and the
   starting workspace each have a recorded content hash and, for repositories, a commit id. Two runs are "the same
   input" only if the hashes match. A correction before launch is a new frozen version for everyone.
5. **Immutable evidence is added, never edited.** A raw record stays as captured. Redaction, normalization or a
   correction is a new record that names its source record and its method.
6. **Each qualifier or exclusion cites who decided it.** Disqualified, data-only, held, stopped, excluded: each carries
   the decider (a person or a named directive), the date and where the decision is recorded. A qualifier without a
   source is shown as UNCLASSIFIED, not guessed.
7. **Pin what you point at.** A pointer to another repository is the repository's name plus a commit id (and a file
   hash where one file matters), never a link or an account name.
8. **Say what the tool does not record.** Every number states its source and the blind spots of that source, for
   example traffic that is encrypted or provider-hosted.
9. **Times are UTC.** Written as ISO 8601 with a Z.
10. **No verdicts from orchestration.** Mechanical results (passed, failed, missing, hash mismatch) are facts about
    tooling. They are never worded as quality.
11. **Completion is a frozen, verified state, never a feeling.** Required deliverables and completion criteria are frozen
    before launch (`docs/EXPERIMENT-TEMPLATE.md`, Frozen completion block). A Beam is reported with exactly one of
    `not_finished`, `execution_finished`, `collection_finished`, `distillation_pending`, `beam_records_pending` (in a
    `faro-completion/1` file: `ready_for_independent_evaluation`), `complete`
    (every required deliverable from every required seat verified) or `accepted` (the owner's alone); finished execution
    or collection is never completion. A later change to the criteria is only a dated `owner_clarification`.
    `tools/check_completion.py` computes the state.
12. **Fulfilment is graded pass/fail by independent evaluators, never by orchestration.** Each future assignment freezes
    its minimum fulfilment criteria and gives every participant the same grading notice
    (`docs/EXPERIMENT-TEMPLATE.md`, Pass/fail fulfilment grade). The grade is separate from the completion state and lives
    only in `GRADES.json`; the orchestrator supplies objective evidence (`tools/coverage_report.py`) and never a grade.
