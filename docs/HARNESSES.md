# Harnesses

What FARO works with, and what each program can tell it.

## Keeper and Lens adapters

The built-in adapters in `tools/keeper_adapter.py`. Details: [Keeper](KEEPER.md), [the runner contract](LENS.md#the-runner-contract).

| Harness | Written against | Continues a session | Reports model / effort / usage |
|---|---|---|---|
| Claude Code | 2.1.358 | yes, `--resume` | yes / no / yes |
| Pi | 1.12.0 | yes, `--continue` | yes / no / yes |
| Muse Code | 1.5.5 | yes, `--session-id` | yes / no / yes |
| Grok CLI | 1.0.116 | yes, `--resume` | unknown / unknown / unknown |
| Antigravity CLI | 1.6.4 | yes, `--conversation` | yes / no / yes |
| Your own command | yours | up to your command | what your command writes |

- A run record carries the program's version only where its output names it: Muse Code and Pi report none.
- Muse Code prints the effort only on stderr, so it is recorded as unknown.
- Grok CLI works only in the folder it starts in: the vision is copied there, and a session begun for another task
  cannot be continued.

## Evidence adapters

The observation harnesses under `harness/`, which write sealed bundles the [second verifier](../harness/verify/README.md)
checks.

| Adapter | Written against | Continues a session | Reports model / effort / usage |
|---|---|---|---|
| [Pi](../harness/pi/README.md) | Pi 1.10.0 | yes, on a copy of the earlier session | yes / yes / yes |
| [Claude Code](../harness/claude-code/README.md) | published documentation, 2.1.x | yes, `--resume` | yes / only through its hooks / yes |
| [Codex](../harness/codex/README.md) | its documentation and source | no | yes / yes / yes, from its session file |

A value a harness does not report is recorded as unavailable, never as zero. The model and effort a harness reports are
its own account, not proof of what the provider ran ([rules](CONVENTIONS.md)). Keeper and Lens do not use Codex: a Codex
entry shows as unavailable there.
