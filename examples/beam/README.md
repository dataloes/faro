# A sample Beam, from freeze to verdict, without a model

Four seats (`amber`, `birch`, `cedar`, `dune`) get the hourly water levels of one harbour and predict the next day's high tides.

**Everything here is made up:** the harbour, the readings, the answers and the grades. `participant.mjs` stands in for the
`claude` program. It calls no model and no network. It picks its behaviour from the model name `sample-<seat>`, and `dune`
stops halfway in its first run.

    python3 tools/sample_beam.py [--out FOLDER]

Needs Node, Python 3 and Linux. The walk-through runs the real commands one after another in its own home folder:

1. `freeze.py make` and `start`: one brief and one starting folder for all four seats, and the owner's one start.
2. `faro-claude.mjs run` for each seat. `dune`'s first run is cut off, sealed with `finalise`, kept, and run again.
3. `verify.mjs --anchor` on every run. The cut-off run is reported as partial evidence: that is the right answer for it.
4. `freeze.py check`, then `check_completion.py`: `complete`, and a grade of `fail` does not change that.

It ends with the command that opens the result in the Lantern Room. `--out` must be empty or absent; the Beam folder here is
copied there and stays as it is.

The data use is `TRAINING_PERMITTED` because the data is made up. A real Beam leaves it out, and then only a route with a
verified no-training term may run.
