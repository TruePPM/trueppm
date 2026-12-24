# ADR-1573: Retire the Rust/WASM engine — one full engine (Python) and one advisory preview (TypeScript)

## Status

Accepted (2026-12-12, #4743), by the project owner. Option (b), retire the crate, with
the removal moved from the proposed 2027-01-11 to after the 0.5 tag, targeted at
2027-02-01, and the re-entry defect trigger set at three preview-versus-server defects
per release.

Open preview-versus-server defects: **four** as of 2026-12-24 (#5232, #5278, #5500,
#5502). A generated drag and resize differential (#5465) compares the preview with the
Python engine in CI, and its allow-list names a reason for every case that differs.

> **What is in effect now:** the decision, and the rule in Decision item 7 (no feature
> work in the crate; parity maintenance only so `main` stays green). **What takes
> effect at the removal merge request:** this ADR supersedes
> [ADR-0015](0015-wasm-cpm-engine.md) and
> [ADR-0371](0371-wasm-scheduler-typed-array-drag-result.md), replaces the "decide at
> 0.6 planning" clause both carry (#3366), and withdraws exception 2 of
> [ADR-0599](0599-api-first-boundary-scheduling-compute.md). Until that merge the crate,
> its `wasm:*` CI jobs and the conformance suite exist, and statements that describe
> them stay true. The measured performance figures below correct ADR-0015's
> performance rationale and are recorded there as a dated amendment.

## Context

#4743 asks for one of three answers about `packages/wasm-scheduler`: (a) commit to
parity as a permanent gate, (b) retire the crate, or (c) defer with a hard date. The
question has been open since 2026-09. #3366 answered it once with a freeze and a
decision date at 0.6 planning. Every scheduler item in the 0.5 hardening epic (#4749)
and the 0.6 engine work has a different scope depending on the answer.

A comment on #4743 (2026-12-12) recorded the first head-to-head measurement and
recommended a fourth, conditional answer: keep the crate only if it replaces the
TypeScript drag preview in 0.5 (#1777), otherwise retire it. This ADR tests that
recommendation against the repository and does not adopt it. The reasons are in
"Alternatives considered".

### There are three engines, and they are not the same size

| Engine | Where | Raw lines | Code lines | What it computes | Who runs it |
|---|---|---|---|---|---|
| Python | `packages/scheduler/src/trueppm_scheduler/engine/`, outside `montecarlo/` | 8,190, plus `models.py` (1,918); tests live in `packages/scheduler/tests` | 3,949 without docstrings, 6,529 with them; `models.py` adds 724 (1,369), where the Rust figure includes `models.rs` | Full CPM, floats, milestones, Monte Carlo, derivation | The API, the CLI, library users. The source of record |
| Rust | `packages/wasm-scheduler/src/` | 11,604, of which 5,386 (46%) are inline `#[cfg(test)]` modules; plus 1,206 in `tests/` | 3,654 | Full CPM from scratch: both passes, floats, per-task calendars, progress rules. No Monte Carlo, no summary rollup | Nothing. No file under `packages/web` or `packages/mobile` imports it |
| TypeScript | `packages/web/src/workers/cpmEngine.ts` (1,146) and `workingCalendar.ts` (241) | 1,387; tests in separate files | 670 | A forward pass over the downstream cone of the moved task, starting from the server's last computed dates | Every drag, resize and keyboard reschedule in the browser |

"Code lines" are lines that are not blank and not comment-only (`//`, `///`, `#`, or
inside `/* */`), with every Rust item under `#[cfg(test)]` removed by brace matching
that skips string and character literals. Rust doc comments count as comments, so the
like-for-like Python figure is the one without docstrings; both are given. Counted by a
script over the working tree on 2026-12-12, and recounted with the same script for the
second audit: 3,654 code lines and 5,386 inline-test lines, reproduced. The audit's own
counter gave 3,733 and 5,286, the same total with 100 lines moved from test to code.
Such counts differ by which `#[cfg(test)]` items a counter matches (`models.rs` carries
two test modules; stripping only the first per file gives 3,771 and 5,242). This ADR
keeps its method's figures; the ratios below move by about 2% across the three counts.

ADR-0015 sized the decision for "~300 LOC of CPM logic" and judged a Rust port to
have "the same maintenance cost" as a TypeScript one. Both statements are out of date.
Paired like for like, the Rust crate's code is about 0.8 times the Python engine code
it mirrors: with each side's model file included, 3,654 lines against 4,673 (the
engine's 3,949 plus `models.py`'s 724), a ratio of 0.78; with both model files left
out, 3,264 against 3,949 (0.83). `calendar.py` adds 29 Python code lines and moves
neither ratio. Either way the crate is more than ten times ADR-0015's estimate. It is
not larger than the Python code: its raw size is inflated by inline tests. The
TypeScript engine's code is about a fifth of the Rust crate's (5.5 times smaller; 8.4
times raw), because it mirrors much less.

The two client engines also differ in kind, and the difference decides more than their
speed does:

- **The TypeScript engine is a perturbation of the server's answer.** A task outside
  the moved cone keeps the server's dates, whatever server feature produced them.
  Inside the cone it re-derives dates from links, the project's composed calendar,
  `planned_start` and the ADR-0132 progress floors.
- **The Rust engine recomputes the whole project from its inputs.** It is right only
  when it has every input the server had and implements every rule the server applied.
  Its session reports each row whose output differs from the session input (#4101), so
  a server value it cannot reproduce is reported as moved on every frame.

### What the Rust engine cannot see today

Three steps of the server's recompute sit in the API, outside the shared project
document, so an on-device recompute does not get them from the contract (verified in
`apps/scheduling/services.py` and `tasks.py`):

- summary structure: `children_map` is built from `wbs_path` and applied by
  `apply_summary_rollups`; it is not a field of `Project.to_dict()`, the Rust model
  rejects unknown fields, and no fixture has a WBS (#4171, #5007, and the 2026-11
  correction in ADR-0599);
- the status date, which the API resolves (`resolve_cpm_status_date`) and a client
  would have to resolve the same way;
- the program-scoped pass (`recalculate_program_schedule`), which schedules linked
  projects together.

#4171 closes the first. It is one instance of a class: any rule the API applies around
`schedule()` is invisible to a from-scratch client engine until it is moved into the
contract and ported.

### Measured on 2026-12-12

All figures are single runs on one Apple-silicon laptop under Node 24 and Python 3.12.
The issue comment's run and this ADR's replication used the same `chain` and `mixed`
networks from `packages/scheduler/tests/benchmarks/bench_engine.py`.

| 5,000 tasks | Issue comment | Replication for this ADR |
|---|---|---|
| Python `schedule()`, chain / mixed | 90.0 / 163.0 ms | 47.4 / 75.0 ms |
| WASM `computeSchedule`, chain / mixed | 43.8 / 37.4 ms | 23.3 / 26.4 ms |
| Python-to-WASM ratio, chain / mixed | 2.1x / 4.4x | 2.0x / 2.8x |
| WASM stateless `incrementalUpdate` | 33.7 / 37.4 ms | 23.8 / 24.3 ms |
| WASM session build | about 20 ms | 19.9 / 16.1 ms |
| WASM session frame, JSON output | 12.7 / 14.5 ms | 8.9 / 8.9 ms |
| WASM session frame, typed arrays | 3.5 / 6.5 ms | 2.2 / 4.2 ms |
| Rows returned per typed frame | not recorded | 5,000 / 2,427 |
| TypeScript engine frame, prepared once | 6.7 / 6.5 ms | not replicated |

How far to trust them:

- **Absolute times moved by about 2x between two runs on the same day.** They depend
  on machine load. The ratios are steadier: WASM is 2 to 3 times faster than Python on
  a full recompute at this size (2 to 5 in the comment's run), not the "10-100x"
  ADR-0015 cites.
- **#5338 did not close the gap.** As of 2026-12-12 morning, before #5338 measured, it
  expected 2 to 3x from rewriting the two Python hot spots. It then measured at most
  about 9% on `mixed` and nothing measurable on `chain`, and it was not merged: the 2x
  target cannot be reached through free float. The full-recompute gap therefore stays
  about 2 to 3x on a like-for-like run, and no Python speedup is claimed anywhere.
- **The stateless `incrementalUpdate` is a full recompute** (23.8 ms against 23.3 ms).
- **A frame is not proportional to the edit** (#5339). A one-day slip of a zero-float
  task in the middle of the chain returns all 5,000 rows, because every upstream task
  gains float and leaves the critical path. That is correct. No row outside the
  downstream cone moves a bar.
- **The TypeScript engine's 6.5 to 6.7 ms is the comment's figure.** It is inside the
  33 ms frame budget with about 5x headroom. No end-to-end drag latency has been
  measured in a browser for either engine.

The WASM artifact, built for this ADR with `wasm-pack build --release --target web`
(wasm-pack 0.13.1, `wasm-opt` applied):

| | Measured | ADR-0015 target |
|---|---|---|
| `.wasm` raw | 336,127 bytes | |
| `.wasm` gzip -9 / brotli | 144,437 / 118,916 bytes | under 80 KB gzip: missed by 1.8x |
| JS glue raw / gzip | 31,649 / 7,382 bytes | |
| Compile and instantiate, Node 24, synchronous | 0.5 ms | under 20 ms: met in Node, unmeasured in a browser |
| Full recompute, 5,000 tasks | 23 to 44 ms | under 50 ms: met |
| Incremental, 5,000 tasks | 2.2 to 6.5 ms, typed session only | under 10 ms: met by one of four entry points |

### What parity has cost

Counts are non-merge commits on `origin/main` from 2026-06-01 to 2026-12-12
(`git log --since=2026-06-01 --until=2026-12-13 --no-merges origin/main -- <path>`,
sets intersected with `comm` on sorted SHAs); "churn" is insertions plus deletions from
`git show --numstat`. Rust churn inside `#[cfg(test)]` modules is separated by
classifying each `-U0` hunk line against the test-module ranges of the file's version
before and after the commit. Churn is a proxy for effort, not a measure of it. Python
source churn includes docstrings.

| Measure | Value |
|---|---|
| Commits touching `packages/scheduler/src` | 347 |
| Of those, also touching `packages/wasm-scheduler/src` | 98 (28%) |
| Commits touching the Rust source but not the Python source | 43, of which 8 are docs or chore |
| In the 98 shared commits, source without tests: Python / Rust outside `#[cfg(test)]` | 10,033 / 5,688 lines (0.57 Rust lines per Python line) |
| In the 98 shared commits, tests on both sides: Python source plus `packages/scheduler/tests` / Rust source (inline tests included) plus `tests/` | 26,160 / 8,942 lines (0.34) |
| In the 98 shared commits, the shared fixtures (counted on neither side) | 13,256 lines |
| Total source churn, Python / Rust (Rust split: outside / inside `#[cfg(test)]`) | 50,612 / 15,714 lines (10,019 / 5,697) |
| Commits touching `cpmEngine.ts` | 35; 18 also touched the Python source, 16 of them among the 98 |
| TypeScript engine churn (`cpmEngine.ts`, `workingCalendar.ts`; tests are separate files) | 1,824 lines |
| Since the freeze (2026-11-16 on): Python `engine/` / Rust source / `cpmEngine.ts` commits | 49 / 29 / 8 |
| The 29 post-freeze Rust commits without docs and chore / also without the two-commit `chrono` replacement | 23 / 21 |

Mixing the two sides (Rust source with its inline tests against Python source without
its tests) gives 0.87; that comparison is not like for like and is not used here.

Three readings:

1. **A change to a date rule costs about 1.6 times its Python engine code** (1.3 times
   counting each side's tests). When a commit changed both engines, the Rust engine
   code changed was 57% of the Python source changed, and 34% once both sides' tests
   are counted: the Python side carries most of the test churn, and the Rust side's
   behavioral tests are mostly the shared fixtures. It is a recurring cost on every
   date-rule change, not a doubling.
2. **The freeze did not stop the cost.** #3366 froze feature work and kept parity
   maintenance. In the four weeks since, the Rust source took 29 commits against 49 on
   the Python engine; 23 without docs and chore, 21 without the one-off `chrono`
   replacement either. Most follow a burst of Python milestone and link-rule fixes
   (#4883, #5182 and the milestone hand-back work), so the rate is that burst's, not a
   steady state. Deferring again buys no information the decision needs.
3. **The TypeScript mirror costs about a fifth of the Rust one** (1,824 lines of churn
   against 10,019 Rust lines outside tests; an eighth against the raw 15,714), because
   it mirrors much less.

The 43 Rust-only commits are not only toolchain and dependency work. They include
parity features (progress-aware scheduling, per-task calendars), validation hardening
of the crate's own entry points, the resident session and typed-array path,
refactors, tests, and 8 docs or chore commits.

### What conformance buys

`wasm:test` and the Python-side `scheduler:snapshot-regression`
(`tests/test_wasm_conformance.py`) hold both engines to the snapshots in
`packages/wasm-scheduler/fixtures/expected/` (113 scenario fixtures beside a
`PROVENANCE.json` index, and 113 snapshots of about 520 KB; the whole `fixtures/` tree,
with the invalid-input, parse-reject, cycle and oracle sets, is 305 files and 2.2 MB;
the published report counts 590 parity cases). The snapshots are generated by
the Python engine. The gate therefore proves the two engines agree. It does not prove
either is right, it cannot see a wrong rule ported faithfully, and it is structurally
blind to everything in "What the Rust engine cannot see today". The epic already says
this and builds an independent oracle (#3988, #4239) for correctness.

The TypeScript engine reads the same fixtures
(`cpmEngine.conformance.test.ts`): 23 are asserted, forward pass only, and the other
90 are classified out of scope, each with a reason. The largest excluded groups need
actuals or a status date threaded through the test adapter (about
30) or per-task calendars (about 17). #5232 is a rule in that gap.

### Offline and mobile

- ADR-0599 exception 2 promises on-device recompute "future — mobile, #1777", with the
  Rust engine as the planned mechanism.
- Native mobile left the roadmap on 2026-09-16 (#3834). `packages/mobile` is a
  navigation scaffold at version `0.0.0` with no native project and no data layer.
  ADR-0015's open question (does Hermes run the crate's WASM, or is the path
  `cargo-ndk` and JSI) was never answered; no spike was run.
- The offline surface that is designed for the PWA is
  [ADR-1465](1465-web-offline-schedule-outbox.md) (Proposed): queued schedule edits
  show dates from `cpmEngine.ts`, labeled "≈ preview", and the server recompute wins on
  replay. It does not use the Rust engine.

So no scheduled surface consumes an on-device full recompute.

## Decision

**Option (b): retire the Rust/WASM engine.** TruePPM has one full scheduling engine,
the Python `trueppm-scheduler`, and one client-side engine, the TypeScript preview.

1. **Python is the only engine that computes a schedule.** Monte Carlo, derivation,
   leveling, constraints, sub-day and effort land in Python only.
2. **`cpmEngine.ts` is the only client-side scheduling code, and its scope is fixed.**
   It stays a forward-pass perturbation of the server's dates over the moved cone. It
   does not gain a backward pass, floats, or a from-scratch mode. Its results are never
   persisted, exported or sent to the server (ADR-0599 exception 1).
3. **The preview's rule replaces the parity rule.** A change to a date rule must update
   `cpmEngine.ts` when the rule can change the early dates of a task inside a moved
   cone, and must add or reclassify a fixture in `cpmEngine.conformance.test.ts` in the
   same merge request. Everything else needs no client change. **This rule is enforced
   by review, not by a gate.** The ratchet in `cpmEngine.conformance.test.ts` (the
   "classifies every shared fixture" case, about line 437) reads fixture names, not
   contents: it fails only when a new fixture file is left unclassified. A changed
   expected output in one of the 90 out-of-scope fixtures, or a rule change that moves
   cone dates only in fixtures already out of scope, passes it silently. The Rust gate
   it replaces compared every snapshot mechanically; this one relies on the author and
   reviewer recognizing a cone-date rule.
4. **The crate is removed under a tag.** Tag `pre-wasm-removal-<date>`, then delete
   `packages/wasm-scheduler`, the `wasm:check` job and its image. This is the mechanism
   ADR-0015's status note already names. No archived repository: the tag preserves the
   code, and a repository implies someone maintains it.
5. **The fixture corpus stays and moves to `packages/scheduler/`.** It is the published
   conformance corpus, the input to `scheduler:snapshot-regression`, and the input to
   the TypeScript conformance test. It outlives the crate.
6. **ADR-0599 exception 2 is withdrawn, not re-pointed.** There is no on-device
   from-scratch recompute. A client with no network shows the same advisory preview as
   a client mid-drag (ADR-1465), and the server reconciles on reconnect. Exception 2
   folds into exception 1.
7. **Rule from Acceptance (2026-12-12) until the removal merges:** no feature work in
   the crate, and parity maintenance continues only so `main` stays green. The removal
   is the first scheduler merge request after the 0.5 tag.

### Dates

| Date | What |
|---|---|
| 2026-12-12 | Accepted by the project owner. The ADR proposed removal on 2027-01-11, one week before 0.5's tag window; the owner moved it to after the tag so that 0.5 takes no removal risk. The cost of that choice is carried parity maintenance until then (about five Rust commits a week at the post-freeze rate without docs and chore, 21 to 23 in four weeks, for as long as the Python milestone-rule burst lasts) |
| After the 0.5 tag, targeted 2027-02-01 | Removal merged, as the first scheduler merge request after the tag (0.5's tag window is Jan 18 – Feb 1, 2027). No 0.5 or 0.6 engine item starts Rust work before or after it |

### Re-entry: what brings a client-side full engine back

A full engine in the client is reconsidered when one of these is reported by a real
user or scheduled on the roadmap, and not before:

- a native app returns to a numbered release (#3834's own condition) with offline
  schedule editing in scope;
- a user names an offline or in-browser scheduling workflow the "≈ preview" cannot
  serve;
- a browser measurement shows the TypeScript preview over the 33 ms frame budget on a
  project inside the published task envelope;
- preview-versus-server defects (the #5232 class: the preview shows a cone date the
  server contradicts on commit) exceed three per release (the number the project owner set on
  Acceptance; it is a judgment, not a measured finding). The Status section carries
  the count of open ones; whether that count meets this trigger is the project owner's
  call, since #5500 is a server-side rule and #5502 an inferred date rather than a
  known wrong one;
- 0.6 planning finds that honoring constraints (#3345), sub-day scheduling (#1838),
  effort (#1835) and leveling (#1442) inside the moved cone turns `cpmEngine.ts` into a
  calendar-aware, sub-day forward engine with constraint floors and ceilings. Each of
  those changes dates inside the cone, so decision item 3 puts each in the preview.
  That outcome would be a third full-ish mirror, held by weaker conformance (23
  asserted fixtures and a review-enforced rule) than the gate this ADR removes. If it
  is the shape of the 0.6 work, (b) is the wrong call, and the choice reopens before
  the 0.6 engine items start.

The choice then is among restoring the crate from the tag, Pyodide, and a server round
trip. The entry test for a restored or new engine is the fixture corpus as it stands
that day, including WBS fixtures (#4171). The cost of restoring is the parity work
skipped in between; it is paid only if the need arrives.

## Cost model

Per feature, by kind of change. "Engine code" is the scheduler-package part of a
feature, not the API, web or docs work around it.

| Kind of change | Today (three engines) | (b) Retire | Keep and wire into the preview (#1777) |
|---|---|---|---|
| Changes a computed date or float (constraints, sub-day, effort, calendar and progress rules) | Python, plus about 0.6x again in Rust engine code (0.3x counting both sides' tests), plus TypeScript in about 1 commit in 6 | Python, plus TypeScript when the rule reaches a moved cone | Python, plus about 0.6x again in Rust engine code, and the feature cannot ship until the Rust half does |
| Monte Carlo, derivation, calibration | Python only | Python only | Python only |
| Leveling (#1442) | Python; Rust parity tracked for 0.7 (#2627) | Python only; the preview shows leveled dates outside the cone | Python and Rust before the preview is correct on a leveled plan |
| Rust-only work (the crate's own API and validation, the session, refactors, parity features, tests, docs) | about 7 commits a month (43 in six months; about 5.5 without docs and chore) | none | the same, more while #1777 is built |
| One-time cost | none | one removal merge request and the docs edits listed below | #4171 in both engines; a duration setter and a bar-moved flag on the session; a client-side builder for the full project document; the `.wasm` built in CI and consumed by `web:build`; `'wasm-unsafe-eval'` added to `script-src` everywhere the SPA's policy is set (the chart's `packages/helm/templates/web/configmap.yaml` and its `web.securityHeaders.contentSecurityPolicy` value in `values.yaml`, the image's own `packages/web/nginx.conf`, the Compose `nginx/*.conf.template` files), with a security review of that policy change; the preview-only rules of `cpmEngine.ts` redesigned for a from-scratch engine; every drag spec re-verified |

Both (b) and "keep and wire" end with two engines. They are not the same cost, because
the second engine in (b) is 670 lines of code (1,387 raw) that mirror the forward pass,
and the second engine in "keep and wire" is 3,654 lines of code (11,604 raw with its
inline tests) that mirror everything.

## Consequences for the blocked issues

One line per item: what it ships in.

| Item | (b) Retire (this ADR) | (a) Commit to parity | Keep only if wired (#1777 in 0.5) | (c) Defer again |
|---|---|---|---|---|
| #4230 benchmark suite (closed) | Python. No change | Python, plus a Rust column | Python, plus the typed-session frame time | Python |
| #3988 / #4239 independent CPM oracle | Python. `oracle_conformance.rs` and `examples/oracle_runner.rs` go with the crate | Python and Rust | Python and Rust | Python and Rust, as today |
| #3345 constraint types (decision in 0.5) | Python. TypeScript honors the new floors and ceilings of tasks in a moved cone | Python, Rust, and TypeScript | Python and Rust. Blocks the preview until ported | Python; Rust excluded by a skip list that grows |
| #4745 MS Project / P6 date conformance (0.6) | Python. A date-rule change follows decision item 3 | Python and Rust for every rule it changes | Python and Rust | Python; Rust falls behind |
| #4746 derivation delta for a proposed change | Python | Python | Python | Python |
| #1833 / #1836 agent as resource, the non-human profile | Python and API. As scoped on the roadmap, the 0.5 seam changes no computed date | Python and API | Python and API | Python and API |
| #1838 sub-day scheduling (0.6) | Python. TypeScript steps the moved cone in the new unit. #1219 closes as not planned, and #1838's title ("…in Python + WASM engines (lockstep)") is retitled | Python and Rust (#1219, milestoned 0.7 today, has to move to 0.6) | Python and Rust (#1219 in 0.6, release-blocking) | Python; #1219 undecided |
| #1835 effort and duration split (0.6) | Python. TypeScript only if a cone date depends on it. Its "dual-engine" framing on the roadmap is rescoped | Python and Rust | Python and Rust | Python |
| #1442 leveling (0.6) | Python. #2627 closes as not planned | Python, Rust at 0.7 (#2627) | Python and Rust before the preview is right on a leveled plan | Python |
| #4171 summary structure in the contract | Python and API only: one optional `Project` field and WBS fixtures. The Rust bullet is dropped. #5007 closes as a duplicate | Python and Rust | Python and Rust. The hard prerequisite | Python; Rust rejects the field |
| #4809 P50/P80 cost from the Monte Carlo (0.5, `release::committed`) | Python only. Its "both engines" scope and `wasm:conformance` criterion drop; the hand-computed fixture runs against the Python engine | Cannot ship as written: the crate has no Monte Carlo, so it needs a Rust sampler first or a rescope to Python | Python only, rescoped the same way: the preview runs no Monte Carlo | Python only, rescoped; the "both engines" criterion cannot be met under any option without porting Monte Carlo |
| #1777 (0.5, `release::committed`; titled "…the WASM session replaces cpmEngine.ts in the drag preview, or the crate retires") | Completed by the removal merge request, which is one of the two outcomes its title names. Its carried #4101 test line (float on an upstream row during a drag) is dropped | Still committed 0.5 work: the wiring half of (a). Without it, (a) keeps three engines | The work itself, already committed to 0.5 | Stays committed to 0.5 with no decision behind it |
| #2634 publish the crate to npm | Closes as not planned | Decide separately | Decide separately | Stays open |
| #5232, #5278 preview defects | Fixed in `cpmEngine.ts`; #5232 adds a fixture to the TypeScript conformance scope | Fixed in `cpmEngine.ts` | #5232 disappears with `cpmEngine.ts`; #5278 is partly a server rule and remains | Fixed in `cpmEngine.ts` |
| #5338 (measured, not merged), #5340 stage timing | Unchanged | Unchanged | Unchanged | Unchanged |
| #5339 session delta (0.5, `release::committed`) and MR !3783, which documents it | Moot: the session goes with the crate. The finding stays valid for the record | Merged | Merged; the bar-moved flag in exit criterion 2 builds on it | Merged |

## Alternatives considered

### Keep the crate only if it replaces `cpmEngine.ts` in 0.5 (the #4743 comment's recommendation)

The strongest case against this ADR. It ends hand-mirroring in TypeScript, where #5232
came from. It gives the preview the server's backward pass, so float and criticality
update while dragging, which a scheduling-first product can show and the TypeScript
engine cannot. The crate is at its peak value now: conformance-green today, and every
week after removal makes it more expensive to bring back. MR !3783 (unmerged) documents
the session's delta for #5339 and finds it correct. It is also already committed work:
#1777 is `release::committed` in 0.5, and its title names exactly this choice ("the
WASM session replaces cpmEngine.ts in the drag preview, or the crate retires"). Choosing
it adds no new scope to 0.5; choosing (b) completes #1777 by its other outcome.

Rejected because the comment's premise, that offline recompute and a full-fidelity
preview then come "for free", does not hold in the repository:

- **A from-scratch engine in the client needs every server input.** #4171 is the known
  hole; the status date and the program-scoped pass are two more. Each future rule the
  API applies around `schedule()` reopens it.
- **Every later date feature becomes release-blocking in Rust.** Constraints, sub-day,
  effort and leveling are the whole 0.6 engine plan. With the TypeScript engine, a task
  outside the moved cone keeps the server's date under any of them. With the Rust
  session, a task the crate cannot reproduce is returned as moved on every frame.
- **The session cannot do what the preview does today.** It has one mutator,
  `setTaskStart`. A resize is a per-frame gesture and needs a duration setter. A
  consumer needs to tell "a bar moved" from "float changed" (#5339), which the delta
  does not carry.
- **`cpmEngine.ts` has rules the server engine deliberately lacks.** The data-date
  floor applies to the dragged task only, so a stale schedule's catch-up shift is not
  attributed to the drag (ADR-0752 §7). A from-scratch engine applies it to every task.
- **The shipped CSP blocks it.** Every `Content-Security-Policy` the web tier emits is
  `script-src 'self'`: each `add_header` in the chart's
  `packages/helm/templates/web/configmap.yaml` (including the one rendered from the
  operator-overridable `web.securityHeaders.contentSecurityPolicy` in `values.yaml`),
  the image's own `packages/web/nginx.conf` (line 93 on) and the Compose
  `nginx/*.conf.template` files. Django's `core/csp.py` sets a policy only on API
  responses, which never run the bundle. Current browsers refuse to compile WebAssembly
  under such a policy unless it also carries `'wasm-unsafe-eval'` (browser behavior,
  not tested against the chart here). Because the policy is a configuration value, this
  is a policy change and its security review, not an impossibility; self-hosters with
  their own proxy policy must change it too.
- **The artifact is 144 KB gzip**, against a TypeScript engine of a few kilobytes, and
  the crate's CI output is not passed to `web:build` today.
- **It is the less reversible choice.** Once `cpmEngine.ts` is deleted, going back
  means writing a preview engine again.

If this alternative is chosen instead, it needs exit criteria and a fallback. All of
these by the removal date (after the 0.5 tag, targeted 2027-02-01), or the crate is
retired as in this ADR. The criteria were written against the earlier 2027-01-11 date
and are kept as the test the rejected alternative would have had to pass:

1. #4171 merged with at least three WBS fixtures passing in both engines.
2. The session exposes a duration setter and marks rows whose bar moved.
3. Drag, resize, keyboard reschedule and the pull-to-commit prompt run on the typed
   session, and `cpmEngine.ts` is deleted.
4. The chart ships `'wasm-unsafe-eval'` and the upgrade notes say so.
5. The `.wasm` is built in CI, consumed by `web:build`, and held under a stated size
   budget.
6. A browser measurement shows p95 frame time at or under 33 ms on 5,000 tasks.
7. The stateless `incrementalUpdate` is removed and only the typed session ships.

The proposal's date, 2027-01-11, was one week before 0.5's tag window and left about
three working weeks across the holidays for seven criteria, which is tight for committed
0.5 work. The owner accepted (b) and moved the removal to after the tag, which is also
the fairer end date for this test: if keep-and-wire were chosen, its criteria would be
judged at the end of the window, with removal as the first merge request of 0.6 if it
failed. Accepting (b) means no one is running that test.

### (a) Commit: parity as a permanent gate, portability as a differentiator

Its strongest argument is the engine-as-library story: a CPM engine that runs in a
browser, at the edge or in an MCP client with no Python. Rejected because no client,
user report or scheduled roadmap item asks for it (#2634 is an unscheduled stretch
question), and it keeps three engines unless #1777 also lands.

### (c) Defer with a hard date

Its strongest argument is that #5340's stage timing is still open (#5338 has finished
measuring and delivered no speedup). Rejected because
neither measurement bears on the cost, the offline answer or the preview design, and
because the last deferral (#3366) cost 29 Rust commits in four weeks (21 without docs,
chore and the one-off `chrono` replacement) while deciding nothing. A rule that no 0.5 feature lands in the crate also contradicts parity
maintenance the first time a feature adds a fixture.

### Freeze in place and stop parity, with a date

A variant the second audit found was not weighed on its own: leave the crate in the tree,
take `wasm:test` off the merge gate, and set a date to decide. Its strongest argument
is that it stops the parity cost at once, keeps the code buildable for anyone who wants
it back, and defers the irreversible step until 0.6 planning shows whether the preview
grows (the last re-entry condition above). Not adopted here, though it is closer to (b)
than (c) is: an ungated crate drifts from the first date-rule change, so on the decision
date it is neither conformant nor cheaper to restore than the tag, while its CI image,
`cargo-deny` gate, release-script bump and docs keep costing. The tag preserves the
same code without those. If the user weighs reversibility above that upkeep, this is
the option to pick instead of (b).

### Pyodide for on-device recompute

Exact parity with no second codebase. ADR-0015 put it at about 10 MB and a 2 to 5 s
cold start; neither figure was re-measured here. It remains a re-entry option, not a
0.5 decision.

### Grow `cpmEngine.ts` into a full engine

Rejected. It rebuilds the Rust mirror in another language and discards the property
that keeps the preview cheap: it starts from the server's answer.

## Consequences

**Positive**

- A date-rule change is written once, plus a bounded TypeScript check.
- 0.6's engine plan (constraints, sub-day, effort, leveling) has one implementation
  target each. #1219 and #2627 leave the tracker.
- The Rust toolchain, `ci-wasm` image, `cargo-deny` gate and `wasm:check` job go.
- The docs stop describing a second engine no client runs.

**Negative**

- The preview stays an estimate. Float and criticality do not update during a drag,
  and a rule the TypeScript engine lacks shows as a bar that settles after the drop.
  Defects of the #5232 kind will recur and are fixed one at a time; the re-entry list
  counts them, and the update rule that should catch them is enforced by review only.
- The second implementation was an incidental cross-check on the Python engine. The
  independent oracle is the replacement, and it is two issues, both open in 0.5. #3988
  (`release::committed`) carries "establish an independent mathematical oracle" as the
  second, load-bearing item beside decomposing the engine, so part of the replacement
  is already committed work. #4239 (the external fixture corpus) is
  `release::stretch`. Retiring the crate raises the priority of the stretch half.
  What the cross-check caught, bounded: of the 105 `fix` commits on the Python source
  in all of `origin/main`'s history whose message mentions conformance, divergence,
  cross-engine, parity or both engines
  (`git log --no-merges -i -E --grep='conformance|divergen|cross-engine|parity|both engines' origin/main -- packages/scheduler/src`),
  the messages were searched for wording that the Rust engine or a divergence exposed
  the defect, and the hits were read. Three commits change Python because the Rust
  engine already behaved differently: 9a0703bc1 (#1817, Python silently kept only the
  last of duplicate dependency edges; #1818, Python floored fractional durations and
  lags, and a fractional lag could put a late date before an early date), 3764caa10
  (#1862: duplicate JSON keys, loosely typed reserved fields, sub-microsecond
  durations) and 24b476b8e (an explicit `percent_complete` null). That is about six
  Python defects, all at the input boundary and all fixed by rejecting the input in
  both engines; only #1818 changed a computed date. No recorded message says a Python
  date rule on valid input was found wrong by a Rust divergence. The count cannot see a
  defect found by divergence whose message does not say so, nor a rule a porter got
  right on the Python side because re-reading it for the port made it questionable;
  the #1817-#1826 batch came from an audit reading both engines, not from the suite
  failing. What the user has to believe instead of a number: the recorded value of the
  cross-check is input-contract alignment, and its value as a date-rule check was
  already limited because the snapshots are generated by Python.
- "A native app remains cheap to start later" (the roadmap's 2026-09-16 note) is weaker:
  the sync protocol stays, the engine does not.
- `architecture/testing-another-implementation` loses its worked second implementation.
  The corpus and the page stay.
- Bringing the crate back costs the parity work skipped since the tag.

**How much the cost argument carries.** An independent audit of this ADR's first draft
found its cost ledger overstated the Rust side, and the corrected figures above weaken
that argument: the Rust half of a date-rule change is 0.57 of the Python source changed
(0.34 with both sides' tests), not 0.87; the crate's code is about 0.8 times the
Python engine's paired like for like (0.78 with model files, 0.83 without), not larger;
and the post-freeze rate is a burst of milestone-rule
fixes, not a steady state. Parity is a real recurring cost, but a moderate one. The
verdict does not rest on it. The structural arguments are unchanged by the recount:
the shipped CSP must change before any WASM runs; the session cannot resize and cannot
tell a moved bar from changed float; summary structure, the status date and the
program-scoped pass are API-layer inputs a from-scratch engine must be given; and every
date feature becomes one more thing to port, gate and later restore. A reader who
weighs cost as the main reason should weigh this ADR less than its first draft asked.

## Implementation notes

- P3M layer: Programs and Projects. OSS. No API change, no migration.
- **Nothing is removed by this ADR's merge request.** The ADR file was added in !3784, and this
  Acceptance merge request records Acceptance, marks ADR-0015, ADR-0371 and ADR-0599 as superseded or amended effective
  at the removal merge request, and states the decision in future tense in the
  published docs.

**The removal merge request (after the 0.5 tag) touches:**

The denominator is a grep, not the list below. Run on the removal branch before push:

```bash
git grep -il -E 'wasm-scheduler|wasm:check|wasm:test|ci-wasm|rust/wasm|wasm engine|wasm scheduler' \
  -- . ':!packages/wasm-scheduler' ':!docs/adr'
```

On 2026-12-12 it returned 62 files. Each is edited or named in the MR as deliberately
left (`CHANGELOG.md` and `packages/scheduler/CHANGELOG.md` are history and stay). Then
read once the wider net, `git grep -il -E 'wasm|rust engine|webassembly'` with the same
excludes (98 files that day; it adds lockfiles, CSP and unrelated hits, and prose such
as `overview/how-this-was-built.md` that names "a Rust engine compiled to
WebAssembly"). The list names what the grep returned and what is easy to miss:

- **Release-path code that runs only at tag time.** `scripts/release.sh` bumps
  `packages/wasm-scheduler/Cargo.toml` and `Cargo.lock` to the release version (about
  lines 726-746) and stages both (about 1049-1050). No MR pipeline runs that code, so
  deleting the crate without editing it passes every gate and breaks the first release
  cut after the removal. The removal MR edits it, and `.claude/skills/release/SKILL.md`
  with it.
- Scripts and CI helpers: `scripts/check-package-licenses.sh`,
  `scripts/osv-merged-lockfiles.sh`, `scripts/check-prepush-parity.sh`,
  `scripts/check-api-engine-boundary.py`, `scripts/ci/step.sh`,
  `scripts/tests/check-enterprise-imports.test.sh`, and
  `.gitlab/ci-images/wasm.Dockerfile`.
- The scheduler package beyond the conformance test: `packages/scheduler/pyproject.toml`
  (the mutmut exclusion of `test_wasm_conformance`, about lines 183-194),
  `packages/scheduler/CONTRIBUTING.md`, `packages/scheduler/scripts/conformance_mutation.sh`,
  six tests that read the fixture path (`test_cpm_oracle`, `test_contract_fuzz`,
  `test_project_schema`, `test_result_stability`, `test_sf_from_work`,
  `test_standalone_collection`), `tests/oracle/reference_cpm.py`, and the engine source
  comments that name the Rust engine.
- Harness and maintainer docs: `docs/harness/api-engine-boundary.md`,
  `docs/harness/conformance-mutation.md`, `docs/maintainers/security-release-cadence.md`,
  `.claude/skills/fix-mr/SKILL.md` and `.claude/skills/enterprise-check/SKILL.md`.
- Web code: the comment in `WorkspaceGeneralPage.tsx` (about line 532) and its test,
  and the `cpmEngine.ts` header (line 11), which calls `wasm-scheduler/src/forward.rs`
  one of "the two server engines".
- `packages/api/Dockerfile` (about line 249), whose comment says the compiled crate is
  "in the web bundle"; that is already false.
- `packages/wasm-scheduler/` (deleted after the tag), with `fixtures/` moved under
  `packages/scheduler/`; `packages/scheduler/tests/test_wasm_conformance.py` renamed
  for what it is; the fixture path in `cpmEngine.conformance.test.ts`,
  `scripts/package-conformance-corpus.sh` and `scripts/gen-scheduler-conformance-report.py`.
- `.gitlab-ci.yml` and `.gitlab/ci/scheduler.yml`: `wasm:check`, `.rules-wasm`, the `Cargo.lock` / `Cargo.toml` path
  rules, the fixture paths in the web and corpus rules, the Cargo line of the dependency
  scan; the `ci-wasm` image; `pre-push-wasm` in the `Makefile`.
- ADR-0015 and ADR-0371 marked Superseded naming the tag; ADR-0599 exception 2 rewritten.
- `CLAUDE.md` (monorepo tree, tech-stack row, design principle 1) and
  `.claude/skills/scheduler-engine/SKILL.md`.
- Published docs: `overview/roadmap.md`, `overview/known-issues.md`,
  `overview/what-it-does-not-do.md`, `overview/how-this-was-built.md`,
  `architecture/overview.md`, `architecture/ai-native.md`, `architecture/decisions.md`,
  `architecture/scheduler-conformance.md`, `architecture/scheduler-correctness-ledger.md`,
  `architecture/testing-another-implementation.md`, `contributing/testing.md`,
  `contributing/ci-images.md`, `license.md`, and `administration/sizing.md` (its
  dependencies row says the browser's WASM engine memory was not measured; no browser
  runs that engine); `README.md`, `packages/scheduler/README.md` and
  `packages/mobile/README.md`.
- The scheduler quality-gates entry: `contributing/testing.md` lists the WASM scheduler
  row; it becomes the fixture snapshot check plus the TypeScript preview conformance.
- Roadmap lines that assume "both engines" and change at the removal (the Acceptance merge request already rewrote all four lines to the Python-engine-plus-TypeScript-preview framing; they are listed here to be re-checked at the removal): the cost model's
  "in both the Python and Rust/WASM engines under the same conformance gate" (#4809),
  the 0.5 hybrid seam's "dual-engine work in both the Python and Rust/WASM engines"
  (#1835), the 0.6 engine-depth "Sub-day scheduling will land in both the Python and
  WASM engines" (#1838), and leveling's Rust/WASM parity at 0.7 (#2627).
- Tracker: close #1777 as completed by the removal (its title names this outcome);
  close #1219, #2627, #2634 as not planned and #5007 as a duplicate of #4171; close
  #5339 with the crate, leaving MR !3783's finding on the record; edit #4171's scope;
  rescope #4809 to the Python engine (drop the Rust/WASM engine and the
  `wasm:conformance` criterion) and #1835 to drop its dual-engine framing; retitle
  #1838 ("…in Python + WASM engines (lockstep)"); raise #4239's commitment for the user
  to decide.

**Housekeeping on merge.** Other ADR numbers are reserved in live worktrees (1524,
1525, 1536 and 1554 among them). Whichever of those ADRs merges after another must
recompute the corpus figures in `architecture/decisions.md` and the page's hash in
`packages/website/docs-declaration-baseline.txt` on the merged tree.
