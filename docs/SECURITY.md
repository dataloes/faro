# Security

## What should not enter Git

If you keep FARO or your experiments in Git, keep these out of it: credentials, keys, tokens and sign-in files; host names
and network addresses; account names; logs, evidence content and run data. A tool that needs such a value takes it at
run time from outside the repository.

**Evidence belongs outside the checkout.** Bundles hold the whole conversation, tool output and absolute paths. The
default evidence folder is under `$FARO_HOME` or your home's data folder; keep `--out` outside any repository.

## Two different checks

- **Commit hook** (`.githooks/`, turned on with `git config core.hooksPath .githooks`): it sees the files staged for a
  commit. It does not see history, commit messages, authors, untracked files, anything written by a run elsewhere, or a
  clone where the hook is not turned on.
- **Release scan**, run before anything is published:

  ```sh
  python3 scan/public_scan.py <folder> [--words FILE] [--assets FILE] [--git]
  ```

  It looks for key shapes, private addresses, hardware addresses, home paths, mail addresses, your own private words
  (`--words`, a file kept outside the repository), unlisted binary files and picture metadata; `--git` also checks authors,
  messages, refs and remotes, and leaves out files git ignores (a push never carries them). It never prints the matched text. A clean result means no known pattern was found, not that
  nothing private is there.

  FARO's own pictures are listed in `scan/assets.json` with their hash, licence and origin. The hook and `npm run scan`
  read that list; a picture that is changed or not listed is a finding.

A block is a stop: change the content.

## Visibility

FARO runs locally. The Board listens on `127.0.0.1` only and has no sign-in. `board.py build` writes files for your own web
server: whoever can reach them can read everything you published.

## Access boundaries for a lab

FARO is not a sandbox ([access and its risk](KEEPER.md#access-and-its-risk)). If you run participants you do not fully
trust, the isolation is yours to build:

- Participants have no route to the management side, other runs, the host or your own networks; each holds only its own
  run credential, delivered at launch and removed after.
- Credentials delivered to a run are the narrowest the route allows (an access token rather than a refresh token, so a run
  can never rotate or end your own sessions), live only inside the run, and never reach backup or evidence.
- Gallery and preview services are isolated from runs and from the evidence store's write side, and do not face the public
  internet unless you decide so.
- No participant, report or gallery receives another participant's output while a run is open.

A participant running as the same user as the controller can damage the evidence; it cannot do so unnoticed if you keep the
seal hash elsewhere ([verify a run](VERIFY.md)).

## The site layer

The values a lab needs (host and network plan, key and sign-in file locations, provider endpoints, install scripts, raw
evidence) stay outside this repository.
