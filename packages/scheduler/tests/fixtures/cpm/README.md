# External CPM and Monte Carlo corpus

Each directory is one case. `input.json` is a project document (`Project.from_json`),
`expected.json` holds the expected answers, and `source.md` says where they came from.

The rule of this corpus: **no expected value comes from TruePPM code.** Each one is worked
out by hand in `source.md` from the documented conventions, or cited from a schedule another
tool saved. If the engine disagrees with a case, check the arithmetic in `source.md`, then
treat the difference as a bug. Never copy the engine's answer into `expected.json`.

`tests/test_external_oracle.py` runs every case. Dates that MS Project itself computed and
saved are checked separately, from `tests/fixtures/msproject/`.
