# FARO Keeper

Start a Beam, close the terminal, come back, see where it is, go on after a crash. You need Linux or macOS (Windows
through WSL), Python 3.11 or later, a local disk and one harness you are signed in to. Nothing else is installed. Graphs
and lenses: [LENS.md](LENS.md). FARO needs no particular model, plan or service: notification commands, runners and
adapters are yours.

## Four commands

Run them from the FARO folder. The example uses Claude Code; for another harness, change the ids in its graph.

```sh
python3 tools/keeper.py adapters                                     # what works here; calls no model
python3 tools/keeper.py start lens/examples/first-light/graph.json   # returns at once
python3 tools/keeper.py status                                       # all runs; status first-light for one
python3 tools/keeper.py up                                           # the Board, and whatever was cut off goes on
```

`?` in the `adapters` table means it cannot tell. A second `start` of the same graph makes `first-light-2`; `--name`
chooses the name and `--lens` another lens. `up` serves on `127.0.0.1:8765` (`--port`) and shows the runs `keeper.py`
keeps. It does nothing if the port is taken. What it does by itself is under [While `up` runs](#while-up-runs).

| Also | Does |
|---|---|
| `stop <run> [task]` | stops a run or one task; files and session are kept |
| `resume <run> [task ...]` | runs what is stopped, failed or unavailable again; a finished task stays |
| `status [run] --json` | the same for a program |
| `plan <folder> --out <graph>` | asks the orchestrator for a graph from a folder of notes, and starts nothing with it |
| `implement <beam folder>` | what the Board's Implement button does |

A run ends up in `$FARO_HOME/runs/<name>`: results in `tasks/<task>/out/`, the engine's messages in `keeper.log`.
`$FARO_HOME` is `~/.local/share/faro` (or `$XDG_DATA_HOME/faro`). Keep it outside the FARO checkout: a harness reads
instruction files from the folders above its own.

## While `up` runs

`up` looks at every run when it starts and then every 30 seconds:

- A run that was cut off (its engine or its machine went away) gets an engine again, and a finished plan gets its build.
  An engine that ends again before the run's `history.jsonl` got a new line is not started a third time; `up` says so
  once.
- A task that is `unavailable` for `sign_in` is resumed when the harness, having said you were signed out, says you are
  signed in. If it said "signed in" all along, nothing changed and the task would fail the same way. If it cannot tell,
  sign in and run `keeper.py resume <run>`.
- Runs you stopped, runs waiting for you and runs another engine holds are left alone.

`status` shows the reason a task could not work as one word (`quota`, `sign_in`, ...; see
[the runner contract](LENS.md#the-runner-contract)) and says when a task "started a new conversation" because the
earlier one could not be continued. `status <run> --json` carries the same as `why` and `continuation`, and the run's
`frozen_sha256`.

## What a harness can continue

| Built-in | Goes on in the earlier conversation with | Tells whether you are signed in | Names the quota reset |
|---|---|---|---|
| Claude Code | `--resume` | yes | yes |
| Pi | `--continue` in the task's session folder | no | no |
| Muse Code | `--session-id` | no | no |
| Grok CLI | `--resume` | no | no |
| Antigravity CLI | `--conversation` | no | no |

A conversation is continued only by the harness that held it, and only while the folder it began in is there. When the
harness no longer has it, the task starts a new one and says so. With your own adapter or runner, continuing is up to it.
Grok CLI works only in the folder it starts in, so it also starts a new one when the earlier session belongs to another
task. A Claude sign-in token (`CLAUDE_CODE_OAUTH_TOKEN`) is handed to Claude Code alone, among the built-ins.

## Data use

A run may forbid training on its material ([`data_use`](LENS.md)). The graph the orchestrator plans, and every question
to it, carry the same rule: `implement` takes it from the Beam's `run.json`, and a builder whose route is not verified
for it shows as `unavailable`. `plan <folder>` starts from notes and has no rule to take.

## Settings

`$FARO_HOME/keeper.json`. No file means these defaults; a field you leave out keeps its default.

```json
{"schema": "faro-keeper/1", "parallel": 4, "one_per_model": false, "wait_for_reset": false, "notify": null,
 "runner": null, "orchestrator": null, "builders": [], "adapters": {}}
```

| Field | Meaning |
|---|---|
| `parallel` | tasks at once; `null` for all that are ready |
| `one_per_model` | one model never runs two tasks at once |
| `wait_for_reset` | a task out of quota waits for the time the harness named, then goes on (only Claude Code names one) |
| `notify` | a command that gets one line as its last argument: a model is unavailable, a step waits for you, a run rests |
| `runner` | your own command for every task, instead of the built-in adapters |
| `orchestrator` | a roster id: plans, and says which failed tasks to run again |
| `builders` | the roster ids the orchestrator may give work to |
| `adapters` | per harness: `full_access` (true or false), `args` (extra words), `command` (your own adapter) |

Commands are lists of words, without a shell. Use absolute paths in them: they run from whatever folder the engine was
started in. `runner` counts for `keeper.py` only; `lens.py run` and `board.py` take `--runner`. The Implement button
needs `orchestrator` and `builders`. An engine reads the settings when it starts.

## Your own adapter

Any harness works. Save this as `my-adapter.py` and change `my-harness` to your program:

```python
#!/usr/bin/env python3
import json, subprocess, sys
from pathlib import Path

folder = Path(sys.argv[1])
task = json.loads((folder / "task.json").read_text())
brief = (folder / "brief.md").read_text()
done = subprocess.run(["my-harness", "--model", task["model"], brief], cwd=folder)
sys.exit(done.returncode)  # 0 done, 75 unavailable (quota or sign-in), else failed
```

Name it in `keeper.json`, and give its models roster ids in `roster/custom.json` (Git-ignored) with the same `harness`:

```json
{"adapters": {"My harness": {"command": ["python3", "/path/to/my-adapter.py"]}}}
```

```json
{"configs": [{"id": "mine:some-model:unset:none", "label": "Some model", "actual_model_id": "some-model",
              "harness": "My harness", "status": "available"}]}
```

Use that id in a graph's `assign`. Your adapter gets your whole environment, API keys included. What else it may read
and write is in [the runner contract](LENS.md#the-runner-contract).

## A local model as orchestrator

Through Pi, with any OpenAI-compatible server that can call tools (the model has to write files). Tell Pi about the
server in `~/.pi/agent/models.json`:

```json
{"providers": {"local": {"baseUrl": "http://localhost:11434/v1", "api": "openai-completions", "apiKey": "none",
                         "models": [{"id": "my-model"}]}}}
```

Add it to `roster/custom.json`, the model written `provider/model`:

```json
{"configs": [{"id": "pi:local/my-model:unset:none", "label": "My local model",
              "actual_model_id": "local/my-model", "harness": "Pi", "status": "available"}]}
```

and name it in `keeper.json`; the builders can be any other ids:

```json
{"orchestrator": "pi:local/my-model:unset:none",
 "builders": ["claude-code:claude-sonnet-5-6:medium:none"],
 "adapters": {"Pi": {"full_access": true}}}
```

Pi has no restricted mode, so this gives it your whole account: read [Access](#access-and-its-risk).

## Workers on other machines

`tools/keeper_ssh.py` is a runner that sends each task to another machine over SSH, one task per host at a time. The
machine that runs `keeper.py` is the orchestrator below; it needs Python 3.11, a FARO checkout and `ssh`, no harness. The
steps use the Pi coding agent with an OpenCode Go plan; `user@worker1` stands for your own machine.

**On each worker**

1. Python 3.11 or later, `git`, `curl`, `unzip`, and an SSH server.
2. The checkout, in the home folder: `git clone <FARO> faro`.
3. Node 22.19 or later, through [fnm](https://github.com/Schniz/fnm), then Pi:

   ```sh
   curl -fsSL https://fnm.vercel.app/install | bash
   exec bash
   fnm install --lts && fnm default lts-latest
   npm install -g @earendil-works/pi-coding-agent
   ```

4. A command sent over SSH does not get your shell's `PATH`. Put this at the **top** of `~/.bashrc`, above the lines
   that leave early in a shell that is not interactive:

   ```sh
   export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"
   ```

5. Sign in: `pi auth login opencode-go --api-key`, and paste your key. The key has to be saved this way: an
   `OPENCODE_API_KEY` in the environment is withheld from the harness.
6. The worker's own settings, `~/.local/share/faro/keeper.json` (make the folder with `mkdir -p`):

   ```json
   {"adapters": {"Pi": {"full_access": true}}}
   ```

   Pi has no restricted mode, so a task can do whatever that user can: use a machine you can lose.

**On the orchestrator**

1. A key that needs no passphrase, so that a service can use it, copied to every worker. `ssh-copy-id` also asks you to
   accept the worker's host key; `keeper_ssh.py` never asks, so it has to be known before the first task.

   ```sh
   ssh-keygen -t ed25519            # press Enter for no passphrase; skip if you have such a key
   ssh-copy-id user@worker1
   ssh -o BatchMode=yes user@worker1 'python3 --version && node --version && pi --version'
   ```

   The last line must print three versions without asking anything.
2. `~/.local/share/faro/keeper.json`, with `parallel` set to the number of workers:

   ```json
   {"parallel": 2,
    "runner": ["python3", "/home/you/faro/tools/keeper_ssh.py", "--hosts", "user@worker1,user@worker2",
               "--faro", "faro"]}
   ```

   `--faro` is the checkout on the workers; a relative one is from the worker's home folder. On a small ARM board with
   1 GB of memory, run one task per machine: list each board once.
3. A graph for Pi. Copy the example and change every `assign` to an id such as
   `pi:opencode-go/deepseek-v4.1-flash:high:none` (`roster/available.json` lists them):

   ```sh
   cp -r lens/examples/first-light ~/first-light
   "${EDITOR:-vi}" ~/first-light/graph.json
   python3 tools/keeper.py start ~/first-light/graph.json
   ```

4. The Board is reached from your own computer through SSH. Keep the same port at both ends; any other is refused.

   ```sh
   ssh -L 8765:127.0.0.1:8765 user@orchestrator     # then open http://127.0.0.1:8765
   ```

   `python3 tools/keeper.py up` runs on the orchestrator.

**A local model** needs `~/.pi/agent/models.json` ([below](#a-local-model-as-orchestrator)) on every worker, with a
`baseUrl` the worker can reach: a runner gets the orchestrator's tasks too, so no model runs on the orchestrator.

**When something drops.** A lost connection stops the harness; the files and the session stay on the worker. The task
shows `unavailable`; `resume` it and it goes back there. If the orchestrator loses power and the worker has not noticed,
the next start waits for the earlier harness to end instead of starting a second one. A worker that is gone for good
still holds its tasks' sessions: take it out of `--hosts`, delete the two files the task's reason names (`ssh-host` and
`session.json` in the task folder) and `resume`.

## Keep `up` running

As a systemd user service, in `~/.config/systemd/user/faro-keeper.service`. `%h` is your home folder; put the folder
of your harness in `PATH`, because a service does not get your shell's.

```ini
[Unit]
Description=FARO Keeper

[Service]
WorkingDirectory=%h/faro
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env python3 tools/keeper.py up
KillMode=process
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now faro-keeper
loginctl enable-linger          # so it also runs when you are not logged in
```

`KillMode=process` matters: without it, stopping the service kills every run's engine and harness.

In a container, from an image of your own with Python, your harness and a user `faro`:

```sh
docker run -d --init --user faro --network host -v faro-home:/home/faro -v "$PWD":/faro:ro -w /faro \
  <image> python3 tools/keeper.py up
```

`--init` collects ended processes. Run as a user that is not root. The volume holds the home folder, so runs and the
harness's sign-in stay. `--network host` (Linux) is needed because the Board listens on `127.0.0.1` only; a published
port does not reach it.

## Access and its risk

By default a harness may read and edit files, not run commands, so a builder cannot run tests. `"full_access": true`
lets it do whatever your user account can, with what it reads as its instructions: do that only in a container or on a
machine you can lose. FARO is not a sandbox. A graph from someone else is a set of prompts for your tools: read it with
`python3 tools/lens.py preview <graph>` first. Anyone who can use this machine can use the Board's buttons.

API-key variables are kept away from the built-in harnesses, so they use the plan you are signed in to, unless the
roster entry has `"cost_class": "api"`. If you allow paid extra usage at your provider, FARO cannot prevent it.

## When there is no quota or sign-in

The task shows `unavailable` with the reason, and work that does not depend on it goes on. Sign in with the harness's
own program, or wait for the quota, then `python3 tools/keeper.py resume <run>` (a renewed Claude Code sign-in is picked
up by `up`). Models and levels are never swapped
for others. A `failed` task is not retried by a restart either: `resume` it, or set an `orchestrator`.

## Limits

- Quota and sign-in are known only when a task starts. Nothing is ended for its time, turns or calls.
- One engine owns a run, on one machine. With your own `runner`, `stop` ends the local command; whether remote work
  ends too is up to that runner.
- Implement makes something new from accepted material. It does not change an existing repository or publish anything.
- Resuming a task does not redo later work that already went on without it.
- The Codex harness is not used: a `codex:` id, or an entry with a Codex harness, is `unavailable`.
