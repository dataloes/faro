# harness/codex

Passive observation adapter around the official, unmodified Codex CLI: one declared run, ONE `codex exec --json` invocation, one result directory, one terminal status. It observes; it does not steer, retry, restart, re-prompt or change the model. It sits next to `harness/pi` and reuses its chain, seal, status and process-accounting modules by relative import (`../pi/lib/`); nothing is copied from them.

    node harness/codex/bin/faro-codex.mjs run <manifest.json> [--out <dir>] [--anchor-log FILE]
    node harness/codex/bin/faro-codex.mjs verify <evidence-dir> [--anchor HEX]
    node harness/codex/bin/faro-codex.mjs record <evidence-dir>
    node harness/codex/bin/faro-codex.mjs finalise <evidence-dir> --by NAME [--anchor-log FILE]
    node --test harness/codex/test/*.test.mjs   # offline; a fake codex binary, no provider, no network, no model

**This adapter is tested with a stand-in only** (`test/fake-codex.mjs`), not against the real Codex program: what Codex really
writes is taken from its own documentation and source. **The prompt travels on the command line**, so it can be about 131 kB at
most (the system's limit for one argument).

Without `--out`, evidence goes to `$FARO_HOME/evidence`, else `$XDG_DATA_HOME/faro/evidence`, else `~/.local/share/faro/evidence`.

Node: the node on PATH. Standard library only. Python 3 is needed for the accounting wrapper (same as harness/pi).

## What is launched

`<codex> exec --json <manifest.harness.args verbatim> [-m <participant.model>] [-c model_reasoning_effort=<participant.effort>] -- <prompt>`

- The prompt is `task.prompt` byte for byte, as the last argument after `--`. Nothing is added to it; no tool, instruction, config or model is changed by the adapter. The only flags it adds are `exec`, `--json`, `--`, and `-m` / `-c model_reasoning_effort=` when the manifest declares a model or effort. Anything else (`--skip-git-repo-check`, `-s`, `--disable ...`, `-c ...`) is the manifest's own declaration and is recorded in `launch.json`. `codex exec --help` has no `-a` or `--search`, so flags from an interactive `codex` launch line must be mapped to their `exec` equivalents (config keys via `-c`, for example `approval_policy`) before they go into `harness.args`; an unknown flag makes Codex exit with an argument error, which is recorded as `infra_failed`.
- stdin is `/dev/null`. Codex reads a non-terminal stdin and appends a `<stdin>` block only if it holds text, so the prompt is unchanged. The record checks this after the fact: `native_integrity.prompt_in_rollout` compares the sha256 of the manifest prompt with the rollout's user messages (no text kept); `false` is an audit failure.
- There is no `--version` probe (a second invocation). The version is `session_meta.cli_version` from the rollout; the binary's sha256 and size are in `launch.json`. Note: some setups put a wrapper script named `codex` on PATH that sets `CODEX_HOME`; the adapter recognises one whose first 400 bytes mention `agent-account`. The adapter reads the sign-in and the rollout from `CODEX_HOME` (else `~/.codex`), so such a wrapper without `CODEX_HOME` set is refused (`binary.home_known`): set `harness.bin` to the real binary and `CODEX_HOME` to the account's home when it is not `~/.codex`.
- `codex exec` needs a git repo unless `--skip-git-repo-check` is declared; declare it for scratch workdirs. Do not declare `--ephemeral`: it writes no rollout, which is the only source of model, effort, per-request tokens, turn timing and the plan meter.
- Run directory `native/` holds the raw files. The workdir defaults to `<out>/<run_id>.work`, beside the bundle and not in it (must be absent or empty); after the run it is copied into `<run>/work`, links as links, and sealed there. A `task.workdir` you name is used as given and not copied.
- A session cannot be continued: `manifest.continues` is an invalid manifest, and the earlier run is kept as it is.

## Limits

No default wall limit. A run ends when Codex ends. A limit applies only when the manifest sets `limits.wall_ms` (and optionally `limits.kill_grace_ms`, default 5 s, for the SIGKILL after a controller-sent SIGTERM). SIGTERM/SIGINT to the adapter (and SIGHUP) forwards SIGTERM to Codex and finishes the run as `interrupted` with everything kept. A limit that is not a positive number is an invalid manifest.

## Credentials

Codex reads its own ChatGPT sign-in (`$CODEX_HOME/auth.json`, else `$HOME/.codex/auth.json`) in place. The adapter reads that file only for its shape: `auth_mode == "chatgpt"`, tokens present, no `OPENAI_API_KEY` entry. It never copies, links, hashes, logs, records or prints the file or any value; the record has booleans and the enum only (`signin`). Refused, with `infra_failed`, before anything is started: no `auth.json` (a keyring-stored sign-in is not supported), any other `auth_mode`, an API key in the file, a billing class other than `subscription`, and declared arguments that leave the route (`--oss`, `--local-provider`, `--cloud`, `--env`, `--remote*`, `--profile`/`-p`, and `-c`/`--config` keys naming a provider, base URL, API key, bearer, proxy, credential store, login method, MCP server or shell environment policy, attached forms like `-pNAME` and `-ckey=value` included). The refusal reasons are in the controller chain (`preflight`) and `run-record.preflight`; the CLI prints them to stderr and exits 3.

The child environment is an allowlist: `PATH HOME CODEX_HOME LANG LC_ALL TZ TERM USER LOGNAME SHELL TMPDIR XDG_* SSL_CERT_* NODE_EXTRA_CA_CERTS` plus existing proxy variables, unchanged (the adapter adds none). `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN` (both override auth.json in Codex), `OPENAI_API_KEY`, `OPENAI_BASE_URL` and everything else never reach it; the chain records names and presence flags only. Before sealing, the seal's secret scan also searches every bundle file for the sign-in's own token strings (held in memory for that scan only); a hit makes the bundle unsealed and `evidence_sealed: false`. The values are never put into the environment. A stored sign-in with a refresh token is readable by the participant, which runs as the same user: the audit says so (`signin.refresh_token_reachable`).

No proxy, tap or interception of provider traffic exists in this adapter.

## Observation sources used

1. `codex exec --json` JSONL on stdout, stored byte for byte in `native/codex-events.jsonl` (events: `thread.started`, `turn.started/completed/failed`, `item.*`, `error`).
2. The rollout (Codex's own session file) for THIS run only: found by the `thread_id` from `thread.started` under `$CODEX_HOME/sessions/YYYY/MM/DD/` (local and UTC days, one day either side), copied to `native/rollout/`. Never "the newest file"; history, session index and databases are never read. A thread with no rollout makes the collection `partial` only when Codex ended normally (exit 0, `turn.completed`); after a crash, failure or interruption the missing rollout is part of what happened (`rollout_collect.missing_counts_against_collection`). Sub-agents (Codex's collab tools) run as their own threads with their own rollouts: the ids come from the `collab_tool_call` items in the stream (`receiver_thread_ids`), their rollouts are collected the same way (one level), and their usage is reported apart (`tokens.codex.subagents`). If a sub-agent's rollout is missing or its id unknown, `tokens.codex.coverage` drops to `partial` and the totals say they miss it.
3. Process accounting by the same wrapper as harness/pi (`rusage_exec.py`, wait4): wall, CPU (user+system, children included), peak RSS, exit code and signal.
4. Controller facts: timings, bytes, signals, workdir before/after.

Not used, by decision: the `notify` hook (needs a `-c notify=` injection into Codex's config, duplicates the per-turn completion already in sources 1 and 2); OpenTelemetry export (needs an exporter endpoint to send provider-adjacent telemetry to); private-data mode (native content is always kept, privately). These have coverage `none`; the record's `evidence_planes` says `notify_hook: false, otel: false`.

`native/` is raw: it carries the prompt, model text, commands and their output, and may hold secrets (`native/RAW-EVIDENCE.txt` says so; directory mode 0700, files 0600). Treat the bundle as private.

## Custody

The controller writes one chained receipt per line it received (`codex-events.receipts.chain.jsonl`) and holds the chain heads in memory, so a participant that rewrites the stream or replaces a chain gets an unsealed run. Each seal hash is appended to `anchors.jsonl` beside the bundles (or `--anchor-log FILE`); `verify --anchor HEX` compares a bundle with a copy of the hash kept elsewhere. A participant running as the same user can still damage the evidence; it cannot do so unnoticed.

If the controller dies, `finalise` seals what is there as `partial` / `interrupted`. It refuses while the run is still running or when already sealed, and does not seal (exit 4) a folder that holds a sign-in value.

The record lists the names, never the values, of the `mcp_servers` and `plugins` tables in `config.toml` (`participant.inventory`; `unavailable` if the file cannot be read).

## Result directory

`manifest.json`, `launch.json`, `controller.chain.jsonl` (hash chain), `codex-events.receipts.chain.jsonl`, `native/{codex-events.jsonl, codex-stderr.txt, rollout/, RAW-EVIDENCE.txt}`, `work/`, `run-record.json` (`faro.codex.run-record/v1`), `audit.json` (`faro.codex.audit/v1`), `SEAL.json`, and last, atomically, outside the seal: `harness-run-status.json`.

## Terminal status

Schema `faro-pi-run-status/1`, exactly Pi's keys plus `"harness":"codex"` (`schema, run_id, state, child_exit, collection, evidence_sealed, telemetry, unknown, started_at, ended_at, harness`), plus `outcome`, `audit` and `seal_sha256`. `telemetry` holds observed `wall_ms, stdout_bytes, cpu_ms, max_rss_kb, record_status`; `provider_http_attempts` and `agent_retries` are always in `unknown` (no wire plane; Codex has no native retry event).

| state | when |
|---|---|
| `completed` | `turn.completed` seen, exit 0 (stream `error` events that did not stop the turn do not change this; they are recorded) |
| `model_failed` | ALL of: positive evidence that the model answered (a rollout usage record, or agent message, reasoning or tool items); Codex ended the turn with its own `turn.failed`; the rollout carries a structured error kind (`codex_error_info`, in `task_complete.error` or an `error` event) and every kind is on the model-side list (`context_window_exceeded`, `invalid_prompt`, `cyber_policy`, `bio_policy`, `misalignment_policy_violation`, `inference_hook_denied`); no transport/auth/quota wording in any error, no reconnect notice, not ended by a signal. Unrecognised wording, an unlisted kind or no structured kind is `infra_failed`. The kind names come from Codex's source, not from a real failing run: until one is seen, `model_failed` is expected to be rare |
| `infra_failed` | refused (no permitted sign-in, bad route, bad arguments, no binary); did not start; ended by a signal the controller did not send; `turn.failed` or `error` with no model contact or with transport/auth/quota wording; non-zero exit; no terminal event at all. Anything unclear is infrastructure: a healthy participant is never blamed |
| `partial` | cut off by a controller limit or signal; an unfinished last line; a stream write problem; a run that ended normally but whose rollout (or a sub-agent's) is missing; a missing controller `run_end` |

`child_exit` is null when no process ran or its exit could not be established (named in `unknown`). A verifier exit 0 means sealed and consistent, not task success; success is not judged.

## Checks the adapter cannot satisfy (absent, not faked)

`harness/verify` is built for Pi bundles. For a Codex bundle:

| verify check | result and why |
|---|---|
| `chain:controller`, `heads`, `seal`, `binding`, `completeness` | pass: manifest hash, launch hash, run id, `run_start`/`run_end`, `audit.json`, `run-record.json` all exist and agree |
| `usage` | passes only because the five wire classes (`tokens.input_uncached`, `cache_read`, `cache_write`, `output_including_reasoning`, `reasoning`) and `tokens.pi_reported` are recorded as unavailable/inapplicable (`v: null`). The verifier recomputes tokens only from a wire tap or observer and Pi's event file; this adapter has neither BY DESIGN (no proxy, no extension). Codex's own counts are under `tokens.codex` and are NOT recomputed by the verifier: nothing independent checks them except this adapter's `audit.json` (rollout per-request sum vs `turn.completed` vs the session total) |
| `tap.chain.jsonl`, `observer.chain.jsonl`, `provider/mock.chain.jsonl`, `pi-events.jsonl` | never written, and the controller chain never emits `tap_start`, `provider_log_*`, `observer_records` or `stdout_events` (the exit event's stdout line count is `native_events`), so the verifier does not expect them |
| `anchor` | `not_checked` unless `--anchor` is given, as for Pi |

## Metrics: where each comes from

Every record entry is `{v, p, src, coverage}`: `p` is observed / requested / estimated / unavailable (null, never 0); `coverage` is full / partial / none. All Codex-side values are what Codex itself recorded; nothing is confirmed on the wire.

| metric | record path | source | coverage | Pi | Claude Code |
|---|---|---|---|---|---|
| Model id actually used | `participant.model.{rollout_turn_context, token_usage_record, thread_settings}` | rollout `turn_context.model`, `token_usage_record.model` (per request), `thread_settings_applied` | full if a rollout exists, else none | wire request/response model, observer | transcript per-message model (see the Claude adapter README) |
| Requested model / substitution | `participant.model.requested`, `substitution_detected` | manifest; compared with the observed ids | full | same, plus wire | same idea, source differs |
| Codex version | `harness_version.rollout_cli_version`, `launch.json codex_binary` | rollout `session_meta.cli_version`; binary sha256 | full with rollout | Pi package versions in `run_start` | `--version` or transcript field |
| Effort requested / applied | `participant.effort.{requested, rollout_turn_context, thread_settings, configuration_updates}` | manifest; rollout `turn_context.effort` | full with rollout; `sent_on_wire` unavailable | wire effort/budget, observer | request or transcript field |
| Provider / funding route | `billing.funding_route.{signin_kind, model_provider}`, `billing.plan.{plan_type, has_credits, allowance_meter}` | `auth.json` shape (`auth_mode`), rollout `session_meta`, `token_count.rate_limits` | partial: the sign-in kind and plan are observed, but no per-request field says which pool paid | credential class on wire (hosted routes without tap: unknown) | subscription vs API: different native fields |
| Run timing | `timing.{wall_ms, process_wall_ms, first_stdout_byte_ms}` | controller monotonic clock, wrapper | full | same | same |
| Per-turn timing | `timing.turns` (duration, time to first token) | rollout `task_complete` | partial: per turn only, no per-request duration | per message duration, wire timings | per message timestamps |
| Tokens per request | `tokens.codex.requests` | rollout `token_usage_record.usage` | full with a complete rollout | wire usage per HTTP attempt | per message usage |
| Tokens, run total | `tokens.codex.sum_of_requests` | sum of the per-request values of the parent thread | full / partial (rollout cut, or a sub-agent rollout missing) | sum of wire calls | sum of messages |
| Tokens, sub-agents | `tokens.codex.subagents` | rollouts of the threads named by `collab_tool_call` items | partial when any is missing; `sum_all_collected_threads` adds them | n/a (Pi has no sub-agents) | sub-agent transcripts are separate files |
| Tokens per turn | `tokens.codex.per_turn_exec_json` | `turn.completed.usage` (per turn; no `total_tokens`) | full | n/a | n/a |
| Tokens cumulative | `tokens.codex.session_cumulative_final` | rollout `thread_token_usage` / `token_count.total_token_usage`: running totals, used only as a check, never added | full | n/a | n/a |
| Token subsets | `tokens.codex.semantics` | input includes cached input (derived: rollout `total_tokens == input + output`); output includes reasoning (`last_usage_includes_reasoning`) | partial: derived or flagged by Codex; `cache_write_input` is null when Codex omits it | wire classes differ per API dialect | cache read/write are separate classes, input excludes them |
| Tool calls and results | `tool_activity` | exec JSON `item.*` (command, file change, MCP, collab, web search): type, status, exit code, command hash and size, duration where the rollout item id matches; rollout `*_call` names | full for items, partial for durations | observer tool events with args/result hashes | transcript tool_use/tool_result |
| Retries / errors | `retries.reconnect_notices`, `errors.*` | exec JSON `error`/`turn.failed`/error items; rollout error events | partial: no native retry event; notices are matched by their text | `auto_retry_*` events, wire attempts | different |
| CPU / memory | `resources` | wait4 via the shared wrapper (user, system, peak RSS of the largest process in the tree) | full when the wrapper reports | same | same |
| Completion | `status`, `status_detail`, `exit`, state in the status file | exec terminal event, exit code/signal, controller | full | same | different terminal records |
| Output artifacts | `artifacts`, `final_assistant_text` | workdir before/after hashes; hash and size of the last agent message | full | same | same |

Differences to keep in mind: no wire plane exists (Pi can have a tap or observer; here every number is Codex's own account); the Codex loop is native (its own tools and system prompt, plus whatever the manifest declares), so a model difference between the harnesses includes a loop difference; reasoning is a subset of output when `output_includes_reasoning` is true, while Pi and wire classes report it per dialect; Codex records no cost and reasoning content is not exposed (summaries only, not read). Not claimed: perfect equivalence with Pi or Claude Code, hidden reasoning, billing.

## Timing (`started_at`, `ended_at`)

One definition for all three FARO harnesses (pi, claude-code, codex): `started_at` is the moment the harness starts the official binary
(immediately before the spawn call), `ended_at` the moment the child has closed (after `close`, so every output byte is in). Launch
overhead before it (validation, preflight, working-directory copy, launch description) and collection after it (rollout copy, record,
audit, seal) are NOT inside; their total is the gap to the controller chain's `run_start` and `run_end`. Both are `null` when no child was
started (a refused run, or a controller error before the spawn); the key set is unchanged. `telemetry.wall_ms` (monotonic, spawn to
close) equals `ended_at - started_at` to within a few milliseconds. The Pi runner follows it too.

## Data use (`data_use.classification`)

`manifest.data_use.classification` is `TRAINING_PERMITTED` or `TRAINING_PROHIBITED`; absent means `TRAINING_PROHIBITED`, any other value is
refused. This adapter's one route (the ChatGPT sign-in) has route attribute `data_use.training: "unverified"` (nobody verified the provider's
terms; payment alone is never proof of no training), so under the default preflight refuses with check `data_use.training` before anything
starts (`infra_failed`, no child). The classification and the route attribute are recorded as `data_use` in `run-record.json` and in
`telemetry.data_use` of the status file; the status key set is unchanged. Shared code: `harness/pi/lib/data-use.mjs`.

## Example manifest

`examples/astra-high.manifest.json` runs `gpt-6.3-astra` at effort `high` with `codex exec`, full access
(`-s danger-full-access`: use it only inside a container or on a machine you can lose), no approval prompts, live web search and the
optional features and skills disabled. It declares `--skip-git-repo-check` and never `--ephemeral`. `@RUN@` and `@PROMPT@` are
placeholders; `harness.bin` is `/usr/local/bin/codex`. An unknown `-c` key is ignored by Codex without `--strict-config`, so check the
first real run's rollout.

## State, audit and what is not inferred

`audit.json` findings: chain intact, thread id equal in stream and rollout, prompt unchanged in the rollout, no model substitution, per-request sum equals `turn.completed` and the session total (compared only where both planes are complete and both reported the number), receipts against the event stream, tool counts. An applied effort other than the asked one (`effort.differs`) and a reachable refresh token are warnings. A contradiction is `fail` and the verdict `inconsistent` (CLI exit 5). No price is computed (`billing.price_computed: false`); the plan meter readings are an allowance, not a cost, and shared with any other use of the account.

## Smoke (one run)

`smoke.json`:

    {"schema":"faro.codex.manifest/v1","run_id":"codex-smoke-1",
     "participant":{"route":"chatgpt-signin","model":"<model id>","effort":"low"},
     "task":{"prompt":"Reply with the single word: ok"},
     "billing":{"class":"subscription","allowed_classes":["subscription"]},
     "harness":{"args":["--skip-git-repo-check"]},
     "limits":{"wall_ms":60000}}

    node harness/codex/bin/faro-codex.mjs run smoke.json --out <dir>     # as the user whose Codex is signed in
    node harness/verify/verify.mjs <dir>/codex-smoke-1

Set `harness.bin` and `CODEX_HOME` if `codex` on your PATH is a wrapper script.

Expected: CLI exit 0 and `{"state":"completed","status":"completed","sealed":true,"audit":"consistent"}`; `<dir>/codex-smoke-1/harness-run-status.json` = `{"schema":"faro-pi-run-status/1","run_id":"codex-smoke-1","state":"completed","child_exit":{"code":0,"signal":null},"collection":"complete","evidence_sealed":true,"telemetry":{"wall_ms":..,"stdout_bytes":..,"cpu_ms":..,"max_rss_kb":..,"record_status":"completed"},"unknown":["provider_http_attempts","agent_retries"],"started_at":..,"ended_at":..,"harness":"codex"}`; verifier `overall: consistent`, exit 0. Things only a real run can confirm (the fake cannot): `native/rollout/*.jsonl` exists, `native_integrity.prompt_in_rollout.v` is true, `thread_ids_match` is true, `tokens.codex.coverage` is `full` and both `cross_checks` are true, `participant.model.rollout_turn_context.v` equals the requested id. If the rollout is absent, the status is `partial` with the reason in the record, never a guess.

## Tests

    node --test harness/codex/test/*.test.mjs

Fixtures (fake `codex`, `test/fake-codex.mjs`): completed, retry notices, model-negative (structured kind), transport failure, unrecognised wording, a failure with no structured kind, auth failure with no model contact, crash by signal before any rollout, a normal end with the rollout missing, sub-agent threads (collected and missing), an account-wrapper binary, never-ends (also ended by SIGTERM to the adapter) (needs `limits.wall_ms`, partial last line), no terminal event, usage contradiction across planes, big stdout/stderr drain, a sign-in token leaking into output (unseals the bundle), missing sign-in, API-key sign-in, forbidden arguments, metered class. Two canaries (a `*_TOKEN` variable in the controller environment, and the access token in a fake `auth.json`) must appear in no bundle file, status line or CLI output; the real `harness/verify/verify.mjs` runs on the completed, model-negative, crash, partial and refused bundles.
