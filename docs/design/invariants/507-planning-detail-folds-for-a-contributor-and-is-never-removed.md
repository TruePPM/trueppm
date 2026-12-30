# 507. Planning detail folds for a contributor and is never removed

- **Ask the server.** Read `Project.shows_planning_detail` through `foldsPlanningDetail`.
  Never compare a role ordinal to decide what a form or drawer shows. Only an affirmative
  `false` folds; loading, failed and absent leave the full surface.
- **Fold with `PlanningDisclosure`.** Closed by default, its closed row names what is
  inside, and its body mounts only while open.
- **Never remove, never re-gate.** Everything folded stays one press away under the gates
  it already had. Withholding a control the server refuses is a different rule (ADR-0773).
- **A drawer section opts in** with `planningDetail: true` in its registration; the drawer
  and the task page list it under **Advanced**.
- **Planning detail** is the classification taxonomy, dependency links, baselines and the
  what-if. Status, progress, dates, duration, estimates, people and comments are not.
- On the phone Schedule the same flag sends a tap on an editable leaf row to the quick-edit
  sheet, whose fields are the drawer's own components and whose second button opens the
  full drawer.
