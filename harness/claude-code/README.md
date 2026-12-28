# harness/claude-code

Passive observation harness around the **official Claude Code binary**, unmodified, native loop intact. One declared run, one
`claude -p` invocation, one result directory, one terminal status. It observes; it does not steer, coax, retry or restart the
participant, and it adds no prompt, tool, system-prompt or model change. It is the sibling of `harness/pi` for runs where the
participant is the agent product itself (a different participant class from a Pi run: its own system prompt, tools and retries).

    node harness/claude-code/bin/faro-claude.mjs run <manifest.json> [--out DIR] [--claude-bin PATH] [--anchor-log FILE]
    node harness/claude-code/bin/faro-claude.mjs finalise <result-dir> --by NAME [--anchor-log FILE]   # a cut-off run
    node harness/claude-code/bin/faro-claude.mjs preflight <manifest.json>      # sign-in and route checks only, starts nothing
    node harness/claude-code/bin/faro-claude.mjs verify <result-dir>            # seal + chains, record and audit regenerated from raw files
    node --test harness/claude-code/test/*.test.mjs                             # offline: a fake claude, no network, no provider

Needs Node, `python3` (the accounting wrapper) and the sibling `harness/pi/lib/` (chain, seal, run-status and
accounting code are imported from there, not copied). Deliver `harness/claude-code` **and** `harness/pi/lib` together.

## What is launched

`claude -p --output-format stream-json --verbose --session-id <uuid> --model <declared> [--effort <declared>] [--settings <run-private file>] [declared args]`,
cwd = the work folder, the **prompt on stdin, byte for byte, no newline added** (no argv size limit, no quoting).
The harness owns those flags. A manifest may declare more native flags in `claude.args` (for example `--permission-mode auto`,
`--safe-mode`, `--setting-sources`); they are appended untouched and recorded as `declared.claude_args`, so a reader can see a run
was not default-configured. Refused with the reason in the validation error: flags that the harness owns, resume/continue/background
or any second invocation, `--system-prompt*`/`--append-system-prompt*`, `--fallback-model`, `--bare` (it forces API-key auth),
`--betas`, `--debug*` (writes secrets to disk) and `--no-session-persistence` (removes the transcript). Settings go in
`claude.settings` (one object, merged once into the run-private file; `hooks` are refused there).
Note that `disableAllHooks: true` switches the hook plane off.

A run is refused for four reasons only: **data use** (the route's training terms cannot be shown to fit the classification),
**sign-in route** (no claude executable or no subscription sign-in, or a changed or unreadable earlier bundle when continuing), **invalid manifest**
(including a refused flag, a short flag with its value attached such as `-pwork`, unusable `limits`, and `claude.settings` that
set `apiKeyHelper` or an API, gateway or cloud-provider variable) and **settings** (the user's `settings.json` sets such a route,
or is there and cannot be read). Everything else is recorded and shown, never blocked.

No default wall limit: a run ends when claude ends. A limit exists only if the manifest sets `limits.wall_ms` (SIGTERM, then SIGKILL
after `limits.kill_grace_ms`, default 5 s); the run is then `interrupted` / `partial` and kept. Output is streamed to files and drained (a slow disk pauses the
pipe); nothing accumulates but the current line's hash state. An unfinished last line stays in the file and the run is `partial`.

## Credentials and route

The sign-in already present for the run's user is used **where it is** (`HOME` and `CLAUDE_CONFIG_DIR` are left as they are; nothing
is relocated, copied, linked or written). Two paths are permitted: `CLAUDE_CODE_OAUTH_TOKEN` (forwarded to
the one child by name) or a stored claude.ai login (`.credentials.json` with a `claudeAiOauth` object; read in memory only to test
its shape and for the seal's secret scan, never written). Records hold variable names, presence, booleans, scope names and the plan name from the stored shape,
never a value. The child gets an **allowlist** environment (PATH, HOME, locale, XDG dirs, CA bundle and existing proxy variables,
`CLAUDE_CONFIG_DIR`, the sign-in variable); no `FARO_*` variable, no controller variable. `ANTHROPIC_*`, `CLAUDE_*` (other than the
sign-in), cloud-provider and other provider variables are withheld; their **names** are recorded as withheld. The harness sets no
proxy and intercepts nothing; an existing proxy variable is passed through unchanged (names only recorded).

Preflight refuses (`refused` → `infra_failed`, nothing started, reason in `controller.chain.jsonl`, `result.refusal` and the CLI
output) when: no executable claude; neither permitted sign-in path exists (an API-key-shaped value in the sign-in variable does not
count); or the user's `settings.json` defines an API key helper, an API/gateway/cloud-provider variable or `forceLoginMethod=console`.
There is never a substitute route. After the run, `system/init.apiKeySource` must be `"none"`; anything else is an audit **fail**
(`funding.api_key_source`) and `funding.route_violation` is true. Tools run as children of claude and can read its environment,
including the sign-in variable: do not let a task print the environment. A leaked value turns the seal's secret scan up and the
bundle is marked unsealed.

## Work folder, custody, stop, recovery

Without `task.workdir` the participant works in `<out>/<run_id>.work`, outside the bundle; after the run it is copied to
`<bundle>/work/` (links as links, nothing followed) and sealed. A named `task.workdir` is used as given and is not copied.
Without `--out` results go to `$FARO_HOME/evidence`, else `$XDG_DATA_HOME/faro/evidence` or `~/.local/share/faro/evidence`.
Folders in a bundle are mode 0700 and files 0600.

The controller writes one receipt per line it received. The audit and the seal compare `claude-stream.jsonl` with them, and the
seal compares both chains with the heads the controller holds in memory; a difference leaves the bundle unsealed and the audit
`inconsistent`. A participant running as the same user can still damage the evidence; it cannot do so unnoticed. The seal also
scans for the sign-in values themselves. Each seal adds one line to `<out>/anchors.jsonl` (or `--anchor-log FILE`), outside the
bundle.

SIGTERM, SIGINT or SIGHUP to the adapter is passed on to claude; the run is sealed as `partial`, outcome `interrupted`. If the
controller was killed outright, `finalise <dir> --by NAME` seals what is there as partial (exit 2 while the run still lives, or
when it is already sealed). It does not copy a work folder that had not been copied yet.

## Continuing a run

`manifest.continues = {"run_id", "bundle", "session_id", "seal_sha256"}` passes `--resume <session_id>` in the same work folder
and writes a new bundle; the earlier one is not touched. The seal hash, run id and session must match the earlier bundle. The
transcript then holds the whole session, earlier runs included, and is not compared with this run's stream. If claude has no such
conversation the run is `infra_failed`; a new conversation is never started in its place.

## What was loaded

`participant.inventory` in the record holds the tools, MCP servers, slash commands, agents, skills, plugins, output style and
permission mode from `system/init` (`unavailable` where `init` does not say), and presence and sha256 of the user's and the work
folder's `CLAUDE.md`. An `init` model that does not start with the asked id is an audit warning (`model.identity`) and
`participant.substitution_detected`. A stored login with a refresh token is used as before, with the warning
`signin.refresh_token_reachable`: the participant can read it.

## Output

Per run, in `<out>/<run_id>/` (plus `work/` as above):

| file | content |
|---|---|
| `manifest.json`, `launch.json` | as declared; launch holds argv, the binary's resolved path and sha256, prompt hash, env names, hook configuration |
| `controller.chain.jsonl` | hash chain: run_start, preflight, credential_delivery (names), launch, spawn, exit (with accounting), transcript_collected, workdir_after, run_end |
| `claude-events.chain.jsonl` | hash chain with one receipt record per stream line (`n`, receipt time, bytes, sha256, type/subtype): tamper-evident ordering and timing |
| `claude-stream.jsonl` | claude's stdout, byte for byte (raw) |
| `claude-stderr.txt` | claude's stderr (raw) |
| `claude-transcript/<session>.jsonl` | a copy of the session transcript (raw; the original stays in the config dir and is not deleted) |
| `claude-hooks.jsonl`, `claude-run-settings.json` | hook notifications (raw) and the run-private settings that registered them |
| `otel-raw/` | only with `claude.capture.raw_api_bodies` (see gaps) |
| `RAW-EVIDENCE.json` | says which files are raw, unredacted, unsanitised, and what they may hold |
| `run-record.json`, `audit.json`, `SEAL.json` | regenerated from the files above; sealed |
| `harness-run-status.json` | **last**, atomic, outside the seal |

**Raw evidence.** Prompt, model output, tool inputs/results and absolute paths sit in the stream, transcript and hook log. Nothing is
redacted or sanitised inside the run; the seal's secret scan is a tripwire, not a redaction. Keep the bundle private; make any
publishable copy outside it.

## Hooks (optional plane)

Notification-only: registered only in the run-private `--settings` file, `async: true`, the command appends the stdin payload to
`claude-hooks.jsonl` and exits 0 with no output (so nothing becomes model context and no decision is ever returned). Events:
SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, PermissionDenied, Notification, SubagentStart/Stop,
PreCompact, PostCompact, Stop, StopFailure, SessionEnd. The log path is baked into the command string; no environment variable
carries it. They are the only source of the effort level that actually ran (`effort.level` in the payload). If hooks are disabled
(declared `disableAllHooks`, `--safe-mode`, policy) or never fire, the hook plane has coverage `none` and the audit says so; the other
planes are unaffected. `claude.capture.hooks: false` turns them off.

## Terminal status

`harness-run-status.json` has **exactly the Pi key set** (`schema` = `faro-pi-run-status/1`, `run_id`, `state`, `child_exit`,
`collection`, `evidence_sealed`, `telemetry`, `unknown`, `started_at`, `ended_at`) **plus `"harness":"claude-code"`**, `outcome`,
`audit` and `seal_sha256`. States, as in Pi:
`completed`; `model_failed` only when a `result` event exists, the model answered at least once, no API error ended the run and the
result is a completed negative (`error_max_turns`, `error_max_structured_output_retries`, `error_max_budget_usd`, or
`stop_reason: refusal`); `infra_failed` (refused, did not start, no model contact, an API/auth error ended the run); `partial` (limit or
signal, no result event, unfinished last line, a crash after the model ran, a transcript that could not be collected, any collection
problem). `telemetry` holds only observed values plus the declared `data_use`; `provider_http_attempts` is always in `unknown` (no wire). `unknown` stays unknown.
Exit code 0 of `run` or `verify` means sealed and consistent, never task success; the task is not judged here.

### Timing (`started_at`, `ended_at`)

One definition for all three FARO harnesses (pi, claude-code, codex), written here and in `harness/codex/README.md`: `started_at` is the
moment the harness starts the official binary (immediately before the spawn call), `ended_at` the moment the child has closed (after
`close`, so every output byte is in). Launch overhead before it (validation, preflight, working-directory copy, launch description) and
collection after it (transcript or rollout copy, record, audit, seal) are NOT inside; their total is the gap to the controller chain's
`run_start` and `run_end`. Both are `null` when no child was started (a refused run, or a controller error before the spawn); the key set
is unchanged. `telemetry.wall_ms` (monotonic, spawn to close) equals `ended_at - started_at` to within a few milliseconds.

## Data use (`data_use.classification`)

`manifest.data_use.classification` is `TRAINING_PERMITTED` or `TRAINING_PROHIBITED`; absent means `TRAINING_PROHIBITED`, any other value is
refused. This adapter's one route (the Claude subscription sign-in) has route attribute `data_use.training: "unverified"` (nobody verified the provider's
terms; payment alone is never proof of no training), so under the default preflight refuses with check `data_use.training` before anything
starts (`infra_failed`, no child). The classification and the route attribute are recorded as `data_use` in `run-record.json` and in
`telemetry.data_use` of the status file; the status key set is unchanged. Shared code: `harness/pi/lib/data-use.mjs`.

## Example manifest

`examples/fable-high.manifest.json` runs `claude-fable-5-2` at effort `high` on the Claude subscription with the optional built-ins
switched off in `claude.args` and `claude.settings` (so hooks are off), binary `/usr/local/bin/claude`. `@RUN@` and `@PROMPT@` are
placeholders to fill with a JSON-aware step, for example `jq --rawfile`. No `limits`: a run ends when claude ends.

## Metrics and where they come from

Each metric in `run-record.json` is `{v, p, src, coverage, note?}`: `p` is `observed | requested | unavailable | inapplicable`;
`coverage` is `full` (every request or turn of a finished run carries it), `partial` (some, or the stream never reached its `result`
event) or `none`. `unavailable` has `v: null`: unknown is never 0. `unknown_metrics` lists every unavailable path.

| metric | native source | coverage | difference from Pi |
|---|---|---|---|
| actual model id | `system/init.model`; each assistant `message.model`; `result.modelUsage` keys | full | Pi reads the id on the wire and in the response; here an alias passed to `--model` is resolved inside claude, so requested and observed can differ (recorded side by side, none assumed) |
| Claude Code version | `system/init.claude_code_version`; controller sha256 of the resolved binary | full | Pi hashes its bundle tree; `claude --version` is not run (one invocation only) |
| requested effort | manifest, passed as `--effort` (`default` passes nothing) | requested | same |
| effort that ran | hook payload `effort.level` | partial (only on tool/stop events), none without hooks | Pi sees effort fields on the wire; claude's wire is not tapped |
| provider / funding route | preflight (sign-in path, plan name from a stored login's shape), `system/init.apiKeySource`, `rate_limit_event` fields (`isUsingOverage` when reported) | sign-in full; plan name only for stored login; extra usage only if reported | Pi has a route table and billing class; here the route is the official sign-in, the plan tier is unknown for an env token, and extra-usage is unknown unless claude says |
| cost | none. `price` is `inapplicable`; `client_cost_estimate_usd` is claude's own estimate from `result.total_cost_usd`, passed through, **not a charge, not used**; a subscription allowance is not money | n/a | Pi computes none either |
| run timing | accounting wrapper wall (`wait4`), first stdout byte, controller clock; claude's own `result.duration_ms` / `duration_api_ms` (its clock) | full | same wall method as Pi |
| per-request / per-turn timing | controller receipt time of each stream line (`claude-events.chain.jsonl`), one entry per distinct `message.id` (first/last receipt, relative to spawn) | full on a finished run | Pi times each HTTP attempt on the wire. Here it is the arrival of a finished content block, not model latency; `capture.partial_messages` gives finer arrivals, still arrivals. `result.num_turns` is claude's own count |
| token counts, per request | assistant `message.usage`, de-duplicated by `message.id` (see below) | full if every request carries all four classes and the run reached `result` | Pi sums raw wire usage per HTTP attempt, including failed attempts; here failed API attempts carry no usage and are not counted |
| token counts, invocation total | `result.usage` (one total for the whole invocation, not per request or per turn); `result.modelUsage` (same, per model) | full | Pi has no such total |
| token counts, transcript | same de-duplication over the transcript | full if collected | Pi's session file is a different shape |
| reasoning tokens | none: `usage.output_tokens` includes thinking tokens, no separate counter | none | Pi reports reasoning where the wire does |
| tool calls and results | assistant `tool_use` blocks and user `tool_result` blocks (stream), cross-checked against the transcript and PreToolUse hooks; counts by name, ok/error, calls without a result | full on a finished run | Pi counts from its own events |
| retries and errors | `system/api_retry` events (claude's own retries; the harness adds none), `result.is_error / api_error_status / errors`, synthetic assistant error messages, stderr size | full on a finished run | Pi separates agent-level retries from HTTP attempts |
| CPU and memory | accounting wrapper: user+system CPU, peak RSS (largest reaped process, not a sum) of claude and every reaped descendant | full | identical method |
| completion status | `result.subtype / is_error / stop_reason / terminal_reason / permission_denials`, process exit code | full if a result event exists | Pi: its own end event |
| output artifacts | working-directory listing before and after (added, changed, removed with sha256) | full | identical |
| context compaction | PreCompact/PostCompact hook counts in `evidence_planes.hooks.events` | partial | Pi has no equivalent |

**Token de-duplication.** Claude Code writes one `assistant` event per content block. All events of one API response share
`message.id` and the same usage object except that `output_tokens` grows while the response streams. The rule, applied to the stream and
independently to the transcript: group by `message.id`, take the **largest value per class** (input, cache read, cache write and output
are monotone within one response), sum over distinct ids. `tokens.claude_reported.duplicates` counts the folded events and the ids whose
copies disagreed. Class semantics follow Anthropic's usage object: `input_tokens` excludes cache reads and writes. The three
sources (stream per request, `result.usage`, transcript) are compared, and a mismatch is reported (`reconciliation`, audit warn) and never
resolved. A mismatch is expected when helper-model requests or subagents are counted on one side only.

## What `harness/verify` can and cannot check here

`verify.mjs` passes this bundle when seal, chains, binding and completeness agree. What it cannot check is absent from the bundle, never faked:

- **No wire tap, no observer.** There is no `tap.chain.jsonl`, no `tap_start` event, no `observer.chain.jsonl`, no provider log. The verifier
  recomputes wire-plane token classes from those, finds nothing, and so `tokens.input_uncached`, `cache_read`, `cache_write`,
  `output_including_reasoning` and `reasoning` are `v: null, unavailable`. Claude's own counts live in `tokens.claude_reported`, which
  `verify.mjs` does **not** recompute; `faro-claude verify` and `audit.json` cross-check them across stream, transcript and `result`.
- `pi_reported` does not exist; the stream is `claude-stream.jsonl`, not `pi-events.jsonl`, and the controller's `exit` event carries
  `claude_stream_events` (not `stdout_events`), so the verifier does not demand Pi's files.
- Request-byte and wire-level checks of `harness/pi/lib/audit.mjs` do not exist for a native loop; `audit.json` here
  (`faro.claude-code.audit/v1`) compares stream, transcript, hooks, session id, API-key source, model identity and that the transcript's
  first user message equals the prompt sent.
- A run that did not finish (no `result`, cut line) is `incomplete_evidence`, which `verify.mjs` flags as inconsistent by design.

## Smoke (one run)

`examples/smoke-manifest.json` runs `claude-haiku-5-5` with no `--effort`, the isolation flags, a fixed prompt and
`limits.wall_ms: 60000`, on the run user's own sign-in (stored login, or `CLAUDE_CODE_OAUTH_TOKEN`). **A manifest without those
isolation flags runs with the run user's own plugins, hooks, connectors, skills and memory.**

    cd <FARO clone>
    node harness/claude-code/bin/faro-claude.mjs preflight harness/claude-code/examples/smoke-manifest.json
    node harness/claude-code/bin/faro-claude.mjs run harness/claude-code/examples/smoke-manifest.json --out <out dir>
    node harness/verify/verify.mjs <out dir>/smoke-claude-code-1

Expected: `run` prints `"state": "completed"`, `"status": "exited"`, `"sealed": true`, `"audit": "consistent"` and exits 0;
`<out dir>/smoke-claude-code-1/harness-run-status.json`:

    {"schema":"faro-pi-run-status/1","run_id":"smoke-claude-code-1","state":"completed","child_exit":{"code":0,"signal":null},
     "collection":"complete","evidence_sealed":true,
     "telemetry":{"wall_ms":<n>,"stdout_bytes":<n>,"cpu_ms":<n>,"max_rss_kb":<n>,"agent_retries":0,"record_status":"exited"},
     "unknown":["provider_http_attempts"],"started_at":"<UTC>","ended_at":"<UTC>","harness":"claude-code",
     "outcome":"completed","audit":"consistent","seal_sha256":"<hex>"}

`verify.mjs` exits 0 (`overall: consistent`, anchor `not_checked`). In `run-record.json` expect: `participant.observed_model` and
`participant.claude_code_version` observed; `funding.api_key_source` = `"none"`; `tokens.claude_reported.stream_deduped` and
`reconciliation` present; `completion.result_subtype` = `success`; and, because this manifest turns hooks off (`--safe-mode`,
`disableAllHooks`), `evidence_planes.hooks.enabled` = false, `participant.requested_effort` = `default`, `participant.observed_effort`
unavailable. `audit.json` should carry `prompt.unchanged` (info). Remove `--safe-mode` and `disableAllHooks` from a manifest to turn the hook
plane on (then `evidence_planes.hooks.records` > 0 is expected; 0 means the hook settings were rejected).

## Known gaps

- Stream events, `rate_limit_event` and the transcript layout have been read from runs of the real 2.1.x binary. Hook event names and
  `async` hooks are taken from the published documentation and exercised against a fake. A hook event name the real binary does not know
  could make it ignore the whole settings file silently (hooks plane `none`, other planes unaffected): the smoke shows it.
- Async hooks may miss the last events of a run if claude exits first.
- A grandchild process that keeps claude's stdout open after claude exits keeps `close` from firing; the caller cancels the run (no timeout is guessed).
- Subagent transcripts are not collected; only the main session file is copied. The original transcript stays in the config directory.
- `claude.capture.raw_api_bodies` sets `CLAUDE_CODE_ENABLE_TELEMETRY=1` and `OTEL_LOG_RAW_API_BODIES=file:<out>/otel-raw`. It is off by default,
  and the files hold full request and response bodies.
- Plan tier is unknown for an env-token sign-in. Extra usage (paid overage) cannot be seen in preflight: the adapter has no attestation gate like
  Pi's `overage_guard`. It records `rate_limit_event.isUsingOverage` when claude reports it, and a run that reports `true` is an audit **fail**
  (`funding.extra_usage`), as is an `apiKeySource` other than `none`.
- `harness/pi/routes/routes.json` still describes `claude-code-native` as not integrated.
- The adapter does not block claude's own network use (updates, telemetry endpoints, connectors); it only adds none and withholds API routes.
- The prompt goes on stdin; the transcript check (`prompt.unchanged`) is the proof it arrived unchanged.
