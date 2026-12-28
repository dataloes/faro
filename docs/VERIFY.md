# Verify a run

Freeze the inputs, record the start, run, keep the seal hash elsewhere, verify, check completion. Only the run step calls
a model. Run the commands from the FARO folder. They use two folders outside the checkout, so that neither evidence nor
the start record lands in Git:

```sh
export FARO_HOME=$HOME/faro-demo/home
mkdir -p $HOME/faro-demo/beam
```

## 1. Write the Beam

Three files in `$HOME/faro-demo/beam`. `beam.json`:

```json
{"schema": "faro-beam/1", "id": "demo", "title": "One question, one seat", "comparison": "model-only",
 "brief": "brief.md", "completion": "COMPLETION.json", "data_use": {"classification": "TRAINING_PERMITTED"},
 "shared": {"participant": {"model": "claude-haiku-5-5", "effort": "high"},
            "billing": {"allowed_classes": ["subscription"]},
            "claude": {"args": ["--strict-mcp-config", "--setting-sources", "project,local"]}},
 "seats": {"amber": {"harness": "claude-code"}}}
```

`brief.md`:

```
Write the word OK into answer.txt.
```

`COMPLETION.json` (what must be delivered, and who may judge it):

```json
{"schema": "faro-completion/2", "beam": "demo", "frozen_at": null, "seats": ["amber"],
 "deliverables": [{"id": "answer", "required": true, "per_seat": true,
                   "artifact_glob_or_path": "bundles/demo-{seat}-*/work/answer.txt", "verify": "exists+sha256+provenance"}],
 "evaluators": [{"id": "Reviewer One", "kind": "person", "model": null}]}
```

`TRAINING_PERMITTED` is needed here: nobody has verified the data-use terms of a subscription sign-in, so under
`TRAINING_PROHIBITED` (the default) this adapter refuses to start.

To record when the criteria were frozen, take the hash and put `frozen_at`, `frozen_by` and `frozen_sha256` into the file:

```sh
python3 tools/check_completion.py $HOME/faro-demo/beam --hash
```

## 2. Freeze and record the start

```sh
python3 tools/freeze.py make $HOME/faro-demo/beam
python3 tools/freeze.py start $HOME/faro-demo/beam --by "Your Name"
python3 tools/freeze.py check $HOME/faro-demo/beam
```

`make` writes `FREEZE.json` and one manifest per seat (`demo: frozen <hash>`). `start` writes
`$FARO_HOME/starts/demo.json`, outside the Beam, and starts nothing (`demo: start recorded for Your Name. Keep this hash:
<hash>`). `check` prints `demo: freeze: verified`; `unverified` without a start record; `changed`, with the reason, when
the folder is not what was frozen or started.

**Cannot show:** who typed the name, or that the folder was not changed and put back between two checks. Keep the hash
somewhere the participant cannot write.

## 3. Run (calls a model)

```sh
node harness/claude-code/bin/faro-claude.mjs run $HOME/faro-demo/beam/manifests/amber.json --out $HOME/faro-demo/beam/bundles   # calls a model
```

It prints `"state": "completed"`, `"sealed": true`, `"audit": "consistent"` and the `seal_sha256`. A participant that runs
as your own user can read your files and damage the evidence; see [security](SECURITY.md). If the controller itself was
killed, `faro-claude.mjs finalise <bundle> --by NAME` seals what is there as partial.

## 4. Keep the seal hash elsewhere

Each seal adds a line to `bundles/anchors.jsonl` (`run_id`, `seal_sha256`). Copy it, or just the hash, to a place the
participant and whoever holds the bundle cannot write:

```sh
cp $HOME/faro-demo/beam/bundles/anchors.jsonl $HOME/faro-demo/anchors-kept.jsonl
```

## 5. Verify

```sh
node harness/claude-code/bin/faro-claude.mjs verify $HOME/faro-demo/beam/bundles/demo-amber-1
node harness/verify/verify.mjs $HOME/faro-demo/beam/bundles/demo-amber-1 --anchor <seal_sha256 from the kept copy>
python3 tools/freeze.py check $HOME/faro-demo/beam --bundles $HOME/faro-demo/beam/bundles --anchors $HOME/faro-demo/anchors-kept.jsonl
```

The first prints `"seal_intact": true` and `"ok": true`. The [second verifier](../harness/verify/README.md) shares no code
with the adapters and prints one JSON line with each check as `pass`, `fail` or `not_checked`, `"overall": "consistent"`
and, only with a matching `--anchor`, `"anchored": true`. `freeze check` prints one line per seat and property
(`assignment`, `manifest`, `starting folder`, `model`, `effort`, `harness version`, `data use`, `seal`), each `match`,
`differs` or `unknown`. Exit 0 means nothing changed or differs; `unknown` is reported, not failed.

The Pi and Codex adapters have the same commands (`faro-pi.mjs verify` and `finalise`, `faro-codex.mjs verify` and
`finalise`); `verify.mjs` reads all three.

**Cannot show:** that the task was done well, or that the run happened as recorded when nobody kept the hash elsewhere:
whoever holds the files can edit and re-seal them.

## 6. Check completion

Add to `COMPLETION.json` the seat's runs (every attempt; the last one counts) and what it delivered
(`sha256sum` gives the file's hash):

```json
"runs": {"amber": [{"bundle": "bundles/demo-amber-1", "seal_sha256": "<seal_sha256>"}]},
"artifacts": {"amber": {"answer": {"path": "bundles/demo-amber-1/work/answer.txt", "sha256": "<sha256>"}}}
```

```sh
python3 tools/check_completion.py $HOME/faro-demo/beam --start $FARO_HOME/starts/demo.json --evidence-out $HOME/faro-demo/evidence.json
```

It prints `demo: state complete`, `freeze: verified`, `run: amber demo-amber-1: completed, sealed yes, anchored yes` and
`file format: OK`. Anything missing is a `missing:` line, and a difference between what was asked and what ran is a
`mismatch:` line. `--require complete` turns any other state into exit 1. `evidence.json` is what the Lantern Room shows
([board guide](../board/README.md#evidence)).

**Cannot show:** quality. `complete` means the frozen deliverables exist, match their hashes and come from sealed runs;
`accepted` is the owner's alone. `anchored` here compares with `anchors.jsonl` beside the bundles, which is no outside copy:
use step 5 for that.
