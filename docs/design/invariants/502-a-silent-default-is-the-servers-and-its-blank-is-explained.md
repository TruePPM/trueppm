# Rule 502 — A value left blank because it is the default is the server's default, and the surface says what blank means

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Signal encoding*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**A column may leave its most common value blank only when the server says which value that is and the surface says what a blank means.** (#3300)

- **(a) Never a literal.** The outline hard-coded Waterfall as the silent delivery mode, so an Agile plan carried a Scrum chip on every row. The silent value is `Project.default_delivery_mode`.
- **(b) Explain it on the same screen.** The outline has a foot line and the legend has a "Blank = Scrum" entry. The selected or focused row names the value in its own cell.
- **(c) Speech has no blank.** Every row's accessible text names its value, the default included.
- **(d) Unknown and loading are not blank.** A value this client does not know reads "? Unknown" with the raw value. While the default is unknown, every row names its value.
