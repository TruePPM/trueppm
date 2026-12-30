# ADR-1774: Shell v2 is the default; v1 is an opt-out for one release

## Status

Accepted (2026-12-30), on the maintainer's instruction. Issue #4758. Flips the default that
[ADR-1298](1298-shell-v2-where-vs-how.md) left open, and accepts that ADR with it.

**What had not happened when this was accepted.** The first-click test that #5550 asks for
(can a person new to the layout find a named view?) has not been run. The maintainer was told
so and decided to proceed. #5550 stays open. Nothing here is evidence that people find their
way around shell v2; the opt-out below is the mitigation if they do not.

## Context

Shell v2 shipped in 0.5 pre-releases behind the `shell_v2` client flag, off by default except
on the hosted read-only demo. Two shells over one route tree is a temporary state: every
shell-level change is made twice, and the `brand` skill described the older one.

The flag swaps more than navigation. It also selects the redesigned Schedule chrome, Board,
project and program Overviews, Settings and `/home`, and some v1 options were removed from
those pages on purpose (`features/interface.md`, "What moved and what was removed"). A person
who relied on one of them needs a way back while they adjust.

## Decision

### 1. Shell v2 is on unless someone turns it off

`shell_v2` resolves in this order, and every reader goes through the same resolver
(`src/lib/featureFlags.ts`):

1. **This browser's choice** in localStorage, from the account menu or a `?ff` link.
2. **The install's choice**: `VITE_FEATURE_FLAGS` at web build time.
3. **The product default**, which is now on.

The read-only demo's runtime default is removed: it said the same thing as the product
default. With it goes the wait on `/edition/` before the first shell could paint.

A browser that had turned the flag on or off before the upgrade keeps that choice.

### 2. The way back is in the product, for one release

- The account menu carries **Switch to previous layout** in shell v2 and **Switch to new
  layout** in v1. It is in both, so nobody is stranded in either.
- `?ff=-shell_v2` opts out and `?ff=shell_v2` opts back in. A leading `-` is new; before this,
  a link could only turn a flag on.
- An operator can start a whole install on v1 with `VITE_FEATURE_FLAGS='{"shell_v2": false}'`.

The choice is per browser. It is not stored on the account, because it lives for one release
and a server field would need a migration in and another out.

Switching keeps the person on the page they were on. The exception is a page only shell v2
has: with the flag off, `/home` redirects to the landing path, `/work` to `/programs`,
`/people` (and `/people/what-if`) to `/resources`, and `/projects/:id/forecast` to the project
Overview. The switch itself is not a navigation, so no router leave-guard runs, yet the page
remounts and would drop whatever is half typed. So the switch
asks for itself: with an unsaved settings form open it refuses and says why, and whatever else
holds unsent text (any form registered with the leave guard, such as the task drawer or the task page) is asked first through `requestLeave`. A
switch made in another tab applies only when this tab next loads, so it cannot redraw the page
under someone who is typing.

### 3. v1 is frozen, and 0.6 removes it

Until then v1 gets security and data-loss fixes only: no new features, and no parity work. A
page that both shells render is still maintained for both. Removal takes out `AppShell` and
its v1-only chrome, `ShellGate`, the flag and its readers, the v1 branches of the Schedule,
Board, Overview and Settings pages, `docs/design/v2-golden-standard.md`, and
`src/test/pinShellV1.ts` with every test that calls it.

### 4. `home_override` and `default_landing` stay separate until v1 is removed

ADR-1298 expected this change to merge them. It does not, because v1 still reads
`default_landing`: it decides `landing.path`, which is v1's front door. The Resource Manager
home exists only as a `home_override` value and has no v1 page. A merged setting would either
hold a value v1 cannot open or need a mapping that is thrown away one release later, and it
would migrate stored preferences while both readers are live.

The existing rule keeps them consistent meanwhile: writing `default_landing` clears
`home_override`, so the newer choice wins. The merge, with its data migration, is part of
removing v1.

### 5. Shared pages take the sheet's color

About twenty pages paint `bg-app-canvas`, the v1 shell's warm paper. Inside the v2 sheet that
drew a second, darker canvas under the context header. The sheet now redefines
`--app-canvas` as `--app-canvas-sheet`, the RGB form of `--p1-surface-1`, so all of them match
it with no per-page edit and v1 keeps its paper. `p1Tokens.test.ts` pins the two values
together in both themes.

## Alternatives considered

- **Hard cut.** Simplest to maintain, but it removes Board and Schedule options with no way
  back, on a layout whose findability test has not run.
- **Keep the flag off through 0.5.** Leaves new installs starting on a layout already
  scheduled for removal.
- **Store the choice on the account.** Follows a person between browsers, at the cost of two
  migrations and an API field for a one-release switch.

## Consequences

- Upgrading to 0.5 changes the navigation for everyone who has not chosen. The one-time
  "layout has changed" notice names the account-menu switch.
- Tests that assert a v1 page now say so (`pinShellV1`); one that says nothing gets shell v2.
- `?ff=shell_v2` in existing links and docs keeps working and is now redundant.
- Two shells are still maintained for one more release, with v1 frozen.
