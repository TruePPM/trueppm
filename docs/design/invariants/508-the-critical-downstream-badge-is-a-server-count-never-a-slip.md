# 508. The critical-downstream badge is a server count, never a slip

- **State the count and nothing more.** The stored schedule does not say how far each
  later task would move, so no card, tooltip or notification prints days. The amount is the
  Schedule what-if's to answer, from a real CPM pass.
- **One source.** Read counts from `CriticalDownstreamContext`, fed by
  `CriticalDownstreamProvider` in `BoardRoute` for both boards. Never derive one from loaded
  tasks or links.
- **Ask only when `shows_planning_detail` is true.** The server refuses everyone else by the
  same predicate, so a contributor's board makes no request and draws nothing.
- **Beside a card's button, never inside it.** Copy says "downstream" and "can move", not
  "will move".
