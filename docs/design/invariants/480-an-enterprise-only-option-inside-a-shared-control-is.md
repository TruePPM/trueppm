# Rule 480 — An Enterprise-only option inside a shared control is omitted by the control itself, not by each call site

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Product boundary*. The index carries the headline; this file carries the full text.

**A shared settings control that offers an Enterprise-reserved option (for example `OverridePolicyRadioGroup`'s ENFORCE) reads `useEdition()` itself and omits that option in the community edition. It is never rendered disabled with an `EnterpriseBadge`.** Rule 231 forbids the disabled control; putting the gate in the shared component, as `LandingChoiceRadioGroup` does, is what keeps the next page that mounts it from reintroducing the padlock. A per-page inline ENFORCE radio with a badge is the same violation and is removed, not copied. The upgrade signal stays at the seam (Roles & permissions), per rule 231(b).

Tests: assert the option is absent (`queryByRole(...)` is null) in community and enabled when `useEdition` reports enterprise. Do not assert `toBeDisabled()` for an Enterprise option.
