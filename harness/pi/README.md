# harness/pi

Passive observation harness around an unmodified Pi CLI: one declared run, one Pi process, one result directory, one
terminal status. It observes; it does not steer, coax, retry or restart a participant.

Run it with Node (no extra dependencies):

    node harness/pi/bin/faro-pi.mjs run <manifest.json> [--out <dir>] --pi-home <pi checkout>
    node --test harness/pi/test/*.test.mjs   # offline tests; they use a fake Pi, no provider, no network

The `walk` and `bench` commands and `--mock-scenario` use the simulated provider in `harness/mock/serve.py`. Without
`--out` results go to `$FARO_HOME/evidence`, else `~/.local/share/faro/evidence`.

Other commands (`finalise`, `verify`, `compare`, `preflight`, `suite`, `walk`, `bench`, `routes`, `record`) are listed at the top of
`bin/faro-pi.mjs`. The mock/local tap is disabled on hosted routes, because re-pointing the base URL changes Pi's request
shape; hosted runs have native Pi events, the observer extension and process accounting only, and say so in the record.

## Limits

There is no default wall-clock limit. A run ends when Pi ends. A limit applies only when the caller sets
`limits.wall_ms` (and, optionally, `limits.kill_grace_ms` for the SIGKILL escalation after a controller-sent signal).
`interrupt` is likewise caller-supplied (tests of an interrupted run). Because close is awaited, a descendant that keeps Pi's pipes open keeps the
run open: the caller cancels it, the harness does not guess a timeout.

Retries are Pi's own, configured by `manifest.retry` (defaults equal Pi's: enabled, 3, 2000 ms) and recorded as they
happen from Pi's events. The harness adds no retry of its own and never restarts a participant.

## Credentials

Hosted routes get credentials only as per-run environment variables listed in the route's `env_allow`, set on that one
child. The harness never copies, links, logs or records a value: `controller.chain.jsonl` has a `credential_delivery`
event with variable NAMES and a presence flag, and nothing else. No auth file is placed in Pi's agent directory. A stored
`auth.json` is inspected for its shape (provider -> type, scope names) and is never delivered. An OAuth route has no
verified per-run delivery today, so preflight refuses it (`credential.delivery`) rather than fall back to a file.
Pi's own tools run as children of Pi and can read its environment: do not give arbitrary shell tools a reusable credential.

## Output

Per run, in `<out>/<run_id>/`: `manifest.json`, `launch.json`, `controller.chain.jsonl` (hash chain), `pi-events.jsonl`
(Pi stdout, byte for byte; in `native_content: "drop"` mode reduced lines), `pi-stderr.txt`, optional `observer.chain.jsonl`,
`tap.chain.jsonl`, `session/`, `run-record.json`, `audit.json`, `SEAL.json`. stdout and stderr are streamed to files as they
arrive (a slow disk pauses the pipe; nothing accumulates but the current unfinished line). Collection starts after the
child's `close`, so every byte is in. An unfinished last line stays in the file (private-data mode writes a
`{"type":"partial_line","bytes":N}` marker; observer partial lines are chained as hash + size) and the run is marked partial.
Bundle folders are mode 0700 and files 0600.

## Work folder

The participant works in `<out>/<run_id>.work`, outside the bundle. After the run it is copied to `<bundle>/work/` (links as
links, no file followed; pipes and sockets are left out) and sealed there. A `task.workdir` named in the manifest is used as
given and not copied; inside the bundle it is sealed where it is.

## Receipts, anchors and what isolation does not give

`pi-events.receipts.chain.jsonl` holds one chained receipt (hash and size) for every line written to `pi-events.jsonl`. At
sealing, the stream must be exactly those lines and each chain on disk must be the one the controller holds in memory;
otherwise the bundle is marked unsealed and `audit` reports the difference. After sealing, one line with the run id, seal
hash and controller chain head is appended to `<out>/anchors.jsonl` (`--anchor-log FILE` puts it elsewhere);
`verify <bundle> --anchor <seal hash>` checks a bundle against it. A participant running as the same user can still damage
the evidence; it cannot do so unnoticed.

## Stopping and finishing a cut-off run

SIGTERM, SIGINT or SIGHUP to `faro-pi run` stops Pi, and the bundle is sealed as `partial` with outcome `interrupted`. If the
controller itself was killed, `faro-pi finalise <bundle> --by NAME` seals what is there as partial. It refuses while the
controller or its child still runs, and a bundle that is already sealed (exit 2).

## Continuing a run

`manifest.continues = {"run_id", "bundle", "seal_sha256"}` starts Pi with `--continue` on a copy of the earlier bundle's
`session/` (the copy's recorded folder is set to this run's work folder, which Pi requires). The earlier bundle must verify
against that seal hash, or the run is refused; it is never changed. `task.workdir` may then be non-empty. A run in
`native_content: "drop"` mode keeps no session and can neither continue nor be continued.

## Terminal status

After every run (including refused ones and controller errors after the directory exists) the harness writes
`harness-run-status.json`, via temp file and rename, as the last write. It sits beside the sealed bundle, not inside it:
the seal ignores it, and the evidence authority is the sealed bundle plus `run-record.json`.

    {"schema":"faro-pi-run-status/1","run_id","state","child_exit":{"code","signal"}|null,
     "collection":"complete|partial|failed","evidence_sealed":bool,"telemetry":{...},"unknown":[...],
     "started_at","ended_at","outcome","audit":"consistent|inconsistent"|null,"seal_sha256"}

`state`: `completed` (Pi ended without error), `model_failed` (Pi ended in error although the model was reached and every
provider call succeeded), `infra_failed` (refused, did not start, Pi reached no provider, a provider call or Pi's final
message failed, or the controller failed with no child), `partial` (cut off by a controller limit or signal, policy block,
unfinished last line, or collection problem after the child ran). `collection` is `failed` only when the controller itself
errored. `child_exit` is null when no process ran; if it ran but its exit could not be established (accounting wrapper
produced no record), `child_exit` is null and named in `unknown`. `telemetry` holds only observed values (wall_ms,
stdout_bytes, cpu_ms, max_rss_kb, provider_http_attempts, agent_retries, record_status) plus the declared `data_use` (see Data use); anything not observed is listed by
name in `unknown`, never zero. A verifier exit code of 0 means sealed and consistent, not task success; success of the task
is not judged here. `run` exits 0 sealed and consistent, 3 refused, 4 not sealed, 5 planes contradict.

`started_at` is the moment immediately before the Pi child is spawned and `ended_at` the moment after it has closed (launch overhead and
collection are outside; both are `null` when no child ran); this is the same definition as in `harness/claude-code` and `harness/codex`.

## Model entry (`pi_models`)

Pi 1.10.0 in print mode reads no pi.dev catalog and the harness gives a hosted run a fresh agent directory, so a model id
that Pi's bundled data does not list goes through Pi's custom-model-id fallback (MiniMax-M3 fields: no thinking-level map,
max output 524288, M3 prices). A hosted manifest may therefore carry `pi_models`, a `models.json`-shaped object (field names
from Pi's `models-configuration.md`), which the runner writes as `models.json` into the run's own agent directory (mode
600). It is validated before anything starts, allow-list only:

- `providers` holds exactly the route's Pi provider, nothing else at the top level; `baseUrl` and `api`, if given, equal the
  route's `upstream` and `api` (the key is never redirected); `headers`, `samplingParams`, `modelOverrides` and every other
  field are refused.
- `apiKey`, if given, is only an environment-variable NAME reference (`$NAME` or `${NAME}`) of a variable the route delivers;
  a literal, another variable or a `!command` is refused, and any string that looks like a credential refuses the manifest.
- `participant.model` must be one of the entries written, so Pi can never fall back to another model's fields.
- Only a hosted route takes it (mock and local routes get the runner-built entry).

The record carries the sha256 of the written file (`launch.json` `models_json_sha256`, `participant.config.models_json` in
`run-record.json`); the content itself is in `launch.json`. `pi_models_note` is free text beside it (JSON has no comments).
Cost fields are zero on the MiniMax plan: it is a subscription, not a price, so Pi's cost estimate is not a bill.

Example manifests in `examples/`: the DeepSeek V4.1 Flash 1214 template carries the pi.dev catalog entry (context 1,000,000, max
output 393,216, thinking low/high/max, adaptive thinking). The MiniMax M4 example carries a **custom entry** (context
524,288, max output 131,072, cost zero, no thinking-level map); delete `pi_models` from the template to run on Pi's own built-in M4 entry instead (context 1,000,000, max output
262,144, adaptive thinking).

## Routes

`routes/routes.json` is the only route table. An unknown route id fails loudly (manifest validation and `preflight`).
There is no model, route or funding substitution and no fallback: the model is passed as `provider/model` exactly as
declared, the billing class must be allowed by the manifest, and metered or overage-capable classes need explicit spend
authorization.

## Data use

`manifest.data_use.classification` is `TRAINING_PERMITTED` or `TRAINING_PROHIBITED`; absent means `TRAINING_PROHIBITED`, any other value is
refused (`validateManifest` and preflight). Every route carries `data_use.training`: `none_verified` (a verified no-training term; only mock
and local routes that never leave the machine), `may_train` (known to allow provider training, for example the free OpenCode Go route) or
`unverified` (everything else, including subscription and paid API routes: payment alone is never proof of no training). Under
`TRAINING_PROHIBITED` preflight refuses any route that is not `none_verified` (check `data_use.training`, state `infra_failed`, no child);
`TRAINING_PERMITTED` allows any route. The pair is recorded as `data_use` in `run-record.json` and in `telemetry.data_use` of the status
file (the status key set is unchanged). Shared code: `lib/data-use.mjs`; the claude-code and codex adapters use it with route value
`unverified`.
