# Rule 485 — A surface that reveals a value the server will never return again is a one-time-reveal surface, and all of them reuse the shipped panel parts

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A minted secret, API token, recovery code or one-time export cannot be fetched again. A stray
backdrop click is then permanent data loss, and the copy control is the only delivery
mechanism. Losing any one of these safeguards loses the value:

- **No incidental dismissal.** Both the backdrop and Escape are gated on the reveal phase, not
  only on the in-flight mutation. Only a deliberate Done or Close dismisses.
- **Focus seats on Copy, never on a dismiss control.** A focus trap re-seats on the first
  focusable, which on a header-first modal is the close button. The seat is scripted, so the
  ring is `focus:`, not `focus-visible:`.
- **Use the shared `CopyButton`** (`McpConnectPanel.tsx`): announced accessible name, timed
  reset, and a visible failure state, because a denied or insecure-context clipboard is
  otherwise silent. The read-only field selects itself on focus as the keyboard path.
- **The reveal announces itself once** through a live region, since the phase swap is the only
  signal a non-sighted user gets.

A second reveal panel with a hand-rolled `copied` state is the sign this rule is broken.

Reference: `features/settings/components/integrations/{ApiTokensManager,McpConnectPanel,WebhookEditorModal}.tsx`.
