# Rule 501 — A field of an existing task commits when the user leaves it, and its outcome belongs to the field

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Controls and composition*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**A field of an existing task commits when the user leaves it (blur, Enter, Tab), with no Save button, Save bar or unsaved-changes guard, and its outcome is shown on that field from `fieldWriteStore`, never from a shared mutation's `error`.** (ADR-1716, #3261)

- **(a) Compose, do not hand-roll.** A text field uses `useTaskField`. A cell that already owns its editing calls `sendFieldWrite`. Both open an entry that `useUpdateTask` closes. A bare `updateTask.mutate` on a task field is a write nobody can see fail.
- **(b) Leaving includes being unmounted.** React fires no blur when a focused input is removed, so the hook commits on unmount and on a change of task, to the task the text was typed for.
- **(c) Never seed an input from the row.** Show the stored value until the user types. A seed taken from a row that had not finished loading once blanked a stored description (#3382).
- **(d) One vocabulary, from `@/components/FieldWrite`.** Editing: the focus ring only. Saving: a dotted underline, and "saving…" only after 300 ms. Saved: "✓ saved" for 2 s, and "Saved 09:41" in the header, never a toast. Refused: the typed value stays, with a red ring, the server's sentence, Retry and Revert. Offline: neutral, because nothing has failed.
- **(e) Retry is offered on a `4xx` here, unlike rule 372(a).** A field's refusal can depend on another row ("Mar 1 is before Permit submission finishes"), so the same value can succeed later, and the control beside it is the field itself rather than a verb that Retry would hide.
- **(f) Typing retires the refusal shown under the field** (rule 376) **but not its count.** The change is still not saved until it lands or is reverted.
- **(g) Escape belongs to the field first.** It drops the typed text and stops there; the host closes on the next one.
- **(h) A panel about one row must not cover the row being typed in.** A cell's refusal opens by itself only when no input has focus; otherwise the ✕ opens it, and the reason is announced either way. Several surfaces can show one entry at once; only the one that sent the write (`fromCell`) announces it or opens a panel.
- **(i) Text with no write behind it still needs a guard.** An unsent comment is not a field: `ComposerDirtyContext` keeps asking.
