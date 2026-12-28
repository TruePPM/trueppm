# Rule 11 — No fixture data in shipped code

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Foundations*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**No fixture data in shipped code** — while an API does not exist, hide the surface or show an honest empty state; do not return fixture data from a hook or a component (#2238). `src/fixtures/` is test data: only test files import it, and `src/test/noFixtureImportsRule.test.ts` enforces that.
