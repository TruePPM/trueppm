"""Every PERT-driven sample project forecasts a real P50 < P80 < P95 spread (#5394).

The engine only samples tasks that carry an optimistic / most-likely / pessimistic
triple (ADR-0093); every other task is held at its scheduled duration. A seed with no
(or too few) estimates on the tasks that drive its finish therefore reads P50 = P80 =
P95, which looks like a broken simulation. This pins the bundled seeds so a future edit
cannot flatten the forecast again.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.projects.models import Project, Task
from trueppm_api.apps.projects.seed.samples import SAMPLES, load_sample
from trueppm_api.apps.scheduling.views import simulate_and_record_monte_carlo

pytestmark = pytest.mark.django_db

User = get_user_model()

#: Forecast from sprint velocity, not the CPM + PERT path, so a three-point spread does not
#: apply: Aurora is the pure-scrum tour (no CPM, no estimates by design), and Helios and
#: GA Marketing carry a single closed sprint, i.e. one velocity observation and so no
#: variance for the simulation to sample. Each is excluded by name, not as a blanket
#: key, so a new project in the same file is still checked.
VELOCITY_DRIVEN: set[tuple[str, str | None]] = {
    ("aurora-mobile-app", None),
    ("helios-crm-replacement", "Helios CRM"),
    ("ga-launch", "GA Marketing & Launch"),
}

N_SIMULATIONS = 1000


@pytest.mark.parametrize(
    "key", sorted(set(SAMPLES) - {k for k, name in VELOCITY_DRIVEN if name is None})
)
def test_sample_projects_forecast_a_strict_spread(key: str) -> None:
    user = User.objects.create_user(username=f"mc-{key}", password="x")
    program = load_sample(key, owner=user, create_users=True)
    projects = list(Project.objects.filter(program=program))
    assert projects
    flat: list[str] = []
    for project in projects:
        if (key, project.name) in VELOCITY_DRIVEN:
            continue
        result = simulate_and_record_monte_carlo(
            str(project.id),
            n_simulations=N_SIMULATIONS,
            n_explicit=True,
            user=user,
            persist=False,
        )
        assert isinstance(result, dict), f"{key}/{project.name}: refused: {result!r}"
        p50, p80, p95 = result["p50"], result["p80"], result["p95"]
        if (
            not Task.objects.filter(project=project, is_deleted=False)
            .exclude(status="COMPLETE")
            .exists()
        ):
            # Nothing left to vary: a finished project forecasts its one actual finish.
            assert p50 == p80 == p95, f"{key}/{project.name}: {p50} / {p80} / {p95}"
            continue
        if not p50 < p80 < p95:
            flat.append(f"{project.name}: {p50} / {p80} / {p95}")
    assert not flat, f"{key}: forecast is not a strict P50 < P80 < P95 spread: {flat}"


def test_velocity_exclusions_name_real_samples() -> None:
    assert {key for key, _ in VELOCITY_DRIVEN} <= set(SAMPLES)
