"""TruePPM Scheduler — critical-path (CPM) and Monte Carlo scheduling engine.

Exported constants (a constant has no ``help()`` of its own, so each is described
here; read the value at runtime, as it can change between releases):

* ``GRAPH_FORMAT_VERSION``: the version of the ``GraphExport`` dict/JSON shape.
* ``MAX_DURATION_DAYS``: the longest a single task duration may be, in working days.
* ``MAX_LAG_DAYS``: the largest lag or lead magnitude, in calendar days.
* ``MAX_CALENDAR_SCAN_DAYS``: the longest run of consecutive non-working days the
  engine scans before declaring a calendar degenerate.
* ``MAX_CALENDAR_EXCEPTIONS``: the most ``DateRange`` exceptions one calendar may hold.
* ``MAX_PROJECT_SPAN_DAYS``: the longest dependency chain's worst-case durations
  plus its lag magnitudes, in days.
* ``MAX_PROJECT_WORK_DAYS``: the sum of every task's worst-case duration plus every
  lag magnitude, parallel or not; a CPU bound.
* ``MAX_DEPENDENCIES``: the most dependency edges a project (or a graph export) may hold.
* ``MAX_EXPANDED_EDGES``: the most leaf-level edges summary expansion may produce.
* ``MAX_LAG_DELTA_CELLS``: the default memory ceiling of ``monte_carlo(max_lag_delta_cells=)``
  (provisional: the cell is this implementation's unit).
* ``MAX_INDEX_CELLS``: the default memory ceiling of ``monte_carlo(max_index_cells=)``
  (provisional).
* ``MAX_VELOCITY_SPRINTS``: the most sprints a velocity-sampled run looks ahead;
  a run past it is clamped.
* ``MC_SENSITIVITY_CAP``: the default number of tasks in ``MonteCarloResult.sensitivity``.
* ``MC_TARGET_CAP``: the most ids ``monte_carlo(targets=)`` accepts.
* ``PROJECT_FORMAT_VERSION``: the project document version ``Project.from_dict`` reads.
"""

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _pkg_version

try:
    # Single source of truth: the version is whatever pip installed (set from
    # pyproject.toml at build time). Deriving it here means the runtime
    # ``__version__`` can never drift from the published wheel's metadata.
    __version__ = _pkg_version("trueppm-scheduler")
except PackageNotFoundError:  # running from an un-installed source tree
    __version__ = "0.0.0+unknown"

from trueppm_scheduler.calendar import (
    next_working_day,
    nth_working_day,
    previous_working_day,
    working_day_count,
)
from trueppm_scheduler.derive import (
    ContributionKind,
    Derivation,
    DerivationContribution,
    DerivationPass,
    Quantity,
    UnknownTaskError,
    derive_value,
)
from trueppm_scheduler.engine import (
    MAX_CALENDAR_EXCEPTIONS,
    MAX_CALENDAR_SCAN_DAYS,
    MAX_DEPENDENCIES,
    MAX_DURATION_DAYS,
    MAX_EXPANDED_EDGES,
    MAX_INDEX_CELLS,
    MAX_LAG_DAYS,
    MAX_LAG_DELTA_CELLS,
    MAX_PROJECT_SPAN_DAYS,
    MAX_PROJECT_WORK_DAYS,
    MAX_VELOCITY_SPRINTS,
    MC_SENSITIVITY_CAP,
    MC_TARGET_CAP,
    CostAssignment,
    CostForecast,
    CostModel,
    CycleCheck,
    CyclicDependencyError,
    DrivingEdge,
    InvalidScheduleInput,
    MonteCarloResult,
    MonteCarloSamples,
    Percentile,
    SchedulerError,
    ScheduleResult,
    SimulationCapExceeded,
    SimulationTimeExceeded,
    SummaryExpansion,
    TargetForecast,
    TaskSensitivity,
    WorkingDayCounter,
    collect_leaves,
    expand_summary_dependencies,
    find_cycle,
    monte_carlo,
    perturb_task_duration,
    schedule,
)
from trueppm_scheduler.forecast import (
    DeliveryForecast,
    duration_percentiles,
    forecast_throughput_delivery,
    forecast_velocity_delivery,
    velocity_band_dates,
)
from trueppm_scheduler.graph_export import (
    GRAPH_FORMAT_VERSION,
    GraphEdge,
    GraphExport,
    GraphNode,
    to_graph,
)
from trueppm_scheduler.models import (
    PROJECT_FORMAT_VERSION,
    Calendar,
    DateRange,
    DeliveryMode,
    Dependency,
    DependencyType,
    Project,
    Task,
)
from trueppm_scheduler.summary_rollup import roll_up_summary

# Flat, alphabetically sorted (RUF022). The ``MAX_*`` / ``MC_*`` validator caps
# are exported so downstream validators (e.g. the TruePPM API) enforce the *same*
# bounds as the engine rather than drifting from them.
__all__ = [
    "GRAPH_FORMAT_VERSION",
    "MAX_CALENDAR_EXCEPTIONS",
    "MAX_CALENDAR_SCAN_DAYS",
    "MAX_DEPENDENCIES",
    "MAX_DURATION_DAYS",
    "MAX_EXPANDED_EDGES",
    "MAX_INDEX_CELLS",
    "MAX_LAG_DAYS",
    "MAX_LAG_DELTA_CELLS",
    "MAX_PROJECT_SPAN_DAYS",
    "MAX_PROJECT_WORK_DAYS",
    "MAX_VELOCITY_SPRINTS",
    "MC_SENSITIVITY_CAP",
    "MC_TARGET_CAP",
    "PROJECT_FORMAT_VERSION",
    "Calendar",
    "ContributionKind",
    "CostAssignment",
    "CostForecast",
    "CostModel",
    "CycleCheck",
    "CyclicDependencyError",
    "DateRange",
    "DeliveryForecast",
    "DeliveryMode",
    "Dependency",
    "DependencyType",
    "Derivation",
    "DerivationContribution",
    "DerivationPass",
    "DrivingEdge",
    "GraphEdge",
    "GraphExport",
    "GraphNode",
    "InvalidScheduleInput",
    "MonteCarloResult",
    "MonteCarloSamples",
    "Percentile",
    "Project",
    "Quantity",
    "ScheduleResult",
    "SchedulerError",
    "SimulationCapExceeded",
    "SimulationTimeExceeded",
    "SummaryExpansion",
    "TargetForecast",
    "Task",
    "TaskSensitivity",
    "UnknownTaskError",
    "WorkingDayCounter",
    "collect_leaves",
    "derive_value",
    "duration_percentiles",
    "expand_summary_dependencies",
    "find_cycle",
    "forecast_throughput_delivery",
    "forecast_velocity_delivery",
    "monte_carlo",
    "next_working_day",
    "nth_working_day",
    "perturb_task_duration",
    "previous_working_day",
    "roll_up_summary",
    "schedule",
    "to_graph",
    "velocity_band_dates",
    "working_day_count",
]
