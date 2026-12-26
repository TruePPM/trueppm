//! CPM forward pass — computes early_start and early_finish for every task.
//!
//! Mirrors the Python `_forward_pass` function from `trueppm_scheduler.engine.forward`.

use std::collections::hash_map::Entry;
use std::collections::HashMap;

use crate::date::NaiveDate;
use petgraph::graph::{EdgeReference, NodeIndex};
use petgraph::visit::EdgeRef;
use petgraph::Direction;

use crate::calendar::{
    advance_calendar_days, checked_offset_days, finish_from_start, next_working_day,
    prev_working_day, start_from_finish, PassCalendars,
};
use crate::graph::ProjectGraph;
use crate::models::{elapsed_days, Calendar, Dependency, DependencyType, Task};

/// A zero-duration milestone's position (#4079): `(instant, start_display)`.
///
/// `instant` is the midnight the milestone sits on — the end of one day is the
/// start of the next — and is the only thing links measure from. `start_display`
/// only chooses the day it is shown on. Mirrors the Python engine's `_Instant`;
/// see the `trueppm_scheduler.engine` module docstring for the convention.
pub type Instant = (NaiveDate, bool);

/// Every milestone's two instants by node index, as `forward_pass` places them.
///
/// `shown` is where each milestone is shown (its `early_start`/`early_finish` day
/// and reading); `links` is the instant its successors measure from. They differ
/// only for a milestone held up by the project-start floor alone, which bounds
/// where a milestone is shown but not what it passes on (#4225). Mirrors the
/// Python `_forward_pass` return value and its `link_instants` map.
#[derive(Debug, Clone, Default)]
pub struct MilestoneInstants {
    /// Each milestone's shown position (`None` for ordinary work).
    pub shown: Vec<Option<Instant>>,
    /// Each milestone's link instant (`None` for ordinary work).
    pub links: Vec<Option<Instant>>,
}

/// Whether a dependency type bounds its successor's *start* (FS/SS).
pub(crate) fn start_anchored(dep_type: DependencyType) -> bool {
    matches!(dep_type, DependencyType::FS | DependencyType::SS)
}

/// The raw date a predecessor's constraint on its successor is measured from.
///
/// Every forward constraint is `next_working_day(anchor + lag)` on the successor's
/// calendar. Ordinary work (`instant` is `None`) anchors FS on the day after its
/// inclusive finish, SS on its start, FF on its finish and SF on the last working
/// day *before* its start. A milestone is one instant: FS/SS measure from the
/// instant, SF from the last working day before it. Mirrors the Python
/// `_edge_anchor` (#4079, #4145).
///
/// SF (#4145) is the finish-anchored instant rule applied to the predecessor's
/// start instant: MS Project and P6 finish an SF successor at the start of its
/// predecessor's start day, so its last working day is the day before — which is
/// also where a zero-duration milestone standing at that same midnight puts it.
/// It therefore takes the FF-out-of-a-milestone positive-lag branch below too
/// (#4333), for work and milestones alike: a positive lag counts from
/// `start - 1`, so a predecessor starting Monday anchors on Sunday and
/// `-SF+2d->` finishes its successor on Tuesday, as MS Project does. Pre-snapping
/// that anchor to Friday let the weekend absorb the lag.
///
/// FF out of a milestone (#4273) measures from the instant itself, the point FS
/// measures from. With no lag there is no date to snap, so the successor only has
/// to reach the instant in working time — the last working day before it. A
/// positive lag anchors on the day the instant closes, `x - 1` (a non-working day
/// when the instant opens a working day after a weekend), and snaps forward like
/// any lagged FF; anchoring it on the last working day let a weekend absorb it. A
/// lead counts back from the zero-lag anchor, so the successor's finish is
/// monotone in the lag: from `x - 1` a one-day lead out of a start-of-Monday
/// milestone named Saturday and snapped forward to Monday, later than zero lag's
/// Friday. Links *into* a milestone go through [`milestone_proposal`].
///
/// Work dates are read in working time before anchoring (#4631, #4702): a
/// weekend `actual_finish` is the end of Friday and a weekend `actual_start` the
/// start of Monday, for every link type at every lag. Mirrors the Python
/// `_edge_anchor`.
pub(crate) fn edge_anchor(
    dep_type: DependencyType,
    start: NaiveDate,
    finish: NaiveDate,
    instant: Option<NaiveDate>,
    pred_cal: &Calendar,
    lag_days: i64,
) -> Result<NaiveDate, String> {
    match instant {
        // Work dates are read in working time on the predecessor's calendar
        // (#4631, #4702): a non-working finish is the close of the last working
        // day before it, a non-working start the opening of the next one. Only a
        // verbatim weekend actual is ever off a working day here.
        None => {
            let finish = prev_working_day(finish, pred_cal)?;
            let start = next_working_day(start, pred_cal)?;
            match dep_type {
                DependencyType::FS => checked_offset_days(finish, 1),
                DependencyType::FF => Ok(finish),
                DependencyType::SS => Ok(start),
                DependencyType::SF if lag_days > 0 => checked_offset_days(start, -1),
                DependencyType::SF => prev_working_day(checked_offset_days(start, -1)?, pred_cal),
            }
        }
        Some(x) if start_anchored(dep_type) => Ok(x),
        // FF or SF with a positive lag (#4273, #4333).
        Some(x) if lag_days > 0 => checked_offset_days(x, -1),
        Some(x) => prev_working_day(checked_offset_days(x, -1)?, pred_cal),
    }
}

/// The type a link has as a zero-duration successor sees it: FF is FS (#4272,
/// #4273). A milestone's start and finish are one instant, and FF and FS anchor
/// on the same point of the predecessor, so into a milestone they are one link
/// and every pass treats them as one. Mirrors the Python `_milestone_link`.
pub(crate) fn milestone_link(dep_type: DependencyType) -> DependencyType {
    if dep_type == DependencyType::FF {
        DependencyType::FS
    } else {
        dep_type
    }
}

/// The `(instant, start_display)` one incoming link proposes to a milestone.
///
/// The link's anchor *instant* plus the lag, never snapped: a milestone occupies
/// no working day, so there is nothing for a lag to land on but the instant
/// (#4272). FS/SS — and FF, which into a milestone is FS ([`milestone_link`]) —
/// propose `anchor + lag`; SF proposes the midnight closing its anchor day plus
/// the lag. Before #4272 an FF/SF link proposed the end of the first working day
/// on or after `anchor + lag`, so a lag across a weekend put the milestone a
/// working day after its FS equivalent. The reading is the FS/SS-from-work one,
/// except at zero lag out of a milestone, where the proposal is the very
/// midnight the predecessor occupies and carries its reading over (#4079); an
/// instant just after non-working time reads as start of day ([`start_reading`],
/// #4173). `cal` is the milestone's own calendar. Mirrors the Python
/// `_milestone_proposal`.
pub(crate) fn milestone_proposal(
    dep_type: DependencyType,
    lag_days: i64,
    (start, finish): (NaiveDate, NaiveDate),
    pred_instant: Option<Instant>,
    pred_cal: &Calendar,
    cal: &Calendar,
) -> Result<Instant, String> {
    let dep_type = milestone_link(dep_type);
    let anchor = edge_anchor(
        dep_type,
        start,
        finish,
        pred_instant.map(|i| i.0),
        pred_cal,
        lag_days,
    )?;
    if dep_type == DependencyType::SF {
        // The close of the anchor day: the working day before the start, or with a
        // positive lag the day the start instant closes, so the proposal is the
        // start instant plus the lag (#4333).
        let raw = checked_offset_days(anchor, 1 + lag_days)?;
        return Ok((raw, start_reading(raw, false, cal)?));
    }
    let raw = checked_offset_days(anchor, lag_days)?;
    let base_display = match pred_instant {
        // Same midnight as the predecessor milestone (#4079): its own reading
        // carries over verbatim.
        Some(i) if lag_days == 0 => i.1,
        // Ordinary work, or a milestone reached through a nonzero lag: a
        // different midnight than the predecessor's own instant, so its reading
        // is computed fresh. Inheriting it would leak a display quirk of the
        // predecessor's instant (the Sunday/Monday snap, #4173) onto an instant
        // it has nothing to do with (#4206).
        _ => dep_type == DependencyType::SS,
    };
    Ok((raw, start_reading(raw, base_display, cal)?))
}

/// The day an instant is shown on: the first working day at or after it for a
/// start-of-day reading, the last working day before it otherwise. Mirrors the
/// Python `_instant_day`.
pub(crate) fn instant_day(
    instant: NaiveDate,
    start_display: bool,
    cal: &Calendar,
) -> Result<NaiveDate, String> {
    if start_display {
        next_working_day(instant, cal)
    } else {
        prev_working_day(checked_offset_days(instant, -1)?, cal)
    }
}

/// Whether an instant proposed by a start-anchored link reads as a day start.
///
/// An end-of-day reading names the end of the working day before the instant,
/// which only exists when that day is a working day; an instant just after
/// non-working time (Sunday or Monday midnight, after a weekend) is shown at the
/// start of the next working day, as MS Project snaps an elapsed lag there. This
/// keeps the shown day monotone in the instant, so a longer predecessor can never
/// show a milestone a working day earlier (#4173). Mirrors the Python
/// `_start_reading`.
pub(crate) fn start_reading(
    instant: NaiveDate,
    start_display: bool,
    cal: &Calendar,
) -> Result<bool, String> {
    Ok(start_display || !cal.is_working_day(checked_offset_days(instant, -1)?))
}

/// Place a zero-duration task as an instant: `(shown, day, link)`.
///
/// `shown` is the `(instant, start_display)` the milestone is shown at on `day`;
/// `link` is the instant its own successors measure from, read off `links` for
/// each predecessor milestone in turn.
///
/// Every floor and incoming link proposes a raw midnight and the latest wins, a
/// start-of-day reading winning a tie (floors are offered first, so a floor keeps
/// its verbatim day on a tie). Floors propose the start of their day; FS/SS links
/// propose `anchor + lag`, shown at the end of the previous working day after FS
/// from work, at the start of the day after SS from work, and — only at zero lag,
/// where the proposed instant is the very midnight the predecessor milestone
/// occupies — as that predecessor is shown (a lagged link out of a milestone
/// falls back to the FS/SS-from-work rule, #4206) — except that an instant just
/// after non-working time is always shown at the start of the next working day
/// ([`start_reading`], #4173); FF links propose what FS would and SF links the
/// midnight closing their anchor day plus the lag, raw instants never snapped
/// ([`milestone_proposal`], #4272). Mirrors the Python `_place_milestone` (#4079).
///
/// The project-start floor (`start_floor`) only bounds where the milestone is
/// *shown* (#4225); `floors` holds the others (data date, SNET, a recorded actual
/// start), which bind `link` too — a data date only when after the project start
/// (`data_date_floor`, #4635, #5184), and an SNET only when after the project-start
/// floor unless the milestone is SF-linked (`floor_above_start`, #4635).
/// Every successor carries the project-start floor
/// itself, so a milestone held at it by that floor alone has nothing to add
/// downstream — measuring a successor's lag from the floored instant made
/// `A -FS-> M -FS(2cd)-> B` put `B` a working day after `A -FS(2cd)-> B` whenever
/// `A` sits before the project start (an SF-linked task, #4218, or a negative lag).
/// `link` is the latest proposal without the project-start floor and `shown` the
/// latest with it; with nothing but that floor proposing, they are the same.
///
/// A floor that holds a linked milestone links from the earliest midnight that is
/// the same working-time point as the floor, or from the latest link proposal when
/// that is later (#4690, #4883, [`equivalent_link`]); only `shown` takes the floor.
/// Recording or pinning the day a milestone is already shown on (an
/// `actual_start`, a `planned_start`) therefore moves nothing, and a slipping
/// predecessor never moves the milestone's successors earlier. A milestone with no
/// predecessor links from that earliest midnight too (#5094): linking from the
/// floor itself made adding a non-binding predecessor move the successors, and
/// pinning the milestone on its shown late start moved the finish.
///
/// `completed_only` limits the links to completed predecessors — the reading a
/// closed milestone's link instant is taken from (`closed_milestone_link`,
/// #4690). A closed milestone's day *edge* reads no predecessor at all: the
/// sign-off pin decides it (ADR-0136, #5017).
#[allow(clippy::too_many_arguments)]
fn place_milestone(
    idx: NodeIndex,
    tasks: &[Task],
    pg: &ProjectGraph,
    deps: &[Dependency],
    cals: &PassCalendars,
    floors: &[NaiveDate],
    start_floor: Option<NaiveDate>,
    links: &[Option<Instant>],
    completed_only: bool,
) -> Result<(Instant, NaiveDate, Instant), String> {
    let cal = cals.for_node(idx.index());
    type Proposal = (NaiveDate, bool, NaiveDate);
    fn offer(best: &mut Option<Proposal>, candidate: Proposal) {
        match *best {
            Some(b) if (candidate.0, candidate.1) <= (b.0, b.1) => {}
            _ => *best = Some(candidate),
        }
    }
    let mut best: Option<Proposal> = None;
    let mut pred_best: Option<Proposal> = None;
    for &floor in floors {
        offer(&mut best, (floor, true, floor));
    }
    for edge in pg.graph.edges_directed(idx, Direction::Incoming) {
        if completed_only && !tasks[edge.source().index()].is_complete() {
            continue;
        }
        let proposal = link_proposal(edge, tasks, deps, cals, links, cal)?;
        offer(&mut best, proposal);
        offer(&mut pred_best, proposal);
    }
    let mut link = best;
    let floor = floors.iter().max().copied();
    if let Some(p) = pred_best {
        if let Some(l) = equivalent_link(p, floor, start_floor, cal)? {
            link = Some((l.0, l.1, p.2));
        }
    } else if let Some(f) = floor.filter(|&f| Some(f) != start_floor) {
        // Nothing precedes the milestone, so the floor holds it outright: it links
        // from the floor's earliest equivalent midnight, as a floor holding a
        // predecessor's earlier proposal does (#5094).
        let earliest = earliest_equivalent_midnight(f, cal)?;
        if earliest < f {
            link = Some((earliest, true, f));
        }
    }
    if let Some(floor) = start_floor {
        offer(&mut best, (floor, true, floor));
    }
    // Every node carries a floor or an incoming link: only an SF-linked node goes
    // without the project-start floor (#4218), and it has at least one SF link.
    let (x, start_display, day) = best.expect("a floor or an incoming link proposes an instant");
    let shown = (x, start_display);
    Ok((shown, day, link.map_or(shown, |l| (l.0, l.1))))
}

/// `(instant, start_display, day)` the link `edge` proposes for a milestone.
///
/// One link's candidate in [`place_milestone`], read on the milestone's calendar
/// `cal`; `day` is the day it is shown on ([`instant_day`]). Mirrors the Python
/// `_link_proposal`.
fn link_proposal(
    edge: EdgeReference<'_, usize>,
    tasks: &[Task],
    deps: &[Dependency],
    cals: &PassCalendars,
    links: &[Option<Instant>],
    cal: &Calendar,
) -> Result<(NaiveDate, bool, NaiveDate), String> {
    let dep = &deps[*edge.weight()];
    let p = edge.source().index();
    let pred = &tasks[p];
    let (raw, start_display) = milestone_proposal(
        dep.dep_type,
        dep.lag_days(),
        // SS/SF measure from a started task's recorded start (#4523).
        (pred.link_start(), pred.early_finish.unwrap()),
        links[p].filter(|_| pred.reads_instant(dep.dep_type)),
        cals.for_node(p),
        cal,
    )?;
    Ok((raw, start_display, instant_day(raw, start_display, cal)?))
}

/// The earliest midnight that is the same working-time point as `floor` (#4883).
///
/// Every midnight back to the close of the last working day before `floor` reaches
/// the start of `floor` through non-working time only (Saturday 00:00, Sunday 00:00
/// and the start of Monday on a Monday-to-Friday week); the earliest is the close
/// of that working day, `floor` itself when the day before it is a working day. A
/// floor on a non-working day (a verbatim weekend `actual_start`) is read the same
/// way, back to the start of its non-working run, so Sunday and Monday both reach
/// Saturday 00:00 and the floor-to-link map never goes backward. Mirrors the Python
/// `_earliest_equivalent_midnight`.
fn earliest_equivalent_midnight(floor: NaiveDate, cal: &Calendar) -> Result<NaiveDate, String> {
    let before = prev_working_day(checked_offset_days(floor, -1)?, cal)?;
    checked_offset_days(before, 1)
}

/// The instant a milestone held by `floor` links from, or `None` (#4690, #4883).
///
/// `proposal` is the latest link proposal `(instant, start_display, day)` from
/// [`place_milestone`]. `None` when the proposal is at or after `floor`, or when
/// the floor has no earlier equivalent midnight: the link is then the floor.
/// Otherwise the floor and every midnight back to the close of the previous
/// working day are one working-time point, differing only in the calendar days a
/// lag out of the milestone counts from (#2534), so the milestone links from the
/// latest of the proposal and that earliest midnight, read as a day start. That is
/// the one choice non-decreasing in the proposal: linking from the proposal only
/// when it tied the floor made the link jump back from Monday to Saturday as a
/// predecessor slipped into the tie (#4883). A proposal held below the
/// project-start floor `start_floor` when that is `floor` keeps its own instant
/// and reading (#4225), an end-of-day one on the floor's own midnight included.
/// Mirrors the Python `_equivalent_link`.
fn equivalent_link(
    proposal: (NaiveDate, bool, NaiveDate),
    floor: Option<NaiveDate>,
    start_floor: Option<NaiveDate>,
    cal: &Calendar,
) -> Result<Option<Instant>, String> {
    let Some(floor) = floor else {
        return Ok(None);
    };
    if start_floor == Some(floor) && (floor, true) > (proposal.0, proposal.1) {
        return Ok(Some((proposal.0, proposal.1)));
    }
    if proposal.0 >= floor {
        return Ok(None);
    }
    let earliest = earliest_equivalent_midnight(floor, cal)?;
    if earliest >= floor {
        return Ok(None);
    }
    Ok(Some((proposal.0.max(earliest), true)))
}

/// The per-calendar start floors `(un-floored, floored, data date)`.
type StartFloors = (NaiveDate, NaiveDate, Option<NaiveDate>);

/// The (un-floored, floored, data-date) start floors for one calendar, memoized.
///
/// The project-start floor and the data-date floor snap to the task's *own*
/// calendar — a task can never begin on a day it cannot work. Under one project
/// calendar every task resolves the same triple, so the result is byte-identical
/// to the pre-ADR-0120 hoist. With per-task calendars the triple is memoized by
/// calendar address (mirroring the Python pass's `id(cal)` memo, #1824) so the
/// snap runs once per calendar rather than once per task — a sparse calendar's
/// snap walk is not free. The third element is the data-date floor on its own
/// (`None` without a status date, or one on or before the project start —
/// `data_date_floor`, #4635): what an SF-linked task, which the project start
/// does not floor, is held at (#4218), even when it snaps to the project-start
/// floor's own day (#5184). Mirrors the Python `_calendar_floors`.
fn start_floors_for(
    memo: &mut HashMap<*const Calendar, StartFloors>,
    node_cal: &Calendar,
    project_start: NaiveDate,
    status_date: Option<NaiveDate>,
) -> Result<StartFloors, String> {
    match memo.entry(node_cal as *const Calendar) {
        Entry::Occupied(e) => Ok(*e.get()),
        Entry::Vacant(e) => {
            let base = next_working_day(project_start, node_cal)?;
            // A status date on or before project start is no data-date floor at
            // all (#4635); one after it is, even on the start's own day (#5184).
            let data_floor = data_date_floor(status_date, project_start, node_cal)?;
            let floored = data_floor.unwrap_or(base);
            Ok(*e.insert((base, floored, data_floor)))
        }
    }
}

/// An SNET `floor` snapped to `cal`, or `None` at or before `start_base`.
///
/// Raised to the project-start floor, a bound at or before it *is* that floor, so it
/// is dropped: every task that takes the project-start floor already has it, and the
/// places that leave it out must not get it back through it (#4635). An SNET is
/// dropped for a milestone's link instant (#4225) and a completed milestone's link,
/// but kept verbatim on an SF-linked task, where it can only hold the task later.
/// Compared after snapping. The data date does not use this test
/// (`data_date_floor`, #5184). Mirrors the Python `_floor_above_start`.
fn floor_above_start(
    floor: NaiveDate,
    cal: &Calendar,
    start_base: NaiveDate,
) -> Result<Option<NaiveDate>, String> {
    let snapped = next_working_day(floor, cal)?;
    Ok((snapped > start_base).then_some(snapped))
}

/// The data date snapped to `cal`, or `None` when it floors nothing.
///
/// A data date floors live work when it falls *after* the project start, compared
/// as calendar dates before any snapping, and then it holds every live task — an
/// SF-linked one and a milestone's link instant included — on or after its next
/// working day on the task's own calendar, even when that day is the project-start
/// floor's own (#5184): remaining work cannot be forecast into the past. One on or
/// before the project start is no floor at all (#4635), so a status date on the
/// start is the same as none. Mirrors the Python `_data_date_floor`.
fn data_date_floor(
    status_date: Option<NaiveDate>,
    project_start: NaiveDate,
    cal: &Calendar,
) -> Result<Option<NaiveDate>, String> {
    match status_date {
        Some(sd) if sd > project_start => Ok(Some(next_working_day(sd, cal)?)),
        _ => Ok(None),
    }
}

/// Pull ES/EF forward to satisfy the FF/SF constraints, if any bind.
///
/// An EF constraint that lands later than the duration-derived finish forces the
/// task to start later too, so the finish is re-derived from the back-solved
/// start — and then re-floored at `min_ef`, because snapping the start onto a
/// working day can push the finish back past the constraint that caused it.
fn apply_ef_constraints(
    es: NaiveDate,
    ef: NaiveDate,
    es_constraints: &[NaiveDate],
    ef_constraints: &[NaiveDate],
    duration_days: i32,
    node_cal: &Calendar,
) -> Result<(NaiveDate, NaiveDate), String> {
    if ef_constraints.is_empty() {
        return Ok((es, ef));
    }
    let min_ef = *ef_constraints.iter().max().unwrap();
    if min_ef <= ef {
        return Ok((es, ef));
    }
    let back_start = start_from_finish(min_ef, duration_days, node_cal)?;
    let max_es = *es_constraints.iter().max().unwrap();
    let final_es = back_start.max(max_es);
    let final_ef = finish_from_start(final_es, duration_days, node_cal)?.max(min_ef);
    Ok((final_es, final_ef))
}

/// Compute early_start and early_finish for every task (in-place).
///
/// Progress-aware (ADR-0132), mirroring the Python `_forward_pass`: a completed
/// task (`actual_finish` set, or `percent_complete >= 100`) is pinned at full
/// duration by `pinned_placement` and taken out of network logic (ADR-0136,
/// #4343); an in-progress
/// task contributes only its remaining duration; and when `status_date` (the data
/// date) is given, remaining/not-started work is floored at it so future work is
/// never scheduled in the past. An in-progress task's `actual_start`, when
/// recorded, is an additional early-start floor (ADR-0132 §2, #2621): work
/// already underway stays where it actually started, even past the data date or
/// a predecessor's constraint. With no actuals and no status date the result is
/// byte-identical to a pure planning pass.
///
/// Per-task calendars (ADR-0120 D3): the task being computed (the successor of
/// every incoming edge) uses its own calendar for *all* of its arithmetic —
/// duration expansion **and** the working-day snap of every predecessor
/// constraint, since lag lands on the successor's calendar and the successor *is*
/// the node here. A project with no `calendars` registry resolves every node to
/// the pass-level calendar, making the single-calendar path identical.
///
/// Returns `Err` (instead of panicking) when a calendar walk cannot reach a
/// working day within the scan bound — see `calendar::next_working_day` (#908).
///
/// Zero-duration tasks scheduled through the network are placed as instants
/// (#4079, `place_milestone`); the returned [`MilestoneInstants`] holds each
/// one's shown and link [`Instant`] by node index (`None` for ordinary work and
/// for completed tasks with work; a completed milestone keeps its instant, with
/// actuals #4433 or without #4343), which the backward pass and float computation
/// read to invert the same rule.
///
/// Tasks are carried in a `Vec<Task>` indexed by node position (#1535); each
/// node's predecessors are read by iterating its incoming edges directly
/// (`edge.source()` is the predecessor, `deps[*edge.weight()]` its dependency),
/// eliminating the per-node `Vec<String>` allocation and the id-keyed
/// `get_dependency` edge scan.
pub fn forward_pass(
    tasks: &mut [Task],
    topo_order: &[NodeIndex],
    pg: &ProjectGraph,
    deps: &[Dependency],
    project_start: NaiveDate,
    cals: &PassCalendars,
    status_date: Option<NaiveDate>,
) -> Result<MilestoneInstants, String> {
    // Memoized per distinct calendar — see `start_floors_for`.
    let mut floors_by_cal: HashMap<*const Calendar, StartFloors> = HashMap::new();
    let mut instants: Vec<Option<Instant>> = vec![None; tasks.len()];
    let mut links: Vec<Option<Instant>> = vec![None; tasks.len()];
    // The hand-back each closed milestone read, returned unchanged (#5089).
    let mut handed: Vec<Option<Instant>> = vec![None; tasks.len()];

    for &idx in topo_order {
        let i = idx.index();
        // The node being computed is the successor of all its incoming edges, so a
        // single calendar — its own — governs both its duration and the snap of
        // every predecessor constraint (lag is consumed on the successor's
        // calendar). With no per-task calendars this is always the pass-level one.
        let node_cal = cals.for_node(i);
        let (start_base, start, data_floor) =
            start_floors_for(&mut floors_by_cal, node_cal, project_start, status_date)?;
        // Only a milestone can sit at the end of its day (#4079, #4433);
        // reset first so an input carrying a previous run's value cannot leak.
        tasks[i].milestone_at_day_end = false;

        // Only a data date that floors live work caps completed work (#4635, #5184).
        let cap_date = data_floor.and(status_date);
        if let Some((es, ef)) = pinned_placement(&tasks[i], node_cal, start_base, cap_date)? {
            // A completed milestone stays an instant (#4343, #4433). With actuals
            // recorded, the sign-off pin is authoritative (ADR-0136, #5017): its
            // edge is read from the milestone alone — the end of the recorded day
            // only when the caller's previous run showed it at the end of that
            // very day (`live_day_end_on`), the start of it otherwise. No
            // predecessor is read, so nothing about them moves a signed-off gate.
            let recorded = tasks[i].actual_finish.or(tasks[i].actual_start);
            let live_start = match recorded {
                Some(day) if tasks[i].duration_days() == 0 => live_milestone_edge(&tasks[i], day),
                _ => true,
            };
            // The midnight it linked from live, not the recorded day's (#4690).
            let closed_link = match recorded {
                Some(day) if live_start && tasks[i].duration_days() == 0 => {
                    let start_floor = (!sf_linked(idx, pg, deps)).then_some(start_base);
                    Some(closed_milestone_link(
                        idx,
                        tasks,
                        pg,
                        deps,
                        cals,
                        &links,
                        day,
                        start_floor,
                        handed_back_link(&tasks[i]),
                    )?)
                }
                _ => None,
            };
            if closed_link.is_some() {
                handed[i] = handed_back_link(&tasks[i]);
            }
            let t = &mut tasks[i];
            t.early_start = Some(es);
            t.early_finish = Some(ef);
            if t.duration_days() == 0 {
                let (shown, pinned_link) =
                    pinned_milestone_instant(t, node_cal, es, live_start, start_base)?;
                let link = closed_link.unwrap_or(pinned_link);
                instants[i] = Some(shown);
                links[i] = Some(link);
                t.milestone_at_day_end = !shown.1;
            }
            t.scheduled_start = Some(compute_scheduled_start(t, node_cal)?);
            continue;
        }

        // In-progress work contributes only what is left, laid forward from the
        // data date; not-started work uses its full estimate. Every completed task
        // was pinned above (#4343), so none reaches the network placement below.
        let duration_days = tasks[i].effective_duration_days();

        // A task with an SF link is not floored at the project start — only at a
        // data date past it (#4218, #4220, #4635): its project-start floor is
        // `min(project start, SF placement)`, which its SF link already enforces. The project start is a
        // planning convention an SF link may overrule (MS Project schedules such a
        // successor ahead of it); the data date is a fact about time, and remaining
        // work cannot be forecast into the past. Mirrors the Python
        // `_early_start_floors`.
        let is_sf_linked = sf_linked(idx, pg, deps);
        let mut es_constraints: Vec<NaiveDate> = if !is_sf_linked {
            vec![start]
        } else {
            data_floor.into_iter().collect()
        };
        // Every floor but the project start's — the list an SF-linked task gets —
        // binds a milestone's link instant; the project start only bounds where
        // it is shown (#4225, see `place_milestone`).
        let mut hard_floors: Vec<NaiveDate> = data_floor.into_iter().collect();
        if let Some(actual_start) = tasks[i].actual_start {
            // ADR-0132 §2 / #2621: work already underway is floored at where it
            // actually started, not just at the data date or predecessor
            // constraints — actuals are truth and are never smoothed back to an
            // earlier network slot. Unsnapped, unlike planned_start: a recorded
            // actual can legitimately land on a non-working day (e.g. logged over
            // a weekend) and is not renegotiated.
            es_constraints.push(actual_start);
            hard_floors.push(actual_start);
        }
        // An SNET at or before the project start is no floor, like a data date
        // there (#4635) — except on an SF-linked task, which takes no project-start
        // floor, so its SNET can only hold it later and is kept verbatim (the UI's
        // snap-to-start commits write exactly such an SNET). Mirrors the Python
        // `_early_start_floors`.
        if let Some(ps) = tasks[i].planned_start {
            let snet = if is_sf_linked {
                Some(next_working_day(ps, node_cal)?)
            } else {
                floor_above_start(ps, node_cal, start_base)?
            };
            if let Some(snet) = snet {
                es_constraints.push(snet);
                hard_floors.push(snet);
            }
        }
        if duration_days == 0 {
            let start_floor = (!is_sf_linked).then_some(start_base);
            let (instant, day, link) = place_milestone(
                idx,
                tasks,
                pg,
                deps,
                cals,
                &hard_floors,
                start_floor,
                &links,
                false,
            )?;
            instants[i] = Some(instant);
            links[i] = Some(link);
            let task = &mut tasks[i];
            task.early_start = Some(day);
            task.early_finish = Some(day);
            // `start_display` false = shown at the end of `day` (follows work).
            task.milestone_at_day_end = !instant.1;
            task.scheduled_start = Some(compute_scheduled_start(task, node_cal)?);
            continue;
        }
        let (pred_es_constraints, ef_constraints) =
            edge_constraints(idx, tasks, pg, deps, cals, &links)?;
        es_constraints.extend(pred_es_constraints);

        if es_constraints.is_empty() {
            // An SF-linked task with no FS/SS link and no data date, SNET or actual
            // start (#4218): its finish links place it, and nothing floors the start they
            // back-solve. `sf_linked` guarantees `ef_constraints` is non-empty here.
            let min_ef = *ef_constraints
                .iter()
                .max()
                .expect("an SF-linked task has an SF constraint");
            let es = start_from_finish(min_ef, duration_days, node_cal)?;
            let ef = finish_from_start(es, duration_days, node_cal)?.max(min_ef);
            let task = &mut tasks[i];
            task.early_start = Some(es);
            task.early_finish = Some(ef);
            task.scheduled_start = Some(compute_scheduled_start(task, node_cal)?);
            continue;
        }

        // ES = latest of all ES constraints.
        let es = *es_constraints.iter().max().unwrap();
        let ef = finish_from_start(es, duration_days, node_cal)?;

        // Apply EF constraints (from FF/SF dependencies).
        let (final_es, ef) = apply_ef_constraints(
            es,
            ef,
            &es_constraints,
            &ef_constraints,
            duration_days,
            node_cal,
        )?;

        let task = &mut tasks[i];
        task.early_start = Some(final_es);
        task.early_finish = Some(ef);
        task.scheduled_start = Some(compute_scheduled_start(task, node_cal)?);
    }
    // The midnight each milestone's successors measure from, for a caller to hand
    // back as `live_link_on` once it is signed off (#5089), and the edge it is read
    // on, handed back as `live_link_at_day_end`. A closed milestone
    // that read a hand-back returns it as given, not clamped: the clamp is applied
    // where it is read, so a clamp forced by an input that is later reverted (a
    // project start moved off the recorded day and back) does not outlive it.
    // Mirrors the Python `forward_pass`.
    for ((t, link), hb) in tasks.iter_mut().zip(links.iter()).zip(handed.iter()) {
        let link = if t.duration_days() == 0 {
            hb.or(*link)
        } else {
            None
        };
        t.milestone_link_on = link.map(|l| l.0);
        t.milestone_link_at_day_end = link.is_some_and(|l| !l.1);
    }
    Ok(MilestoneInstants {
        shown: instants,
        links,
    })
}

/// The task's span start (ADR-0752), as distinct from `early_start`.
///
/// Mirrors the Python `_compute_scheduled_start`: `early_start`/`early_finish`
/// mean the *remaining-work window* for an in-progress task (ADR-0132) — correct
/// for network scheduling, but not the task's span. `scheduled_start` is the
/// span start:
///
/// - Not started (`percent_complete <= 0`) or complete (`is_complete()`):
///   `early_start` — the windows coincide.
/// - In progress, `actual_start` recorded: `actual_start` — the span may then
///   exceed `duration` (a task running long); that divergence is the point.
/// - In progress, no `actual_start`: the full duration backed off from
///   `early_finish` (unaffected by this call — remaining work still ends when
///   the task ends), calendar-aware via `start_from_finish`.
///
/// Must be called after `task.early_start`/`task.early_finish` are set for this
/// task (i.e. from within `forward_pass`, after the early window is resolved).
fn compute_scheduled_start(task: &Task, calendar: &Calendar) -> Result<NaiveDate, String> {
    let early_start = task
        .early_start
        .expect("early_start set before scheduled_start");
    let early_finish = task
        .early_finish
        .expect("early_finish set before scheduled_start");
    if task.is_complete() {
        return Ok(early_start);
    }
    if task.percent_complete <= 0.0 {
        return Ok(early_start);
    }
    if let Some(a) = task.actual_start {
        return Ok(a);
    }
    let full_days = task.duration_days();
    if task.zero_remaining && full_days > 0 {
        // No remaining work (ADR-1474): the elapsed days end at the instant, the
        // close of its day after work, else the close of the working day before.
        let last = if task.milestone_at_day_end {
            early_finish
        } else {
            prev_working_day(checked_offset_days(early_start, -1)?, calendar)?
        };
        let elapsed = elapsed_days(full_days, task.percent_complete);
        return if elapsed > 0 {
            start_from_finish(last, elapsed, calendar)
        } else {
            Ok(early_start)
        };
    }
    start_from_finish(early_finish, full_days, calendar)
}

/// Placement for a completed task, which is pinned out of network logic.
///
/// A completed task (`actual_finish` set, or `percent_complete >= 100`) is laid
/// out at its FULL duration so the bar keeps its shape (ADR-0136). Actuals are
/// truth, so a pinned task may even sit before a predecessor — out-of-sequence
/// reality is surfaced rather than smoothed away.
///
/// A completed task with no actuals at all is pinned too (#4343): its full
/// duration is laid out from `start_base` — the project start on the task's own
/// calendar, never the data date, because completed work is historical — raised
/// to its `planned_start` (SNET) when that is later. Predecessors do not move it,
/// which is what the backward pass and float computation already assume for
/// every completed task. Mirrors the Python `_pinned_placement`.
///
/// That span is capped at the data date (#4539): when `status_date` is set and the
/// span would finish after it, the task is laid back to finish on the data date
/// (the working day before it when the data date is not a working day). Complete
/// work finished by the data date, so recording no actuals must never slip the
/// schedule further than an `actual_finish` on the data date would. The SNET
/// yields to the cap, the full duration is kept (so a long span can start before
/// the project start). The caller passes `status_date` only when it floors live
/// work (`data_date_floor`): one on or before the project start caps nothing
/// (#4635), one after it caps even on the start's own day (#5184).
/// A task with a recorded `actual_start` but no `actual_finish` is capped too,
/// keeping its recorded start so only its finish moves back (actuals are truth).
///
/// Returns `None` — meaning "schedule this one through the network" — only when
/// the task is not complete.
fn pinned_placement(
    task: &Task,
    calendar: &Calendar,
    start_base: NaiveDate,
    status_date: Option<NaiveDate>,
) -> Result<Option<(NaiveDate, NaiveDate)>, String> {
    if !task.is_complete() {
        return Ok(None);
    }
    let full_days = task.duration_days();
    if let (Some(af), 0) = (task.actual_finish, full_days) {
        // A milestone is an instant, and with split actuals that instant is the
        // `actual_finish` day — the day its successors link from
        // (`pinned_milestone_instant`, #4433). Showing `early_start` on
        // `actual_start` instead put it on one day and linked it from another
        // (#4458).
        return Ok(Some((af, af)));
    }
    if let Some(af) = task.actual_finish {
        // Finish known; start is the recorded actual, else a full duration back
        // from the finish.
        let es = match task.actual_start {
            Some(a) => a,
            None => start_from_finish(af, full_days, calendar)?,
        };
        return Ok(Some((es, af)));
    }
    if let Some(a) = task.actual_start {
        // Start known (e.g. done, awaiting sign-off): lay full duration forward
        // from it, but never past the data date. The recorded start stays put and
        // only the finish moves back, to where an `actual_finish` on the data date
        // would put it. With no working day between the start and the data date the
        // finish is the start's own day; only an `actual_start` after the data date
        // itself is left uncapped. Mirrors the Python `_pinned_placement`.
        let ef = finish_from_start(a, full_days, calendar)?;
        return Ok(Some(
            match completed_finish_cap(ef, status_date, calendar)? {
                Some(cap) if status_date.is_some_and(|sd| a <= sd) => (a, cap.max(a)),
                _ => (a, ef),
            },
        ));
    }
    // No actuals: the un-floored project start, or the SNET when it is later.
    let es = match task.planned_start {
        Some(ps) => start_base.max(next_working_day(ps, calendar)?),
        None => start_base,
    };
    let ef = finish_from_start(es, full_days, calendar)?;
    if let Some(capped) = completed_finish_cap(ef, status_date, calendar)? {
        return Ok(Some((
            start_from_finish(capped, full_days, calendar)?,
            capped,
        )));
    }
    Ok(Some((es, ef)))
}

/// The finish a completed task is laid back to, or `None` when it needs none.
///
/// Complete work finished by the data date, so a pinned span finishing after
/// `status_date` ends on it instead (the working day before it when the data
/// date is not a working day). `status_date` is the data date only when it floors
/// live work (`data_date_floor`, #4635, #5184), `None` otherwise. Mirrors the
/// Python `_completed_finish_cap`.
fn completed_finish_cap(
    finish: NaiveDate,
    status_date: Option<NaiveDate>,
    calendar: &Calendar,
) -> Result<Option<NaiveDate>, String> {
    match status_date {
        Some(sd) if finish > sd => Ok(Some(prev_working_day(sd, calendar)?)),
        _ => Ok(None),
    }
}

/// Whether a closed milestone sits at the *start* of its recorded day (#4433, #5017).
///
/// The sign-off pin is authoritative (ADR-0136): a milestone closed with actuals
/// on `recorded` sits at the start of that day unless the caller's previous run
/// showed it at the end of that very day (`Task::live_day_end_on` equal to
/// `recorded`) — the hand-back that keeps a milestone placed live by work
/// finishing that day, and closed on it, at the end of it (#4433, #4525). No
/// predecessor is read, completed or open: reading where a completed
/// predecessor's link placed the milestone (#4525, capped at the recorded day by
/// #4703) was not monotone — a predecessor finishing *on* the recorded day put
/// the milestone at the end of it, one finishing a day later was dropped, so a
/// later actual finish moved the successors a working day earlier, and a lag
/// edit on an unrelated completed link flipped the edge with no date change
/// (#5017). Mirrors the Python `_live_milestone_edge`.
fn live_milestone_edge(task: &Task, recorded: NaiveDate) -> bool {
    task.live_day_end_on != Some(recorded)
}

/// The link instant a closed milestone's caller handed back, with its edge (#5089).
fn handed_back_link(task: &Task) -> Option<Instant> {
    task.live_link_on.map(|d| (d, !task.live_link_at_day_end))
}

/// The instant a milestone closed at the start of `recorded` links from (#4690).
///
/// Closing records the *day* a milestone happened, but its live link instant is a
/// raw midnight that can fall before that day's start (`A -FS+1d-> M` with `A`
/// finishing on Friday puts `M` at Sunday 00:00, shown at the start of Monday).
/// Linking from the recorded day instead moved every calendar-day-lagged
/// successor. The instant is re-read from the completed predecessors with the
/// recorded day as a start-of-day floor ([`equivalent_link`]); with nothing before
/// it, the recorded day holds it and it links from that day's earliest equivalent
/// midnight, as it did live (#5094); a milestone a later floor held links from the
/// recorded day. While any
/// predecessor is still open (#4525: not a fact) it links from the start of the
/// recorded day, as before #4690; the `live_link_on` hand-back is the fix for that
/// case (#4740). This does not
/// reopen the sign-off pin (ADR-0136, #5017): the pin fixes the working-time
/// point, and this only picks which midnight equivalent to it a calendar-day lag
/// counts from. The pick is non-decreasing in every proposal, and a proposal shown
/// after the recorded day can only lose the earlier-midnight test, so a later
/// actual finish never moves a successor earlier. Mirrors the Python
/// `_closed_milestone_link`.
///
/// With a hand-back (`handed_back`, the task's `live_link_on`, #5089) no
/// predecessor is read: the milestone links from that midnight, clamped into the
/// recorded day and the non-working run before it (not below it on the
/// project-start day, #4225), so a lag or recorded-finish edit on a completed
/// predecessor moves none of its successors, and signing off on the shown day
/// keeps the live midnight (#4690). The clamp is read-time only: `forward_pass`
/// returns the hand-back unchanged as `milestone_link_on`, so a clamp a moved
/// project start forced is undone when the start moves back. Its edge
/// (`live_link_at_day_end`) is honored on the project-start day alone, the one
/// floor that shows a live milestone at the start of a day while its links keep a
/// proposal read as the end of the one before.
#[allow(clippy::too_many_arguments)]
fn closed_milestone_link(
    idx: NodeIndex,
    tasks: &[Task],
    pg: &ProjectGraph,
    deps: &[Dependency],
    cals: &PassCalendars,
    links: &[Option<Instant>],
    recorded: NaiveDate,
    start_floor: Option<NaiveDate>,
    handed_back: Option<Instant>,
) -> Result<Instant, String> {
    if let Some((hb, reads_start)) = handed_back {
        let on_start_day = start_floor == Some(recorded);
        let lowest = if on_start_day {
            hb
        } else {
            earliest_equivalent_midnight(recorded, cals.for_node(idx.index()))?
        };
        return Ok((
            hb.max(lowest).min(recorded),
            reads_start || !on_start_day || hb > recorded,
        ));
    }
    let open_work = pg
        .graph
        .edges_directed(idx, Direction::Incoming)
        .any(|e| !tasks[e.source().index()].is_complete());
    if open_work {
        return Ok((recorded, true));
    }
    let (_, _, link) = place_milestone(
        idx,
        tasks,
        pg,
        deps,
        cals,
        &[recorded],
        start_floor,
        links,
        true,
    )?;
    Ok(if link.0 <= recorded {
        link
    } else {
        (recorded, true)
    })
}

/// `(shown, link)` for a completed milestone pinned on `day` (#4343, #4433).
///
/// With no actuals it is an instant at the start of its pinned day, as a live
/// milestone with no links is (#4343): the pair `place_milestone` returns with no
/// predecessors — an SNET after the project start (`start_base`) binds `link`,
/// which is then that day's earliest equivalent midnight (#5094), so marking an
/// SNET-held milestone complete does not move a calendar-day-lagged successor;
/// the project start only bounds where it is shown (#4225), an SNET at or before
/// it is no floor (#4635), and a milestone the data-date cap laid back links from
/// its shown day. With actuals the day is the recorded one (`actual_finish`,
/// else `actual_start`), shown on and — at the end of the day — linked from alike
/// (at the start of the day the caller replaces `link` with the live instant,
/// `closed_milestone_link`, #4690), on the edge of that day the
/// milestone had live (`live_start`, `live_milestone_edge`), which the sign-off
/// pin alone decides (#5017): the end — the next midnight, read like an FS
/// proposal from work — exactly when `Task::live_day_end_on` names that day
/// (#4525), the start otherwise; no predecessor is read for the edge.
/// Mirrors the Python
/// `_pinned_milestone_instant`.
fn pinned_milestone_instant(
    task: &Task,
    calendar: &Calendar,
    day: NaiveDate,
    live_start: bool,
    start_base: NaiveDate,
) -> Result<(Instant, Instant), String> {
    if let Some(recorded) = task.actual_finish.or(task.actual_start) {
        if live_start {
            return Ok(((recorded, true), (recorded, true)));
        }
        // Shown at the end of the recorded day, verbatim; successors read the
        // link like an FS proposal from work, so a weekend actual snaps forward
        // there only. Pairing the snapped reading with the recorded day showed
        // the milestone a day before its instant (#4641).
        let raw = checked_offset_days(recorded, 1)?;
        return Ok(((raw, false), (raw, start_reading(raw, false, calendar)?)));
    }
    // `day` is already the later of the project start and the SNET
    // (`pinned_placement`). Held there by the SNET, past the project start, it
    // links from the day's earliest equivalent midnight, as a live milestone the
    // floor holds with no predecessor does (#5094); an SNET at or before the start
    // is no floor (#4635), so otherwise the link is the shown instant.
    let shown = (day, true);
    if let Some(ps) = task.planned_start {
        if day > start_base && day == next_working_day(ps, calendar)? {
            let earliest = earliest_equivalent_midnight(day, calendar)?;
            if earliest < day {
                return Ok((shown, (earliest, true)));
            }
        }
    }
    Ok((shown, shown))
}

/// Whether `idx` has at least one incoming SF link (#4218, #4220).
///
/// Such a task is not floored at the project start: its floor is
/// `min(project start, SF placement)`, and its SF links already hold it at or after
/// its SF placement, so that floor never binds. Mirrors the Python `_sf_linked`.
pub(crate) fn sf_linked(idx: NodeIndex, pg: &ProjectGraph, deps: &[Dependency]) -> bool {
    pg.graph
        .edges_directed(idx, Direction::Incoming)
        .any(|edge| deps[*edge.weight()].dep_type == DependencyType::SF)
}

/// Split a node's incoming edges into early-start and early-finish constraints.
///
/// FS/SS constrain when the successor may *start*; FF/SF constrain when it may
/// *finish*. Each bound is `next_working_day(anchor + lag)` on the successor's
/// calendar, with the anchor from `edge_anchor` — a milestone predecessor's
/// instant rather than a day it occupies (#4079). The predecessor's dates are
/// unwrapped unconditionally because topological order guarantees every
/// predecessor was scheduled on an earlier iteration of the pass.
fn edge_constraints(
    idx: NodeIndex,
    tasks: &[Task],
    pg: &ProjectGraph,
    deps: &[Dependency],
    cals: &PassCalendars,
    instants: &[Option<Instant>],
) -> Result<(Vec<NaiveDate>, Vec<NaiveDate>), String> {
    let calendar = cals.for_node(idx.index());
    let mut es_constraints: Vec<NaiveDate> = Vec::new();
    let mut ef_constraints: Vec<NaiveDate> = Vec::new();

    for edge in pg.graph.edges_directed(idx, Direction::Incoming) {
        let dep = &deps[*edge.weight()];
        let p = edge.source().index();
        let pred = &tasks[p];
        let anchor = edge_anchor(
            dep.dep_type,
            // A started task's recorded start, not its remaining window (#4523).
            pred.link_start(),
            pred.early_finish.unwrap(),
            instants[p]
                .filter(|_| pred.reads_instant(dep.dep_type))
                .map(|i| i.0),
            cals.for_node(p),
            dep.lag_days(),
        )?;
        let bound = advance_calendar_days(anchor, dep.lag_days(), calendar)?;
        if start_anchored(dep.dep_type) {
            es_constraints.push(bound);
        } else {
            ef_constraints.push(bound);
        }
    }
    Ok((es_constraints, ef_constraints))
}

#[cfg(test)]
mod tests {
    use crate::date::NaiveDate;
    use serde_json::json;

    use crate::models::{Project, TaskResult};
    use crate::schedule_impl;

    /// Schedule a Mon-Fri project starting Mon 2026-01-05 from `(id, days)` tasks
    /// and `(pred, succ, type, lag_days)` links, returning one task's result.
    fn schedule_one(
        tasks: &[(&str, i64)],
        deps: &[(&str, &str, &str, i64)],
        id: &str,
    ) -> TaskResult {
        let project: Project = serde_json::from_value(json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-01-05",
            "tasks": tasks.iter().map(|(t, d)| json!({
                "id": t, "name": t, "duration": (*d as f64) * 86400.0,
            })).collect::<Vec<_>>(),
            "dependencies": deps.iter().map(|(p, s, k, lag)| json!({
                "predecessor_id": p, "successor_id": s, "dep_type": k,
                "lag": (*lag as f64) * 86400.0,
            })).collect::<Vec<_>>(),
        }))
        .expect("test project parses");
        let result = schedule_impl(&project).expect("test project schedules");
        result
            .tasks
            .into_iter()
            .find(|t| t.id == id)
            .expect("task present")
    }

    fn d(day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 1, day).unwrap()
    }

    /// #4206 (Rust port of #4205): `M` sits on Sunday 2026-01-11 midnight, which
    /// the #4173 non-working snap reads as the start of Monday. `M2`'s FS+2d
    /// instant is Tue 2026-01-13 midnight, whose previous day is a working
    /// Monday — so nothing masks the inherited reading. Read fresh (FS), it is
    /// the end of Monday 2026-01-12; the inherited start-of-day reading showed it
    /// a working day later, on Tuesday.
    #[test]
    fn lagged_fs_out_of_a_snapped_milestone_reads_fresh() {
        let m2 = schedule_one(
            &[("T0", 5), ("M", 0), ("M2", 0)],
            &[("T0", "M", "FS", 1), ("M", "M2", "FS", 2)],
            "M2",
        );
        assert_eq!(m2.early_start, d(12));
        assert!(m2.milestone_at_day_end);
    }

    /// #4206: the SS direction. `N` follows one day of work at zero lag, so it
    /// reads as the end of Mon 2026-01-05. `N2`'s SS+1d instant is Wed 2026-01-07
    /// midnight and, read fresh (SS), is the start of Wednesday; inheriting `N`'s
    /// end-of-day reading showed it on Tuesday instead.
    #[test]
    fn lagged_ss_out_of_an_end_of_day_milestone_reads_fresh() {
        let n2 = schedule_one(
            &[("A", 1), ("N", 0), ("N2", 0)],
            &[("A", "N", "FS", 0), ("N", "N2", "SS", 1)],
            "N2",
        );
        assert_eq!(n2.early_start, d(7));
        assert!(!n2.milestone_at_day_end);
    }

    /// #4218: a task whose only link is SF is placed by it even before the project
    /// start. `A` opens the project on Mon 2026-01-05, so `B`'s SF anchor is the
    /// Friday before (2026-01-02); the project-start floor used to hold `B` on
    /// Monday and silently discard the link.
    #[test]
    fn sf_only_task_is_placed_before_the_project_start() {
        let b = schedule_one(&[("A", 3), ("B", 1)], &[("A", "B", "SF", 0)], "B");
        assert_eq!(b.early_start, NaiveDate::from_ymd_opt(2026, 1, 2).unwrap());
        assert_eq!(b.early_finish, NaiveDate::from_ymd_opt(2026, 1, 2).unwrap());
    }

    /// #4220: a task with an SF link has the project-start floor
    /// `min(project start, SF placement)`. `C`'s SF link places it on Fri 01-02 and
    /// the FS lead from `X` lands on Mon 2025-12-29, so `C` stays on Friday. Before
    /// #4220 any FS link floored it on Monday 01-05.
    #[test]
    fn a_non_binding_non_sf_link_keeps_the_sf_placement() {
        let c = schedule_one(
            &[("A", 3), ("X", 3), ("C", 1)],
            &[("A", "C", "SF", 0), ("X", "C", "FS", -10)],
            "C",
        );
        assert_eq!(c.early_start, NaiveDate::from_ymd_opt(2026, 1, 2).unwrap());
    }

    /// #4220: a binding lead on an SF-linked task is not floored either. `C` (2d)
    /// would run Thu 01-01..Fri 01-02 on its SF link; the FS lead from `X` (Thu
    /// 01-08 - 6 = Fri 01-02) binds, so `C` starts Friday, before the project start.
    /// Without the SF link the same lead is floored on Monday 01-05.
    #[test]
    fn a_binding_lead_on_an_sf_linked_task_may_sit_before_the_start() {
        let tasks = [("A", 3), ("X", 3), ("C", 2)];
        let lead = ("X", "C", "FS", -6);
        let c = schedule_one(&tasks, &[("A", "C", "SF", 0), lead], "C");
        assert_eq!(c.early_start, NaiveDate::from_ymd_opt(2026, 1, 2).unwrap());
        let floored = schedule_one(&tasks, &[lead], "C");
        assert_eq!(floored.early_start, d(5));
    }

    /// #4220 / #4273: a shorter SF lag never finishes work later. `T0 -SF(l)-> T2`
    /// plus `T1 -FF(-5)-> T2`: at lag -1 the FF lead binds, and the first #4220 rule
    /// floored `T2` on Monday, a working day after lag 0's Friday.
    #[test]
    fn a_shorter_sf_lag_never_finishes_work_later() {
        let tasks = [("T0", 1), ("T1", 3), ("T2", 1)];
        let mut previous = None;
        for lag in -6..4 {
            let t2 = schedule_one(
                &tasks,
                &[("T0", "T2", "SF", lag), ("T1", "T2", "FF", -5)],
                "T2",
            );
            if let Some(p) = previous {
                assert!(t2.early_finish >= p, "lag {lag}");
            }
            previous = Some(t2.early_finish);
        }
    }

    /// The zero-lag half of the rule is unchanged: `P` is the start of Tue
    /// 2026-01-06 (SS+1d from work), and `P2`, FS+0d from it, is the same
    /// midnight, so it keeps that reading rather than the fresh FS one (end of
    /// Monday).
    #[test]
    fn zero_lag_out_of_a_milestone_still_inherits_its_reading() {
        let p2 = schedule_one(
            &[("S", 3), ("P", 0), ("P2", 0)],
            &[("S", "P", "SS", 1), ("P", "P2", "FS", 0)],
            "P2",
        );
        assert_eq!(p2.early_start, d(6));
        assert!(!p2.milestone_at_day_end);
    }

    /// #4225: the project-start floor only places a milestone where it is shown.
    /// `T1 -SF(-2cd)-> T2` puts SF-linked `T2` on Wed 2025-12-31, so `T2 -FS(2cd)->
    /// T3` measures from midnight 2026-01-01 and is floored at Mon 2026-01-05.
    /// Splitting that link with `M` must land `T3` on the same day — `M` is shown
    /// on Monday, but `T3`'s lag counts from `M`'s pre-floor instant. Measuring it
    /// from the floored instant put `T3` on Tuesday. This asserts the correct
    /// outcome, not just agreement with the Python engine.
    #[test]
    fn a_milestone_floored_at_project_start_passes_its_raw_instant_on() {
        let tasks = [
            ("T0", 0),
            ("T1", 0),
            ("T2", 0),
            ("T3", 0),
            ("T4", 0),
            ("T5", 2),
        ];
        let sf = ("T1", "T2", "SF", -2);
        let direct = schedule_one(&tasks, &[sf, ("T2", "T3", "FS", 2)], "T3");
        let mut with_m = tasks.to_vec();
        with_m.push(("M", 0));
        let deps = [sf, ("T2", "M", "FS", 0), ("M", "T3", "FS", 2)];
        let via_m = schedule_one(&with_m, &deps, "T3");
        let m = schedule_one(&with_m, &deps, "M");
        assert_eq!(direct.early_start, d(5));
        assert_eq!(via_m.early_start, direct.early_start);
        assert_eq!(via_m.late_start, direct.late_start);
        assert_eq!(via_m.total_float, direct.total_float);
        // M is still never shown before the project start, nor late before early.
        assert_eq!((m.early_start, m.late_start), (d(5), d(5)));
    }

    /// Every task's result, as JSON so two schedules compare field by field.
    fn schedule_all(tasks: &[(&str, i64)], deps: &[(&str, &str, &str, i64)]) -> serde_json::Value {
        let ids: Vec<&str> = tasks.iter().map(|(t, _)| *t).collect();
        serde_json::to_value(
            ids.iter()
                .map(|id| schedule_one(tasks, deps, id))
                .collect::<Vec<_>>(),
        )
        .expect("results serialize")
    }

    /// #4272: a lagged FF link into a milestone proposes a raw instant. `A` finishes
    /// Fri 2026-01-09 (Saturday midnight); +1 day is Sunday midnight, the start of
    /// Monday 01-12, so `C` starts Monday — as with FS+1d. Snapping the lagged date
    /// forward as if `M` had a finish day started `C` on Tuesday.
    #[test]
    fn lagged_ff_into_a_milestone_lands_where_fs_does() {
        let tasks = [("A", 5), ("M", 0), ("C", 1)];
        let c = schedule_one(&tasks, &[("A", "M", "FF", 1), ("M", "C", "FS", 0)], "C");
        assert_eq!(c.early_start, d(12));
        assert_eq!(c.total_float, 0.0);
        for lag in -4..8 {
            assert_eq!(
                schedule_all(&tasks, &[("A", "M", "FF", lag), ("M", "C", "FS", 0)]),
                schedule_all(&tasks, &[("A", "M", "FS", lag), ("M", "C", "FS", 0)]),
                "lag {lag}"
            );
        }
    }

    /// #4272: SF into a milestone is its anchor instant — the close of the working
    /// day before the predecessor starts — plus the lag. `S` starts Mon 01-12, so
    /// with no lag or a lead it anchors where `A(5d)` finishes, and schedules `M`
    /// as `A -FS(l)-> M` does. A positive lag counts from `S`'s start instant
    /// itself (#4333), two calendar days after `A`'s finish instant, so it
    /// schedules as `A -FS(l+2)-> M`.
    #[test]
    fn lagged_sf_into_a_milestone_is_its_anchor_instant_plus_the_lag() {
        let tasks = [("A", 5), ("S", 2), ("M", 0), ("C", 1)];
        for lag in -4..8 {
            let fs_lag = if lag > 0 { lag + 2 } else { lag };
            let sf = [
                ("A", "S", "FS", 0),
                ("S", "M", "SF", lag),
                ("M", "C", "FS", 0),
            ];
            let fs = [
                ("A", "S", "FS", 0),
                ("A", "M", "FS", fs_lag),
                ("M", "C", "FS", 0),
            ];
            for id in ["M", "C"] {
                let (a, b) = (schedule_one(&tasks, &sf, id), schedule_one(&tasks, &fs, id));
                assert_eq!(a.early_start, b.early_start, "{id} lag {lag}");
                assert_eq!(
                    a.milestone_at_day_end, b.milestone_at_day_end,
                    "{id} lag {lag}"
                );
            }
        }
    }

    /// #4273: an FF link out of a milestone anchors on its own instant. `M0` sits at
    /// the start of Mon 01-05; `M0 -FF-> M1` must put `M1` there too, so the +1d
    /// lag after it starts `T` on Tuesday. Anchoring on the close of Friday let the
    /// weekend absorb the lag and started `T` on Monday.
    #[test]
    fn ff_out_of_a_start_of_day_milestone_anchors_on_its_instant() {
        let tasks = [("M0", 0), ("M1", 0), ("T", 1)];
        let t = schedule_one(&tasks, &[("M0", "M1", "FF", 0), ("M1", "T", "FS", 1)], "T");
        assert_eq!(t.early_start, d(6));
        for lag in -4..8 {
            assert_eq!(
                schedule_all(&tasks, &[("M0", "M1", "FF", lag), ("M1", "T", "FS", 1)]),
                schedule_all(&tasks, &[("M0", "M1", "FS", lag), ("M1", "T", "FS", 1)]),
                "lag {lag}"
            );
        }
    }

    /// #4273, into work: a lagged FF counts from the day `M0`'s instant closes.
    /// Monday midnight +2 closes Tuesday, so `W` finishes Tuesday; from the close
    /// of Friday, +2 was Sunday, snapped to Monday.
    #[test]
    fn a_lagged_ff_out_of_a_milestone_into_work_counts_from_the_instant() {
        let tasks = [("M0", 0), ("W", 1)];
        for (lag, finish) in [(0, 5), (1, 5), (2, 6), (3, 7)] {
            let w = schedule_one(&tasks, &[("M0", "W", "FF", lag)], "W");
            assert_eq!(w.early_finish, d(finish), "lag {lag}");
        }
    }

    /// #4273, leads: an FF lead out of a start-of-day milestone counts back from
    /// the zero-lag anchor (the close of Friday), so `W`'s finish is monotone in
    /// the lag. `A` ends Fri 01-09 and FS+2 puts `M` at the start of Mon 01-12.
    /// Counted from the day the instant closes, a one-day lead named Saturday and
    /// snapped forward, finishing `W` on Monday — later than zero lag's Friday.
    #[test]
    fn an_ff_lead_out_of_a_milestone_is_monotone_in_the_lag() {
        let tasks = [("A", 5), ("M", 0), ("W", 1)];
        let expected = [
            (-4, 5),
            (-3, 6),
            (-2, 7),
            (-1, 8),
            (0, 9),
            (1, 12),
            (2, 13),
            (3, 14),
            (4, 15),
            (5, 16),
            (6, 19),
            (7, 19),
        ];
        let mut previous = None;
        for (lag, finish) in expected {
            let deps = [("A", "M", "FS", 2), ("M", "W", "FF", lag)];
            let w = schedule_one(&tasks, &deps, "W");
            assert_eq!(w.early_finish, d(finish), "lag {lag}");
            if let Some(p) = previous {
                assert!(
                    w.early_finish >= p,
                    "lag {lag} finishes before lag {}",
                    lag - 1
                );
            }
            previous = Some(w.early_finish);
        }
    }

    /// #4333: a positive SF lag counts from the day the predecessor's start
    /// instant closes, not from the working day before it, so a weekend between
    /// the two cannot absorb the lag. `W` starts Mon 2026-01-05 (the project
    /// start) and `W -SF+2d-> X(1d)` finishes `X` on Tue 01-06, as MS Project
    /// does; pre-snapping the anchor to Fri 01-02 put the lag on Sunday and
    /// finished `X` on Monday. The same holds out of a milestone `M` at the start
    /// of Monday. The finish is monotone in the lag, and the backward pass
    /// inverts the same rule: a driving link that lands on a working day leaves
    /// `W`/`M` zero float.
    #[test]
    fn a_positive_sf_lag_is_not_absorbed_by_a_weekend() {
        let expected = [
            (-2, (2025, 12, 31)),
            (-1, (2026, 1, 1)),
            (0, (2026, 1, 2)),
            (1, (2026, 1, 5)),
            (2, (2026, 1, 6)),
            (3, (2026, 1, 7)),
            (5, (2026, 1, 9)),
            (6, (2026, 1, 12)),
        ];
        for pred in [("W", 1), ("M", 0)] {
            let tasks = [pred, ("X", 1)];
            let mut previous = None;
            for (lag, (y, m, day)) in expected {
                let deps = [(pred.0, "X", "SF", lag)];
                let x = schedule_one(&tasks, &deps, "X");
                let want = NaiveDate::from_ymd_opt(y, m, day).unwrap();
                assert_eq!(x.early_finish, want, "{} lag {lag}", pred.0);
                if let Some(p) = previous {
                    assert!(x.early_finish >= p, "{} lag {lag}", pred.0);
                }
                previous = Some(x.early_finish);
                // Lag 6 lands on Saturday, so the weekend legitimately gives the
                // predecessor slack (a calendar-day lag, #2534) — not a 4333 case.
                if (1..=5).contains(&lag) {
                    let p = schedule_one(&tasks, &deps, pred.0);
                    assert_eq!(p.total_float, 0.0, "{} lag {lag}", pred.0);
                }
            }
        }
    }

    /// #4225: a data-date floor is not a display bound — an unreached milestone
    /// happens no earlier than "as of now". Monday's start is the same
    /// working-time point as Saturday 00:00, and a linked milestone held there links
    /// from that earliest midnight (#4883): the 2cd lag lands on Monday, where `B`'s
    /// own data-date floor holds it, not on Wednesday.
    #[test]
    fn a_data_date_floored_milestone_still_moves_its_successor() {
        let project: Project = serde_json::from_value(json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-01-05",
            "status_date": "2026-01-12",
            "tasks": [
                {"id": "A", "name": "A", "duration": 86400.0,
                 "actual_start": "2026-01-05", "actual_finish": "2026-01-05"},
                {"id": "M", "name": "M", "duration": 0.0},
                {"id": "B", "name": "B", "duration": 86400.0},
            ],
            "dependencies": [
                {"predecessor_id": "A", "successor_id": "M", "dep_type": "FS", "lag": 0.0},
                {"predecessor_id": "M", "successor_id": "B", "dep_type": "FS", "lag": 172800.0},
            ],
        }))
        .expect("test project parses");
        let result = schedule_impl(&project).expect("test project schedules");
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        assert_eq!(b.early_start, d(12));
    }

    /// #4883: the link instant of a floored milestone never decreases as its
    /// predecessor slips. `T1(1d) -SS+1d-> M -FS+1d-> B` on Monday-to-Friday, `M`
    /// with a Monday 01-12 SNET: slipping `T1` from Monday 01-05 to Friday 01-09
    /// walks the link from Tuesday 00:00 to Saturday 00:00, and `B` must hold at
    /// the start of Monday 01-12 throughout, never jumping from Tuesday back.
    #[test]
    fn slipping_into_a_floored_milestone_never_moves_its_successor_earlier() {
        let mut last = None;
        for day in 5..=9 {
            let project: Project = serde_json::from_value(json!({
                "id": "p",
                "name": "p",
                "start_date": "2026-01-05",
                "tasks": [
                    {"id": "T1", "name": "T1", "duration": 86400.0,
                     "planned_start": format!("2026-01-{day:02}")},
                    {"id": "M", "name": "M", "duration": 0.0, "planned_start": "2026-01-12"},
                    {"id": "B", "name": "B", "duration": 0.0},
                ],
                "dependencies": [
                    {"predecessor_id": "T1", "successor_id": "M", "dep_type": "SS", "lag": 86400.0},
                    {"predecessor_id": "M", "successor_id": "B", "dep_type": "FS", "lag": 86400.0},
                ],
            }))
            .expect("test project parses");
            let result = schedule_impl(&project).expect("test project schedules");
            let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
            let at = (b.early_start, b.milestone_at_day_end);
            if let Some(prev) = last {
                assert!(
                    at >= prev,
                    "T1 on 01-{day:02}: B moved earlier {prev:?} -> {at:?}"
                );
            }
            last = Some(at);
        }
        assert_eq!(last.map(|l| l.0), Some(d(12)));
    }

    /// #4883: recording a live milestone's `actual_start` a day later never moves
    /// its successor earlier, across a weekend too. `T1(1d) -FS-> M -FS+2d-> B` on
    /// Monday-to-Friday, `M` started on each day from Friday 01-09 to Tuesday 01-13.
    /// A verbatim Sunday floor once linked from itself (B at the end of Monday)
    /// while a Monday one linked from Saturday 00:00 (B at the start of Monday);
    /// both now reach back to Saturday 00:00, the start of the non-working run.
    #[test]
    fn a_later_weekend_actual_start_never_moves_its_successor_earlier() {
        let mut last = None;
        let mut weekend = Vec::new();
        for day in 9..=13 {
            let project: Project = serde_json::from_value(json!({
                "id": "p",
                "name": "p",
                "start_date": "2026-01-05",
                "tasks": [
                    {"id": "T1", "name": "T1", "duration": 86400.0},
                    {"id": "M", "name": "M", "duration": 0.0, "percent_complete": 0.0,
                     "actual_start": format!("2026-01-{day:02}")},
                    {"id": "B", "name": "B", "duration": 0.0},
                ],
                "dependencies": [
                    {"predecessor_id": "T1", "successor_id": "M", "dep_type": "FS", "lag": 0.0},
                    {"predecessor_id": "M", "successor_id": "B", "dep_type": "FS", "lag": 2.0 * 86400.0},
                ],
            }))
            .expect("test project parses");
            let result = schedule_impl(&project).expect("test project schedules");
            let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
            let at = (b.early_start, b.milestone_at_day_end);
            if let Some(prev) = last {
                assert!(
                    at >= prev,
                    "M started 01-{day:02}: B moved earlier {prev:?} -> {at:?}"
                );
            }
            if (10..=12).contains(&day) {
                weekend.push(at);
            }
            last = Some(at);
        }
        assert_eq!(weekend, vec![(d(12), false); 3]);
    }

    /// Schedule `A` (20d, started 2026-01-04 — a Sunday — `pct`% done) `-kind+lag->`
    /// `B` (3d) at data date `status`, returning `B` and `A`.
    fn started_link(kind: &str, lag: i64, pct: f64, status: &str) -> (TaskResult, TaskResult) {
        let project: Project = serde_json::from_value(json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-01-05",
            "status_date": status,
            "tasks": [
                {"id": "A", "name": "A", "duration": 20.0 * 86400.0,
                 "percent_complete": pct, "actual_start": "2026-01-04"},
                {"id": "B", "name": "B", "duration": 3.0 * 86400.0},
            ],
            "dependencies": [
                {"predecessor_id": "A", "successor_id": "B", "dep_type": kind,
                 "lag": (lag as f64) * 86400.0},
            ],
        }))
        .expect("test project parses");
        let mut result = schedule_impl(&project).expect("test project schedules");
        let b = result.tasks.iter().position(|t| t.id == "B").unwrap();
        let b = result.tasks.remove(b);
        let a = result.tasks.into_iter().find(|t| t.id == "A").unwrap();
        (b, a)
    }

    /// #4523 property: a status update that moves only the data date must not move
    /// an SS/SF successor whose link bound is still ahead of it. Before the fix the
    /// link measured from the data-date-floored remaining window, so each update
    /// re-added the lag (SS+10: 01-16 at a 01-06 data date, 01-19 at 01-08).
    #[test]
    fn started_ss_sf_successor_ignores_the_data_date() {
        for kind in ["SS", "SF"] {
            for lag in [0, 3, 10] {
                for pct in [0.0, 20.0] {
                    let (base, _) = started_link(kind, lag, pct, "2026-01-05");
                    for status in ["2026-01-06", "2026-01-07", "2026-01-08"] {
                        if NaiveDate::parse_iso(status).unwrap() >= base.early_start {
                            break;
                        }
                        let (moved, _) = started_link(kind, lag, pct, status);
                        assert_eq!(
                            (moved.early_start, moved.early_finish),
                            (base.early_start, base.early_finish),
                            "{kind}+{lag} at {pct}% moved at data date {status}"
                        );
                    }
                }
            }
        }
        // Known answers, measured from the Sunday actual read in working time as the
        // start of Monday 01-05 (#4702): SS+10 = Thu 01-15; SF+10 finishes on
        // 01-04 + 10 = Wed 01-14.
        assert_eq!(
            started_link("SS", 10, 20.0, "2026-01-08").0.early_start,
            d(15)
        );
        assert_eq!(
            started_link("SF", 10, 20.0, "2026-01-08").0.early_finish,
            d(14)
        );
    }

    /// #4523: the SS link measures from a start that already happened, so it puts
    /// no late-date bound on the started task — `B` drives the finish and `A`
    /// keeps the float its remaining work has — and an SS link that holds its
    /// successor is still that successor's driving edge.
    #[test]
    fn started_ss_link_bounds_no_late_date_and_still_drives() {
        let project: Project = serde_json::from_value(json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-01-05",
            "status_date": "2026-01-12",
            "tasks": [
                {"id": "A", "name": "A", "duration": 20.0 * 86400.0,
                 "percent_complete": 20.0, "actual_start": "2026-01-05"},
                {"id": "B", "name": "B", "duration": 30.0 * 86400.0},
                {"id": "C", "name": "C", "duration": 1.0 * 86400.0},
            ],
            "dependencies": [
                {"predecessor_id": "A", "successor_id": "B", "dep_type": "SS", "lag": 2.0 * 86400.0},
                {"predecessor_id": "A", "successor_id": "C", "dep_type": "SS", "lag": 10.0 * 86400.0},
            ],
        }))
        .expect("test project parses");
        let result = schedule_impl(&project).expect("test project schedules");
        let by = |id: &str| result.tasks.iter().find(|t| t.id == id).unwrap();
        assert!(by("B").is_critical);
        assert!(!by("A").is_critical);
        assert!(by("A").total_float > 0.0);
        assert_eq!(by("A").free_float, by("A").total_float);
        assert_eq!(by("C").early_start, d(15));
        let driving: Vec<_> = result
            .driving_edges
            .iter()
            .map(|e| (e.predecessor_id.as_str(), e.successor_id.as_str()))
            .collect();
        assert_eq!(driving, vec![("A", "C")]);
    }

    /// #5182: in-progress work with no recorded `actual_start` is measured from its
    /// remaining window (`early_start`), not from its derived span start
    /// (`scheduled_start`, which the bar still shows), and the link keeps its
    /// late-date bound. `A` (20d, 50%, no actual) `-SS+16d->` `B` (30d) at a Mon
    /// 2026-03-09 data date: A's remaining 10 days run 03-09..03-20, its bar backs
    /// 20 working days off 03-20 to 02-23, and B starts 03-09 + 16 = Wed 03-25
    /// (it was 02-23 + 16 = 03-11 before #5182). A is critical through the link.
    #[test]
    fn no_actual_start_link_measures_from_early_start_and_keeps_its_bound() {
        let project: Project = serde_json::from_value(json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-03-02",
            "status_date": "2026-03-09",
            "tasks": [
                {"id": "A", "name": "A", "duration": 20.0 * 86400.0, "percent_complete": 50.0},
                {"id": "B", "name": "B", "duration": 30.0 * 86400.0},
            ],
            "dependencies": [
                {"predecessor_id": "A", "successor_id": "B", "dep_type": "SS",
                 "lag": 16.0 * 86400.0},
            ],
        }))
        .expect("test project parses");
        let result = schedule_impl(&project).expect("test project schedules");
        let by = |id: &str| result.tasks.iter().find(|t| t.id == id).unwrap();
        let ymd = |m, d| NaiveDate::from_ymd_opt(2026, m, d).unwrap();
        assert_eq!(by("A").scheduled_start, ymd(2, 23));
        assert_eq!(by("A").early_start, ymd(3, 9));
        assert_eq!(by("B").early_start, ymd(3, 25));
        assert!(by("A").is_critical);
        assert_eq!(by("A").free_float, 0.0);
        assert_eq!(result.driving_edges.len(), 1);
    }

    /// #5182 issue repro, hand-computed: `A` (2, 4 or 6 days, 50%, no actual)
    /// `-SS+2d->` `B` (5d), project start Mon 2026-03-02, data date Wed 03-11. A's
    /// remaining work starts on the data date whatever its length, so B starts
    /// 03-11 + 2 = Fri 03-13 and runs 03-13, 03-16..03-19: the finish is 03-19 for
    /// all three. Measured from the derived span start a longer A finished the
    /// project earlier (03-18 at 2 days, 03-17 at 4).
    #[test]
    fn lengthening_a_percent_only_task_never_moves_its_ss_successor_earlier() {
        for days in [2.0, 4.0, 6.0] {
            let project: Project = serde_json::from_value(json!({
                "id": "p",
                "name": "p",
                "start_date": "2026-03-02",
                "status_date": "2026-03-11",
                "tasks": [
                    {"id": "A", "name": "A", "duration": days * 86400.0,
                     "percent_complete": 50.0},
                    {"id": "B", "name": "B", "duration": 5.0 * 86400.0},
                ],
                "dependencies": [
                    {"predecessor_id": "A", "successor_id": "B", "dep_type": "SS",
                     "lag": 2.0 * 86400.0},
                ],
            }))
            .expect("test project parses");
            let result = schedule_impl(&project).expect("test project schedules");
            let by = |id: &str| result.tasks.iter().find(|t| t.id == id).unwrap();
            let ymd = |m, d| NaiveDate::from_ymd_opt(2026, m, d).unwrap();
            assert_eq!(by("A").early_start, ymd(3, 11), "{days}");
            assert_eq!(by("B").early_start, ymd(3, 13), "{days}");
            assert_eq!(result.project_finish, ymd(3, 19), "{days}");
        }
    }

    /// #5094: `M` held on Mon 2026-01-12 by its SNET, `M -FS+2d-> B`. Live, `M`
    /// links from Sat 2026-01-10 00:00, the earliest midnight equivalent to its
    /// floor, so `B` starts Mon 01-12. Marked complete with no actuals it is pinned
    /// on the same day and must link from the same midnight; the pinned path linked
    /// from Monday and started `B` on Wed 01-14.
    #[test]
    fn marking_an_snet_held_milestone_complete_without_actuals_moves_nothing() {
        for pct in [0.0, 100.0] {
            let project: Project = serde_json::from_value(json!({
                "id": "p",
                "name": "p",
                "start_date": "2026-01-05",
                "tasks": [
                    {"id": "M", "name": "M", "duration": 0.0, "percent_complete": pct,
                     "planned_start": "2026-01-12"},
                    {"id": "B", "name": "B", "duration": 86400.0},
                ],
                "dependencies": [
                    {"predecessor_id": "M", "successor_id": "B", "dep_type": "FS", "lag": 2.0 * 86400.0},
                ],
            }))
            .expect("test project parses");
            let result = schedule_impl(&project).expect("test project schedules");
            let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
            assert_eq!(b.early_start, d(12), "percent_complete {pct}");
        }
    }
}
