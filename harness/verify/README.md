# harness/verify

A second, code-independent verifier for the result folder of any of the three adapters (Pi, Claude Code, Codex). `verify.mjs` imports nothing from the harness: canonical JSON, chain walking, seal recomputation, receipts and token sums are written again, so one recorder bug cannot hide in both.

```
node harness/verify/verify.mjs <result-dir> [--anchor <sha256>]
```

Stdout is one JSON object: `{"schema":"faro-verify/1","checks":[{name,status,detail}],"overall":"consistent|inconsistent","anchored":true|false,"adapter_audit":{"verdict","failed":[ids]}|null}`. `status` is `pass`, `fail` or `not_checked`. `not_checked` means the bundle has nothing to check it with; it is never a pass.

| exit | meaning |
|---|---|
| 0 | consistent (no check failed; some may be `not_checked`) |
| 1 | inconsistent: at least one check failed |
| 2 | unusable input (bad arguments, not a result directory); nothing on stdout |

## Checks

| check | every adapter | Pi | Claude Code | Codex |
|---|---|---|---|---|
| `chain:<file>` | every link and sequence number | | | |
| `heads` | terminal heads equal the seal's | | | |
| `seal` | seal hash recomputed; every file's bytes and hash; every listed link and its target | | | |
| `binding` | manifest, launch and run id equal what the controller chain recorded | stored manifest file hash (covers private-data mode; an older private bundle without it says "manifest not bound"), provider copy, observer count | | |
| `receipts` | the stream is, line for line, what the controller received; `not_checked` without a receipt chain | `pi-events.jsonl` | `claude-stream.jsonl` | `native/codex-events.jsonl` |
| `usage` | token figures recomputed and compared with `run-record.json`; `not_checked` without a source | wire tap, else observer, and Pi's own counters | per message id the largest value per class (stream, transcript); the result event's usage | the rollout's token usage records; the turn totals of the event stream |
| `record` | asked model and effort, data use and terminal status agree with manifest, controller chain and stream | | | |
| `status` | `harness-run-status.json` repeats the seal's terminal record; `not_checked` when the file is absent (the detail states the seal's state) or the seal has no such record | | | |
| `audit` | fails when the adapter's own `audit.json` is not consistent, and lists its failed findings; the audit's comparisons are not repeated | | | |
| `completeness` | declared artifacts present; a run without `run_end`, `incomplete_evidence`, or a folder sealed by `finalise` (named) is partial | tap and observer logs, provider log | stream | stream, collected rollouts |
| `anchor` | see below | | | |

Figures the adapters take over from the harness without summing them (Claude Code's `model_usage`, Codex's cumulative session total) are not recomputed. A run closed by `finalise` fails `completeness`, and usually `audit` (`run.incomplete`): that is the intended answer, it is partial evidence.

## What a pass means

The planes of the bundle agree with each other and with the seal. It is not task success (a run that failed honestly is consistent). Whoever holds the files can edit them, re-chain and re-seal, and every internal check will still pass. So the bundle is tamper-evident against a hash you kept elsewhere; not proof of truth, not tamper-proof.

Pass `--anchor` the `seal_sha256` you got out of band, from a place the bundle's holder cannot write (the anchor log each adapter appends to). Only the seal hash covers the whole bundle and gives `anchored: true`. A single chain's head covers only that file: `anchor` is then `not_checked` and `anchored` false. Any other hash fails.

## Tests

`node --test harness/verify/test/verify.test.mjs` makes its own bundles (`fixtures.mjs`: the real adapters against stand-ins, no model) and tampers with copies in `os.tmpdir()`. `private-corpus.test.mjs` runs the verifier over the private Beam records and is skipped where they are not part of the copy.
