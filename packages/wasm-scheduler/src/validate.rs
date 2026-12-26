//! Input validation, mirroring `trueppm_scheduler.engine.validate._validate_project` (#749).
//!
//! The CPM engine walks the calendar one day at a time, and the in-crate
//! `NaiveDate + Duration` arithmetic (like chrono's before it) *panics* on overflow — so a calendar with
//! no working day, or an absurd duration/lag, would spin the day-by-day walk
//! and then trap the entire WASM module in the browser. Rejecting that input up
//! front turns it into a clean error string (surfaced to JS as an exception),
//! keeping parity with the Python engine's behaviour and bounds.

use crate::date::{Duration, NaiveDate};

use crate::calendar::next_working_day;
use crate::models::{Calendar, Project, Task};

/// Per-task working-day duration ceiling (~100 years).
/// Mirrors `trueppm_scheduler.engine.limits.MAX_DURATION_DAYS`.
pub const MAX_DURATION_DAYS: i64 = 36_525;
/// Per-dependency lead/lag ceiling (~100 years), in either direction.
pub const MAX_LAG_DAYS: i64 = 36_525;
/// Largest run of consecutive non-working days to scan from the project start
/// before declaring the calendar degenerate.
pub const MAX_CALENDAR_SCAN_DAYS: i64 = 366 * 100;
/// Upper bound on the cumulative project span (sum of worst-case task durations
/// plus the magnitude of every lag). Bounds the day-by-day walk regardless of
/// task count. Mirrors `trueppm_scheduler.engine.limits.MAX_PROJECT_SPAN_DAYS`.
pub const MAX_PROJECT_SPAN_DAYS: i64 = 366 * 1000;

/// Ceiling on Σ(worst-case durations) + Σ|lag|, the work the passes do. Parallel
/// work is not a longer schedule (#3830), so the span is bounded by the longest
/// chain and this sum gets its own 10x looser cap. Mirrors
/// `trueppm_scheduler.engine.limits.MAX_PROJECT_WORK_DAYS`.
pub const MAX_PROJECT_WORK_DAYS: i64 = MAX_PROJECT_SPAN_DAYS * 10;
/// Ceiling on the raw dependency-edge count as submitted, before any per-edge
/// pass touches the list. The most fundamental of the edge caps: even the O(E)
/// validation/graph-build pre-passes and the list's own memory become pathological
/// for a multi-million-edge payload. Checked from `.len()`, so the guard is O(1).
/// Mirrors `trueppm_scheduler.engine.limits.MAX_DEPENDENCIES` (#1203).
pub const MAX_DEPENDENCIES: usize = 250_000;
/// Ceiling on calendar exception ranges. Mirrors
/// `trueppm_scheduler.engine.MAX_CALENDAR_EXCEPTIONS` (#1826): a real calendar has
/// at most a few hundred holidays/closures; a multi-million-entry list is
/// pathological and made the index build O(E log E) on hostile input.
pub const MAX_CALENDAR_EXCEPTIONS: usize = 100_000;

/// The Python `datetime.date.max` (9999-12-31). The Python engine bounds a
/// far-future `start_date` against *this* ceiling, not `NaiveDate::MAX`
/// (~year 262143), so the Rust engine must use the same ceiling to reject the
/// identical inputs (#1826) — otherwise a year-9950 start is rejected by Python
/// but scheduled by Rust.
fn py_date_max() -> NaiveDate {
    NaiveDate::from_ymd_opt(9999, 12, 31).expect("9999-12-31 is a valid date")
}

/// The Python `datetime.date.min` (0001-01-01). The in-crate date type's `MIN`
/// reaches year -262143 (the same bound chrono had), so without this floor a
/// backward walk (an SF link or lead from a year-0001 start) schedules into
/// year 0 or below, dates Python refuses and neither
/// `date.fromisoformat` nor `Date.parse` can read back (#4707). Mirrors the
/// `_MIN_ORDINAL` floor in `trueppm_scheduler.engine`.
pub fn py_date_min() -> NaiveDate {
    NaiveDate::from_ymd_opt(1, 1, 1).expect("0001-01-01 is a valid date")
}

/// Whether a Python-`timedelta` seconds value is a whole number of days.
///
/// The engines consume durations/lags differently on a sub-day value — Python
/// floors `timedelta.days`, Rust rounds `seconds / 86400` — so a fractional value
/// schedules differently across engines and is rejected up front by both (#1818).
/// A whole-day value is an exact multiple of 86,400 (exactly representable in f64
/// for every value within the duration/lag caps).
fn is_whole_days(seconds: f64) -> bool {
    seconds % 86_400.0 == 0.0
}

/// Reject degenerate input before any calendar walk runs.
///
/// Returns `Err(message)` for: an empty working-day mask, a negative or
/// out-of-range task duration / PERT estimate, an out-of-range dependency lag,
/// an out-of-range `planned_start`/`actual_start`/`actual_finish`/`status_date`,
/// or a calendar with no working day reachable from the project start.
///
/// The checks are ordered, and that order is observable: the conformance
/// fixtures assert *which* message a malformed document produces, so a document
/// that trips two guards must keep tripping the earlier one. Each helper below
/// is one guard group, applied in the original sequence.
pub fn validate_project(project: &Project) -> Result<(), String> {
    reject_duplicate_task_ids(project)?;
    reject_dates_below_min(project)?;
    validate_calendar(&project.calendar)?;
    validate_task_calendars(project)?;
    validate_tasks(project)?;
    let status_offset = checked_status_offset(project)?;
    validate_dependencies(project)?;
    validate_span(project, status_offset)?;
    assert_working_day_reachable(project)
}

/// Validate the per-task calendar registry (ADR-0120 D3), mirroring the Python
/// `_validate_task_calendars`.
///
/// Every named calendar a task may opt into is held to the same guards as the
/// project calendar, so a degenerate member-project calendar cannot drive the
/// merged program pass into a spin. Each is reachability-probed from the project
/// start, because the merged pass anchors every calendar at the same start. The
/// offending id is named so a bad member-project calendar is traceable in a
/// program-scoped run.
///
/// A `calendar_id` that names no entry in a non-empty registry is refused per
/// task by `check_calendar_id_known` (#4516). The MC-only fields (delivery_mode/story_points/
/// velocity_samples/sprint_length_days) are not validated here — they never
/// affect a deterministic CPM result.
fn validate_task_calendars(project: &Project) -> Result<(), String> {
    let Some(calendars) = &project.calendars else {
        return Ok(());
    };
    // Iterate in id order so a project with several bad calendars always reports
    // the same one — HashMap iteration order is not stable, and the conformance
    // fixtures assert on the exact message.
    let mut ids: Vec<&String> = calendars.keys().collect();
    ids.sort();
    for id in ids {
        let cal = &calendars[id];
        if cal.working_days & 0b111_1111 == 0 {
            return Err(format!(
                "Calendar {id:?} has no working weekday set (working_days bitmask is \
                 empty); at least one of Mon-Sun must be a working day."
            ));
        }
        if cal.exceptions.len() > MAX_CALENDAR_EXCEPTIONS {
            return Err(format!(
                "Calendar {:?} has {} exception ranges, exceeding the maximum of {}.",
                id,
                cal.exceptions.len(),
                MAX_CALENDAR_EXCEPTIONS
            ));
        }
        for exc in &cal.exceptions {
            if exc.end < exc.start {
                return Err(format!(
                    "Calendar {id:?} has an exception range whose end precedes its start."
                ));
            }
        }
        // Reachability probe: a calendar whose exceptions blanket the window after
        // the project start would otherwise spin in the first snap of the pass.
        next_working_day(project.start_date, cal)?;
    }
    Ok(())
}

/// No input date may precede `date.min` (#4707). The deserializer already refuses
/// year 0 and below from JSON; this covers a `Project` built in code.
fn reject_dates_below_min(project: &Project) -> Result<(), String> {
    let min = py_date_min();
    let task_dates = project.tasks.iter().flat_map(|t| {
        [t.planned_start, t.actual_start, t.actual_finish]
            .into_iter()
            .flatten()
    });
    let dates = std::iter::once(project.start_date)
        .chain(project.status_date)
        .chain(task_dates)
        .chain(
            project
                .calendar
                .exceptions
                .iter()
                .flat_map(|e| [e.start, e.end]),
        );
    for d in dates {
        if d < min {
            return Err(format!(
                "Date {d} is before the earliest representable date {min}."
            ));
        }
    }
    Ok(())
}

/// Every per-task result is keyed on `Task.id`, so a duplicate id silently
/// shadows one task. Reject it as the structural error it is, matching the
/// Python engine's `_validate_project` (#749).
fn reject_duplicate_task_ids(project: &Project) -> Result<(), String> {
    let mut seen_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for t in &project.tasks {
        if !seen_ids.insert(t.id.as_str()) {
            return Err(format!(
                "Duplicate task id {:?}; every task must have a unique id.",
                t.id
            ));
        }
    }
    Ok(())
}

/// Working-day mask, exception-range count, and exception-range ordering.
fn validate_calendar(cal: &Calendar) -> Result<(), String> {
    // is_working_day only consults bits 0-6 (Mon-Sun); a mask with none of them
    // set (0, or only bits >= 7) has no working day at all.
    if (cal.working_days & 0b0111_1111) == 0 {
        return Err(
            "Calendar has no working weekday set (working_days bitmask is empty); \
                    at least one of Mon-Sun must be a working day."
                .to_string(),
        );
    }
    // working_days must be a 7-bit mask (#1826). Python's Calendar.from_dict requires
    // 0 <= working_days < 128; a value with bit 7 set (128-255) was rejected by Python
    // but accepted by the Rust `u8` parse (it schedules on the low 7 bits, silently
    // ignoring bit 7), so both engines must reject it identically.
    if (cal.working_days & 0b1000_0000) != 0 {
        return Err(format!(
            "Calendar working_days must be a 7-bit mask in [0, 127] (got {}); bit 7 has \
             no weekday meaning.",
            cal.working_days
        ));
    }
    // Bound the exception-range count (#1826): Python caps this; an unbounded list
    // is pathological and its O(E log E) index build a DoS vector.
    if cal.exceptions.len() > MAX_CALENDAR_EXCEPTIONS {
        return Err(format!(
            "Calendar has {} exception ranges, exceeding the maximum of {}; a real \
             calendar has at most a few hundred holidays or closures.",
            cal.exceptions.len(),
            MAX_CALENDAR_EXCEPTIONS
        ));
    }
    // Inverted exception range (#1826): Python's DateRange.__post_init__ rejects
    // end < start, while the Rust index build silently filtered such ranges as
    // no-ops — a document Python refuses that Rust accepts. Reject it to match.
    for exc in &cal.exceptions {
        if exc.end < exc.start {
            return Err(format!(
                "Calendar exception range end ({}) is before start ({}); a DateRange must \
                 have start <= end.",
                exc.end, exc.start
            ));
        }
    }
    Ok(())
}

/// Per-task durations, PERT estimates, recorded actuals, and the SNET pin.
fn validate_tasks(project: &Project) -> Result<(), String> {
    for t in &project.tasks {
        check_calendar_id_known(t, project)?;
        check_whole_days(t.duration, &format!("Task {:?} duration", t.id))?;
        check_duration(
            i64::from(t.duration_days()),
            &format!("Task {:?} duration", t.id),
        )?;
        for (label, secs) in [
            ("optimistic_duration", t.optimistic_duration),
            ("most_likely_duration", t.most_likely_duration),
            ("pessimistic_duration", t.pessimistic_duration),
        ] {
            if let Some(seconds) = secs {
                check_whole_days(seconds, &format!("Task {:?} {}", t.id, label))?;
                let days = (seconds / 86_400.0).round() as i64;
                check_duration(days, &format!("Task {:?} {}", t.id, label))?;
            }
        }
        check_pert_ordering(t)?;
        check_actual_ordering(t)?;
        check_percent_complete_range(t)?;
        check_planned_start_bound(t, project.start_date)?;
    }
    Ok(())
}

/// A `calendar_id` must name an entry of a non-empty `calendars` registry (#4516,
/// mirrors Python's `_validate_task_calendar_id`).
///
/// The old fallback scheduled a typo or a dropped registry entry on the pass-level
/// calendar — a plausible schedule on the wrong working week with no diagnostic.
/// With no registry (absent or empty) a set id is ignored, so single-calendar
/// documents schedule unchanged. The message matches the Python engine's.
fn check_calendar_id_known(t: &Task, project: &Project) -> Result<(), String> {
    let (Some(id), Some(calendars)) = (&t.calendar_id, &project.calendars) else {
        return Ok(());
    };
    if calendars.is_empty() || calendars.contains_key(id) {
        return Ok(());
    }
    Err(format!(
        "Task {:?} calendar_id {:?} names no calendar in the project's calendars registry.",
        t.id, id
    ))
}

/// `percent_complete` must lie in [0, 100] (#4513, mirrors Python's
/// `_validate_task_numerics`). Both passes clamp an out-of-range value, so a
/// sign-flipped or x100 import bug would otherwise schedule plausibly and silently.
fn check_percent_complete_range(t: &Task) -> Result<(), String> {
    if !(0.0..=100.0).contains(&t.percent_complete) {
        return Err(format!(
            "Task {:?} percent_complete must be between 0 and 100 (got {}).",
            t.id, t.percent_complete
        ));
    }
    Ok(())
}

/// A complete three-point estimate must be ordered.
///
/// An inconsistent one (most_likely outside [optimistic, pessimistic], or
/// optimistic above pessimistic) was previously sampled by the degenerate
/// `_sample_pert` fallback as the constant most_likely, possibly beyond the
/// user's own pessimistic bound (#1069). Partial estimates are not validated:
/// Monte Carlo only samples when all three are present. Day-granularity match to
/// Python's `.days` comparison (#1085).
fn check_pert_ordering(t: &Task) -> Result<(), String> {
    let (Some(o), Some(m), Some(pe)) = (
        t.optimistic_duration,
        t.most_likely_duration,
        t.pessimistic_duration,
    ) else {
        return Ok(());
    };
    let od = (o / 86_400.0).round() as i64;
    let md = (m / 86_400.0).round() as i64;
    let pd = (pe / 86_400.0).round() as i64;
    if !(od <= md && md <= pd) {
        return Err(format!(
            "Task {:?} three-point estimates must satisfy optimistic <= most_likely \
             <= pessimistic (got {od} <= {md} <= {pd} days).",
            t.id
        ));
    }
    Ok(())
}

/// A recorded pair of actuals must be internally ordered.
///
/// ADR-0136 keeps a completed task's actuals verbatim (early_start =
/// actual_start, early_finish = actual_finish) so out-of-sequence reality — a
/// task before its predecessor — is surfaced. But a single task claiming it
/// finished before it started is not out-of-sequence truth; it is physically
/// impossible input, in the same class as a negative duration. Left unchecked it
/// produces an inverted early window (early_start > early_finish) that every
/// downstream consumer reads as garbage (#2119). Reject it here so both engines
/// refuse identically at the validation layer. Mirrors Python's
/// `_validate_project` actual-ordering guard.
fn check_actual_ordering(t: &Task) -> Result<(), String> {
    if let (Some(start), Some(finish)) = (t.actual_start, t.actual_finish) {
        if start > finish {
            return Err(format!(
                "Task {:?} actual_start must not be after actual_finish (got {start} > {finish}).",
                t.id
            ));
        }
    }
    Ok(())
}

/// `planned_start` (SNET) extends the schedule directly, so it is bounded by the
/// same span cap as durations and lags — otherwise a pin in year 9999 is accepted
/// by the bounded calendar walk and drives the day-by-day walk into a
/// multi-million-entry scan (#1086, mirrors Python #1068).
fn check_planned_start_bound(t: &Task, project_start: NaiveDate) -> Result<(), String> {
    match t.planned_start {
        Some(snet) => check_snet_bound(&t.id, snet, project_start),
        None => Ok(()),
    }
}

fn check_snet_bound(id: &str, snet: NaiveDate, project_start: NaiveDate) -> Result<(), String> {
    if (snet - project_start).num_days() > MAX_PROJECT_SPAN_DAYS {
        return Err(format!(
            "Task {id:?} planned_start is more than {MAX_PROJECT_SPAN_DAYS} days after the \
             project start; the schedule cannot be computed within a representable date range."
        ));
    }
    Ok(())
}

/// Bound the data date and return its offset from the project start.
///
/// `status_date` (ADR-0132) shifts the "as of" point used by the progress-aware
/// forward pass, so an unbounded value drives the same day-by-day walk into a
/// multi-million-entry scan as an unbounded `planned_start`. Unlike the actuals
/// check, this is not `abs()`'d — a `status_date` *before* the project start is
/// not a runaway-span risk, only one after it is. Mirrors Python
/// `_validate_project`'s `status_offset` check.
fn checked_status_offset(project: &Project) -> Result<i64, String> {
    let Some(status_date) = project.status_date else {
        return Ok(0);
    };
    let status_offset = (status_date - project.start_date).num_days();
    if status_offset > MAX_PROJECT_SPAN_DAYS {
        return Err(format!(
            "status_date is more than {MAX_PROJECT_SPAN_DAYS} days after the project \
             start; the schedule cannot be computed within a representable date range."
        ));
    }
    Ok(status_offset)
}

/// Edge count, duplicate pairs, and per-edge lag bounds.
fn validate_dependencies(project: &Project) -> Result<(), String> {
    // Bound the raw edge count (#1203) before the loop below — and every later
    // O(E) pass — iterates it. A `.len()` check, so it rejects a multi-million-edge
    // payload before any per-edge work or the list's memory footprint is the cost.
    if project.dependencies.len() > MAX_DEPENDENCIES {
        return Err(format!(
            "Project has {} dependencies, exceeding the maximum of {}; the graph \
             cannot be scheduled within resource limits.",
            project.dependencies.len(),
            MAX_DEPENDENCIES
        ));
    }

    let mut seen_edges: std::collections::HashSet<(&str, &str)> = std::collections::HashSet::new();
    for dep in &project.dependencies {
        // Duplicate (predecessor, successor) edges diverge between engines (#1817):
        // the Python `nx.DiGraph` overwrites, keeping only the last dependency on a
        // pair, while this engine's `petgraph` keeps parallel edges and applies all
        // of them. Both engines reject a duplicated pair so neither silent behaviour
        // can occur (a self-loop A->A is caught later as a cycle, not here).
        if !seen_edges.insert((dep.predecessor_id.as_str(), dep.successor_id.as_str())) {
            return Err(format!(
                "Duplicate dependency {:?} -> {:?}; each task pair may carry at most one \
                 dependency.",
                dep.predecessor_id, dep.successor_id
            ));
        }
        // Sub-day lag schedules differently across engines and can drive a late date
        // before an early date (#1818); reject a non-whole-day lag like a duration.
        check_whole_days(
            dep.lag,
            &format!(
                "Dependency {:?} -> {:?} lag",
                dep.predecessor_id, dep.successor_id
            ),
        )?;
        let lag = dep.lag_days();
        if lag.abs() > MAX_LAG_DAYS {
            return Err(format!(
                "Dependency {:?} -> {:?} lag exceeds the maximum of +/-{} days (got {}).",
                dep.predecessor_id, dep.successor_id, MAX_LAG_DAYS, lag
            ));
        }
    }
    Ok(())
}

/// The per-task terms that feed the cumulative-span bound.
struct SpanTerms {
    /// Sum of the worst-case duration of every task.
    task_days: i64,
    /// Furthest `planned_start` pin from the project start.
    max_snet_days: i64,
    /// Furthest recorded actual (`actual_start` or `actual_finish`) from the
    /// project start, in either direction — `abs()`'d because a far-*past* actual
    /// anchors the calendar walk just as badly as a far-future one (#951
    /// precedent, mirrors Python's `max_actual_days`).
    max_actual_days: i64,
    /// Worst-case duration of each task, in `project.tasks` order.
    weights: Vec<i64>,
}

/// Longest dependency chain of `weights` plus `|lag|` per link, or `None` when the
/// graph is cyclic or a link names an unknown task (the caller then falls back to
/// the serial sum; the cycle / unknown id is reported later). Kahn's algorithm,
/// O(tasks + dependencies). Mirrors Python `_longest_chain_days`.
fn longest_chain_days(project: &Project, weights: &[i64]) -> Option<i64> {
    let index: std::collections::HashMap<&str, usize> = project
        .tasks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.id.as_str(), i))
        .collect();
    let n = weights.len();
    let mut indegree = vec![0usize; n];
    let mut successors: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n];
    for dep in &project.dependencies {
        let p = *index.get(dep.predecessor_id.as_str())?;
        let q = *index.get(dep.successor_id.as_str())?;
        successors[p].push((q, dep.lag_days().abs()));
        indegree[q] += 1;
    }
    let mut ready: Vec<usize> = (0..n).filter(|&i| indegree[i] == 0).collect();
    let mut start_at = vec![0i64; n];
    let (mut longest, mut visited) = (0i64, 0usize);
    while let Some(i) = ready.pop() {
        visited += 1;
        let finish = start_at[i] + weights[i];
        longest = longest.max(finish);
        for &(q, lag) in &successors[i] {
            start_at[q] = start_at[q].max(finish + lag);
            indegree[q] -= 1;
            if indegree[q] == 0 {
                ready.push(q);
            }
        }
    }
    (visited == n).then_some(longest)
}

/// Longest chain, or the serial sum (an upper bound) when the graph has no path
/// order. Plus the lag total in the fallback so it stays an upper bound.
fn chain_or_serial(project: &Project, terms: &SpanTerms) -> i64 {
    longest_chain_days(project, &terms.weights).unwrap_or_else(|| {
        terms.task_days
            + project
                .dependencies
                .iter()
                .map(|d| d.lag_days().abs())
                .sum::<i64>()
    })
}

fn span_terms(project: &Project) -> SpanTerms {
    let mut terms = SpanTerms {
        task_days: 0,
        max_snet_days: 0,
        max_actual_days: 0,
        weights: Vec::with_capacity(project.tasks.len()),
    };
    for t in &project.tasks {
        // Worst case across the deterministic duration AND every PERT estimate:
        // Monte Carlo falls back to most_likely when the range is degenerate, so
        // most_likely must count too. A complete triple is now validated as
        // ordered (#1069/#1085) so most_likely cannot exceed pessimistic there;
        // only a *partial* estimate can set most_likely above the deterministic
        // duration, which is exactly the case this max() still guards.
        let mut task_max = i64::from(t.duration_days());
        for seconds in [
            t.optimistic_duration,
            t.most_likely_duration,
            t.pessimistic_duration,
        ]
        .into_iter()
        .flatten()
        {
            task_max = task_max.max((seconds / 86_400.0).round() as i64);
        }
        terms.task_days += task_max.max(0);
        terms.weights.push(task_max.max(0));
        if let Some(snet) = t.planned_start {
            terms.max_snet_days = terms
                .max_snet_days
                .max((snet - project.start_date).num_days());
        }
        for actual in [t.actual_start, t.actual_finish].into_iter().flatten() {
            terms.max_actual_days = terms
                .max_actual_days
                .max((actual - project.start_date).num_days().abs());
        }
    }
    terms
}

/// Project span: the longest dependency chain (durations plus `|lag|`) plus the
/// furthest pin/data-date/actual, an upper bound on any reachable finish and on the
/// Monte Carlo completion offset (which samples up to the pessimistic duration).
/// Summing every task instead refused ordinary parallel projects (#3830); the sum
/// is bounded separately by [`MAX_PROJECT_WORK_DAYS`].
fn validate_span(project: &Project, status_offset: i64) -> Result<(), String> {
    let terms = span_terms(project);

    // Recorded actuals (ADR-0132/0136) anchor a completed task's full-duration
    // span and feed the same calendar walk as a planned_start pin, so an actual
    // far from the project start must be bounded the same way — otherwise a
    // year-9999 actual_finish (or an equally distant actual_start) is accepted
    // here and drives the day-by-day walk past the representable date range.
    // Mirrors Python's max_actual_days check.
    if terms.max_actual_days > MAX_PROJECT_SPAN_DAYS {
        return Err(format!(
            "A task actual_start/actual_finish is more than {MAX_PROJECT_SPAN_DAYS} days \
             from the project start; the schedule cannot be computed within a representable \
             date range."
        ));
    }

    let lag_total: i64 = project
        .dependencies
        .iter()
        .map(|d| d.lag_days().abs())
        .sum();
    let total_work = terms.task_days + lag_total;
    if total_work > MAX_PROJECT_WORK_DAYS {
        return Err(format!(
            "Total project work ({total_work} days across all task durations and lags) \
             exceeds the maximum of {MAX_PROJECT_WORK_DAYS} days."
        ));
    }
    // A planned_start pin, the data-date floor, and a recorded actual each shift
    // work along the timeline, so the furthest of the three adds to the span
    // bound exactly once (they don't accumulate the way durations on a chain
    // do). Mirrors the Python _validate_span_bounds (#1086 / #1068, and #1564).
    let total_span = chain_or_serial(project, &terms)
        + terms
            .max_snet_days
            .max(status_offset.max(0))
            .max(terms.max_actual_days);
    if total_span > MAX_PROJECT_SPAN_DAYS {
        return Err(format!(
            "Total project span ({total_span} days along the longest dependency chain) \
             exceeds the maximum of {MAX_PROJECT_SPAN_DAYS} days."
        ));
    }

    // Far-future start (#1826): the engine walks in *calendar* days (a weekday-only
    // calendar inflates a working-day span up to 7x) and a single snap advances up
    // to MAX_CALENDAR_SCAN_DAYS. Python rejects a start close enough to date.max
    // (9999-12-31) that the walk would step past it; this engine's date ceiling
    // is far higher (~262143), so without matching the Python ceiling a year-9950
    // start is rejected by Python but scheduled here. Use the *same* conservative
    // estimate (span x 7 + one scan) against the Python date ceiling.
    check_date_range_reach(project, total_span)
}

fn check_date_range_reach(project: &Project, total_span: i64) -> Result<(), String> {
    let start_date = project.start_date;
    let max_calendar_reach = total_span.saturating_mul(7) + MAX_CALENDAR_SCAN_DAYS;
    if (py_date_max() - start_date).num_days() < max_calendar_reach {
        return Err(format!(
            "Project start date {start_date} is too close to the maximum representable date for a \
             span of {total_span} working days; the schedule would overflow the date range. \
             Use an earlier start date."
        ));
    }
    // The date.min twin, for spans derived backward from progress (#5190). Python
    // raised a bare OverflowError for a started zero_remaining task on a year-0001
    // start; this engine refused it only via its py_date_min walk floor. Both now
    // refuse the identical inputs, with the same estimate as above, only when such a
    // task exists. Mirrors Python's `_derives_span_backward` guard.
    if project.tasks.iter().any(derives_span_backward)
        && (start_date - py_date_min()).num_days() < max_calendar_reach
    {
        return Err(format!(
            "Project start date {start_date} is too close to the minimum representable date for a \
             span of {total_span} working days; an in-progress task's start is derived backward \
             from its progress and would underflow the date range. Use a later start date, or \
             record the task's actual start."
        ));
    }
    Ok(())
}

/// Open, started work with no recorded `actual_start`: the forward pass derives
/// its start by walking back over the elapsed share of its duration (#5190).
fn derives_span_backward(task: &Task) -> bool {
    task.percent_complete > 0.0
        && task.percent_complete < 100.0
        && task.actual_start.is_none()
        && task.actual_finish.is_none()
        && task.duration_days() > 0
}

/// Incremental re-validation for [`SchedulerSession::set_task_start`] (#4712).
///
/// A session validates the whole project once, at construction. Changing one
/// task's `planned_start` can only affect the checks that read that field:
/// the `date.min` floor, the per-task SNET bound, and the cumulative-span /
/// far-future bounds (via `max_snet_days`, the furthest pin). Everything else
/// (durations, lags, actuals, status date, calendars, edges) is untouched, so
/// its contribution is captured once as `base_span` and `other_floor`. The
/// furthest pin is kept in a multiset so a drag that moves the current maximum
/// back down is handled in O(log n) rather than rescanning every task. The
/// checks reuse the same helpers and messages as [`validate_project`].
pub struct SessionBounds {
    /// Longest dependency chain: the span term independent of any pin.
    base_span: i64,
    /// `max(status_offset.max(0), max_actual_days)`: the other span "floor" term.
    other_floor: i64,
    /// Multiset of `planned_start - project.start_date` in days.
    snet_offsets: std::collections::BTreeMap<i64, usize>,
}

impl SessionBounds {
    /// Capture the pin-independent terms. The project must already have passed
    /// [`validate_project`]: the status-offset error is swallowed (`unwrap_or(0)`)
    /// on that assumption.
    pub(crate) fn new(project: &Project) -> Self {
        let terms = span_terms(project);
        let status_offset = checked_status_offset(project).unwrap_or(0);
        let mut snet_offsets = std::collections::BTreeMap::new();
        for t in &project.tasks {
            if let Some(d) = t.planned_start {
                *snet_offsets
                    .entry((d - project.start_date).num_days())
                    .or_insert(0) += 1;
            }
        }
        SessionBounds {
            base_span: chain_or_serial(project, &terms),
            other_floor: status_offset.max(0).max(terms.max_actual_days),
            snet_offsets,
        }
    }

    fn remove(&mut self, off: i64) {
        if let Some(c) = self.snet_offsets.get_mut(&off) {
            *c -= 1;
            if *c == 0 {
                self.snet_offsets.remove(&off);
            }
        }
    }

    /// Set `task.planned_start = Some(date)` if every bound that
    /// `validate_project` would check still holds; otherwise leave the task and
    /// the bookkeeping untouched and return the same error message.
    pub fn try_set_planned_start(
        &mut self,
        project: &mut Project,
        idx: usize,
        date: NaiveDate,
    ) -> Result<(), String> {
        let min = py_date_min();
        if date < min {
            return Err(format!(
                "Date {date} is before the earliest representable date {min}."
            ));
        }
        check_snet_bound(&project.tasks[idx].id, date, project.start_date)?;
        let prev = project.tasks[idx].planned_start;
        let prev_off = prev.map(|d| (d - project.start_date).num_days());
        let new_off = (date - project.start_date).num_days();
        if let Some(o) = prev_off {
            self.remove(o);
        }
        *self.snet_offsets.entry(new_off).or_insert(0) += 1;
        let max_snet = self
            .snet_offsets
            .keys()
            .next_back()
            .copied()
            .unwrap_or(0)
            .max(0);
        let total_span = self.base_span + max_snet.max(self.other_floor);
        let checked = if total_span > MAX_PROJECT_SPAN_DAYS {
            Err(format!(
                "Total project span ({total_span} days along the longest dependency chain) \
                 exceeds the maximum of {MAX_PROJECT_SPAN_DAYS} days."
            ))
        } else {
            check_date_range_reach(project, total_span)
        };
        if checked.is_err() {
            // Roll the multiset back; the project was never mutated.
            self.remove(new_off);
            if let Some(o) = prev_off {
                *self.snet_offsets.entry(o).or_insert(0) += 1;
            }
            return checked;
        }
        project.tasks[idx].planned_start = Some(date);
        Ok(())
    }
}

/// Reachability: a working day must exist within `MAX_CALENDAR_SCAN_DAYS` of the
/// project start (catches a valid mask whose exceptions blanket the schedule).
/// Uses checked arithmetic so this scan cannot itself panic, even for an absurd
/// `start_date` — it returns an error instead.
fn assert_working_day_reachable(project: &Project) -> Result<(), String> {
    let cal = &project.calendar;
    let mut d = project.start_date;
    let mut scanned: i64 = 0;
    while !cal.is_working_day(d) {
        if scanned >= MAX_CALENDAR_SCAN_DAYS {
            return Err(format!(
                "Calendar has no working day within {MAX_CALENDAR_SCAN_DAYS} days of the \
                 project start; check the working_days bitmask and exceptions."
            ));
        }
        d = d
            .checked_add_signed(Duration::days(1))
            .ok_or("Calendar scan overflowed the representable date range.")?;
        scanned += 1;
    }
    Ok(())
}

fn check_duration(days: i64, label: &str) -> Result<(), String> {
    if days < 0 {
        return Err(format!("{label} must not be negative (got {days} days)."));
    }
    if days > MAX_DURATION_DAYS {
        return Err(format!(
            "{label} exceeds the maximum of {MAX_DURATION_DAYS} days (got {days})."
        ));
    }
    Ok(())
}

/// Reject a duration/lag (in seconds) that is not a whole number of days (#1818).
fn check_whole_days(seconds: f64, label: &str) -> Result<(), String> {
    if !is_whole_days(seconds) {
        return Err(format!(
            "{label} must be a whole number of days (got {} days); sub-day durations and \
             lags are not supported and would schedule differently across engines.",
            seconds / 86_400.0
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::date::NaiveDate;

    use super::*;
    use crate::models::{Calendar, DateRange, Dependency, DependencyType, Project, Task};

    fn day(secs_days: i64) -> f64 {
        (secs_days * 86_400) as f64
    }

    fn task(id: &str, days: i64) -> Task {
        Task {
            id: id.to_string(),
            name: id.to_string(),
            duration: day(days),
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

    fn project(tasks: Vec<Task>, deps: Vec<Dependency>, cal: Calendar) -> Project {
        Project {
            id: "p".to_string(),
            name: "p".to_string(),
            start_date: NaiveDate::from_ymd_opt(2026, 4, 1).unwrap(),
            tasks,
            dependencies: deps,
            calendar: cal,
            status_date: None,
            calendars: None,
            velocity_samples: None,
            sprint_length_days: None,
        }
    }

    #[test]
    fn accepts_a_sane_project() {
        let p = project(vec![task("A", 5)], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_empty_working_day_mask() {
        let cal = Calendar {
            working_days: 0,
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_mask_with_only_non_weekday_bits() {
        let cal = Calendar {
            working_days: 0b1000_0000,
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_exceptions_blanketing_the_schedule() {
        let cal = Calendar {
            exceptions: vec![DateRange {
                start: NaiveDate::from_ymd_opt(1900, 1, 1).unwrap(),
                end: NaiveDate::from_ymd_opt(2400, 1, 1).unwrap(),
            }],
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_duplicate_task_id() {
        let p = project(
            vec![task("A", 3), task("A", 2)],
            vec![],
            Calendar::default(),
        );
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_duration_over_max() {
        let p = project(
            vec![task("A", MAX_DURATION_DAYS + 1)],
            vec![],
            Calendar::default(),
        );
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_negative_duration() {
        let p = project(vec![task("A", -1)], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn percent_complete_range_is_enforced() {
        for bad in [-1.0, 100.01, 150.0, 1e6] {
            let mut t = task("A", 1);
            t.percent_complete = bad;
            let p = project(vec![t], vec![], Calendar::default());
            assert!(validate_project(&p).is_err(), "{bad} must be rejected");
        }
        for ok in [0.0, 50.0, 100.0] {
            let mut t = task("A", 1);
            t.percent_complete = ok;
            let p = project(vec![t], vec![], Calendar::default());
            assert!(validate_project(&p).is_ok(), "{ok} must be accepted");
        }
    }

    #[test]
    fn rejects_lag_over_max() {
        let deps = vec![Dependency {
            predecessor_id: "A".to_string(),
            successor_id: "B".to_string(),
            dep_type: DependencyType::FS,
            lag: day(MAX_LAG_DAYS + 1),
        }];
        let p = project(vec![task("A", 1), task("B", 1)], deps, Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_dependency_count_over_max() {
        // #1203: the raw edge count is capped before the per-edge loop. Every edge
        // references the same two tasks — the length check fires first, so these
        // duplicate A->B edges are never examined, keeping the fixture cheap.
        // Mirrors the Python TestDependencyCount cases at the shared constant.
        let deps: Vec<Dependency> = (0..=MAX_DEPENDENCIES)
            .map(|_| Dependency {
                predecessor_id: "A".to_string(),
                successor_id: "B".to_string(),
                dep_type: DependencyType::FS,
                lag: day(0),
            })
            .collect();
        let p = project(vec![task("A", 1), task("B", 1)], deps, Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    fn chain_deps(n: usize) -> Vec<Dependency> {
        (1..n)
            .map(|i| {
                dep(
                    &format!("t{}", i - 1),
                    &format!("t{i}"),
                    DependencyType::FS,
                    0.0,
                )
            })
            .collect()
    }

    #[test]
    fn rejects_cumulative_span_over_max() {
        // Each task is within the per-task cap, but chained they exceed the
        // project span (11 * 36525 = 401,775 > 366,000).
        let tasks: Vec<Task> = (0..11)
            .map(|i| task(&format!("t{i}"), MAX_DURATION_DAYS))
            .collect();
        let p = project(tasks, chain_deps(11), Calendar::default());
        let err = validate_project(&p).unwrap_err();
        assert!(err.contains("longest dependency chain"), "{err}");
    }

    #[test]
    fn accepts_parallel_tasks_above_the_serial_sum() {
        // #3830: the same 11 tasks with no dependencies are parallel work.
        let tasks: Vec<Task> = (0..11)
            .map(|i| task(&format!("t{i}"), MAX_DURATION_DAYS))
            .collect();
        let p = project(tasks, vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_total_work_over_ceiling() {
        let n = (MAX_PROJECT_WORK_DAYS / MAX_DURATION_DAYS) as usize + 2;
        let tasks: Vec<Task> = (0..n)
            .map(|i| task(&format!("t{i}"), MAX_DURATION_DAYS))
            .collect();
        let p = project(tasks, vec![], Calendar::default());
        let err = validate_project(&p).unwrap_err();
        assert!(err.contains("Total project work"), "{err}");
    }

    #[test]
    fn rejects_one_task_past_the_work_ceiling() {
        // The ceiling is a CPU bound; the first task past it must be refused.
        let n = (MAX_PROJECT_WORK_DAYS / MAX_DURATION_DAYS) as usize + 1;
        let tasks: Vec<Task> = (0..n)
            .map(|i| task(&format!("t{i}"), MAX_DURATION_DAYS))
            .collect();
        let p = project(tasks, vec![], Calendar::default());
        let err = validate_project(&p).unwrap_err();
        assert!(err.contains("Total project work"), "{err}");
    }

    #[test]
    fn cycle_over_span_is_refused_via_serial_sum_fallback() {
        // No longest path on a ring, so the bound falls back to the serial sum.
        let tasks: Vec<Task> = (0..12)
            .map(|i| task(&format!("t{i}"), MAX_DURATION_DAYS))
            .collect();
        let mut deps = chain_deps(12);
        deps.push(dep("t11", "t0", DependencyType::FS, 0.0));
        let p = project(tasks, deps, Calendar::default());
        let err = validate_project(&p).unwrap_err();
        assert!(err.contains("Total project span"), "{err}");
    }

    #[test]
    fn small_two_task_cycle_with_large_durations_does_not_panic() {
        let tasks = vec![task("a", MAX_DURATION_DAYS), task("b", MAX_DURATION_DAYS)];
        let deps = vec![
            dep("a", "b", DependencyType::FS, 0.0),
            dep("b", "a", DependencyType::FS, 0.0),
        ];
        let p = project(tasks, deps, Calendar::default());
        // Under the span cap on the fallback, so validation passes and the cycle is
        // reported by the scheduler proper; either outcome is acceptable, a panic is not.
        let _ = validate_project(&p);
    }

    #[test]
    fn rejects_span_via_most_likely_estimate() {
        // PERT bypass: zero deterministic duration but a huge most_likely, which
        // Monte Carlo samples as a constant. The span must count it.
        let tasks: Vec<Task> = (0..11)
            .map(|i| {
                let mut t = task(&format!("t{i}"), 0);
                t.most_likely_duration = Some(day(MAX_DURATION_DAYS));
                t
            })
            .collect();
        let p = project(tasks, chain_deps(11), Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_ordered_three_point_estimate() {
        // #1085: a complete, correctly-ordered triple must pass.
        let mut t = task("A", 3);
        t.optimistic_duration = Some(day(2));
        t.most_likely_duration = Some(day(3));
        t.pessimistic_duration = Some(day(5));
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_inconsistent_three_point_estimate() {
        // #1085: most_likely (10) above pessimistic (5) in a complete triple was
        // accepted by Rust but rejected by Python — the engines must agree.
        let mut t = task("A", 3);
        t.optimistic_duration = Some(day(2));
        t.most_likely_duration = Some(day(10));
        t.pessimistic_duration = Some(day(5));
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn ignores_partial_three_point_estimate_ordering() {
        // Only complete triples are ordered-checked; a partial estimate (no
        // optimistic) is not, matching Python.
        let mut t = task("A", 3);
        t.most_likely_duration = Some(day(10));
        t.pessimistic_duration = Some(day(5));
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_planned_start_over_span() {
        // #1086: a planned_start pin further than MAX_PROJECT_SPAN_DAYS after the
        // project start was scheduled by Rust but rejected by Python.
        let mut t = task("A", 1);
        t.planned_start = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap()
                + Duration::days(MAX_PROJECT_SPAN_DAYS + 1),
        );
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_span_via_planned_start_offset() {
        // The furthest planned_start pin adds to the cumulative span bound once.
        // Here the single task duration is small but the pin's offset pushes the
        // total over the cap. (Just under the per-task eager cap so this exercises
        // the accumulator path, not the eager check.)
        let mut t = task("A", MAX_DURATION_DAYS);
        t.planned_start = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap() + Duration::days(MAX_PROJECT_SPAN_DAYS),
        );
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_actual_finish_over_span() {
        // #1564: a far-future actual_finish was accepted by Rust but rejected by
        // Python — the WASM engine never inspected actual_start/actual_finish at
        // all, so a completed task pinned in year 5000 slipped through and drove
        // the day-by-day walk into a soft-hang.
        let mut t = task("A", 1);
        t.actual_finish = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap()
                + Duration::days(MAX_PROJECT_SPAN_DAYS + 1),
        );
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_actual_start_over_span_in_the_past() {
        // max_actual_days is abs()'d: a far-*past* actual_start anchors the
        // calendar walk just as badly as a far-future one, mirroring Python.
        let mut t = task("A", 1);
        t.actual_start = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap()
                - Duration::days(MAX_PROJECT_SPAN_DAYS + 1),
        );
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_actual_within_span() {
        let mut t = task("A", 5);
        t.actual_start = Some(NaiveDate::from_ymd_opt(2026, 4, 1).unwrap());
        t.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 4, 6).unwrap());
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_actual_start_after_finish() {
        // #2119: a completed task cannot finish before it starts. ADR-0136 keeps
        // actuals verbatim, so an inverted pair produces early_start > early_finish
        // downstream unless rejected here — mirrors the Python ordering guard.
        let mut t = task("A", 5);
        t.actual_start = Some(NaiveDate::from_ymd_opt(2026, 4, 10).unwrap());
        t.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 4, 5).unwrap());
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_equal_actuals() {
        // Strict-greater guard: a same-day zero-span completion is valid.
        let mut t = task("A", 0);
        t.actual_start = Some(NaiveDate::from_ymd_opt(2026, 4, 3).unwrap());
        t.actual_finish = Some(NaiveDate::from_ymd_opt(2026, 4, 3).unwrap());
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_status_date_over_span() {
        // #1564: status_date (the data date, ADR-0132) was never bounded by the
        // WASM engine, unlike Python's status_offset check.
        let mut p = project(vec![task("A", 1)], vec![], Calendar::default());
        p.status_date = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap()
                + Duration::days(MAX_PROJECT_SPAN_DAYS + 1),
        );
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_status_date_before_project_start() {
        // status_offset is not abs()'d in Python — a status_date before the
        // project start is not a runaway-span risk, so it must not be rejected.
        let mut p = project(vec![task("A", 1)], vec![], Calendar::default());
        p.status_date = Some(NaiveDate::from_ymd_opt(1900, 1, 1).unwrap());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_span_via_status_date_offset() {
        // The status_date offset folds into the cumulative total_span guard the
        // same way max_snet_days and max_actual_days do: a small per-task
        // duration can still exceed the cap once the status_date offset is added.
        let mut p = project(
            vec![task("A", MAX_DURATION_DAYS)],
            vec![],
            Calendar::default(),
        );
        p.status_date = Some(
            NaiveDate::from_ymd_opt(2026, 4, 1).unwrap() + Duration::days(MAX_PROJECT_SPAN_DAYS),
        );
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_null_python_only_fields() {
        // #1816: the canonical Project.to_json() emits calendar_id/delivery_mode/
        // story_points/calendars/velocity_samples/sprint_length_days as null; unset
        // (None) they must be accepted (the helpers already build them as None).
        let p = project(vec![task("A", 5)], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    fn dep(pred: &str, succ: &str, dt: DependencyType, lag_secs: f64) -> Dependency {
        Dependency {
            predecessor_id: pred.to_string(),
            successor_id: succ.to_string(),
            dep_type: dt,
            lag: lag_secs,
        }
    }

    #[test]
    fn rejects_duplicate_edge() {
        // #1817: the same (pred,succ) pair twice — Python's DiGraph keeps only the
        // last, this engine's petgraph keeps both; reject so neither diverges.
        let deps = vec![
            dep("A", "B", DependencyType::FS, 0.0),
            dep("A", "B", DependencyType::SS, day(1)),
        ];
        let p = project(vec![task("A", 5), task("B", 3)], deps, Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_same_pair_reversed_is_not_a_duplicate() {
        // A->B and B->A are distinct edges (and would form a cycle caught later),
        // not a duplicate — the duplicate guard keys on the ordered pair.
        let deps = vec![dep("A", "B", DependencyType::FS, 0.0)];
        let p = project(vec![task("A", 5), task("B", 3)], deps, Calendar::default());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn accepts_and_ignores_mc_only_fields() {
        // delivery_mode/story_points (task) and velocity_samples/sprint_length_days
        // (project) drive Monte Carlo only, which this engine does not run — they must
        // be accepted and never affect a deterministic schedule (#1816).
        let mut t = task("A", 5);
        t.delivery_mode = Some("SCRUM".to_string());
        t.story_points = Some(8.0);
        let mut p = project(vec![t], vec![], Calendar::default());
        p.velocity_samples = Some(vec![Some(10.0), None, Some(12.0)]);
        p.sprint_length_days = Some(14.0);
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn accepts_set_calendar_id() {
        // Per-task calendars are honored since #1504; a set calendar_id naming a
        // registry entry is ordinary input.
        let mut t = task("A", 5);
        t.calendar_id = Some("six-day".to_string());
        let mut p = project(vec![t], vec![], Calendar::default());
        let mut registry = std::collections::HashMap::new();
        registry.insert(
            "six-day".to_string(),
            Calendar {
                working_days: 63,
                ..Calendar::default()
            },
        );
        p.calendars = Some(registry);
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn accepts_calendar_id_with_empty_or_absent_registry() {
        // #4516: with no registry to resolve against, a set id is ignored and the
        // task schedules on the pass-level calendar — matching the Python engine.
        let mut t = task("A", 5);
        t.calendar_id = Some("does-not-exist".to_string());
        let mut p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok(), "absent registry");
        p.calendars = Some(std::collections::HashMap::new());
        assert!(validate_project(&p).is_ok(), "empty registry");
    }

    #[test]
    fn rejects_unknown_calendar_id_with_non_empty_registry() {
        // #4516: a stray id against a non-empty registry is refused, not silently
        // scheduled on the pass-level calendar. Message mirrors Python's.
        let mut t = task("A", 5);
        t.calendar_id = Some("does-not-exist".to_string());
        let mut p = project(vec![t], vec![], Calendar::default());
        let mut registry = std::collections::HashMap::new();
        registry.insert(
            "six-day".to_string(),
            Calendar {
                working_days: 63,
                ..Calendar::default()
            },
        );
        p.calendars = Some(registry);
        assert_eq!(
            validate_project(&p).unwrap_err(),
            "Task \"A\" calendar_id \"does-not-exist\" names no calendar in the project's \
             calendars registry."
        );
    }

    #[test]
    fn rejects_fractional_duration() {
        // #1818: 1.5-day duration schedules differently across engines (Python floor,
        // Rust round); reject a non-whole-day value.
        let p = project(vec![task("A", 0)], vec![], Calendar::default());
        let mut p = p;
        p.tasks[0].duration = 129_600.0; // 1.5 days
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_fractional_lag() {
        // #1818: a 12-hour lag; sub-day lags can drive a late date before an early one.
        let deps = vec![dep("A", "B", DependencyType::SS, 43_200.0)];
        let p = project(vec![task("A", 2), task("B", 2)], deps, Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_fractional_pert_estimate() {
        let mut t = task("A", 3);
        t.most_likely_duration = Some(129_600.0); // 1.5 days
        let p = project(vec![t], vec![], Calendar::default());
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_non_empty_calendars_registry() {
        let mut p = project(vec![task("A", 5)], vec![], Calendar::default());
        let mut registry = std::collections::HashMap::new();
        registry.insert(
            "six-day".to_string(),
            Calendar {
                working_days: 63,
                ..Calendar::default()
            },
        );
        p.calendars = Some(registry);
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_registry_calendar_with_empty_working_mask() {
        // A registry calendar is held to the same guards as the project calendar:
        // a degenerate member-project calendar must not reach the pass and spin.
        let mut p = project(vec![task("A", 5)], vec![], Calendar::default());
        let mut registry = std::collections::HashMap::new();
        registry.insert(
            "dead".to_string(),
            Calendar {
                working_days: 0,
                ..Calendar::default()
            },
        );
        p.calendars = Some(registry);
        let err = validate_project(&p).unwrap_err();
        assert!(
            err.contains("dead"),
            "message must name the calendar: {err}"
        );
    }

    #[test]
    fn rejects_registry_calendar_whose_exceptions_blanket_the_start() {
        // Reachability probe: exceptions covering the whole window after the
        // project start would otherwise spin in the pass's first snap.
        let mut p = project(vec![task("A", 5)], vec![], Calendar::default());
        let mut registry = std::collections::HashMap::new();
        registry.insert(
            "blanket".to_string(),
            Calendar {
                working_days: 31,
                exceptions: vec![DateRange {
                    start: NaiveDate::from_ymd_opt(2020, 1, 1).unwrap(),
                    end: NaiveDate::from_ymd_opt(2200, 1, 1).unwrap(),
                }],
                ..Calendar::default()
            },
        );
        p.calendars = Some(registry);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_working_days_with_bit7_set() {
        // #1826: working_days=200 has weekday bits (so it passes the empty-mask check)
        // AND bit 7 set. Python rejects (must be in [0,127]); this engine used to
        // accept and schedule on the low 7 bits.
        let cal = Calendar {
            working_days: 200,
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn accepts_empty_calendars_registry() {
        // An empty {} registry (or null) means no per-task calendars — accept it.
        let mut p = project(vec![task("A", 5)], vec![], Calendar::default());
        p.calendars = Some(std::collections::HashMap::new());
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn rejects_inverted_exception_range() {
        // #1826: end < start. Python's DateRange rejects it; this engine silently
        // filtered it as a no-op.
        let cal = Calendar {
            exceptions: vec![DateRange {
                start: NaiveDate::from_ymd_opt(2026, 4, 10).unwrap(),
                end: NaiveDate::from_ymd_opt(2026, 4, 5).unwrap(),
            }],
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_too_many_calendar_exceptions() {
        // #1826: a multi-million-entry exceptions list is pathological; Python caps it.
        let one = DateRange {
            start: NaiveDate::from_ymd_opt(2027, 1, 1).unwrap(),
            end: NaiveDate::from_ymd_opt(2027, 1, 1).unwrap(),
        };
        let cal = Calendar {
            exceptions: vec![one; MAX_CALENDAR_EXCEPTIONS + 1],
            ..Calendar::default()
        };
        let p = project(vec![task("A", 1)], vec![], cal);
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_far_future_start() {
        // #1826: a start within ~100 years of the Python date.max (9999-12-31). Python
        // rejects it; this engine's chrono ceiling (~year 262143) accepted it.
        let mut p = project(vec![task("A", 5)], vec![], Calendar::default());
        p.start_date = NaiveDate::from_ymd_opt(9990, 1, 1).unwrap();
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_progress_derived_span_near_date_min() {
        // #5190: a started task with no actual_start walks back from its placement.
        let mut t = task("A", 4);
        t.percent_complete = 50.0;
        t.zero_remaining = true;
        let mut p = project(vec![t], vec![], Calendar::default());
        p.start_date = py_date_min();
        assert!(validate_project(&p).is_err());
    }

    #[test]
    fn rejects_progress_derived_span_just_above_date_min_with_new_guard() {
        // #5190: at date.min + 30 the older walk floor does not fire, but Python
        // refuses (sweep entry date.min+30). Only the new guard produces this error.
        let mut t = task("A", 4);
        t.percent_complete = 50.0;
        t.zero_remaining = true;
        let mut p = project(vec![t], vec![], Calendar::default());
        p.start_date = py_date_min() + Duration::days(30);
        let err = validate_project(&p).unwrap_err();
        assert!(err.contains("minimum representable date"), "{err}");
    }

    #[test]
    fn accepts_unstarted_task_at_date_min() {
        // The guard is scoped to progress-derived spans: no progress, no refusal.
        let mut p = project(vec![task("A", 4)], vec![], Calendar::default());
        p.start_date = py_date_min();
        assert!(validate_project(&p).is_ok());
    }

    #[test]
    fn accepts_normal_start_far_from_date_max() {
        // The far-future guard must not reject an ordinary 21st-century start.
        let p = project(vec![task("A", 5)], vec![], Calendar::default());
        assert!(validate_project(&p).is_ok());
    }
}
