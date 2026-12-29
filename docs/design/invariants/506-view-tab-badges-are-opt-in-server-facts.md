# 506. View-tab badges are opt-in server facts, drawn by `ViewBadge`

- **Facts come from `view_badges` on `status-summary`**, requested only when the user's
  `view_badges` preference is on. No tab fetches a list to compute a badge.
- **Draw with `ViewBadge`.** Visible words plus a fuller phrase in the link's accessible
  name; never color alone.
- **A withheld value looks like an absent one.** A null sprint trend draws no arrow and
  says nothing about why.
- In shell v2 a context tab carries its hidden toggles' badges; the open tab's toggles carry their own.
