//! TruePPM WASM Scheduler — CPM engine compiled to WebAssembly.
//!
//! Exposes two stateless functions via wasm-bindgen (JS names in parentheses):
//! - `compute_schedule(project_json)` (`computeSchedule`) — full CPM (forward + backward + floats)
//! - `wasm_incremental_update(project_json, changed_task_id)` (`incrementalUpdate`) —
//!   full recalc that returns the downstream tasks plus every task whose output moved
//!
//! Both re-parse the whole project and rebuild the graph on every call. For a
//! drag preview — where the same project is recalculated every animation frame —
//! [`SchedulerSession`] pays that parse/validate/graph-build cost once and keeps
//! the parsed [`Project`] and its graph resident across frames (#1533).
//!
//! Input/output JSON format matches the Python `trueppm_scheduler` exactly.
//!
//! # JS naming (#2602)
//!
//! Rust identifiers stay idiomatic `snake_case`; every item that crosses to JS
//! carries an explicit `#[wasm_bindgen(js_name = …)]` so the generated `.d.ts` is
//! uniformly `camelCase`, matching every other TypeScript surface in the repo. The
//! two names are deliberately decoupled — `wasm_incremental_update` is only spelled
//! that way to avoid colliding with the crate-root `pub use incremental_update`
//! re-export above; JS has no such collision, so it is simply `incrementalUpdate`.
//!
//! Argument names are the exception: wasm-bindgen emits the Rust parameter names
//! verbatim into the `.d.ts` signature and offers no `js_name` for them, and
//! renaming the Rust parameters would trip `non_snake_case` under the crate's
//! `clippy -D warnings` gate. Parameters are positional, so this costs a consumer
//! nothing beyond an editor hint. `scripts/check-dts-camelcase.sh` enforces the
//! rule on the declared surface (and skips parameters for exactly this reason).

mod backward;
mod calendar;
pub mod date;
mod error;
mod floats;
mod forward;
mod graph;
mod incremental;
pub mod models;
mod typed;
mod validate;

// Re-exported so the conformance suite can cross-check the incremental
// drag-preview recompute against a full schedule (#1505).
pub use incremental::{incremental_checked, incremental_update};

pub use error::{ErrorKind, SchedulerError};

use std::cell::RefCell;

use crate::date::NaiveDate;
use wasm_bindgen::prelude::*;

use crate::backward::backward_pass;
use crate::floats::compute_floats;
use crate::forward::forward_pass;
use crate::graph::{build_graph, ProjectGraph};
use crate::models::{Project, ScheduleResult, Task, TaskResult};
use crate::typed::{compute_downstream_typed, compute_full_typed, TypedResult};

/// Run a full CPM schedule on the project and return the result as JSON.
///
/// Input: JSON string matching `Project.to_json()` from the Python scheduler.
/// Output: JSON string with `ScheduleResult` (project dates, per-task CPM fields, critical path).
///
/// Errors are thrown as a [`SchedulerError`] (`{ kind, message, cycle }`, #4474).
#[wasm_bindgen(js_name = computeSchedule)]
pub fn compute_schedule(project_json: &str) -> Result<String, SchedulerError> {
    let project: Project =
        serde_json::from_str(project_json).map_err(|e| SchedulerError::parse(&e))?;

    let result = schedule_checked(&project)?;

    to_json(&result)
}

/// Serialize a result. A `ScheduleResult` holds only strings, dates, numbers and
/// booleans, so this does not fail in practice; it is still mapped, not unwrapped,
/// because a panic traps the whole WASM module (#1087).
fn to_json(result: &ScheduleResult) -> Result<String, SchedulerError> {
    serde_json::to_string(result).map_err(|e| SchedulerError::schedule(e.to_string()))
}

/// Run an incremental CPM update for a changed task and return the changed rows as JSON.
///
/// Input: JSON string matching `Project.to_json()` with the changed task's dates
/// already modified, plus the ID of the changed task.
/// Output: JSON string with `ScheduleResult` containing every task downstream of
/// the changed one plus every task whose CPM output differs from what the input
/// carried for it — upstream and parallel rows whose float moved with the finish
/// included (#4101).
///
/// The comparison reads nine fields of each input task, so seed the input with
/// all of them (every field of each `computeSchedule()` task row) or every row
/// comes back; and the delta can be the whole project, not only the downstream
/// tasks. See the Seeding and Size paragraphs of
/// [`recalcIncrementalTyped`](SchedulerSession::recalc_incremental_typed).
///
/// The `wasm_` prefix is a Rust-side disambiguator only — it keeps this entry
/// point from colliding with the crate-root [`incremental_update`] re-export. JS
/// sees it as `incrementalUpdate`.
#[wasm_bindgen(js_name = incrementalUpdate)]
pub fn wasm_incremental_update(
    project_json: &str,
    changed_task_id: &str,
) -> Result<String, SchedulerError> {
    let project: Project =
        serde_json::from_str(project_json).map_err(|e| SchedulerError::parse(&e))?;

    let result = incremental::incremental_checked(&project, changed_task_id)?;

    to_json(&result)
}

/// A resident scheduling session for drag-preview recalculation (#1533).
///
/// The stateless [`compute_schedule`] / [`wasm_incremental_update`] entry points
/// re-parse the entire project JSON, re-validate it, and rebuild the petgraph on
/// **every** call — a cost that scales with total project size and, on a drag,
/// repeats every animation frame before any CPM math runs. A `SchedulerSession`
/// pays the parse and graph-build cost **once**, in [`SchedulerSession::new`]:
/// the parsed [`Project`] and its built graph stay resident, so each frame only
/// mutates the dragged task's start
/// ([`set_task_start`](SchedulerSession::set_task_start)) and reruns the passes
/// over the cached graph
/// ([`recalc_incremental`](SchedulerSession::recalc_incremental)). Each mutation
/// *does* re-validate (#1858) — without that, a crafted start date reaches
/// unchecked date arithmetic that the stateless entry points' validation
/// rejects — but only the bounds that read the mutated `planned_start` (the
/// `date.min` floor, the per-task SNET bound, and the cumulative-span /
/// far-future bounds), incrementally, so the cost does not grow with project
/// size (#4712). Everything else was validated once at construction.
///
/// Reusing the graph across the session is sound because a drag moves a bar's
/// *date*, not the network *topology* — the nodes, edges, and topological order
/// depend only on the task/dependency structure, which `set_task_start` never
/// touches. A structural edit (adding or removing a task or dependency) is the
/// one case that needs a fresh session.
///
/// The CPM math is unchanged: the session calls the same `compute_full` /
/// `compute_downstream` bodies the stateless paths use, so its output is
/// identical to calling `compute_schedule` / `wasm_incremental_update` on the
/// mutated project. The session's true-partial forward pass (recomputing only the
/// changed subgraph) is deliberately left as a follow-up so the full pass remains
/// the single conformance oracle.
///
/// For the hot drag path, prefer the typed-array methods
/// [`recalc_typed`](SchedulerSession::recalc_typed) /
/// [`recalc_incremental_typed`](SchedulerSession::recalc_incremental_typed)
/// (#1856): they run the passes into a session-resident scratch buffer (no
/// per-frame `Vec<Task>` clone) and return columnar typed arrays instead of a
/// JSON string (no serialize + `JSON.parse`). The JSON `recalc*` methods stay as
/// the conformance-parity path. See ADR-0371 and `typed.rs` for the contract.
#[wasm_bindgen]
pub struct SchedulerSession {
    project: Project,
    graph: ProjectGraph,
    /// Resident scratch task buffer reused across every frame (#1856). The
    /// stateless paths and the JSON `recalc*` methods deep-clone `project.tasks`
    /// each call — ~10k heap allocations at 5k tasks, every animation frame. The
    /// typed-array `recalc*_typed` methods run the CPM passes into this buffer
    /// instead: its per-task `String`s (id, name) stay resident and only the
    /// `Copy` input fields are refreshed before the passes overwrite the computed
    /// fields. `RefCell` because the recalc methods take `&self` (the session's
    /// *observable* state — the project — is unchanged by a recalc) while needing
    /// to write the scratch's computed fields.
    scratch: RefCell<Vec<Task>>,
    /// Session epoch for the typed-array day-ordinal encoding — the project start
    /// date. Constant for the session (a drag moves dates, not the anchor), so it
    /// crosses to JS once via [`SchedulerSession::epoch`].
    epoch: NaiveDate,
    /// Pin-independent span terms + pin multiset for O(log n) `set_task_start`
    /// re-validation (#4712).
    bounds: validate::SessionBounds,
}

/// Columnar typed-array drag-preview result handed to JS (#1856).
///
/// Each getter returns a typed array indexed by **row**; `nodeIndices[row]` is
/// the task's stable dense node position, and the id is recovered from the
/// one-time [`SchedulerSession::task_ids`] ordering as `ids[nodeIndices[row]]`.
/// Date columns are day ordinals relative to [`SchedulerSession::epoch`]; float
/// columns are in seconds (parity with the JSON result). See `typed.rs` for the
/// full contract. Getters clone the underlying `Vec` (one contiguous memcpy into
/// a JS typed array) — cheap next to the JSON serialize + `JSON.parse` this
/// replaces, and each column is read once per frame.
#[wasm_bindgen]
pub struct DragResult {
    inner: TypedResult,
}

#[wasm_bindgen]
impl DragResult {
    /// Dense node position of each row (`row → node`). `0..N` for a full recalc.
    /// For an incremental recalc, the delta (#4101): every task downstream of the
    /// changed one plus every task whose output differs from the session input.
    /// Rows not listed equal the session input's values — draw the session
    /// input and overlay this frame's rows on it; do not accumulate deltas
    /// across frames. A session built from input with no computed values lists
    /// every row. The list can be the whole project even on a seeded session:
    /// see the seeding and size rules on
    /// [`recalc_incremental_typed`](SchedulerSession::recalc_incremental_typed)
    /// (#5339).
    #[wasm_bindgen(getter, js_name = nodeIndices)]
    pub fn node_indices(&self) -> Vec<u32> {
        self.inner.node_indices.clone()
    }

    /// Early-start day ordinals relative to the session epoch.
    #[wasm_bindgen(getter, js_name = earlyStart)]
    pub fn early_start(&self) -> Vec<i32> {
        self.inner.early_start.clone()
    }

    /// Early-finish day ordinals relative to the session epoch.
    #[wasm_bindgen(getter, js_name = earlyFinish)]
    pub fn early_finish(&self) -> Vec<i32> {
        self.inner.early_finish.clone()
    }

    /// Late-start day ordinals relative to the session epoch.
    #[wasm_bindgen(getter, js_name = lateStart)]
    pub fn late_start(&self) -> Vec<i32> {
        self.inner.late_start.clone()
    }

    /// Late-finish day ordinals relative to the session epoch.
    #[wasm_bindgen(getter, js_name = lateFinish)]
    pub fn late_finish(&self) -> Vec<i32> {
        self.inner.late_finish.clone()
    }

    /// Span-start day ordinals relative to the session epoch (ADR-0752). Paint an
    /// in-progress bar from this, not `earlyStart` (the remaining-work start).
    #[wasm_bindgen(getter, js_name = scheduledStart)]
    pub fn scheduled_start(&self) -> Vec<i32> {
        self.inner.scheduled_start.clone()
    }

    /// 1 if a milestone sits at the end of its shown day (#4079), else 0 — one
    /// byte per row.
    #[wasm_bindgen(getter, js_name = milestoneAtDayEnd)]
    pub fn milestone_at_day_end(&self) -> Vec<u8> {
        self.inner.milestone_at_day_end.clone()
    }

    /// Total float in seconds (divide by 86 400 for working days).
    #[wasm_bindgen(getter, js_name = totalFloat)]
    pub fn total_float(&self) -> Vec<f64> {
        self.inner.total_float.clone()
    }

    /// Free float in seconds (divide by 86 400 for working days).
    #[wasm_bindgen(getter, js_name = freeFloat)]
    pub fn free_float(&self) -> Vec<f64> {
        self.inner.free_float.clone()
    }

    /// 1 if the task is on the critical path, else 0 — one byte per row.
    #[wasm_bindgen(getter, js_name = isCritical)]
    pub fn is_critical(&self) -> Vec<u8> {
        self.inner.is_critical.clone()
    }

    /// Project start as a day ordinal relative to the session epoch.
    #[wasm_bindgen(getter, js_name = projectStart)]
    pub fn project_start(&self) -> i32 {
        self.inner.project_start
    }

    /// Project finish as a day ordinal relative to the session epoch.
    #[wasm_bindgen(getter, js_name = projectFinish)]
    pub fn project_finish(&self) -> i32 {
        self.inner.project_finish
    }
}

#[wasm_bindgen]
impl SchedulerSession {
    /// Parse, validate, and build the dependency graph once. Every subsequent
    /// `set_task_start` + `recalc*` call reuses all three.
    ///
    /// Throws a [`SchedulerError`] for malformed JSON, an empty project, a
    /// validation failure, or an unbuildable graph — the same rejections the
    /// stateless entry points make, just paid up front rather than per frame.
    #[wasm_bindgen(constructor)]
    pub fn new(project_json: &str) -> Result<SchedulerSession, SchedulerError> {
        let project: Project =
            serde_json::from_str(project_json).map_err(|e| SchedulerError::parse(&e))?;
        check_schedulable(&project)?;
        let graph = build_graph(&project)?;
        // Clone the task set into the resident scratch buffer ONCE (#1856); every
        // frame reuses it, so the per-frame deep clone the JSON paths pay is gone.
        let scratch = RefCell::new(project.tasks.clone());
        let epoch = project.start_date;
        let bounds = validate::SessionBounds::new(&project);
        Ok(SchedulerSession {
            project,
            graph,
            scratch,
            epoch,
            bounds,
        })
    }

    /// The stable task-id ordering, in dense node order — crossed to JS **once**
    /// per session. A typed-array [`DragResult`] row `r` maps to the task
    /// `task_ids()[nodeIndices[r]]`, so ids never cross the boundary per frame
    /// (#1856).
    #[wasm_bindgen(js_name = taskIds)]
    pub fn task_ids(&self) -> Vec<String> {
        self.project.tasks.iter().map(|t| t.id.clone()).collect()
    }

    /// The session epoch as an ISO `YYYY-MM-DD` string — crossed to JS **once**.
    /// Every date column in a [`DragResult`] is a day ordinal relative to this
    /// epoch: `date = epoch + ordinal days`. Formatted explicitly as
    /// `YYYY-MM-DD`; the epoch is the project start, always a 4-digit-year date,
    /// so this matches the type's `Display`.
    #[wasm_bindgen(getter)]
    pub fn epoch(&self) -> String {
        format!(
            "{:04}-{:02}-{:02}",
            self.epoch.year(),
            self.epoch.month(),
            self.epoch.day()
        )
    }

    /// Full CPM over the cached graph → typed-array [`DragResult`] (#1856). Same
    /// per-task values as [`recalc`](SchedulerSession::recalc) (dates, span start,
    /// day-end milestone flag, floats, criticality) except the driving-edge set,
    /// which only the JSON path returns; with no per-frame
    /// task clone and no JSON serialization/parse. Prefer this on the drag path.
    #[wasm_bindgen(js_name = recalcTyped)]
    pub fn recalc_typed(&self) -> Result<DragResult, SchedulerError> {
        let mut scratch = self.scratch.borrow_mut();
        let inner = compute_full_typed(&self.project, &self.graph, &mut scratch, self.epoch)
            .map_err(SchedulerError::schedule)?;
        Ok(DragResult { inner })
    }

    /// Incremental CPM over the cached graph → typed-array [`DragResult`]
    /// (#1856). Tasks reachable from `changed_task_id`, and every task whose
    /// output moved relative to the session's project (#4101), are emitted, so
    /// `nodeIndices` is the drag delta. Same per-task values as
    /// [`recalc_incremental`](SchedulerSession::recalc_incremental), with no
    /// per-frame clone and no JSON.
    ///
    /// **Delta contract (#4101).** Each frame is compared against the input this
    /// session was built from, not against the previous frame: rows not returned
    /// equal the session input's values. Draw the session input, then overlay
    /// this frame's delta on it — do not accumulate deltas across frames, or a
    /// row whose values return to the start-of-drag state keeps the stale value
    /// of an earlier frame. A session built from input with no computed values
    /// returns every row on every frame.
    ///
    /// **Seeding (#5339).** The comparison reads nine fields of each input task:
    /// `early_start`, `early_finish`, `late_start`, `late_finish`,
    /// `scheduled_start`, `milestone_at_day_end`, `total_float`, `free_float`
    /// and `is_critical`. Build the session from the project JSON with every
    /// field of each `computeSchedule()` task row merged into its task; a frame
    /// that moves nothing then returns the downstream tasks alone. A date left
    /// out is absent, which differs from every computed date, so every row comes
    /// back on every frame. A float or flag left out reads as 0 / `false`. An
    /// output row omits `milestone_at_day_end` when it is `false`, so clear the
    /// field before merging onto a task that carries an earlier run's value.
    ///
    /// **Size (#5339).** The delta is not bounded by the downstream tasks. A
    /// drag that slips a task with no float moves the project finish, and the
    /// late dates, float and criticality of the tasks that are not downstream
    /// change with it: slipping a task in the middle of a single chain returns
    /// every row, because each upstream task gains the slip as float and leaves
    /// the critical path. A drag inside the task's float returns the downstream
    /// tasks plus tasks outside the cone whose free float changed (a
    /// predecessor of any downstream task, not only of the dragged one). On a
    /// seeded session, when the dragged task is the only one this session has
    /// moved, a row that is not downstream keeps the input's `earlyStart`,
    /// `earlyFinish`, `scheduledStart` and `milestoneAtDayEnd` (its bar does not
    /// move); it is returned for its late dates, float or criticality. The
    /// baseline is always the original seed and `setTaskStart` accumulates, so a
    /// reused session still lists the cone of an earlier drag.
    ///
    /// The stateless [`incrementalUpdate`](wasm_incremental_update) compares
    /// against its input the same way, so the Seeding and Size paragraphs apply
    /// to it too.
    #[wasm_bindgen(js_name = recalcIncrementalTyped)]
    pub fn recalc_incremental_typed(
        &self,
        changed_task_id: &str,
    ) -> Result<DragResult, SchedulerError> {
        incremental::check_known_task(&self.graph, changed_task_id)?;
        let mut scratch = self.scratch.borrow_mut();
        let inner = compute_downstream_typed(
            &self.project,
            &self.graph,
            &mut scratch,
            self.epoch,
            changed_task_id,
        )
        .map_err(SchedulerError::schedule)?;
        Ok(DragResult { inner })
    }

    /// Override a resident task's planned start (the drag), in place — no
    /// re-parse, no graph rebuild.
    ///
    /// `new_start` is an ISO `YYYY-MM-DD` date. The forward pass treats
    /// `planned_start` as a start-no-earlier-than floor, so this is the dragged
    /// bar's new position. Returns `Err` for an unknown id, an unparseable date,
    /// or a date the stateless path's validation would reject (never panics — a
    /// WASM trap poisons the whole module until reload, #1087). On a rejected
    /// date the mutation is rolled back, so the session stays valid and usable.
    #[wasm_bindgen(js_name = setTaskStart)]
    pub fn set_task_start(&mut self, task_id: &str, new_start: &str) -> Result<(), SchedulerError> {
        set_task_start_impl(
            &mut self.project,
            &self.graph,
            &mut self.bounds,
            task_id,
            new_start,
        )
    }

    /// Full CPM over the cached graph → `ScheduleResult` JSON. Identical to
    /// `compute_schedule` on the current (possibly drag-mutated) project.
    pub fn recalc(&self) -> Result<String, SchedulerError> {
        let result = compute_full(&self.project, &self.graph).map_err(SchedulerError::schedule)?;
        to_json(&result)
    }

    /// Incremental CPM over the cached graph → `ScheduleResult` JSON (downstream
    /// tasks plus every task whose output moved, #4101).
    /// Identical to `wasm_incremental_update` on the current project.
    ///
    /// **Delta contract (#4101).** Each frame is compared against the input this
    /// session was built from, not against the previous frame: rows not returned
    /// equal the session input's values. Draw the session input, then overlay
    /// this frame's delta on it — do not accumulate deltas across frames, or a
    /// row whose values return to the start-of-drag state keeps the stale value
    /// of an earlier frame. A session built from input with no computed values
    /// returns every row on every frame. The fields the input must carry, and
    /// when a seeded session still returns every row, are on
    /// [`recalc_incremental_typed`](SchedulerSession::recalc_incremental_typed)
    /// (#5339); both methods return the same rows.
    #[wasm_bindgen(js_name = recalcIncremental)]
    pub fn recalc_incremental(&self, changed_task_id: &str) -> Result<String, SchedulerError> {
        incremental::check_known_task(&self.graph, changed_task_id)?;
        let result = incremental::compute_downstream(&self.project, &self.graph, changed_task_id)
            .map_err(SchedulerError::schedule)?;
        to_json(&result)
    }
}

/// Body of [`SchedulerSession::set_task_start`] (no wasm-bindgen dependency, so
/// native tests can exercise it — `JsValue` cannot).
///
/// The mutated project must satisfy the same guards the stateless path enforces
/// (#1858): `SchedulerSession::new` validates once, but a drag that moves
/// `planned_start` past the far-future / `MAX_PROJECT_SPAN_DAYS` bounds reaches
/// the day-by-day calendar walks with unrepresentable dates — `compute_full` /
/// `compute_downstream` do not re-validate, so a crafted `set_task_start`
/// (e.g. `NaiveDate::MAX`) used to panic the working-day counter build and trap
/// the whole WASM module (or freeze the main thread for a merely-large date).
/// The bounds that read `planned_start` are re-checked incrementally through
/// [`validate::SessionBounds`] (O(log n), reusing `validate.rs`'s own helpers and
/// messages), and the task is only mutated once they pass, so a rejected drag
/// leaves the session exactly as it was. Re-running `validate_project` here was
/// 30-57% of a drag frame above ~5k tasks (#4712).
fn set_task_start_impl(
    project: &mut Project,
    graph: &ProjectGraph,
    bounds: &mut validate::SessionBounds,
    task_id: &str,
    new_start: &str,
) -> Result<(), SchedulerError> {
    let date = models::date_serde::parse_strict(new_start).map_err(|e| {
        SchedulerError::invalid_input(format!("invalid start date {new_start:?}: {e}"))
    })?;
    // `node_index[id].index()` is the task's dense position: nodes are added
    // in `project.tasks` order (#1535), so this indexes the same task.
    let &idx = graph.node_index.get(task_id).ok_or_else(|| {
        SchedulerError::unknown_task(format!(
            "task_id {task_id:?} does not exist in the project."
        ))
    })?;
    bounds
        .try_set_planned_start(project, idx.index(), date)
        .map_err(SchedulerError::invalid_input)
}

/// Internal implementation of the full CPM schedule (no wasm-bindgen dependency).
/// Used by `compute_schedule`, [`SchedulerSession`], and tests.
///
/// Returns the error message only; [`schedule_checked`] is the same call with
/// the structured [`SchedulerError`] the JS entry points throw.
pub fn schedule_impl(project: &Project) -> Result<ScheduleResult, String> {
    schedule_checked(project).map_err(|e| e.to_string())
}

/// [`schedule_impl`] with a structured error (#4474): the error's `kind` says
/// whether the project was empty or out of range, cyclic (with the cycle), or
/// failed in a pass.
pub fn schedule_checked(project: &Project) -> Result<ScheduleResult, SchedulerError> {
    check_schedulable(project)?;
    let pg = build_graph(project)?;
    compute_full(project, &pg).map_err(SchedulerError::schedule)
}

/// The input checks every entry point makes before building the graph: a
/// non-empty task list and [`validate::validate_project`].
pub(crate) fn check_schedulable(project: &Project) -> Result<(), SchedulerError> {
    if project.tasks.is_empty() {
        return Err(SchedulerError::invalid_input(
            "Project must have at least one task.",
        ));
    }
    validate::validate_project(project).map_err(SchedulerError::invalid_input)
}

/// Run the three CPM passes (forward → backward → floats) over an already-built
/// graph and assemble the full [`ScheduleResult`].
///
/// This is the single implementation of the full-pass sequence: [`schedule_impl`]
/// builds the graph fresh each call, while [`SchedulerSession`] reuses one cached
/// across a drag session (#1533). Keeping one body means the stateful session API
/// can never drift from the conformance oracle.
pub(crate) fn compute_full(project: &Project, pg: &ProjectGraph) -> Result<ScheduleResult, String> {
    // Tasks carried in a dense `Vec<Task>` indexed by node position — the passes
    // index it by `NodeIndex::index()`, never by string id (#1535).
    let mut tasks: Vec<models::Task> = project.tasks.clone();

    // Per-task calendars (ADR-0120 D3). Uniform when the project declares no
    // registry — the single-calendar fast path, byte-identical to before.
    let cals = calendar::PassCalendars::resolve(project);

    let instants = forward_pass(
        &mut tasks,
        &pg.topo_order,
        pg,
        &project.dependencies,
        project.start_date,
        &cals,
        project.status_date,
    )?;

    let project_finish = tasks
        .iter()
        .filter_map(|t| t.early_finish)
        .max()
        .ok_or("No tasks with early_finish after forward pass")?;

    let float_lates = backward_pass(
        &mut tasks,
        &pg.topo_order,
        pg,
        &project.dependencies,
        project_finish,
        &cals,
        &instants,
    )?;

    let driving_edges = compute_floats(
        &mut tasks,
        &pg.topo_order,
        pg,
        &project.dependencies,
        &cals,
        &instants,
        &float_lates,
    )?;

    // Deterministic, topologically-valid critical-path order keyed by
    // (early_start, id) — identical to the Python engine (#909).
    let critical_path: Vec<String> = graph::lexicographical_topo_order(pg, &tasks)
        .into_iter()
        .filter(|&i| tasks[i.index()].is_critical)
        .map(|i| tasks[i.index()].id.clone())
        .collect();

    // The earliest early_start across ALL tasks — mirrors Python's
    // `min(t.early_start ...)`. `topo_order[0]` is normally the earliest, but
    // out-of-sequence actuals (a completed successor pinned before its
    // predecessor) can put the minimum on a later topo node (#1494).
    let project_start = tasks.iter().filter_map(|t| t.early_start).min().unwrap();

    let tasks: Vec<TaskResult> = pg
        .topo_order
        .iter()
        .map(|&i| {
            let t = &tasks[i.index()];
            TaskResult {
                id: t.id.clone(),
                early_start: t.early_start.unwrap(),
                early_finish: t.early_finish.unwrap(),
                late_start: t.late_start.unwrap(),
                late_finish: t.late_finish.unwrap(),
                total_float: t.total_float,
                free_float: t.free_float,
                is_critical: t.is_critical,
                scheduled_start: t.scheduled_start.unwrap(),
                milestone_at_day_end: t.milestone_at_day_end,
            }
        })
        .collect();

    Ok(ScheduleResult {
        project_id: project.id.clone(),
        project_start,
        project_finish,
        tasks,
        critical_path,
        driving_edges,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::date::NaiveDate;
    use crate::models::*;

    fn make_task(id: &str, duration_days: i32) -> Task {
        Task {
            id: id.to_string(),
            name: id.to_string(),
            duration: duration_days as f64 * 86400.0,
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

    /// The same closed day-set as the blanket exception below, written as
    /// ~5,218 weekly Mon-Fri `DateRange` entries instead of one merged range
    /// (#4176) — the shape a real "closed until further notice" period takes
    /// from an MSPDI import or an RRULE expansion (#1454). Every gap between
    /// consecutive entries is a weekend, which the default Mon-Fri mask already
    /// excludes, so `build_exception_index` must coalesce it back down to one run.
    fn weekly_blanket_ranges() -> Vec<crate::models::DateRange> {
        use crate::models::DateRange;
        let end = NaiveDate::from_ymd_opt(2126, 1, 1).unwrap();
        let mut ranges = vec![DateRange {
            start: NaiveDate::from_ymd_opt(2026, 1, 6).unwrap(),
            end: NaiveDate::from_ymd_opt(2026, 1, 9).unwrap(),
        }];
        let mut d = NaiveDate::from_ymd_opt(2026, 1, 12).unwrap();
        while d < end {
            let week_end = (d + crate::date::Duration::days(4)).min(end);
            ranges.push(DateRange {
                start: d,
                end: week_end,
            });
            d += crate::date::Duration::days(7);
        }
        ranges
    }

    /// #4161/#4176: a century-long exception after the one working start day made
    /// every per-edge snap (forward, backward, free float) walk ~36k days. The
    /// engine must stay flat in edge count and land on the same dates — whether
    /// the closure is one merged range or (#4176) thousands of weekly ranges
    /// separated only by weekends.
    #[test]
    fn test_fan_out_over_blanket_exception_is_flat_in_edges() {
        use crate::models::DateRange;
        let blanket = Calendar {
            exceptions: vec![DateRange {
                start: NaiveDate::from_ymd_opt(2026, 1, 6).unwrap(),
                end: NaiveDate::from_ymd_opt(2126, 1, 1).unwrap(),
            }],
            ..Calendar::default()
        };
        let weekly = Calendar {
            exceptions: weekly_blanket_ranges(),
            ..Calendar::default()
        };
        for (cal_name, cal) in [("one-range", &blanket), ("weekly-ranges", &weekly)] {
            for (dep_type, lag_days, finish) in [
                (DependencyType::FS, 0.0, (2126, 1, 2)),
                (DependencyType::SS, 1.0, (2126, 1, 2)),
                (DependencyType::FF, 1.0, (2126, 1, 2)),
                (DependencyType::SF, 0.0, (2026, 1, 5)),
            ] {
                let mut tasks = vec![make_task("r", 1)];
                let mut dependencies = Vec::new();
                for i in 0..200 {
                    let id = format!("s{i}");
                    tasks.push(make_task(&id, 1));
                    dependencies.push(Dependency {
                        dep_type,
                        lag: lag_days * 86400.0,
                        ..dep("r", &id)
                    });
                }
                let project = Project {
                    id: "p".to_string(),
                    name: "p".to_string(),
                    start_date: NaiveDate::from_ymd_opt(2026, 1, 5).unwrap(),
                    tasks,
                    dependencies,
                    calendar: cal.clone(),
                    status_date: None,
                    calendars: None,
                    velocity_samples: None,
                    sprint_length_days: None,
                };
                let t0 = std::time::Instant::now();
                let result = schedule_impl(&project).unwrap();
                let elapsed = t0.elapsed();
                let (y, m, dd) = finish;
                assert_eq!(
                    result.project_finish,
                    NaiveDate::from_ymd_opt(y, m, dd).unwrap()
                );
                // Debug build; before the #4161/#4176 fixes this took seconds per
                // dependency type (and, for weekly-ranges, scaled with edge count).
                assert!(
                    elapsed.as_millis() < 500,
                    "{cal_name}/{dep_type:?}: {elapsed:?}"
                );
            }
        }
    }

    /// The start-of-day cap on zero-lag milestone inheritors does not enumerate
    /// paths (#4526). Listing every inheritor path was exponential in a lattice of
    /// milestones (2^40 paths here) and cubic in a plain chain. The per-node
    /// summary (`Inheritors`) costs `O((V + E) * C)` to build, `C` the distinct
    /// calendars among the inheritors, and `O(C)` per step of a cap: linear in
    /// both shapes here (two calendars), but quadratic in a chain that gives every
    /// milestone its own calendar.
    ///
    /// This is a wall-clock bound on a debug build, kept generous so it is not
    /// flaky, and it guards only against the exponential or cubic blow-up of path
    /// enumeration, not against a quadratic regression. The operation-count tests
    /// in `packages/scheduler/tests/test_milestone_inheritor_cost.py` pin the
    /// tighter bound on the Python engine; the two engines build the same summary.
    #[test]
    fn test_zero_lag_milestone_inheritors_do_not_enumerate_paths() {
        let four = Calendar {
            working_days: 0b0001111,
            ..Calendar::default()
        };
        let lattice = |depth: usize| {
            let mut tasks = vec![make_task("W", 3)];
            let mut dependencies = Vec::new();
            let mut prev = vec!["W".to_string()];
            for i in 0..depth {
                let cur = vec![format!("A{i}"), format!("B{i}")];
                tasks.push(make_task(&cur[0], 0));
                tasks.push(Task {
                    calendar_id: Some("four".to_string()),
                    ..make_task(&cur[1], 0)
                });
                for p in &prev {
                    for c in &cur {
                        dependencies.push(dep(p, c));
                    }
                }
                prev = cur;
            }
            (tasks, dependencies)
        };
        let chain = |length: usize| {
            let mut tasks = vec![make_task("W", 3)];
            let mut dependencies = Vec::new();
            let mut prev = "W".to_string();
            for i in 0..length {
                let id = format!("M{i}");
                let mut t = make_task(&id, 0);
                if i % 2 == 1 {
                    t.calendar_id = Some("four".to_string());
                }
                tasks.push(t);
                dependencies.push(dep(&prev, &id));
                prev = id;
            }
            (tasks, dependencies)
        };
        for (label, (tasks, dependencies)) in
            [("lattice-40", lattice(40)), ("chain-3000", chain(3000))]
        {
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: NaiveDate::from_ymd_opt(2027, 3, 1).unwrap(),
                tasks,
                dependencies,
                calendar: Calendar::default(),
                status_date: None,
                calendars: Some([("four".to_string(), four.clone())].into_iter().collect()),
                velocity_samples: None,
                sprint_length_days: None,
            };
            let t0 = std::time::Instant::now();
            schedule_impl(&project).unwrap();
            let elapsed = t0.elapsed();
            assert!(elapsed.as_secs() < 10, "{label}: {elapsed:?}");
        }
    }

    #[test]
    fn test_simple_fs_chain() {
        // A(5d) -> B(3d) -> C(2d), project starts Wed 2026-04-01
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3), make_task("C", 2)],
            dependencies: vec![dep("A", "B"), dep("B", "C")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();

        // A: ES=Apr 1 (Wed), EF=Apr 7 (Tue) — 5 working days
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        assert_eq!(a.early_start, NaiveDate::from_ymd_opt(2026, 4, 1).unwrap());
        assert_eq!(a.early_finish, NaiveDate::from_ymd_opt(2026, 4, 7).unwrap());

        // B: ES=Apr 8 (Wed), EF=Apr 10 (Fri) — 3 working days
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        assert_eq!(b.early_start, NaiveDate::from_ymd_opt(2026, 4, 8).unwrap());
        assert_eq!(
            b.early_finish,
            NaiveDate::from_ymd_opt(2026, 4, 10).unwrap()
        );

        // C: ES=Apr 13 (Mon), EF=Apr 14 (Tue) — 2 working days
        let c = result.tasks.iter().find(|t| t.id == "C").unwrap();
        assert_eq!(c.early_start, NaiveDate::from_ymd_opt(2026, 4, 13).unwrap());
        assert_eq!(
            c.early_finish,
            NaiveDate::from_ymd_opt(2026, 4, 14).unwrap()
        );

        // All tasks on critical path (single chain)
        assert_eq!(result.critical_path, vec!["A", "B", "C"]);
        assert!(a.is_critical);
        assert!(b.is_critical);
        assert!(c.is_critical);
    }

    #[test]
    fn test_ss_connected_critical_keeps_predecessor_first() {
        // #909: ZED --SS lag0--> ABE, both critical, share an early_start. A plain
        // value-sort by (early_start, id) would place ABE before its predecessor
        // ZED (id "ABE" < "ZED"); the lexicographic topological order must keep
        // ZED first. MID joins both and sorts last by its later early_start.
        let project = Project {
            id: "p-ss".to_string(),
            name: "ss".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 6).unwrap(),
            tasks: vec![
                make_task("ZED", 5),
                make_task("ABE", 5),
                make_task("MID", 5),
            ],
            dependencies: vec![
                Dependency {
                    predecessor_id: "ZED".to_string(),
                    successor_id: "ABE".to_string(),
                    dep_type: DependencyType::SS,
                    lag: 0.0,
                },
                dep("ZED", "MID"),
                dep("ABE", "MID"),
            ],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        assert_eq!(result.critical_path, vec!["ZED", "ABE", "MID"]);
    }

    #[test]
    fn test_near_max_planned_start_with_large_lag_errors_not_panics() {
        // #908: a planned_start near NaiveDate's representable maximum plus a large
        // FS lag overflows the raw date arithmetic in the forward pass. It must
        // surface a clean Err (via checked_offset_days), never panic and trap the
        // WASM module. Before the fix this panicked at forward.rs.
        let mut p = make_task("P", 1);
        p.planned_start = Some(NaiveDate::MAX - crate::date::Duration::days(5));
        let project = Project {
            id: "p-overflow".to_string(),
            name: "overflow".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![p, make_task("Q", 1)],
            dependencies: vec![Dependency {
                predecessor_id: "P".to_string(),
                successor_id: "Q".to_string(),
                dep_type: DependencyType::FS,
                lag: 36525.0 * 86400.0,
            }],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        assert!(schedule_impl(&project).is_err());
    }

    #[test]
    fn test_parallel_paths_with_float() {
        // A(5d) -> C(2d)
        // B(3d) -> C(2d)
        // A-C is the critical path; B has float.
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3), make_task("C", 2)],
            dependencies: vec![dep("A", "C"), dep("B", "C")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();

        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        let c = result.tasks.iter().find(|t| t.id == "C").unwrap();

        assert!(a.is_critical);
        assert!(!b.is_critical); // B has float
        assert!(c.is_critical);

        // B's total float = 2 working days (it's 2 days shorter than A)
        assert_eq!((b.total_float / 86400.0).round() as i32, 2);
    }

    #[test]
    fn test_completed_task_on_driving_chain_is_not_critical() {
        // A -> B -> C on the single zero-float chain, A and B are 100% done.
        // Both completed tasks carry zero total float but must NOT be critical;
        // only the live task C drives the finish (#1863). Mirrors the Python
        // TestCompletedNotCritical case to keep the two engines in conformance.
        let mut a = make_task("A", 5);
        a.percent_complete = 100.0;
        let mut b = make_task("B", 5);
        b.percent_complete = 100.0;
        let c = make_task("C", 5);
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
            tasks: vec![a, b, c],
            dependencies: vec![dep("A", "B"), dep("B", "C")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        let c = result.tasks.iter().find(|t| t.id == "C").unwrap();

        // Completed tasks: zero slack (done) but off the critical path.
        assert_eq!((a.total_float / 86400.0).round() as i32, 0);
        assert!(!a.is_critical);
        assert!(!b.is_critical);
        // The live driver is the only critical task.
        assert!(c.is_critical);
    }

    #[test]
    fn test_milestone_zero_duration() {
        // A(5d) -> M(0d milestone) -> B(3d)
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("M", 0), make_task("B", 3)],
            dependencies: vec![dep("A", "M"), dep("M", "B")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let m = result.tasks.iter().find(|t| t.id == "M").unwrap();
        // Milestone: ES == EF
        assert_eq!(m.early_start, m.early_finish);
    }

    /// #4173: A(3d) -SS+6d-> M and B -FS+3d-> M on a Mon-Fri week from Mon
    /// 2026-01-05. With B = 3d both links land on Sunday midnight; with B = 4d the
    /// FS link lands on Monday midnight — the same working-time position. Reading
    /// that later midnight at the end of the working day before it showed M on
    /// Friday, so a longer B moved the project finish a working day EARLIER. An
    /// instant just after non-working time is shown at the next working start.
    #[test]
    fn test_milestone_lag_after_weekend_is_monotone_in_duration() {
        let lagged = |pred: &str, dep_type: DependencyType, days: f64| Dependency {
            predecessor_id: pred.to_string(),
            successor_id: "M".to_string(),
            dep_type,
            lag: days * 86400.0,
        };
        let finish = |b_days: i32| {
            let project = Project {
                id: "p1".to_string(),
                name: "Test".to_string(),
                start_date: NaiveDate::from_ymd_opt(2026, 1, 5).unwrap(),
                tasks: vec![make_task("A", 3), make_task("B", b_days), make_task("M", 0)],
                dependencies: vec![
                    lagged("A", DependencyType::SS, 6.0),
                    lagged("B", DependencyType::FS, 3.0),
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let result = schedule_impl(&project).unwrap();
            let m = result.tasks.iter().find(|t| t.id == "M").unwrap().clone();
            (result.project_finish, m)
        };
        let monday = NaiveDate::from_ymd_opt(2026, 1, 12).unwrap();
        for b_days in [3, 4] {
            let (project_finish, m) = finish(b_days);
            assert_eq!(project_finish, monday, "B = {b_days}d");
            assert_eq!(m.early_start, monday, "B = {b_days}d");
            assert!(!m.milestone_at_day_end, "B = {b_days}d: start of Monday");
        }
    }

    /// #4631: a recorded Saturday finish is the close of Friday in working time,
    /// so a zero-lag FS milestone after it sits at Saturday midnight, the end of
    /// Friday, where a Friday finish puts it.
    #[test]
    fn test_milestone_after_non_working_actual_finish_is_close_of_friday() {
        let mut a = make_task("A", 3);
        a.percent_complete = 100.0;
        a.actual_start = Some(NaiveDate::from_ymd_opt(2026, 1, 7).unwrap());
        a.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 1, 10).unwrap());
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 1, 5).unwrap(),
            tasks: vec![a, make_task("M", 0)],
            dependencies: vec![dep("A", "M")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let result = schedule_impl(&project).unwrap();
        let m = result.tasks.iter().find(|t| t.id == "M").unwrap();
        assert_eq!(m.early_start, NaiveDate::from_ymd_opt(2026, 1, 9).unwrap());
        assert!(m.milestone_at_day_end);
    }

    #[test]
    fn test_planned_start_snet() {
        // A(3d) with planned_start = Apr 6 (Mon of second week)
        // Project starts Apr 1 (Wed)
        let mut task_a = make_task("A", 3);
        task_a.planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, 6).unwrap());

        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![task_a],
            dependencies: vec![],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        // SNET: cannot start before Apr 6
        assert_eq!(a.early_start, NaiveDate::from_ymd_opt(2026, 4, 6).unwrap());
        assert_eq!(a.early_finish, NaiveDate::from_ymd_opt(2026, 4, 8).unwrap());
    }

    #[test]
    fn test_actual_start_floors_early_start_past_predecessor() {
        // ADR-0132 §2 / #2621: an in-progress task's early_start floors at
        // max(actual_start, predecessor constraints) — work already underway
        // stays where it actually started, even when the predecessor finished
        // (and would otherwise release the successor) earlier than that.
        //
        // A(2d, complete, actual_start=Mar2, actual_finish=Mar3) --FS--> B(4d,
        // 50% done, actual_start=Mar10). B's predecessor constraint (A finishes
        // Mar3) would release it Mar4, but B actually started a week later.
        let mut task_a = make_task("A", 2);
        task_a.percent_complete = 100.0;
        task_a.actual_start = Some(NaiveDate::from_ymd_opt(2026, 3, 2).unwrap());
        task_a.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 3, 3).unwrap());

        let mut task_b = make_task("B", 4);
        task_b.percent_complete = 50.0;
        task_b.actual_start = Some(NaiveDate::from_ymd_opt(2026, 3, 10).unwrap());

        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
            tasks: vec![task_a, task_b],
            dependencies: vec![dep("A", "B")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        assert_eq!(b.early_start, NaiveDate::from_ymd_opt(2026, 3, 10).unwrap());
        // 50% of a 4d task leaves 2 remaining working days: Tue10, Wed11.
        assert_eq!(
            b.early_finish,
            NaiveDate::from_ymd_opt(2026, 3, 11).unwrap()
        );
    }

    #[test]
    fn test_actual_start_floors_early_start_past_status_date() {
        // The actual_start floor is additional to, not a replacement for, the
        // status-date floor — the later of the two wins.
        let mut task_a = make_task("A", 6);
        task_a.percent_complete = 40.0;
        task_a.actual_start = Some(NaiveDate::from_ymd_opt(2026, 3, 12).unwrap());

        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
            tasks: vec![task_a],
            dependencies: vec![],
            calendar: Calendar::default(),
            status_date: Some(NaiveDate::from_ymd_opt(2026, 3, 9).unwrap()), // earlier than actual_start
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        assert_eq!(a.early_start, NaiveDate::from_ymd_opt(2026, 3, 12).unwrap());
    }

    #[test]
    fn test_actual_start_does_not_drift_across_progress_updates() {
        // Regression (#2621): a progress-only update (percent_complete alone
        // changes) must never pull an in-progress task's early_start earlier
        // than its actual_start, and must never move it at all — the floor is
        // on the *start*, so only the remaining-duration window shrinks.
        //
        // Before the fix, actual_start played no part in the in-progress ES
        // constraints, so early_start tracked the calendar/predecessor floor
        // alone and drifted independently of where work actually began.
        // Reaching 100% then flipped to the pinned-actuals placement and could
        // jump early_start backward in one step — the discontinuity #2621
        // reports as the activity feed logging a false bulk task move.
        let mut task_a = make_task("A", 2);
        task_a.percent_complete = 100.0;
        task_a.actual_start = Some(NaiveDate::from_ymd_opt(2026, 3, 2).unwrap());
        task_a.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 3, 3).unwrap());

        let mut starts = Vec::new();
        for pct in [0.0, 25.0, 50.0, 83.0] {
            let mut task_b = make_task("B", 4);
            task_b.percent_complete = pct;
            task_b.actual_start = Some(NaiveDate::from_ymd_opt(2026, 3, 10).unwrap());

            let project = Project {
                id: "p1".to_string(),
                name: "Test".to_string(),
                start_date: NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
                tasks: vec![task_a.clone(), task_b],
                dependencies: vec![dep("A", "B")],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };

            let result = schedule_impl(&project).unwrap();
            let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
            starts.push(b.early_start);
        }

        // early_start is pinned at actual_start for every in-progress
        // percentage — no drift, so there is nothing for completion to jump
        // backward from.
        let expected = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
        assert!(starts.iter().all(|s| *s == expected), "{starts:?}");

        // Completing the task (100%, actuals-pinned placement) must not move
        // early_start backward from where every in-progress reading already had it.
        let mut task_b_complete = make_task("B", 4);
        task_b_complete.percent_complete = 100.0;
        task_b_complete.actual_start = Some(expected);
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 3, 2).unwrap(),
            tasks: vec![task_a, task_b_complete],
            dependencies: vec![dep("A", "B")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let result = schedule_impl(&project).unwrap();
        let b_complete = result.tasks.iter().find(|t| t.id == "B").unwrap();
        assert_eq!(b_complete.early_start, expected);
        assert!(b_complete.early_start >= *starts.last().unwrap());
    }

    #[test]
    fn test_json_round_trip() {
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3)],
            dependencies: vec![dep("A", "B")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let json = serde_json::to_string(&project).unwrap();
        let parsed: Project = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.id, "p1");
        assert_eq!(parsed.tasks.len(), 2);
        assert_eq!(parsed.dependencies.len(), 1);
    }

    #[test]
    fn test_ss_dependency() {
        // A(5d) -SS-> B(3d): B cannot start before A starts
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3)],
            dependencies: vec![Dependency {
                predecessor_id: "A".to_string(),
                successor_id: "B".to_string(),
                dep_type: DependencyType::SS,
                lag: 0.0,
            }],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        // B starts same day as A (SS with 0 lag)
        assert_eq!(a.early_start, b.early_start);
    }

    #[test]
    fn test_ff_dependency() {
        // A(5d) -FF-> B(3d): B cannot finish before A finishes
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3)],
            dependencies: vec![Dependency {
                predecessor_id: "A".to_string(),
                successor_id: "B".to_string(),
                dep_type: DependencyType::FF,
                lag: 0.0,
            }],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        // B's EF >= A's EF (FF constraint)
        assert!(b.early_finish >= a.early_finish);
    }

    #[test]
    fn test_sf_dependency() {
        // A(5d, pinned Mon 2026-04-06) -SF-> B(2d), lag 0. MS Project and P6 finish
        // an SF successor at the START of its predecessor's start day, so B's last
        // working day is Fri 2026-04-03 — the working day BEFORE A starts (#4145),
        // not A's start day itself. An absolute oracle, not the `>=` bound the
        // pre-#4145 version asserted: that held for both readings and so could not
        // tell them apart. The old anchor would give B 04-03..04-06 instead.
        let mut a = make_task("A", 5);
        a.planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, 6).unwrap());
        let project = Project {
            id: "p1".to_string(),
            name: "Test".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![a, make_task("B", 2)],
            dependencies: vec![Dependency {
                predecessor_id: "A".to_string(),
                successor_id: "B".to_string(),
                dep_type: DependencyType::SF,
                lag: 0.0,
            }],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let a = result.tasks.iter().find(|t| t.id == "A").unwrap();
        let b = result.tasks.iter().find(|t| t.id == "B").unwrap();
        assert_eq!(a.early_start, NaiveDate::from_ymd_opt(2026, 4, 6).unwrap());
        assert_eq!(b.early_finish, NaiveDate::from_ymd_opt(2026, 4, 3).unwrap());
        assert_eq!(b.early_start, NaiveDate::from_ymd_opt(2026, 4, 2).unwrap());
    }

    #[test]
    fn set_task_start_rejects_out_of_bounds_date_without_mutating() {
        // #1858: `SchedulerSession::new` validates once, but the mutation path
        // skipped re-validation, so a crafted set_task_start (NaiveDate::MAX on
        // an all-7-days calendar) reached the working-day counter's unchecked
        // `+= 1 day` loop: overflow panic at MAX (a WASM trap poisoning the
        // module), multi-second freeze for a merely-large date. The mutation
        // must now be rejected with Err — through the same validate_project
        // guards the stateless path applies — and rolled back, leaving the
        // session's resident project untouched and usable.
        let all_days_cal = Calendar {
            working_days: 0b0111_1111, // all 7 days working: passes validation,
            ..Calendar::default()      // defeats any weekend-snap mitigation
        };
        let mut project = Project {
            id: "p-1858".to_string(),
            name: "session dos".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("T", 1)],
            dependencies: vec![],
            calendar: all_days_cal,
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        // Same acceptance gate as `SchedulerSession::new`.
        crate::validate::validate_project(&project).unwrap();
        let pg = crate::graph::build_graph(&project).unwrap();
        let mut bounds = validate::SessionBounds::new(&project);

        // The issue's crafted input: NaiveDate::MAX (262142-12-31), fed as the
        // ISO string a JS caller would pass — a 6-digit year needs an explicit
        // `+` sign, so `"+262142-12-31"` is the exact string that reaches the
        // mutation with date == MAX. (Built from `year()`/`month()`/`day()`.)
        let max_start = format!(
            "+{:04}-{:02}-{:02}",
            NaiveDate::MAX.year(),
            NaiveDate::MAX.month(),
            NaiveDate::MAX.day()
        );
        // Since #4707 the strict parse refuses this non-canonical form before
        // validation runs (Python refuses it too); the validation-bound path is
        // still covered by the in-range 9500-01-01 cases below.
        let err = set_task_start_impl(&mut project, &pg, &mut bounds, "T", &max_start).unwrap_err();
        assert!(
            err.message_str().contains("invalid start date"),
            "MAX string must be refused by the strict date parse: {err}"
        );
        assert_eq!(
            project.tasks[0].planned_start, None,
            "rejected drag must not mutate"
        );

        // A merely-large date beyond MAX_PROJECT_SPAN_DAYS (the freeze variant,
        // and a parseable 4-digit year, so this provably exercises the
        // validation guard rather than date parsing).
        assert!(set_task_start_impl(&mut project, &pg, &mut bounds, "T", "9500-01-01").is_err());
        assert_eq!(
            project.tasks[0].planned_start, None,
            "rejected drag must not mutate"
        );

        // The largest string the strict parse accepts: validation must still refuse it.
        let err =
            set_task_start_impl(&mut project, &pg, &mut bounds, "T", "9999-12-31").unwrap_err();
        assert!(
            !err.message_str().contains("invalid start date"),
            "9999-12-31 parses; validation must be what refuses it: {err}"
        );
        assert_eq!(
            project.tasks[0].planned_start, None,
            "rejected drag must not mutate"
        );

        // A sane drag still lands, and the session stays fully usable — the
        // rejected mutations must not have poisoned the resident project.
        set_task_start_impl(&mut project, &pg, &mut bounds, "T", "2026-04-08").unwrap();
        assert_eq!(
            project.tasks[0].planned_start,
            Some(NaiveDate::from_ymd_opt(2026, 4, 8).unwrap())
        );

        // A rejected drag rolls back to the previous *set* value, not to None.
        assert!(set_task_start_impl(&mut project, &pg, &mut bounds, "T", "9500-01-01").is_err());
        assert_eq!(
            project.tasks[0].planned_start,
            Some(NaiveDate::from_ymd_opt(2026, 4, 8).unwrap())
        );

        // And the full-recalc body the session delegates to still computes.
        assert!(compute_full(&project, &pg).is_ok());
    }

    #[test]
    fn set_task_start_still_rejects_unknown_id_and_bad_date() {
        // The pre-existing rejections must survive the #1858 refactor.
        let mut project = Project {
            id: "p".to_string(),
            name: "p".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("T", 1)],
            dependencies: vec![],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let pg = crate::graph::build_graph(&project).unwrap();
        let mut bounds = validate::SessionBounds::new(&project);
        assert!(set_task_start_impl(&mut project, &pg, &mut bounds, "NOPE", "2026-04-08").is_err());
        assert!(set_task_start_impl(&mut project, &pg, &mut bounds, "T", "not-a-date").is_err());
        // Non-canonical forms chrono's lenient parse accepted (#4707).
        for bad in ["2026-3-2", "+2026-03-02", " 2026-03-02", "0000-12-28"] {
            assert!(
                set_task_start_impl(&mut project, &pg, &mut bounds, "T", bad).is_err(),
                "{bad:?} must be refused"
            );
        }
        assert_eq!(project.tasks[0].planned_start, None);
    }

    #[test]
    fn session_recalc_matches_stateless_after_drag() {
        // #1533: a `SchedulerSession` builds the graph once and mutates
        // `planned_start` between recalcs. Because a drag changes a task's date,
        // not the topology, reusing the cached graph must yield output
        // byte-identical to the stateless path (which rebuilds the graph on the
        // mutated project). We assert at the pure-function level — the
        // wasm-bindgen `SchedulerSession` methods are a thin delegation over
        // exactly these `compute_full` / `compute_downstream` calls, and `JsValue`
        // cannot be exercised in a native test (which is also why `compute_schedule`
        // itself is tested through `schedule_impl`).
        let mut project = Project {
            id: "p".to_string(),
            name: "drag".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: vec![make_task("A", 5), make_task("B", 3), make_task("C", 2)],
            dependencies: vec![dep("A", "B"), dep("B", "C")],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        // Graph built ONCE, as `SchedulerSession::new` would.
        let pg = crate::graph::build_graph(&project).unwrap();

        // Full recalc over the cached graph == stateless `schedule_impl`.
        let session_full = serde_json::to_string(&compute_full(&project, &pg).unwrap()).unwrap();
        let stateless_full = serde_json::to_string(&schedule_impl(&project).unwrap()).unwrap();
        assert_eq!(session_full, stateless_full);

        // Drag: push A's start out a week (what `set_task_start` writes), keeping
        // the SAME cached graph.
        project.tasks[0].planned_start = Some(NaiveDate::from_ymd_opt(2026, 4, 8).unwrap());

        // Downstream recalc over the stale-date-but-valid graph == stateless
        // incremental on the mutated project (which rebuilds the graph).
        let session_inc = serde_json::to_string(
            &crate::incremental::compute_downstream(&project, &pg, "A").unwrap(),
        )
        .unwrap();
        let stateless_inc =
            serde_json::to_string(&crate::incremental::incremental_update(&project, "A").unwrap())
                .unwrap();
        assert_eq!(session_inc, stateless_inc);

        // Full recalc after the drag still matches the stateless rebuild...
        let session_full2 = serde_json::to_string(&compute_full(&project, &pg).unwrap()).unwrap();
        let stateless_full2 = serde_json::to_string(&schedule_impl(&project).unwrap()).unwrap();
        assert_eq!(session_full2, stateless_full2);

        // ...and the drag genuinely moved the schedule, so the equivalence above
        // is not vacuously comparing two identical no-op results.
        assert_ne!(
            session_full, session_full2,
            "dragging A's planned_start should have shifted the downstream schedule"
        );
    }

    /// #4174: `A(4d) -FS+2d-> M` puts M at Sunday midnight, shown as the start of
    /// Monday, and M ends the project. Slipping A one working day moves M to
    /// Monday midnight, still shown as Monday, so A has one day of float. Seeding
    /// M's late instant at the raw finish instant gave A zero float and marked it
    /// critical. `A -FS+1d-> M` (Saturday midnight, shown Friday) is different: a
    /// one-day slip moves the shown finish to Monday (#4173), so A's zero float is
    /// correct there, and the test asserts it to stop the seed widening again.
    #[test]
    fn test_start_of_day_terminal_milestone_keeps_predecessor_float() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let build = |lag_days: f64, a_pin: Option<NaiveDate>| {
            let mut a = make_task("A", 4);
            a.planned_start = a_pin;
            Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(2026, 1, 5),
                tasks: vec![a, make_task("M", 0)],
                dependencies: vec![Dependency {
                    lag: lag_days * 86400.0,
                    ..dep("A", "M")
                }],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            }
        };
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        let one_day = 86400.0;

        // FS+2: M at Sunday midnight, shown Monday; A keeps its one day.
        let result = schedule_impl(&build(2.0, None)).unwrap();
        let a = find(&result, "A");
        let m = find(&result, "M");
        assert_eq!(result.project_finish, d(2026, 1, 12));
        assert!(!m.milestone_at_day_end);
        assert_eq!(a.total_float, one_day);
        assert_eq!(a.late_finish, d(2026, 1, 9));
        assert!(!a.is_critical);
        assert_eq!(result.critical_path, vec!["M".to_string()]);
        assert_eq!(m.total_float, 0.0);
        assert_eq!(m.late_start, d(2026, 1, 12));

        // Slipping A by its float leaves the finish; one more day moves it.
        let slipped = schedule_impl(&build(2.0, Some(d(2026, 1, 6)))).unwrap();
        assert_eq!(slipped.project_finish, d(2026, 1, 12));
        let slipped2 = schedule_impl(&build(2.0, Some(d(2026, 1, 7)))).unwrap();
        assert_eq!(slipped2.project_finish, d(2026, 1, 14));

        // FS+1: M at Saturday midnight, shown Friday; A is correctly critical.
        let fs1 = schedule_impl(&build(1.0, None)).unwrap();
        let a1 = find(&fs1, "A");
        assert_eq!(fs1.project_finish, d(2026, 1, 9));
        assert!(find(&fs1, "M").milestone_at_day_end);
        assert_eq!(a1.total_float, 0.0);
        assert!(a1.is_critical);
        assert_eq!(fs1.critical_path, vec!["A".to_string(), "M".to_string()]);
        let fs1_slipped = schedule_impl(&build(1.0, Some(d(2026, 1, 6)))).unwrap();
        assert_eq!(fs1_slipped.project_finish, d(2026, 1, 12));
    }

    /// #5089: `A (1d) -FS+lag-> M (closed Mon 03-09) -FS+2d-> B (1d)`. Without a
    /// hand-back the closed milestone's link midnight is re-read from A (#4690), so
    /// editing A's lag moves B (Mon -> Tue). With `live_link_on` it is not: Sat
    /// 00:00 + 2 days is B on Mon 03-09 whatever A's lag or finish, Sun 00:00 is
    /// Tue 03-10, and a hand-back after the recorded day is clamped to Mon (Wed).
    /// Hand-computed; mirrors `test_closed_milestone_link_hand_back.py`.
    #[test]
    fn test_closed_milestone_links_from_its_handed_back_midnight() {
        let d = |m, dd| NaiveDate::from_ymd_opt(2026, m, dd).unwrap();
        let run = |lag: f64, a_finish: NaiveDate, hand_back: Option<NaiveDate>| {
            let mut a = make_task("A", 1);
            a.percent_complete = 100.0;
            a.actual_start = Some(a_finish);
            a.actual_finish = Some(a_finish);
            let mut m = make_task("M", 0);
            m.percent_complete = 100.0;
            m.actual_finish = Some(d(3, 9));
            m.live_link_on = hand_back;
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(3, 2),
                tasks: vec![a, m, make_task("B", 1)],
                dependencies: vec![
                    Dependency {
                        lag: lag * 86400.0,
                        ..dep("A", "M")
                    },
                    Dependency {
                        lag: 2.0 * 86400.0,
                        ..dep("M", "B")
                    },
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            r.tasks.iter().find(|t| t.id == "B").unwrap().early_start
        };
        // The issue's repro: no hand-back, the lag edit moves B.
        assert_eq!(run(0.0, d(3, 6), None), d(3, 9));
        assert_eq!(run(1.0, d(3, 6), None), d(3, 10));
        // With a hand-back, completed-predecessor edits are inert.
        for (lag, a_finish) in [
            (0.0, d(3, 6)),
            (1.0, d(3, 6)),
            (-1.0, d(3, 5)),
            (2.0, d(3, 4)),
        ] {
            assert_eq!(run(lag, a_finish, Some(d(3, 7))), d(3, 9));
            assert_eq!(run(lag, a_finish, Some(d(3, 8))), d(3, 10));
        }
        // Clamped into Sat..Mon 00:00.
        assert_eq!(run(0.0, d(3, 6), Some(d(3, 5))), d(3, 9));
        assert_eq!(run(0.0, d(3, 6), Some(d(3, 10))), d(3, 11));
    }

    /// A milestone the project start alone holds links from an earlier proposal read as
    /// the end of a day, and closing it keeps that edge when it is handed back. Start
    /// Mon 01-05: `A -FS-2d-> M` links `M` from Sat 01-03 00:00, the end of Friday;
    /// `N` (SF-linked, so no project start holds it) takes that midnight and edge, the
    /// end of Fri 01-02. The midnight alone reads as a start: `N` on Mon 01-05.
    /// Hand-computed; mirrors the Python
    /// `CLOSED_ON_THE_START_DAY_AHEAD_OF_AN_SF_LINKED_MILESTONE`.
    #[test]
    fn test_closed_start_day_milestone_keeps_its_handed_back_link_edge() {
        let d = |dd| NaiveDate::from_ymd_opt(2026, 1, dd).unwrap();
        let run = |hand_back: Option<(NaiveDate, bool)>| {
            let mut m = make_task("M", 0);
            if let Some((link, at_day_end)) = hand_back {
                m.percent_complete = 100.0;
                m.actual_finish = Some(d(5));
                m.live_link_on = Some(link);
                m.live_link_at_day_end = at_day_end;
            }
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(5),
                tasks: vec![make_task("A", 0), m, make_task("N", 0)],
                dependencies: vec![
                    Dependency {
                        lag: -2.0 * 86400.0,
                        ..dep("A", "M")
                    },
                    Dependency {
                        dep_type: DependencyType::SF,
                        ..dep("A", "N")
                    },
                    dep("M", "N"),
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            let n = r.tasks.iter().find(|t| t.id == "N").unwrap();
            (n.early_start, n.milestone_at_day_end)
        };
        assert_eq!(run(None), (d(2), true));
        assert_eq!(run(Some((d(3), true))), (d(2), true));
        assert_eq!(run(Some((d(3), false))), (d(5), false));
        // Clamped down to the recorded day, it is that day's start.
        assert_eq!(run(Some((d(7), true))), (d(5), false));
    }

    /// #5089 with open work: `A (2d, 50% done, started Thu 03-05) -FS-> M (closed
    /// Mon 03-09) -FS+2d-> B (1d)`. With no hand-back `M` links from the start of its
    /// recorded day while `A` is open (the no-hand-back fallback, #4740): Mon 00:00 + 2 days is B on
    /// Wed 03-11. With `live_link_on` Sat 03-07 it keeps its live link: Sat + 2 days
    /// is B on Mon 03-09. Hand-computed; mirrors
    /// `test_closed_ahead_of_open_work_*` in `test_closed_milestone_link_hand_back.py`.
    #[test]
    fn test_milestone_closed_ahead_of_open_work_keeps_its_hand_back() {
        let d = |m, dd| NaiveDate::from_ymd_opt(2026, m, dd).unwrap();
        let run = |hand_back: Option<NaiveDate>| {
            let mut a = make_task("A", 2);
            a.percent_complete = 50.0;
            a.actual_start = Some(d(3, 5));
            let mut m = make_task("M", 0);
            m.percent_complete = 100.0;
            m.actual_start = Some(d(3, 9));
            m.actual_finish = Some(d(3, 9));
            m.live_link_on = hand_back;
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(3, 2),
                tasks: vec![a, m, make_task("B", 1)],
                dependencies: vec![
                    dep("A", "M"),
                    Dependency {
                        lag: 2.0 * 86400.0,
                        ..dep("M", "B")
                    },
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            r.tasks.iter().find(|t| t.id == "B").unwrap().early_start
        };
        assert_eq!(run(None), d(3, 11));
        assert_eq!(run(Some(d(3, 7))), d(3, 9));
    }

    /// #4740's four counterexamples: `A (open) -FS+lag_in-> M -FS+lag_out-> B (1d)`
    /// on Mon-Fri, `M` closed on the day the live run shows it while `A` is open.
    /// Live, `M` links from `link` (A's finish midnight plus `lag_in` calendar days:
    /// Sun 08-09 behind a Friday finish, Sat 02-28 / Fri 02-27 below the Mon 03-02
    /// project start, #4225) and `B` = `link` + `lag_out`. Closed with that midnight
    /// handed back, `B` stays at its live day, recorded with both actuals or with an
    /// `actual_finish` alone; without it `M` links from the start of its recorded day
    /// and `B` lands at `closed_b`. Hand-computed; mirrors
    /// `test_issue_4740_closed_with_open_work_keeps_the_live_link_with_a_hand_back`.
    #[test]
    fn test_issue_4740_rows_keep_their_live_successor_with_a_hand_back() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let run = |start: NaiveDate,
                   a_days: i32,
                   lag_in: f64,
                   lag_out: f64,
                   closed_on: Option<(NaiveDate, bool)>,
                   hand_back: Option<NaiveDate>| {
            let mut m = make_task("M", 0);
            if let Some((day, with_start)) = closed_on {
                m.percent_complete = 100.0;
                m.actual_start = with_start.then_some(day);
                m.actual_finish = Some(day);
            }
            m.live_link_on = hand_back;
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: start,
                tasks: vec![make_task("A", a_days), m, make_task("B", 1)],
                dependencies: vec![
                    Dependency {
                        lag: lag_in * 86400.0,
                        ..dep("A", "M")
                    },
                    Dependency {
                        lag: lag_out * 86400.0,
                        ..dep("M", "B")
                    },
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            let shown = r.tasks.iter().find(|t| t.id == "M").unwrap().early_start;
            let b = r.tasks.iter().find(|t| t.id == "B").unwrap().early_start;
            (shown, b)
        };
        // (start, A days, lag in, lag out, live link, shown, live B, closed B unhanded)
        for (start, a_days, lag_in, lag_out, link, shown, live_b, closed_b) in [
            (
                d(2026, 8, 3),
                5,
                1.0,
                1.0,
                d(2026, 8, 9),
                d(2026, 8, 10),
                d(2026, 8, 10),
                d(2026, 8, 11),
            ),
            (
                d(2026, 8, 3),
                5,
                1.0,
                2.0,
                d(2026, 8, 9),
                d(2026, 8, 10),
                d(2026, 8, 11),
                d(2026, 8, 12),
            ),
            (
                d(2026, 3, 2),
                3,
                -5.0,
                2.0,
                d(2026, 2, 28),
                d(2026, 3, 2),
                d(2026, 3, 2),
                d(2026, 3, 4),
            ),
            (
                d(2026, 3, 2),
                3,
                -6.0,
                4.0,
                d(2026, 2, 27),
                d(2026, 3, 2),
                d(2026, 3, 3),
                d(2026, 3, 6),
            ),
        ] {
            assert_eq!(
                run(start, a_days, lag_in, lag_out, None, None),
                (shown, live_b)
            );
            for with_start in [true, false] {
                let closed = Some((shown, with_start));
                assert_eq!(
                    run(start, a_days, lag_in, lag_out, closed, None),
                    (shown, closed_b)
                );
                assert_eq!(
                    run(start, a_days, lag_in, lag_out, closed, Some(link)),
                    (shown, live_b)
                );
            }
        }
    }

    /// #5089 on the project-start day: `P0 (0d) -FF{lag}-> M (0d) -SF+0-> B (1d)`,
    /// M closed at the start of Mon 03-02, the project start. M's live link is
    /// P0's Mon 03-02 00:00 less three calendar days, Fri 02-27 00:00 — a working
    /// day's midnight, read unclamped only because the recorded day is the project
    /// start (#4225). SF+0 finishes B at that instant, so B (1d) runs Thu 02-26.
    /// Handed back, it holds B for lag -2 and a P0 finish of Tue 03-03 too. With
    /// the project start moved to Mon 02-23 the hand-back is clamped up to Sat
    /// 02-28 00:00 (B Fri 02-27); moved back, the same hand-back is read
    /// unclamped again and B returns to Thu 02-26. `milestone_link_on` is not on
    /// `TaskResult` (no WASM caller hands it back), so that the pass returns the
    /// hand-back unchanged is pinned on the Python side only. Mirrors the Python
    /// `test_closed_milestone_link_hand_back.py` project-start cases.
    #[test]
    fn test_project_start_day_hand_back_is_read_unclamped() {
        let d = |m, dd| NaiveDate::from_ymd_opt(2026, m, dd).unwrap();
        let run = |start: NaiveDate,
                   lag: f64,
                   p0_finish: NaiveDate,
                   closed: bool,
                   hand_back: Option<NaiveDate>| {
            let mut p0 = make_task("P0", 0);
            p0.percent_complete = 100.0;
            p0.actual_start = Some(p0_finish);
            p0.actual_finish = Some(p0_finish);
            let mut m = make_task("M", 0);
            if closed {
                m.percent_complete = 100.0;
                m.actual_start = Some(d(3, 2));
                m.actual_finish = Some(d(3, 2));
            }
            m.live_link_on = hand_back;
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: start,
                tasks: vec![p0, m, make_task("B", 1)],
                dependencies: vec![
                    Dependency {
                        dep_type: DependencyType::FF,
                        lag: lag * 86400.0,
                        ..dep("P0", "M")
                    },
                    Dependency {
                        dep_type: DependencyType::SF,
                        ..dep("M", "B")
                    },
                ],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            r.tasks.iter().find(|t| t.id == "B").unwrap().early_start
        };
        let mon = d(3, 2);
        // Live: M links from Fri 02-27, B Thu 02-26.
        assert_eq!(run(mon, -3.0, mon, false, None), d(2, 26));
        // No hand-back: the #4690 reading follows P0, so lag -2 moves B.
        assert_eq!(run(mon, -2.0, mon, true, None), d(2, 27));
        // Signed off with that hand-back: predecessor edits are inert.
        for (lag, p0_finish) in [(-3.0, mon), (-2.0, mon), (-3.0, d(3, 3)), (-2.0, d(3, 3))] {
            assert_eq!(run(mon, lag, p0_finish, true, Some(d(2, 27))), d(2, 26));
        }
        // The start moved off the recorded day: clamped up to Sat 02-28.
        assert_eq!(run(d(2, 23), -3.0, mon, true, Some(d(2, 27))), d(2, 27));
    }

    /// #5184 repro (b), hand-computed. Calendar Mon-Fri with 03-02..03-06 closed,
    /// project start Mon 03-02 (first working day Mon 03-09), A (3d, 100%, no
    /// actuals) -FS-> B (1d). The data date is after the project start, so it caps
    /// completed work even though it snaps to the start's own working day, Mon 03-09:
    /// - data date Fri 03-06 (closed): A's finish is capped to the working day
    ///   before it, Fri 02-27, and laid back three working days: Wed 02-25..Fri
    ///   02-27. B is held at the data-date floor, Mon 03-09.
    /// - data date Mon 03-09 (working): A ends on it, Thu 02-26..Mon 03-09 (Thu,
    ///   Fri, Mon); B Tue 03-10.
    ///
    /// Before #5184 the snapped data date equalled the project-start floor and was
    /// dropped, so A ran Mon 03-09..Wed 03-11, after the data date.
    #[test]
    fn test_data_date_on_the_start_day_caps_completed_work() {
        let d = |m, dd| NaiveDate::from_ymd_opt(2026, m, dd).unwrap();
        let run = |status: NaiveDate| {
            let mut a = make_task("A", 3);
            a.percent_complete = 100.0;
            let project = Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(3, 2),
                tasks: vec![a, make_task("B", 1)],
                dependencies: vec![dep("A", "B")],
                calendar: Calendar {
                    exceptions: vec![DateRange {
                        start: d(3, 2),
                        end: d(3, 6),
                    }],
                    ..Calendar::default()
                },
                status_date: Some(status),
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            };
            let r = schedule_impl(&project).unwrap();
            let span = |id: &str| {
                let t = r.tasks.iter().find(|t| t.id == id).unwrap();
                (t.early_start, t.early_finish)
            };
            (span("A"), span("B"))
        };
        assert_eq!(run(d(3, 6)), ((d(2, 25), d(2, 27)), (d(3, 9), d(3, 9))));
        assert_eq!(run(d(3, 9)), ((d(2, 26), d(3, 9)), (d(3, 10), d(3, 10))));
    }

    /// #5184 repro (a), hand-computed. Project start Mon 03-02, data date Tue
    /// 03-03, `A (1d) -SF-> B (2d)` with B on a Tue-Sat calendar, where both the
    /// project start and the data date snap to Tue 03-03. The data date is after
    /// the project start, so it floors B, which the project start does not (SF,
    /// #4218): B runs Tue 03-03..Wed 03-04, not Sat 02-28..Tue 03-03. The
    /// conformance corpus pinned a single-calendar variant only, because the
    /// reference oracle refused a cross-calendar SF link until ADR-1574 (#4639);
    /// this unit test and the Python `test_data_date_on_start_day.py` cases pin
    /// the mixed-calendar shape.
    #[test]
    fn test_data_date_on_the_start_day_floors_an_sf_linked_task() {
        let d = |m, dd| NaiveDate::from_ymd_opt(2026, m, dd).unwrap();
        let tus = Calendar {
            working_days: 0b0111110,
            ..Calendar::default()
        };
        let project = Project {
            id: "p".to_string(),
            name: "p".to_string(),
            start_date: d(3, 2),
            tasks: vec![
                make_task("A", 1),
                Task {
                    calendar_id: Some("tus".to_string()),
                    ..make_task("B", 2)
                },
            ],
            dependencies: vec![Dependency {
                dep_type: DependencyType::SF,
                ..dep("A", "B")
            }],
            calendar: Calendar::default(),
            status_date: Some(d(3, 3)),
            calendars: Some([("tus".to_string(), tus)].into_iter().collect()),
            velocity_samples: None,
            sprint_length_days: None,
        };
        let r = schedule_impl(&project).unwrap();
        let span = |id: &str| {
            let t = r.tasks.iter().find(|t| t.id == id).unwrap();
            (t.early_start, t.early_finish)
        };
        assert_eq!(span("A"), (d(3, 3), d(3, 3)));
        assert_eq!(span("B"), (d(3, 3), d(3, 4)));
    }

    /// #4183: `W(5d)` ends the project at Saturday midnight, shown Friday.
    /// `X(2d) -SS+3d-> M` puts M at Thursday midnight, read as start of day. A
    /// two-day slip of X lands M on Saturday midnight, the finish instant, but read
    /// as start of day it is shown Monday and moves the finish, so X has one day of
    /// float, not two. M's own float stops at Friday midnight for the same reason.
    #[test]
    fn test_start_of_day_milestone_tying_the_finish_instant_does_not_overstate_float() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let build = |x_pin: Option<NaiveDate>| {
            let mut x = make_task("X", 2);
            x.planned_start = x_pin;
            Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(2026, 1, 5),
                tasks: vec![make_task("W", 5), x, make_task("M", 0)],
                dependencies: vec![Dependency {
                    dep_type: DependencyType::SS,
                    lag: 3.0 * 86400.0,
                    ..dep("X", "M")
                }],
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            }
        };
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        let one_day = 86400.0;

        let result = schedule_impl(&build(None)).unwrap();
        assert_eq!(result.project_finish, d(2026, 1, 9));
        let x = find(&result, "X");
        assert_eq!(x.total_float, one_day);
        assert_eq!(x.late_start, d(2026, 1, 6));
        let m = find(&result, "M");
        assert!(!m.milestone_at_day_end);
        assert_eq!(m.total_float, one_day);
        assert_eq!(m.late_start, d(2026, 1, 9));

        // Slipping X by its float leaves the finish; one more day moves it.
        let slipped = schedule_impl(&build(Some(d(2026, 1, 6)))).unwrap();
        assert_eq!(slipped.project_finish, d(2026, 1, 9));
        let slipped2 = schedule_impl(&build(Some(d(2026, 1, 7)))).unwrap();
        assert_eq!(slipped2.project_finish, d(2026, 1, 12));
    }

    /// #4183, free float: `A(3d) -FS-> M -FS-> B(1d)` puts M at Thursday midnight,
    /// read as the end of Wednesday. `X(2d) -SS+1d-> M` proposes Tuesday midnight; a
    /// two-day slip ties M's instant with a start-of-day proposal, which flips M to
    /// the start of Thursday without moving its instant. X has one day of free
    /// float, not two. `X -SS+1d-> M0 -FS-> M` is the same tie one hop later: M0's
    /// start-of-day reading carries over the zero-lag link.
    #[test]
    fn test_free_float_stops_before_a_milestone_reading_tie() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let build = |x_pin: Option<NaiveDate>, via_m0: bool| {
            let mut x = make_task("X", 2);
            x.planned_start = x_pin;
            let mut tasks = vec![make_task("A", 3), x, make_task("M", 0), make_task("B", 1)];
            let mut dependencies = vec![dep("A", "M"), dep("M", "B")];
            let ss1 = |p: &str, s: &str| Dependency {
                dep_type: DependencyType::SS,
                lag: 86400.0,
                ..dep(p, s)
            };
            if via_m0 {
                tasks.push(make_task("M0", 0));
                dependencies.push(ss1("X", "M0"));
                dependencies.push(dep("M0", "M"));
            } else {
                dependencies.push(ss1("X", "M"));
            }
            Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(2026, 1, 5),
                tasks,
                dependencies,
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            }
        };
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        let one_day = 86400.0;

        let result = schedule_impl(&build(None, false)).unwrap();
        let m = find(&result, "M");
        assert!(m.milestone_at_day_end);
        assert_eq!(m.early_start, d(2026, 1, 7));
        let x = find(&result, "X");
        assert_eq!(x.free_float, one_day);
        assert_eq!(x.total_float, 2.0 * one_day);
        assert_eq!(find(&result, "A").free_float, 0.0);
        let edges: Vec<(&str, &str)> = result
            .driving_edges
            .iter()
            .map(|e| (e.predecessor_id.as_str(), e.successor_id.as_str()))
            .collect();
        assert!(!edges.contains(&("X", "M")));
        assert!(edges.contains(&("A", "M")));

        // Slipping X by its free float leaves M; one more day flips its reading.
        let slipped = schedule_impl(&build(Some(d(2026, 1, 6)), false)).unwrap();
        let one = find(&slipped, "M");
        assert_eq!(
            (one.early_start, one.milestone_at_day_end),
            (d(2026, 1, 7), true)
        );
        // One day before the tie X has no free float left, but A still sets M's
        // instant, so X -> M is not a driving edge.
        assert_eq!(find(&slipped, "X").free_float, 0.0);
        let slipped_edges: Vec<(&str, &str)> = slipped
            .driving_edges
            .iter()
            .map(|e| (e.predecessor_id.as_str(), e.successor_id.as_str()))
            .collect();
        assert!(!slipped_edges.contains(&("X", "M")));
        assert!(slipped_edges.contains(&("A", "M")));
        let two = find(
            &schedule_impl(&build(Some(d(2026, 1, 7)), false)).unwrap(),
            "M",
        );
        assert_eq!(
            (two.early_start, two.milestone_at_day_end),
            (d(2026, 1, 8), false)
        );

        let via = schedule_impl(&build(None, true)).unwrap();
        let m0 = find(&via, "M0");
        assert!(!m0.milestone_at_day_end);
        assert_eq!(m0.free_float, one_day);
        assert_eq!(m0.total_float, 2.0 * one_day);
    }

    /// #4329 (Hypothesis fuzz regression): free float through a milestone held up
    /// only by the project-start floor must account for the reading-tie bound a
    /// *second* hop of milestones can hit, not just the raw free instant.
    ///
    /// `T0(0d, the project-start floor)` is a milestone with two successors:
    /// `T0 -SF-> T1(1d)` (SF-linked, so T1 is waived off the project-start floor
    /// and sits before it, #4218/#4220) and `T0 -FS+1d-> T3(0d)`. `T1 -SS-> T2(0d)`
    /// and `T2 -SS+1d-> T3` complete a second path into `T3`. `T2` is held up by
    /// the project-start floor alone, so its *link* instant (what `T3` measures
    /// from) sits below its shown position — and before this fix, `T1`'s free
    /// float was computed against `T2`'s raw free instant, ignoring that pushing
    /// `T2`'s link instant up to it flips `T3`'s reading-tie against the
    /// competing `T0 -FS+1d-> T3` link and moves `T3`'s shown day, even though
    /// `T2`'s own shown position never moves.
    #[test]
    fn test_free_float_through_a_floor_held_milestone_respects_the_downstream_tie() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let project = Project {
            id: "p".to_string(),
            name: "p".to_string(),
            start_date: d(2026, 1, 5),
            tasks: vec![
                make_task("T0", 0),
                make_task("T1", 1),
                make_task("T2", 0),
                make_task("T3", 0),
                make_task("T4", 0),
            ],
            dependencies: vec![
                Dependency {
                    dep_type: DependencyType::SF,
                    ..dep("T0", "T1")
                },
                Dependency {
                    dep_type: DependencyType::FS,
                    lag: 86400.0,
                    ..dep("T0", "T3")
                },
                Dependency {
                    dep_type: DependencyType::SS,
                    ..dep("T1", "T2")
                },
                Dependency {
                    dep_type: DependencyType::SS,
                    lag: 86400.0,
                    ..dep("T2", "T3")
                },
                Dependency {
                    dep_type: DependencyType::FS,
                    lag: 86400.0,
                    ..dep("T3", "T4")
                },
            ],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };

        let result = schedule_impl(&project).unwrap();
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        let t1 = find(&result, "T1");
        assert_eq!(t1.early_start, d(2026, 1, 2));
        // T1's total float is one day (the gap to Monday), but it has NO free
        // float: any slip starts to pull T2's link instant up, which overtakes
        // the competing T0 -FS+1d-> T3 link at T3's reading tie before T1 ever
        // reaches its total-float bound.
        assert_eq!(t1.total_float, 86400.0);
        assert_eq!(t1.free_float, 0.0);

        // Slipping T1 by one working day (to its total float, past its free
        // float) must move T3 — the thing free float promises will NOT happen
        // within free float itself.
        let mut shifted = project.clone();
        shifted
            .tasks
            .iter_mut()
            .find(|t| t.id == "T1")
            .unwrap()
            .planned_start = Some(d(2026, 1, 5));
        let after = schedule_impl(&shifted).unwrap();
        assert_eq!(find(&result, "T3").early_start, d(2026, 1, 5));
        assert_eq!(find(&after, "T3").early_start, d(2026, 1, 6));
    }

    /// #4180: free float into a start-of-day milestone compares its shown position,
    /// not its raw instant. `A(4d) -FS+2d-> M` puts M at Sunday midnight, shown as
    /// the start of Monday; a one-day slip of A lands on Monday midnight, still the
    /// start of Monday, so A has one day of free float. A→M still drives M: it is
    /// the link that binds M (#4704), and a driving edge is a binding link or a
    /// zero-free-float one. FS+1 (Saturday midnight, the end of Friday) stays at
    /// zero float: the slip moves M to the start of Monday (#4173). Both with and
    /// without `M -FS0-> B(1d)`.
    #[test]
    fn test_free_float_into_start_of_day_milestone_counts_shown_position() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let build = |lag_days: f64, tail: bool| {
            let mut tasks = vec![make_task("A", 4), make_task("M", 0)];
            let mut dependencies = vec![Dependency {
                lag: lag_days * 86400.0,
                ..dep("A", "M")
            }];
            if tail {
                tasks.push(make_task("B", 1));
                dependencies.push(dep("M", "B"));
            }
            Project {
                id: "p".to_string(),
                name: "p".to_string(),
                start_date: d(2026, 1, 5),
                tasks,
                dependencies,
                calendar: Calendar::default(),
                status_date: None,
                calendars: None,
                velocity_samples: None,
                sprint_length_days: None,
            }
        };
        let a_drives_m = |r: &ScheduleResult| {
            r.driving_edges
                .iter()
                .any(|e| e.predecessor_id == "A" && e.successor_id == "M")
        };
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        for tail in [false, true] {
            let fs2 = schedule_impl(&build(2.0, tail)).unwrap();
            assert_eq!(find(&fs2, "M").early_start, d(2026, 1, 12));
            assert!(!find(&fs2, "M").milestone_at_day_end);
            assert_eq!(find(&fs2, "A").free_float, 86400.0, "tail={tail}");
            assert!(a_drives_m(&fs2), "tail={tail}");

            let fs1 = schedule_impl(&build(1.0, tail)).unwrap();
            assert_eq!(find(&fs1, "M").early_start, d(2026, 1, 9));
            assert!(find(&fs1, "M").milestone_at_day_end);
            assert_eq!(find(&fs1, "A").free_float, 0.0, "tail={tail}");
            assert!(a_drives_m(&fs1), "tail={tail}");
        }
    }

    /// #4180: a live successor link out of the milestone caps how far its free
    /// instant may move. `A(4d) -FS+2d-> M -FS+1d-> B(1d)`: taken alone, M's
    /// start-of-day reading would admit Monday midnight, same as the plain
    /// `tail=true` case above (whose `M -FS-> B` carries no lag). But M's own
    /// `FS+1d` link to B carries a calendar-day lag downstream: proposing Monday
    /// midnight for M would propose Tuesday midnight to B, a day later than B's
    /// actual early instant. So the cap pulls M's free instant back to the raw
    /// Sunday midnight, and A keeps zero free float, not one day. `W` is
    /// unrelated work that gives A total float to spend, so a bug that drops the
    /// cap is not masked by A already being critical.
    #[test]
    fn test_free_float_successor_lag_caps_the_free_instant() {
        let d = |y, m, dd| NaiveDate::from_ymd_opt(y, m, dd).unwrap();
        let project = Project {
            id: "p".to_string(),
            name: "p".to_string(),
            start_date: d(2026, 1, 5),
            tasks: vec![
                make_task("A", 4),
                make_task("M", 0),
                make_task("B", 1),
                make_task("W", 15),
            ],
            dependencies: vec![
                Dependency {
                    lag: 2.0 * 86400.0,
                    ..dep("A", "M")
                },
                Dependency {
                    lag: 1.0 * 86400.0,
                    ..dep("M", "B")
                },
            ],
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        };
        let result = schedule_impl(&project).unwrap();
        let find =
            |r: &ScheduleResult, id: &str| r.tasks.iter().find(|t| t.id == id).cloned().unwrap();
        let a = find(&result, "A");
        assert!(a.total_float > 0.0);
        assert_eq!(a.free_float, 0.0);
        assert!(result
            .driving_edges
            .iter()
            .any(|e| e.predecessor_id == "A" && e.successor_id == "M"));
    }

    fn span_project(n: usize) -> Project {
        Project {
            id: "p-4712".to_string(),
            name: "span".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks: (0..n).map(|i| make_task(&format!("T{i}"), 1)).collect(),
            // A zero-lag chain: the span bound is the longest chain (#3830), so
            // these fixtures chain to keep Σ durations == the bound.
            dependencies: (1..n)
                .map(|i| crate::models::Dependency {
                    predecessor_id: format!("T{}", i - 1),
                    successor_id: format!("T{i}"),
                    dep_type: crate::models::DependencyType::FS,
                    lag: 0.0,
                })
                .collect(),
            calendar: Calendar::default(),
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        }
    }

    #[test]
    fn incremental_validation_agrees_with_full_validation() {
        // #4712 oracle: for every candidate date the incremental check must accept
        // exactly what `validate_project` accepts on the mutated project, and
        // leave state unchanged when it refuses.
        let mut project = span_project(5);
        let pg = crate::graph::build_graph(&project).unwrap();
        let mut bounds = validate::SessionBounds::new(&project);
        let dates = [
            "2026-04-08",
            "2026-01-01",
            "1900-01-01",
            "0001-01-01",
            "2500-01-01",
            "3000-01-01",
            "5026-04-01",
            "5500-01-01",
            "9500-01-01",
            "9999-12-31",
            "2026-04-08",
            "2027-01-01",
            "1999-01-01",
        ];
        for (i, d) in dates.iter().enumerate() {
            let id = format!("T{}", i % 5);
            let mut oracle = project.clone();
            let date = models::date_serde::parse_strict(d).unwrap();
            oracle.tasks[i % 5].planned_start = Some(date);
            let expected = validate::validate_project(&oracle);
            let before = project.tasks[i % 5].planned_start;
            let got = set_task_start_impl(&mut project, &pg, &mut bounds, &id, d);
            assert_eq!(
                got.is_ok(),
                expected.is_ok(),
                "{d}: {got:?} vs {expected:?}"
            );
            if let (Err(a), Err(b)) = (&got, &expected) {
                assert_eq!(a.message_str(), b, "{d}: message parity");
                assert_eq!(project.tasks[i % 5].planned_start, before);
            }
        }
    }

    #[test]
    fn set_task_start_span_bound_alone_still_rejects() {
        // Negative control (#4712): a date within the SNET per-task bound and
        // above date.min, rejected only by the cumulative-span / far-future
        // bound. 366*1000 days after 2026 is year ~3026; with 5 one-day tasks,
        // a pin just inside the per-task cap pushes total_span over the max.
        let mut project = span_project(5);
        let pg = crate::graph::build_graph(&project).unwrap();
        let mut bounds = validate::SessionBounds::new(&project);
        // 365_999 days after the start: under the SNET cap (366_000) but
        // base_span (5) + 365_999 > 366_000.
        let pin = project.start_date + crate::date::Duration::days(365_999);
        let s = format!("{:04}-{:02}-{:02}", pin.year(), pin.month(), pin.day());
        let err = set_task_start_impl(&mut project, &pg, &mut bounds, "T0", &s).unwrap_err();
        assert!(err.message_str().contains("Total project span"), "{err}");
        assert_eq!(project.tasks[0].planned_start, None);
        // Dropping the furthest pin back down frees the bound again.
        let ok = set_task_start_impl(&mut project, &pg, &mut bounds, "T0", "2026-04-08");
        assert!(ok.is_ok());
    }

    #[test]
    fn incremental_validation_agrees_on_mixed_fixture() {
        // Pins + lag + status_date + actual, duplicate pin offsets, and moves of the
        // current max pin down and up. `other_floor` (status/actuals) can never flip
        // accept/reject on its own (base + max(pin, floor) is already valid at
        // construction), so it is pinned by the construction assert below; the lag
        // term is observable: with it dropped, the +365_000 case would be accepted.
        let mut project = span_project(6);
        project.start_date = NaiveDate::from_ymd_opt(2026, 4, 1).unwrap();
        for t in project.tasks.iter_mut() {
            t.duration = 10.0 * 86_400.0;
        }
        project.dependencies[0].lag = 400.0 * 86_400.0; // T0 -> T1 of the chain
        let at = |days: i64| project.start_date + crate::date::Duration::days(days);
        let (p0, p1, p2, st, af) = (at(50), at(300_000), at(300_000), at(365_000), at(100));
        project.tasks[0].planned_start = Some(p0);
        project.tasks[1].planned_start = Some(p1);
        project.tasks[2].planned_start = Some(p2); // duplicate offset of T1
        project.tasks[5].actual_finish = Some(af);
        project.status_date = Some(st);
        validate::validate_project(&project).expect("fixture must be valid");
        let pg = crate::graph::build_graph(&project).unwrap();
        let mut bounds = validate::SessionBounds::new(&project);
        let start = project.start_date;
        let fmt = |d: NaiveDate| format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day());
        // (task index, offset in days)
        let moves: [(usize, i64); 12] = [
            (1, 10),      // max pin drops; duplicate T2 still holds 300_000
            (2, 10),      // now both gone: max falls to T0/50 and the status floor
            (1, 365_500), // up: base 460 + 365_500 > cap, span-only rejection
            (1, 365_000), // near the edge
            (1, 365_540), // at/over the cap
            (1, 365_541),
            (0, 365_300),
            (1, 5),
            (0, 366_001), // per-task bound
            (3, 365_999),
            (2, -400_000), // far past
            (4, 120),
        ];
        for (i, off) in moves {
            let d = start + crate::date::Duration::days(off);
            let mut oracle = project.clone();
            oracle.tasks[i].planned_start = Some(d);
            let expected = validate::validate_project(&oracle);
            let id = format!("T{i}");
            let before = project.tasks[i].planned_start;
            let got = set_task_start_impl(&mut project, &pg, &mut bounds, &id, &fmt(d));
            assert_eq!(
                got.is_ok(),
                expected.is_ok(),
                "{id}@{off}: {got:?} vs {expected:?}"
            );
            if let (Err(a), Err(b)) = (&got, &expected) {
                assert_eq!(a.message_str(), b, "{id}@{off}: message parity");
                assert_eq!(project.tasks[i].planned_start, before);
            }
        }
        // Lag-term control: base_span must include |lag| (400) - 365_000 + 460 is
        // fine but 365_600 + 60 (lag dropped) would pass while 365_600 + 460 must fail.
        let d = start + crate::date::Duration::days(365_600);
        let err = set_task_start_impl(&mut project, &pg, &mut bounds, "T1", &fmt(d)).unwrap_err();
        assert!(err.message_str().contains("Total project span"), "{err}");
    }

    #[test]
    fn set_task_start_validation_cost_is_independent_of_task_count() {
        // #4712: per-drag validation must not scale with project size. Pins are
        // seeded on every task so the multiset is large (exercises the log n
        // term); both accepted and rejected drags are timed; each size takes the
        // MIN of several repeats to shed scheduler noise. A linear re-validation
        // would be ~100x slower at these sizes; the bound is a generous 20x.
        fn per_call(n: usize) -> std::time::Duration {
            let mut project = span_project(n);
            for (i, t) in project.tasks.iter_mut().enumerate() {
                t.planned_start =
                    Some(project.start_date + crate::date::Duration::days((i % 3000) as i64));
            }
            let pg = crate::graph::build_graph(&project).unwrap();
            let mut bounds = validate::SessionBounds::new(&project);
            let calls = 400u32;
            (0..5)
                .map(|_| {
                    let start = std::time::Instant::now();
                    for i in 0..calls {
                        let d = match i % 3 {
                            0 => "2026-04-08",
                            1 => "2026-04-15",
                            _ => "9500-01-01", // rejected by the SNET bound
                        };
                        let r = set_task_start_impl(&mut project, &pg, &mut bounds, "T0", d);
                        assert_eq!(r.is_ok(), i % 3 != 2);
                    }
                    start.elapsed() / calls
                })
                .min()
                .unwrap()
        }
        let small = per_call(200).max(std::time::Duration::from_micros(20));
        let large = per_call(20_000);
        assert!(
            large < small * 20,
            "setTaskStart cost grew with task count: {small:?} -> {large:?}"
        );
    }
}
