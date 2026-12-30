# 505. The editing mode's word and the Schedule's plan-state readout follow `lifecycle`

- **Take the mode word from `authorModeWord(lifecycle)`.** `Amend` once `lifecycle === 'active'`,
  `Author` otherwise (including an unknown lifecycle). Every surface that names the mode uses it:
  the chip, its menu row and hint, announcements, the shell v2 overflow row, the baselined-plan
  confirm and the drawer's View-only chip. A literal `Author mode` in new UI copy is a defect.
- **The Schedule states plan state read-only** (`PlanStateReadout`): `State · Draft` or
  `Health · <band> vs <baseline>`, linking to Overview, where the one Commit control lives.
  A reported band says `(reported)`, never `vs`. It is absent for a reader without `can_author`.
- In the v1 toolbar it shortens with the counts and demotes into `Actions` before Today does.
