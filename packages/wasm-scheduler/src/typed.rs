//! Typed-array drag-preview result (#1856).
//!
//! The stateless JSON entry points ([`crate::compute_schedule`],
//! [`crate::wasm_incremental_update`]) and the session's JSON `recalc*` methods
//! serialize a [`crate::models::ScheduleResult`] to a JSON *string* every call.
//! On a drag — where the same project is recomputed every animation frame — that
//! string is then copied UTF-8 → UTF-16 across the WASM boundary and `JSON.parse`d
//! into thousands of fresh JS objects. At 5k tasks that serialization/parse alone
//! blows the 16.7 ms frame budget.
//!
//! This module produces the same per-task CPM facts as **columnar typed arrays**
//! instead, indexed by the session's stable dense node order:
//!
//! - `early_start` / `early_finish` / `late_start` / `late_finish` — `i32` **day
//!   ordinals relative to the session epoch** (`project.start_date`). A JS caller
//!   reconstructs a date as `epoch + ordinal` days, using the epoch exposed once
//!   at session creation.
//! - `scheduled_start` — `i32` day ordinal of the task's whole-span start
//!   (ADR-0752); differs from `early_start` for in-progress tasks, so a bar must
//!   be painted from this, not `early_start`.
//! - `milestone_at_day_end` — `u8` (0/1): a milestone sitting at the end of its
//!   shown day (#4079), needed to compute a slip correctly across a weekend.
//! - `total_float` / `free_float` — `f64` **seconds** (the exact unit the JSON
//!   `TaskResult` carries, so values are bit-for-bit comparable; JS divides by
//!   86 400 for working days, as it already does for the JSON shape).
//! - `is_critical` — `u8` (0/1) per task. A `Uint8Array` was chosen over a packed
//!   bitset: at one byte per task it is ~5 KB for 5k tasks (negligible) and needs
//!   no bit-unpacking on the JS side.
//! - `node_indices` — the dense node position of each row. For a full recalc this
//!   is `0..N`; for the incremental recalc it is the nodes reachable from the
//!   dragged task plus every node whose output moved relative to the input
//!   project (#4101) — i.e. this array *is* the delta-emit.
//!
//! The driving-edge set (`ScheduleResult.driving_edges`) is deliberately not a
//! column: a preview that draws the link hierarchy must take it from the JSON path.
//!
//! Task **ids never cross the boundary per frame**: the caller reads the id
//! ordering **once** (via [`crate::SchedulerSession::task_ids`]) and maps
//! `row → node = node_indices[row] → id = ids[node]`. Because a drag moves a
//! bar's *date*, not the network topology, the id ordering and epoch are constant
//! for the whole session.
//!
//! The columns are built into a resident scratch `Vec<Task>` (owned by the
//! session) so the per-frame path no longer deep-clones `project.tasks` — the two
//! heap `String`s per task (id, name) stay resident and only the `Copy` input
//! fields are refreshed before the passes overwrite the computed fields.

use crate::date::NaiveDate;

use crate::backward::backward_pass;
use crate::floats::compute_floats;
use crate::forward::forward_pass;
use crate::graph::ProjectGraph;
use crate::incremental::{downstream_mask, emit_mask};
use crate::models::{Project, Task};

/// Columnar CPM result for a set of tasks, indexed by their row position.
///
/// Pure data (no `wasm_bindgen`/`JsValue`) so native tests can assert
/// correctness parity against the JSON [`crate::models::ScheduleResult`]. The
/// wasm-facing [`crate::DragResult`] is a thin wrapper that hands these columns
/// to JS as typed arrays.
pub(crate) struct TypedResult {
    /// Dense node position of each row (row → node). `0..N` for a full recalc;
    /// for an incremental recalc, the downstream subset plus every task whose
    /// output moved (the delta, #4101).
    pub node_indices: Vec<u32>,
    /// Day ordinals relative to the session epoch.
    pub early_start: Vec<i32>,
    pub early_finish: Vec<i32>,
    pub late_start: Vec<i32>,
    pub late_finish: Vec<i32>,
    /// Span-start day ordinals (ADR-0752): the task's whole-span start, which
    /// differs from `early_start` (remaining-work start) for in-progress tasks.
    pub scheduled_start: Vec<i32>,
    /// 1 if a zero-duration milestone sits at the END of its shown day (#4079),
    /// else 0 — one entry per row. Needed to compute slips across a weekend.
    pub milestone_at_day_end: Vec<u8>,
    /// Float in seconds (parity with `TaskResult`), one entry per row.
    pub total_float: Vec<f64>,
    pub free_float: Vec<f64>,
    /// 1 if the task is on the critical path, else 0 — one entry per row.
    pub is_critical: Vec<u8>,
    /// Whole-project aggregates, as epoch-relative day ordinals.
    pub project_start: i32,
    pub project_finish: i32,
}

impl TypedResult {
    fn with_capacity(cap: usize) -> Self {
        TypedResult {
            node_indices: Vec::with_capacity(cap),
            early_start: Vec::with_capacity(cap),
            early_finish: Vec::with_capacity(cap),
            late_start: Vec::with_capacity(cap),
            late_finish: Vec::with_capacity(cap),
            scheduled_start: Vec::with_capacity(cap),
            milestone_at_day_end: Vec::with_capacity(cap),
            total_float: Vec::with_capacity(cap),
            free_float: Vec::with_capacity(cap),
            is_critical: Vec::with_capacity(cap),
            project_start: 0,
            project_finish: 0,
        }
    }

    /// Append task at dense node position `node` (its computed fields are set by
    /// the passes that ran just before this call).
    fn push(&mut self, node: usize, t: &Task, epoch: NaiveDate) {
        self.node_indices.push(node as u32);
        self.early_start
            .push(to_ordinal(t.early_start.unwrap(), epoch));
        self.early_finish
            .push(to_ordinal(t.early_finish.unwrap(), epoch));
        self.late_start
            .push(to_ordinal(t.late_start.unwrap(), epoch));
        self.late_finish
            .push(to_ordinal(t.late_finish.unwrap(), epoch));
        self.scheduled_start
            .push(to_ordinal(t.scheduled_start.unwrap(), epoch));
        self.milestone_at_day_end
            .push(u8::from(t.milestone_at_day_end));
        self.total_float.push(t.total_float);
        self.free_float.push(t.free_float);
        self.is_critical.push(u8::from(t.is_critical));
    }
}

/// A date as a day ordinal relative to `epoch` (`project.start_date`). Both use
/// `num_days_from_ce`, so the subtraction is exact; the result fits `i32` for any
/// date the validator admits (spans are bounded well under `i32::MAX` days).
fn to_ordinal(date: NaiveDate, epoch: NaiveDate) -> i32 {
    date.num_days_from_ce() - epoch.num_days_from_ce()
}

/// Refresh the scratch buffer's *input* fields from `project` without touching
/// its resident `String`s (id, name) or `Option<String>`s (calendar_id,
/// delivery_mode) — those are constant for the whole session (a drag moves only
/// `planned_start`), so re-cloning them every frame is exactly the allocation
/// this path exists to avoid. All refreshed fields are `Copy`, so this is
/// allocation-free. The passes overwrite every computed field, so stale computed
/// values from the previous frame never leak.
fn sync_inputs(scratch: &mut [Task], project: &Project) {
    for (dst, src) in scratch.iter_mut().zip(project.tasks.iter()) {
        dst.duration = src.duration;
        dst.planned_start = src.planned_start;
        dst.planned_finish = src.planned_finish;
        dst.percent_complete = src.percent_complete;
        dst.actual_start = src.actual_start;
        dst.actual_finish = src.actual_finish;
        dst.optimistic_duration = src.optimistic_duration;
        dst.most_likely_duration = src.most_likely_duration;
        dst.pessimistic_duration = src.pessimistic_duration;
        dst.story_points = src.story_points;
    }
}

/// Run the three CPM passes (forward → backward → floats) over `scratch` in
/// place, returning the project finish. Identical math to
/// [`crate::compute_full`] / [`crate::incremental::compute_downstream`]; the only
/// difference is that the caller owns `scratch`, so no per-frame `Vec<Task>`
/// clone is paid.
fn run_passes(
    scratch: &mut [Task],
    project: &Project,
    pg: &ProjectGraph,
) -> Result<NaiveDate, String> {
    // Per-task calendars (ADR-0120 D3); uniform = single-calendar fast path.
    let cals = crate::calendar::PassCalendars::resolve(project);

    let instants = forward_pass(
        scratch,
        &pg.topo_order,
        pg,
        &project.dependencies,
        project.start_date,
        &cals,
        project.status_date,
    )?;

    let project_finish = scratch
        .iter()
        .filter_map(|t| t.early_finish)
        .max()
        .ok_or("No tasks with early_finish after forward pass")?;

    let float_lates = backward_pass(
        scratch,
        &pg.topo_order,
        pg,
        &project.dependencies,
        project_finish,
        &cals,
        &instants,
    )?;

    compute_floats(
        scratch,
        &pg.topo_order,
        pg,
        &project.dependencies,
        &cals,
        &instants,
        &float_lates,
    )?;

    Ok(project_finish)
}

/// Ensure `scratch` mirrors the project's task set. A session never changes its
/// topology, so this is a one-time clone on the first call (or a defensive
/// re-clone if a length mismatch ever appears); subsequent frames reuse it.
fn ensure_scratch(scratch: &mut Vec<Task>, project: &Project) {
    if scratch.len() != project.tasks.len() {
        *scratch = project.tasks.clone();
    }
}

/// Full CPM over the cached graph, emitted as columnar typed arrays indexed by
/// dense node order (`node_indices == 0..N`). No JSON, no per-frame task clone.
pub(crate) fn compute_full_typed(
    project: &Project,
    pg: &ProjectGraph,
    scratch: &mut Vec<Task>,
    epoch: NaiveDate,
) -> Result<TypedResult, String> {
    ensure_scratch(scratch, project);
    sync_inputs(scratch, project);
    let project_finish = run_passes(scratch, project, pg)?;
    let project_start = scratch.iter().filter_map(|t| t.early_start).min().unwrap();

    let n = scratch.len();
    let mut result = TypedResult::with_capacity(n);
    for (node, t) in scratch.iter().enumerate() {
        result.push(node, t, epoch);
    }
    result.project_start = to_ordinal(project_start, epoch);
    result.project_finish = to_ordinal(project_finish, epoch);
    Ok(result)
}

/// Incremental CPM over the cached graph, emitted as columnar typed arrays.
/// Tasks reachable from `changed_task_id` (inclusive) and every task whose
/// output moved relative to the input project are pushed, so `node_indices` is
/// the drag delta (#4101). Whole-project aggregates are still computed
/// over the full task set, matching the JSON path.
pub(crate) fn compute_downstream_typed(
    project: &Project,
    pg: &ProjectGraph,
    scratch: &mut Vec<Task>,
    epoch: NaiveDate,
    changed_task_id: &str,
) -> Result<TypedResult, String> {
    // Resolve + reject a stale id BEFORE running the passes (#1087).
    let mask = downstream_mask(pg, changed_task_id, project.tasks.len())?;

    ensure_scratch(scratch, project);
    sync_inputs(scratch, project);
    let project_finish = run_passes(scratch, project, pg)?;
    let project_start = scratch.iter().filter_map(|t| t.early_start).min().unwrap();

    // Same emitted set as the JSON path (#4101): downstream, plus every task whose
    // output moved relative to the input project — not relative to the scratch
    // buffer, which holds the previous frame and would make the set depend on
    // the call history.
    let emit = emit_mask(mask, &project.tasks, scratch);
    let emit_count = emit.iter().filter(|&&d| d).count();
    let mut result = TypedResult::with_capacity(emit_count);
    for (node, t) in scratch.iter().enumerate() {
        if emit[node] {
            result.push(node, t, epoch);
        }
    }
    result.project_start = to_ordinal(project_start, epoch);
    result.project_finish = to_ordinal(project_finish, epoch);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::date::NaiveDate;
    use crate::graph::build_graph;
    use crate::incremental::{compute_downstream, incremental_update};
    use crate::models::{Calendar, Dependency, DependencyType, Project, Task};
    use crate::{compute_full, schedule_impl};

    fn make_task(id: &str, days: i32) -> Task {
        Task {
            id: id.to_string(),
            name: id.to_string(),
            duration: days as f64 * 86400.0,
            planned_start: None,
            planned_finish: None,
            early_start: None,
            early_finish: None,
            late_start: None,
            late_finish: None,
            scheduled_start: None,
            milestone_at_day_end: false,
            live_day_end_on: None,
            live_link_on: None,
            milestone_link_on: None,
            live_link_at_day_end: false,
            milestone_link_at_day_end: false,
            zero_remaining: false,
            total_float: 0.0,
            free_float: 0.0,
            is_critical: false,
            percent_complete: 0.0,
            actual_start: None,
            actual_finish: None,
            optimistic_duration: None,
            most_likely_duration: None,
            pessimistic_duration: None,
            calendar_id: None,
            delivery_mode: None,
            story_points: None,
        }
    }

    fn dep(pred: &str, succ: &str) -> Dependency {
        Dependency {
            predecessor_id: pred.to_string(),
            successor_id: succ.to_string(),
            dep_type: DependencyType::FS,
            lag: 0.0,
        }
    }

    fn ord_to_date(ordinal: i32, epoch: NaiveDate) -> NaiveDate {
        NaiveDate::from_num_days_from_ce_opt(epoch.num_days_from_ce() + ordinal).unwrap()
    }

    fn chain_project() -> Project {
        Project {
            id: "p".to_string(),
            name: "chain".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![
                make_task("A", 5),
                make_task("B", 3),
                make_task("C", 2),
                make_task("D", 4),
            ],
            dependencies: vec![dep("A", "B"), dep("B", "C"), dep("A", "D")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        }
    }

    /// The typed-array full result must carry the same per-task CPM values as the
    /// JSON `compute_full` result for the same project — the correctness-parity
    /// contract for the boundary change (#1856).
    #[test]
    fn typed_full_matches_json_full() {
        let project = chain_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();

        let json = compute_full(&project, &pg).unwrap();
        let mut scratch = project.tasks.clone();
        let typed = compute_full_typed(&project, &pg, &mut scratch, epoch).unwrap();

        assert_eq!(typed.node_indices.len(), json.tasks.len());
        assert_eq!(ord_to_date(typed.project_start, epoch), json.project_start);
        assert_eq!(
            ord_to_date(typed.project_finish, epoch),
            json.project_finish
        );

        // Row order for a full result is dense node order == project.tasks order.
        let json_by_id: std::collections::HashMap<&str, &_> =
            json.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        for row in 0..typed.node_indices.len() {
            let node = typed.node_indices[row] as usize;
            let id = project.tasks[node].id.as_str();
            let jt = json_by_id[id];
            assert_eq!(
                ord_to_date(typed.early_start[row], epoch),
                jt.early_start,
                "{id} ES"
            );
            assert_eq!(
                ord_to_date(typed.early_finish[row], epoch),
                jt.early_finish,
                "{id} EF"
            );
            assert_eq!(
                ord_to_date(typed.late_start[row], epoch),
                jt.late_start,
                "{id} LS"
            );
            assert_eq!(
                ord_to_date(typed.late_finish[row], epoch),
                jt.late_finish,
                "{id} LF"
            );
            assert_eq!(
                ord_to_date(typed.scheduled_start[row], epoch),
                jt.scheduled_start,
                "{id} scheduled_start"
            );
            assert_eq!(
                typed.milestone_at_day_end[row] == 1,
                jt.milestone_at_day_end,
                "{id} milestone_at_day_end"
            );
            assert_eq!(typed.total_float[row], jt.total_float, "{id} TF");
            assert_eq!(typed.free_float[row], jt.free_float, "{id} FF");
            assert_eq!(typed.is_critical[row] == 1, jt.is_critical, "{id} crit");
        }
    }

    /// The typed downstream result must match the JSON `compute_downstream`
    /// result (same downstream task set, same values) after a drag.
    #[test]
    fn typed_downstream_matches_json_downstream_after_drag() {
        let mut project = chain_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();

        // Drag A out a week.
        project.tasks[0].planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, 8).unwrap());

        let json = compute_downstream(&project, &pg, "A").unwrap();
        let mut scratch = project.tasks.clone();
        let typed = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "A").unwrap();

        assert_eq!(typed.node_indices.len(), json.tasks.len());
        let json_by_id: std::collections::HashMap<&str, &_> =
            json.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        for row in 0..typed.node_indices.len() {
            let node = typed.node_indices[row] as usize;
            let id = project.tasks[node].id.as_str();
            let jt = json_by_id[id];
            assert_eq!(
                ord_to_date(typed.early_start[row], epoch),
                jt.early_start,
                "{id} ES"
            );
            assert_eq!(
                ord_to_date(typed.early_finish[row], epoch),
                jt.early_finish,
                "{id} EF"
            );
            assert_eq!(
                ord_to_date(typed.late_start[row], epoch),
                jt.late_start,
                "{id} LS"
            );
            assert_eq!(
                ord_to_date(typed.late_finish[row], epoch),
                jt.late_finish,
                "{id} LF"
            );
            assert_eq!(
                ord_to_date(typed.scheduled_start[row], epoch),
                jt.scheduled_start,
                "{id} scheduled_start"
            );
            assert_eq!(
                typed.milestone_at_day_end[row] == 1,
                jt.milestone_at_day_end,
                "{id} milestone_at_day_end"
            );
            assert_eq!(typed.total_float[row], jt.total_float, "{id} TF");
            assert_eq!(typed.free_float[row], jt.free_float, "{id} FF");
            assert_eq!(typed.is_critical[row] == 1, jt.is_critical, "{id} crit");
        }
    }

    /// Project with an in-progress task (`scheduled_start` != `early_start`) and
    /// an end-of-day milestone, so the parity check on the two #4709 columns is
    /// not vacuous (a plain not-started chain has scheduled_start == early_start
    /// and no day-end milestone).
    fn span_and_milestone_project() -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "p",
            "name": "p",
            "start_date": "2026-03-02",
            "status_date": "2026-03-09",
            "tasks": [
                {"id": "P", "name": "P", "duration": 20.0 * 86400.0, "percent_complete": 50.0},
                {"id": "B", "name": "B", "duration": 30.0 * 86400.0},
                {"id": "A", "name": "A", "duration": 86400.0,
                 "planned_start": "2026-01-08"},
                {"id": "M", "name": "M", "duration": 0.0},
            ],
            "dependencies": [
                {"predecessor_id": "P", "successor_id": "B", "dep_type": "SS",
                 "lag": 16.0 * 86400.0},
                {"predecessor_id": "A", "successor_id": "M", "dep_type": "FS",
                 "lag": 86400.0},
            ],
        }))
        .expect("test project parses")
    }

    /// #4709: the typed path carries `scheduled_start` and `milestone_at_day_end`
    /// with the same values as the JSON path, on both the full and downstream
    /// emits, for inputs where each differs from its naive stand-in.
    #[test]
    fn typed_carries_scheduled_start_and_milestone_at_day_end() {
        let project = span_and_milestone_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();
        let json = compute_full(&project, &pg).unwrap();
        let jp = json.tasks.iter().find(|t| t.id == "P").unwrap();
        let jm = json.tasks.iter().find(|t| t.id == "M").unwrap();
        // Preconditions that keep the parity below non-vacuous.
        assert_ne!(jp.scheduled_start, jp.early_start);
        assert!(jm.milestone_at_day_end);

        let mut scratch = project.tasks.clone();
        let full = compute_full_typed(&project, &pg, &mut scratch, epoch).unwrap();
        let p = full
            .node_indices
            .iter()
            .position(|&n| project.tasks[n as usize].id == "P")
            .unwrap();
        let m = full
            .node_indices
            .iter()
            .position(|&n| project.tasks[n as usize].id == "M")
            .unwrap();
        assert_eq!(
            ord_to_date(full.scheduled_start[p], epoch),
            jp.scheduled_start
        );
        assert_ne!(full.scheduled_start[p], full.early_start[p]);
        assert_eq!(full.milestone_at_day_end[m], 1);
        for (row, &node) in full.node_indices.iter().enumerate() {
            let jt = json
                .tasks
                .iter()
                .find(|t| t.id == project.tasks[node as usize].id)
                .unwrap();
            assert_eq!(
                ord_to_date(full.scheduled_start[row], epoch),
                jt.scheduled_start
            );
            assert_eq!(full.milestone_at_day_end[row] == 1, jt.milestone_at_day_end);
        }

        let jd = compute_downstream(&project, &pg, "A").unwrap();
        let down = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "A").unwrap();
        assert_eq!(down.node_indices.len(), jd.tasks.len());
        for (row, &node) in down.node_indices.iter().enumerate() {
            let jt = jd
                .tasks
                .iter()
                .find(|t| t.id == project.tasks[node as usize].id)
                .unwrap();
            assert_eq!(
                ord_to_date(down.scheduled_start[row], epoch),
                jt.scheduled_start
            );
            assert_eq!(down.milestone_at_day_end[row] == 1, jt.milestone_at_day_end);
        }
    }

    /// A scratch buffer reused across frames — with only `planned_start` changing
    /// between frames — must yield the same result as a fresh clone each frame.
    /// This is the core #1856 invariant: reusing the resident buffer (no per-frame
    /// deep clone) never leaks stale computed values.
    #[test]
    fn reused_scratch_matches_fresh_each_frame() {
        let mut project = chain_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();

        // One resident scratch buffer, reused for every frame.
        let mut scratch = project.tasks.clone();

        for day in [1, 8, 15, 3] {
            project.tasks[0].planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, day).unwrap());

            // Reused resident scratch.
            let reused = compute_full_typed(&project, &pg, &mut scratch, epoch).unwrap();
            // Fresh clone (the pre-#1856 behaviour).
            let mut fresh_scratch = project.tasks.clone();
            let fresh = compute_full_typed(&project, &pg, &mut fresh_scratch, epoch).unwrap();

            assert_eq!(reused.early_start, fresh.early_start);
            assert_eq!(reused.early_finish, fresh.early_finish);
            assert_eq!(reused.late_start, fresh.late_start);
            assert_eq!(reused.late_finish, fresh.late_finish);
            assert_eq!(reused.scheduled_start, fresh.scheduled_start);
            assert_eq!(reused.milestone_at_day_end, fresh.milestone_at_day_end);
            assert_eq!(reused.total_float, fresh.total_float);
            assert_eq!(reused.free_float, fresh.free_float);
            assert_eq!(reused.is_critical, fresh.is_critical);
            assert_eq!(reused.project_start, fresh.project_start);
            assert_eq!(reused.project_finish, fresh.project_finish);
        }
    }

    /// A stale changed id (deleted mid-drag) is rejected as a clean Err, never a
    /// panic that traps the module (#1087) — parity with the JSON path.
    #[test]
    fn typed_downstream_rejects_unknown_id() {
        let project = chain_project();
        let pg = build_graph(&project).unwrap();
        let mut scratch = project.tasks.clone();
        assert!(
            compute_downstream_typed(&project, &pg, &mut scratch, project.start_date, "GHOST")
                .is_err()
        );
    }

    /// A larger, realistic-scale project (5,000 tasks in a mixed chain/fan-out
    /// shape) exercises the per-frame incremental path without a per-frame deep
    /// clone or JSON serialization — the scale #1856 targets.
    #[test]
    fn incremental_5k_tasks_runs_without_full_clone_or_json() {
        const N: usize = 5_000;
        let mut tasks = Vec::with_capacity(N);
        let mut deps = Vec::with_capacity(N);
        for i in 0..N {
            tasks.push(make_task(&format!("T{i}"), (i % 5) as i32 + 1));
            if i > 0 {
                // A predecessor a few nodes back → a wide, deep DAG. Clamp to 0
                // so the earliest nodes still chain to the root.
                let pred = i.saturating_sub(1 + (i % 3));
                deps.push(dep(&format!("T{pred}"), &format!("T{i}")));
            }
        }
        let project = Project {
            id: "big".to_string(),
            name: "5k".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks,
            dependencies: deps,
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();
        let mut scratch = project.tasks.clone();

        // Simulate a drag: many frames over ONE resident scratch buffer.
        let mut project = project;
        for day in 1..=20 {
            project.tasks[0].planned_start =
                Some(NaiveDate::from_ymd_opt(2026, 4, (day % 28) + 1).unwrap());
            let typed = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "T0").unwrap();
            // Dragging the root task shifts (nearly) the whole network downstream.
            assert!(!typed.node_indices.is_empty());
            assert_eq!(typed.early_start.len(), typed.node_indices.len());
        }

        // Final full recompute still parity-matches the JSON full path at scale.
        let json = schedule_impl(&project).unwrap();
        let typed = compute_full_typed(&project, &pg, &mut scratch, epoch).unwrap();
        assert_eq!(typed.node_indices.len(), json.tasks.len());
    }

    /// `A(5) -> B(3)` plus `P(2)` in parallel off nothing, with every task's
    /// computed fields primed from a full run — the input a preview passes when
    /// it hands the previous output back (#4101).
    fn primed_parallel_project() -> Project {
        let mut project = Project {
            id: "p".to_string(),
            name: "parallel".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3), make_task("P", 2)],
            dependencies: vec![dep("A", "B")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let before = schedule_impl(&project).unwrap();
        for t in project.tasks.iter_mut() {
            let b = before.tasks.iter().find(|r| r.id == t.id).unwrap();
            t.early_start = Some(b.early_start);
            t.early_finish = Some(b.early_finish);
            t.late_start = Some(b.late_start);
            t.late_finish = Some(b.late_finish);
            t.scheduled_start = Some(b.scheduled_start);
            t.milestone_at_day_end = b.milestone_at_day_end;
            t.total_float = b.total_float;
            t.free_float = b.free_float;
            t.is_critical = b.is_critical;
        }
        project
    }

    fn typed_row_ids(typed: &TypedResult, project: &Project) -> Vec<String> {
        let mut ids: Vec<String> = typed
            .node_indices
            .iter()
            .map(|&n| project.tasks[n as usize].id.clone())
            .collect();
        ids.sort();
        ids
    }

    /// Typed port of `parallel_branch_float_follows_a_finish_the_drag_moved`
    /// (#4101): lengthening B moves the finish, so P — which no path from B
    /// reaches — gains float and must be emitted with the full run's values. The
    /// typed row set must equal the JSON incremental row set.
    #[test]
    fn typed_parallel_branch_float_follows_a_finish_the_drag_moved() {
        let base = primed_parallel_project();
        let mut dragged = base.clone();
        dragged.tasks[1].duration += 4.0 * 86_400.0;
        let epoch = dragged.start_date;
        let pg = build_graph(&dragged).unwrap();

        let full = schedule_impl(&dragged).unwrap();
        let json = incremental_update(&dragged, "B").unwrap();
        let mut scratch = dragged.tasks.clone();
        let typed = compute_downstream_typed(&dragged, &pg, &mut scratch, epoch, "B").unwrap();

        let full_p = full.tasks.iter().find(|t| t.id == "P").unwrap();
        assert!(
            full_p.total_float > base.tasks[2].total_float,
            "fixture must move P's float, or the test proves nothing"
        );
        let row = typed
            .node_indices
            .iter()
            .position(|&n| n == 2)
            .expect("P's float moved, so the typed result must carry it");
        assert_eq!(typed.total_float[row], full_p.total_float);
        assert_eq!(
            ord_to_date(typed.late_finish[row], epoch),
            full_p.late_finish
        );

        let mut json_ids: Vec<String> = json.tasks.iter().map(|t| t.id.clone()).collect();
        json_ids.sort();
        assert_eq!(typed_row_ids(&typed, &dragged), json_ids);
        assert_eq!(json_ids, vec!["B".to_string(), "P".to_string()]);
    }

    /// The session contract (#4101): each frame is compared against the input
    /// the session was built from, not the previous frame. Rows not returned
    /// equal the session input's values, so a consumer draws the session input
    /// and overlays each frame's delta (no accumulation). A row whose values
    /// return to the start-of-drag state is therefore NOT re-emitted.
    #[test]
    fn session_frames_are_deltas_against_the_session_input() {
        // `project` plays the session's resident project: only `planned_start`
        // changes between frames, as `setTaskStart` does; `scratch` persists.
        let session_input = primed_parallel_project();
        let mut project = session_input.clone();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();
        let mut scratch = project.tasks.clone();
        let b_start = project.tasks[1].early_start.unwrap();

        let overlay_matches_full = |project: &Project, typed: &TypedResult| {
            let full = schedule_impl(project).unwrap();
            for (node, input) in session_input.tasks.iter().enumerate() {
                let ft = full.tasks.iter().find(|t| t.id == input.id).unwrap();
                let (lf, tf) = match typed.node_indices.iter().position(|&n| n as usize == node) {
                    Some(row) => (
                        ord_to_date(typed.late_finish[row], epoch),
                        typed.total_float[row],
                    ),
                    None => (input.late_finish.unwrap(), input.total_float),
                };
                assert_eq!(lf, ft.late_finish, "{} LF", input.id);
                assert_eq!(tf, ft.total_float, "{} TF", input.id);
            }
        };

        // Frame 1: slip B by 4 days. P and A gain float; both are emitted.
        project.tasks[1].planned_start = Some(b_start + crate::date::Duration::days(4));
        let slipped = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "B").unwrap();
        assert!(
            typed_row_ids(&slipped, &project).contains(&"P".to_string()),
            "fixture must move P's float, or the restore proves nothing"
        );
        overlay_matches_full(&project, &slipped);

        // Frame 2: restore B. P's values equal the session input again, so P is
        // not re-emitted even though the previous frame showed it moved.
        project.tasks[1].planned_start = Some(b_start);
        let restored = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "B").unwrap();
        assert_eq!(typed_row_ids(&restored, &project), vec!["B".to_string()]);
        overlay_matches_full(&project, &restored);
    }

    /// A session built from input with no computed values returns every row on
    /// every frame — each output differs from an absent one (#4101).
    #[test]
    fn session_from_unprimed_input_returns_every_row() {
        let project = chain_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();
        let mut scratch = project.tasks.clone();
        for _ in 0..2 {
            let typed = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "C").unwrap();
            assert_eq!(typed.node_indices.len(), project.tasks.len());
        }
    }

    /// Sanity: the drag genuinely moves the schedule, and `incremental_update`
    /// (stateless) agrees with the typed downstream path — guards against a
    /// vacuous parity test.
    #[test]
    fn typed_downstream_agrees_with_stateless_incremental() {
        let mut project = chain_project();
        let epoch = project.start_date;
        let pg = build_graph(&project).unwrap();
        project.tasks[0].planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, 8).unwrap());

        let stateless = incremental_update(&project, "A").unwrap();
        let mut scratch = project.tasks.clone();
        let typed = compute_downstream_typed(&project, &pg, &mut scratch, epoch, "A").unwrap();

        let stateless_by_id: std::collections::HashMap<&str, &_> =
            stateless.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        for row in 0..typed.node_indices.len() {
            let node = typed.node_indices[row] as usize;
            let id = project.tasks[node].id.as_str();
            let st = stateless_by_id[id];
            assert_eq!(ord_to_date(typed.early_finish[row], epoch), st.early_finish);
        }
    }

    // ---- #5339: the delta of a session seeded from the engine's own output ----

    /// Seed a project the way a JS caller does: merge every field of each
    /// `compute_schedule` output row into its task in the project JSON, then
    /// parse the document. `omit` leaves one output field out of the merge.
    fn seed_from_own_output(base: &Project, omit: Option<&str>) -> Project {
        let out = serde_json::to_value(schedule_impl(base).unwrap()).unwrap();
        let mut doc = serde_json::to_value(base).unwrap();
        for t in doc["tasks"].as_array_mut().unwrap() {
            let row = out["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == t["id"])
                .unwrap();
            for (k, v) in row.as_object().unwrap() {
                if k != "id" && Some(k.as_str()) != omit {
                    t[k.as_str()] = v.clone();
                }
            }
        }
        serde_json::from_value(doc).unwrap()
    }

    /// `n` three-day tasks `t0 -> t1 -> ...` linked FS, the bench `chain` shape.
    fn fs_chain(n: usize) -> Project {
        Project {
            id: "p".to_string(),
            name: "chain".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 1, 5).unwrap(),
            tasks: (0..n).map(|i| make_task(&format!("t{i}"), 3)).collect(),
            dependencies: (1..n)
                .map(|i| dep(&format!("t{}", i - 1), &format!("t{i}")))
                .collect(),
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        }
    }

    /// One drag frame of a session built from `session_input`.
    struct Frame {
        /// Nodes the delta lists, ascending.
        rows: Vec<usize>,
        /// Every task after the recalc, by node.
        after: Vec<Task>,
        /// The downstream cone of the dragged task, by node.
        cone: Vec<bool>,
    }

    /// Run one frame as the session does: `setTaskStart` (when `start` is
    /// given), then the typed and the JSON incremental recalc, which must list
    /// the same rows. `None` when `setTaskStart` rejects the date.
    fn drag_frame(session_input: &Project, id: &str, start: Option<NaiveDate>) -> Option<Frame> {
        let mut project = session_input.clone();
        let pg = build_graph(&project).unwrap();
        if let Some(d) = start {
            let mut bounds = crate::validate::SessionBounds::new(&project);
            let iso = format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day());
            crate::set_task_start_impl(&mut project, &pg, &mut bounds, id, &iso).ok()?;
        }
        let epoch = project.start_date;
        let mut scratch = session_input.tasks.clone();
        let typed = compute_downstream_typed(&project, &pg, &mut scratch, epoch, id).unwrap();
        let json = compute_downstream(&project, &pg, id).unwrap();
        let mut rows: Vec<usize> = typed.node_indices.iter().map(|&n| n as usize).collect();
        rows.sort_unstable();
        let mut json_rows: Vec<usize> = json
            .tasks
            .iter()
            .map(|t| pg.node_index[t.id.as_str()].index())
            .collect();
        json_rows.sort_unstable();
        assert_eq!(rows, json_rows, "typed and JSON deltas list the same rows");
        let cone = downstream_mask(&pg, id, project.tasks.len()).unwrap();
        Some(Frame {
            rows,
            after: scratch,
            cone,
        })
    }

    /// The output fields a bar is drawn from. Only the forward pass writes them.
    const BAR_FIELDS: [&str; 4] = [
        "early_start",
        "early_finish",
        "scheduled_start",
        "milestone_at_day_end",
    ];

    /// The compared output fields that differ between two tasks, in the order
    /// `cpm_output_changed` reads them.
    fn changed_fields(before: &Task, after: &Task) -> Vec<&'static str> {
        let mut d = Vec::new();
        if before.early_start != after.early_start {
            d.push("early_start");
        }
        if before.early_finish != after.early_finish {
            d.push("early_finish");
        }
        if before.late_start != after.late_start {
            d.push("late_start");
        }
        if before.late_finish != after.late_finish {
            d.push("late_finish");
        }
        if before.scheduled_start != after.scheduled_start {
            d.push("scheduled_start");
        }
        if before.milestone_at_day_end != after.milestone_at_day_end {
            d.push("milestone_at_day_end");
        }
        if before.total_float.to_bits() != after.total_float.to_bits() {
            d.push("total_float");
        }
        if before.free_float.to_bits() != after.free_float.to_bits() {
            d.push("free_float");
        }
        if before.is_critical != after.is_critical {
            d.push("is_critical");
        }
        d
    }

    /// #5339: a session seeded from `compute_schedule`'s own output lists no
    /// upstream row while the mid-chain drag moves nothing, so the seed
    /// round-trips. Once the drag slips the task, every upstream row is listed,
    /// and correctly: the gap the slip opens is float for each of them, so their
    /// late dates, total float and criticality change while their bars stay put.
    #[test]
    fn seeded_chain_mid_drag_lists_upstream_rows_only_when_their_float_moved() {
        let seeded = seed_from_own_output(&fs_chain(10), None);
        let es5 = seeded.tasks[5].early_start.unwrap();
        let week = crate::date::Duration::days(7);
        let cone: Vec<usize> = (5..10).collect();

        // No drag, a drop on the bar's own start, and a drop to its left (the
        // start-no-earlier-than floor does not bind): the delta is the cone.
        for start in [None, Some(es5), Some(es5 - week)] {
            let frame = drag_frame(&seeded, "t5", start).unwrap();
            assert_eq!(frame.rows, cone, "drop at {start:?} moves no upstream row");
        }

        // Slip t5 one working day: the finish moves a day, t0..t4 gain a day of
        // float and leave the critical path. t4 alone gains free float.
        let frame = drag_frame(&seeded, "t5", Some(es5 + crate::date::Duration::days(1))).unwrap();
        assert_eq!(frame.rows, (0..10).collect::<Vec<_>>());
        for node in 0..5 {
            let mut expected = vec!["late_start", "late_finish", "total_float"];
            if node == 4 {
                expected.push("free_float");
            }
            expected.push("is_critical");
            assert_eq!(
                changed_fields(&seeded.tasks[node], &frame.after[node]),
                expected,
                "t{node}"
            );
            assert!(seeded.tasks[node].is_critical && !frame.after[node].is_critical);
            assert_eq!(frame.after[node].total_float, 86_400.0);
        }
    }

    /// #5339, the bench `mixed` shape in small: a dragged task with float does
    /// not move the finish, so no upstream late date changes. The one row listed
    /// outside the cone is the direct predecessor, whose free float grew.
    #[test]
    fn seeded_drag_inside_float_lists_only_the_predecessor_whose_free_float_moved() {
        // S(1) -> A(2) -> B(2) -> E(1), with S -> L(10) -> E the critical branch.
        let mut base = fs_chain(1);
        base.tasks = vec![
            make_task("S", 1),
            make_task("A", 2),
            make_task("B", 2),
            make_task("E", 1),
            make_task("L", 10),
        ];
        base.dependencies = vec![
            dep("S", "A"),
            dep("A", "B"),
            dep("B", "E"),
            dep("S", "L"),
            dep("L", "E"),
        ];
        let seeded = seed_from_own_output(&base, None);
        assert!(
            seeded.tasks[2].total_float >= 2.0 * 86_400.0,
            "B needs float"
        );

        let slip = seeded.tasks[2].early_start.unwrap() + crate::date::Duration::days(1);
        let frame = drag_frame(&seeded, "B", Some(slip)).unwrap();
        assert_eq!(
            frame.rows,
            vec![1, 2, 3],
            "A (free float), then the cone B, E"
        );
        assert_eq!(
            changed_fields(&seeded.tasks[1], &frame.after[1]),
            vec!["free_float"]
        );
        assert_eq!(frame.after[3].early_finish, seeded.tasks[3].early_finish);
    }

    /// #5339: a task outside the cone is listed for free float when it
    /// precedes ANY downstream task, not only the dragged one. S -> B -> C -> E,
    /// X -> C, S -> L(20) -> E, B slipped a day: X is a sibling predecessor of C.
    #[test]
    fn seeded_drag_lists_sibling_predecessor_of_a_downstream_task() {
        let mut base = fs_chain(1);
        base.tasks = vec![
            make_task("S", 1),
            make_task("B", 2),
            make_task("C", 2),
            make_task("E", 1),
            make_task("X", 1),
            make_task("L", 20),
        ];
        base.dependencies = vec![
            dep("S", "B"),
            dep("B", "C"),
            dep("C", "E"),
            dep("X", "C"),
            dep("S", "L"),
            dep("L", "E"),
        ];
        let seeded = seed_from_own_output(&base, None);
        let slip = seeded.tasks[1].early_start.unwrap() + crate::date::Duration::days(1);
        let frame = drag_frame(&seeded, "B", Some(slip)).unwrap();
        // B, C, E (cone) and X (free float only), by input index.
        assert_eq!(frame.rows, vec![1, 2, 3, 4]);
        assert_eq!(
            changed_fields(&seeded.tasks[4], &frame.after[4]),
            vec!["free_float"]
        );
    }

    /// #5339, the seeding contract: a date column left out of the seed is absent,
    /// and an absent value differs from every computed one, so every row is
    /// listed on every frame. A missing `total_float`, `free_float` or
    /// `is_critical` reads as 0 / false, and lists the rows whose value is not.
    #[test]
    fn partly_seeded_session_lists_rows_the_seed_left_out() {
        let chain = fs_chain(10);
        let all: Vec<usize> = (0..10).collect();
        let cone: Vec<usize> = (5..10).collect();
        for field in [
            "early_start",
            "early_finish",
            "late_start",
            "late_finish",
            "scheduled_start",
            // Every task of a single chain is critical; the unseeded flag is false.
            "is_critical",
        ] {
            let seeded = seed_from_own_output(&chain, Some(field));
            let frame = drag_frame(&seeded, "t5", None).unwrap();
            assert_eq!(frame.rows, all, "seed without {field}");
        }
        // A critical chain has zero float, which is what an unseeded float reads as.
        for field in ["total_float", "free_float"] {
            let seeded = seed_from_own_output(&chain, Some(field));
            let frame = drag_frame(&seeded, "t5", None).unwrap();
            assert_eq!(frame.rows, cone, "seed without {field}");
        }
    }

    /// #5339 over every conformance fixture and every task in it. The engine's
    /// own output is a fixed point: re-fed as the session input and recalculated
    /// unchanged, the delta is exactly the downstream cone. After a slip, a row
    /// outside the cone never carries a changed bar field (only the forward pass
    /// writes those, and it reads predecessors alone), and a row the delta leaves
    /// out equals the session input.
    #[test]
    fn seeded_delta_holds_its_contract_on_every_fixture() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures");
        let mut fixtures = 0;
        let mut frames_with_rows_outside_the_cone = 0;
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let stem = path.file_stem().unwrap().to_string_lossy().to_string();
            if path.extension().and_then(|e| e.to_str()) != Some("json") || stem == "PROVENANCE" {
                continue;
            }
            let raw = std::fs::read_to_string(&path).unwrap();
            let base: Project =
                serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{stem}: {e}"));
            let seeded = seed_from_own_output(&base, None);
            fixtures += 1;

            for (node, task) in seeded.tasks.iter().enumerate() {
                let fixed = drag_frame(&seeded, &task.id, None).unwrap();
                let cone: Vec<usize> = (0..seeded.tasks.len()).filter(|&i| fixed.cone[i]).collect();
                assert_eq!(fixed.rows, cone, "{stem}: {} unchanged", task.id);

                for days in [1, 7] {
                    let slip =
                        seeded.tasks[node].early_start.unwrap() + crate::date::Duration::days(days);
                    let Some(frame) = drag_frame(&seeded, &task.id, Some(slip)) else {
                        continue;
                    };
                    let mut outside = false;
                    for (i, before) in seeded.tasks.iter().enumerate() {
                        let diff = changed_fields(before, &frame.after[i]);
                        let label = format!("{stem}: {} +{days}d, row {}", task.id, before.id);
                        if !frame.rows.contains(&i) {
                            assert!(diff.is_empty(), "{label} left out but changed {diff:?}");
                        } else if !frame.cone[i] {
                            outside = true;
                            assert!(!diff.is_empty(), "{label} listed but unchanged");
                            assert!(
                                diff.iter().all(|f| !BAR_FIELDS.contains(f)),
                                "{label} is outside the cone but moved {diff:?}"
                            );
                        }
                    }
                    if outside {
                        frames_with_rows_outside_the_cone += 1;
                    }
                }
            }
        }
        assert!(fixtures > 50, "only {fixtures} fixtures read: path break?");
        assert!(
            frames_with_rows_outside_the_cone > 50,
            "only {frames_with_rows_outside_the_cone} frames listed a row outside the cone"
        );
    }
}
