"""A bulk dependency write validates its links against one loaded graph.

``DependencySerializer`` reads the project's links from the database when it validates
one link. The bulk endpoint hands it a ``DependencyBatchGraph`` instead, which is loaded
once and extended with each accepted link. The two must decide every link the same way,
in the same order and with the same words, so most tests here run a batch both ways.
"""

from __future__ import annotations

import math
import random
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date
from itertools import pairwise
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from django.core.validators import MaxValueValidator
from django.db import DatabaseError, connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient
from trueppm_scheduler import MAX_EXPANDED_EDGES, expand_summary_dependencies, find_cycle

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.dependency_batch import MAX_NAMED_CYCLES, DependencyBatchGraph
from trueppm_api.apps.projects.models import (
    MAX_PROJECT_SPAN_DAYS,
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
    project_span_days,
)
from trueppm_api.apps.projects.task_bulk import MAX_GUARD_PASSES

URL = "/api/v1/projects/{pk}/tasks/bulk/"


class World:
    """Three linked projects, one in another program, and one caller with mixed roles."""

    def __init__(self, seed: int, *, linked: bool) -> None:
        self.rng = random.Random(seed)
        calendar = Calendar.objects.create(name="Standard")
        program = Program.objects.create(name="Launch")
        other = Program.objects.create(name="Elsewhere")
        self.user = get_user_model().objects.create_user(username=f"w{seed}", password="pw")
        self.projects: list[Project] = []
        self.tasks: list[list[Task]] = []
        roles = (Role.OWNER, Role.SCHEDULER, Role.VIEWER, None)
        for i, role in enumerate(roles):
            project = Project.objects.create(
                name=f"P{i}",
                start_date=date(2026, 1, 5),
                calendar=calendar,
                program=other if i == 3 else program,
            )
            if role is not None:
                ProjectMembership.objects.create(project=project, user=self.user, role=role)
            self.projects.append(project)
            self.tasks.append(self._outline(project, i))
        for i, tasks in enumerate(self.tasks):
            for _ in range(8):
                self._persist(tasks, tasks, dep_type=self.rng.choice(["FS", "FS", "SS"]))
            if linked and i < 2:
                self._persist(tasks, self.tasks[i + 1])
        # These rows are never committed, so autovacuum cannot count them. After earlier tests
        # in the same worker the planner can read the tables as empty and run joins for minutes.
        with connection.cursor() as cursor:
            cursor.execute("ANALYZE projects_project, projects_task, projects_dependency")
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)

    def _outline(self, project: Project, number: int) -> list[Task]:
        """Three phases of three tasks, then four plain tasks, with seeded ids."""
        paths = [p for n in (1, 2, 3) for p in (f"{n}", f"{n}.1", f"{n}.2", f"{n}.3")]
        paths += ["4", "5", "6", "7"]
        return [
            Task.objects.create(
                id=uuid.UUID(int=self.rng.getrandbits(128), version=4),
                project=project,
                name=f"{number}/{path}",
                duration=3,
                wbs_path=path,
            )
            for path in paths
        ]

    def _persist(self, left: list[Task], right: list[Task], dep_type: str = "FS") -> None:
        """Store one forward link between plain tasks, skipping a pair already linked."""
        i, j = sorted(self.rng.sample(range(len(left)), 2))
        a, b = left[i], right[j]
        if {i, j} & {0, 4, 8}:  # the phases
            return
        if not Dependency.objects.filter(predecessor=a, successor=b).exists():
            Dependency.objects.create(predecessor=a, successor=b, dep_type=dep_type, lag=0)

    def batch(self, size: int, *, disorder: float) -> list[dict[str, Any]]:
        """``size`` rows: mostly forward links, a ``disorder`` share drawn freely."""
        rows: list[dict[str, Any]] = []
        for _ in range(size):
            free = self.rng.random() < disorder
            if rows and free and self.rng.random() < 0.2:
                rows.append(dict(self.rng.choice(rows)))
                continue
            left = self.rng.choices(self.tasks, weights=(10, 3, 1, 1))[0]
            right = left if self.rng.random() < 0.7 else self.rng.choice(self.tasks)
            i, j = self.rng.randrange(16), self.rng.randrange(16)
            if not free:
                i, j = min(i, j), max(i, j) if i != j else (j + 1) % 16
            rows.append(
                {
                    "predecessor": str(left[i].pk),
                    "successor": str(right[j].pk),
                    "dep_type": self.rng.choice(["FS", "FS", "FS", "SS", "FF"] + ["ZZ"] * free),
                    "lag": self.rng.choice([0, 0, 0, 2, -1, 10**9 if free else 1]),
                }
            )
        return rows

    def send(self, rows: list[dict[str, Any]]) -> dict[str, Any]:
        """Send the batch and return what a client sees, less the ids the server minted."""
        with patch("trueppm_api.apps.projects.views._enqueue_recalculate"):
            response = self.client.post(
                URL.format(pk=self.projects[0].pk),
                {
                    "operations": [{"op": "create", "data": {"name": "New", "duration": 1}}],
                    "dependencies": {"created": rows},
                },
                format="json",
            )
        body = response.json()
        links = body.get("dependencies", body)
        for row in links.get("applied", []):
            row.pop("id")
        stored = sorted(
            [str(p), str(s), t, lag, pending]
            for p, s, t, lag, pending in Dependency.live.values_list(
                "predecessor_id", "successor_id", "dep_type", "lag", "pending_acceptance"
            )
        )
        return {
            "status": response.status_code,
            "links": links,
            "stored": stored,
            "created": Task.objects.filter(name="New").count(),
        }


CASES = [
    (seed, linked, disorder)
    for seed in range(8)
    for linked, disorder in ((False, 0.15), (True, 0.15), (True, 0.6), (True, 1.0))
]


@contextmanager
def one_link_at_a_time() -> Iterator[None]:
    """Make the bulk endpoint validate each link from the database, as a single one is."""
    with patch.object(DependencyBatchGraph, "covers", lambda *_: False):
        yield


@contextmanager
def confirmed() -> Iterator[None]:
    """Assert the engine confirmed the batch's graphs, so no link was checked again."""
    results: list[bool] = []
    confirm = DependencyBatchGraph.confirm

    def spy(graph: DependencyBatchGraph) -> bool:
        results.append(confirm(graph))
        return results[-1]

    with patch.object(DependencyBatchGraph, "confirm", spy):
        yield
    assert results == [True]


def rolled_back(world: World, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """The outcome of a batch, with its writes undone."""
    with transaction.atomic():
        outcome = world.send(rows)
        transaction.set_rollback(True)
    return outcome


def _store_disagreement(world: World, number: int) -> None:
    """Store two links of different types that land on one leaf pair of a project."""
    phase, child, after = (world.tasks[number][i] for i in (0, 1, 12))
    Dependency.objects.filter(predecessor__in=(phase, child), successor=after).delete()
    Dependency.objects.create(predecessor=child, successor=after, dep_type="SS")
    Dependency.objects.create(predecessor=phase, successor=after)


@pytest.mark.django_db
@pytest.mark.parametrize("disorder", [0.15, 0.6, 1.0])
@pytest.mark.parametrize("seed", range(4))
def test_a_batch_beside_a_project_that_does_not_expand(seed: int, disorder: float) -> None:
    """The same comparison where another project of the program holds a disagreement."""
    world = World(2000 + seed, linked=True)
    _store_disagreement(world, 1)
    rows = world.batch(30, disorder=disorder)
    with one_link_at_a_time():
        expected = rolled_back(world, rows)
    with confirmed():
        assert rolled_back(world, rows) == expected
    assert expected["status"] == 207


@pytest.mark.django_db
@pytest.mark.parametrize(("seed", "linked", "disorder"), CASES)
def test_a_batch_decides_every_link_as_one_at_a_time_would(
    seed: int, linked: bool, disorder: float
) -> None:
    """Same links stored, same refusals, same order and same words, on generated batches."""
    world = World(seed, linked=linked)
    rows = world.batch(30, disorder=disorder)
    with one_link_at_a_time():
        expected = rolled_back(world, rows)
    assert rolled_back(world, rows) == expected
    assert expected["status"] == 207


def test_the_generated_batches_reach_every_kind_of_verdict(db: object) -> None:
    """The comparison above is only worth its cases, so say what they contain."""
    seen: set[str] = set()
    for seed, linked, disorder in CASES:
        world = World(1000 + 100 * seed + 10 * linked + int(10 * disorder), linked=linked)
        links = rolled_back(world, world.batch(30, disorder=disorder))["links"]
        seen |= {"applied" for _ in links["applied"]}
        seen |= {"pending" for row in links["applied"] if row["pending_acceptance"]}
        for row in links["rejected"]:
            seen.add(row["code"])
            for words in ("both resolve to leaf link", "Duplicate dependency", "already links"):
                if words in row["message"]:
                    seen.add(words)
    assert seen >= {
        "applied",
        "pending",
        "cyclic_dependency",
        "self_reference",
        "forbidden",
        "both resolve to leaf link",
        "Duplicate dependency",
        "already links",
    }


# ---------------------------------------------------------------------------
# Named cases
# ---------------------------------------------------------------------------


@pytest.fixture
def world(db: object) -> World:
    """A world with no stored links, so each test states its own."""
    built = World(77, linked=False)
    Dependency.objects.all().delete()
    return built


def _link(pred: Task, succ: Task, dep_type: str = "FS", lag: int = 0) -> dict[str, Any]:
    return {
        "predecessor": str(pred.pk),
        "successor": str(succ.pk),
        "dep_type": dep_type,
        "lag": lag,
    }


def _both_ways(world: World, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """The batch's outcome, once shown equal to validating one link at a time."""
    with one_link_at_a_time():
        expected = rolled_back(world, rows)
    outcome = rolled_back(world, rows)
    assert outcome == expected
    links: dict[str, Any] = outcome["links"]
    return links


def test_a_loop_closed_through_another_project_by_an_earlier_row_is_refused(world: World) -> None:
    """B1 -> B2 is stored; A1 -> B1 and B2 -> A2 are fine; A2 -> A1 then closes the loop."""
    (a1, a2), (b1, b2) = world.tasks[0][12:14], world.tasks[1][12:14]
    Dependency.objects.create(predecessor=b1, successor=b2)
    links = _both_ways(world, [_link(a1, b1), _link(b2, a2), _link(a2, a1)])
    assert [row["index"] for row in links["applied"]] == [0, 1]
    assert [(row["index"], row["code"]) for row in links["rejected"]] == [(2, "cyclic_dependency")]


def test_a_type_collision_with_an_earlier_row_is_refused_and_later_rows_stand(
    world: World,
) -> None:
    phase, child, after = world.tasks[0][0], world.tasks[0][1], world.tasks[0][12]
    later = world.tasks[0][13]
    links = _both_ways(world, [_link(child, after, "SS"), _link(phase, after), _link(after, later)])
    assert [row["index"] for row in links["applied"]] == [0, 2]
    assert links["rejected"][0]["message"].startswith("dep_type: Dependencies '0/1.1'")


def test_the_second_copy_of_a_link_is_refused_like_a_stored_duplicate(world: World) -> None:
    a, b, c = world.tasks[0][12:15]
    links = _both_ways(world, [_link(a, b), _link(b, c), _link(a, b)])
    assert [row["index"] for row in links["rejected"]] == [2]


def test_lags_add_up_across_the_batch(world: World) -> None:
    """The span limit counts the lag of every link accepted earlier in the same batch."""
    tasks = world.tasks[0]
    stored = project_span_days(world.projects[0].pk) + 1  # the batch also creates a task
    lag = Dependency._meta.get_field("lag")
    largest = min(v.limit_value for v in lag.validators if isinstance(v, MaxValueValidator))
    fits = (MAX_PROJECT_SPAN_DAYS - stored) // largest
    pairs = [(a, b) for i, a in enumerate(tasks[12:]) for b in tasks[13 + i :]]
    pairs += [(a, b) for a in (tasks[1], tasks[2], tasks[3]) for b in tasks[12:]]
    assert fits + 2 <= len(pairs)
    links = _both_ways(world, [_link(a, b, lag=largest) for a, b in pairs[: fits + 2]])
    assert [row["index"] for row in links["rejected"]] == [fits, fits + 1]
    assert "Project span too large" in links["rejected"][0]["message"]


def test_a_link_the_database_refuses_is_not_in_the_graph_for_the_next(world: World) -> None:
    a, b, c = world.tasks[0][12:15]
    real, calls = Dependency.save, 0

    def save(self: Dependency, *args: Any, **kwargs: Any) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise DatabaseError("refused")
        real(self, *args, **kwargs)

    # The second a -> b would be a duplicate, had the first been stored.
    with patch.object(Dependency, "save", save):
        links = rolled_back(world, [_link(a, b), _link(b, c), _link(a, b)])["links"]
    assert [row["index"] for row in links["applied"]] == [1, 2]
    assert [row["index"] for row in links["rejected"]] == [0]


# ---------------------------------------------------------------------------
# Cost
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("linked", [False, True])
def test_work_on_the_whole_graph_does_not_grow_with_the_batch(world: World, linked: bool) -> None:
    """Loads of the links table and engine calls are the same for 5 links and for 50."""
    tasks = [t for i, t in enumerate(world.tasks[0]) if i not in (0, 4, 8)]
    if linked:
        Dependency.objects.create(predecessor=tasks[0], successor=world.tasks[1][12])
    pairs = [(a, b) for i, a in enumerate(tasks) for b in tasks[i + 1 :]]

    def cost(size: int) -> tuple[int, int]:
        counted = MagicMock(side_effect=find_cycle)
        with (
            patch("trueppm_api.apps.projects.serializers.find_cycle", counted),
            patch("trueppm_api.apps.projects.dependency_batch.find_cycle", counted),
            patch("trueppm_api.apps.scheduling.graph_guard.find_cycle", counted),
            CaptureQueriesContext(connection) as queries,
        ):
            links = rolled_back(world, [_link(a, b) for a, b in pairs[:size]])["links"]
        assert len(links["applied"]) == size
        # A read of many tasks' links or lags, as opposed to one link's own row.
        whole = [
            q["sql"]
            for q in queries
            if q["sql"].startswith("SELECT")
            and 'FROM "projects_dependency"' in q["sql"]
            and '"predecessor_id" = ' not in q["sql"]
            and '"projects_dependency"."id" = ' not in q["sql"]
        ]
        return len(whole), counted.call_count

    small, large = cost(5), cost(50)
    assert small == large
    assert large[1] <= (5 if linked else 3)


def test_another_projects_disagreement_does_not_add_engine_calls(world: World) -> None:
    """The program does not expand as stored, and the batch adds a disagreement of its own."""
    tasks = world.tasks[0]
    phase, child, after = tasks[0], tasks[1], tasks[12]
    Dependency.objects.create(predecessor=tasks[15], successor=world.tasks[1][15])
    _store_disagreement(world, 1)
    leaves = [t for i, t in enumerate(tasks) if i not in (0, 4, 8)]
    pairs = [(a, b) for i, a in enumerate(leaves) for b in leaves[i + 1 :]]
    rows = [_link(child, after), _link(phase, after, "FF")]
    rows += [_link(a, b) for a, b in pairs if (a, b) != (child, after)][:48]

    def engine_calls(size: int) -> int:
        with links_read_by_the_engine() as sizes, confirmed():
            links = rolled_back(world, rows[:size])["links"]
        assert len(links["applied"]) == size
        return len(sizes)

    assert engine_calls(10) == engine_calls(50)
    _both_ways(world, rows)


def test_a_cross_project_link_can_disagree_beside_a_stored_disagreement(world: World) -> None:
    """The first project's own graph holds the cross-project link and does not expand."""
    phase, child, last = world.tasks[0][0], world.tasks[0][1], world.tasks[0][15]
    target = world.tasks[1][13]
    Dependency.objects.create(predecessor=phase, successor=target)
    _store_disagreement(world, 1)
    rows = [_link(world.tasks[0][12], last), _link(child, target, "SS")]
    with confirmed():
        rolled_back(world, rows)
    assert len(_both_ways(world, rows)["applied"]) == 2


def test_a_batch_beside_a_project_that_holds_a_loop(world: World) -> None:
    """A link between a phase and its own child elsewhere leaves this project's to decide."""
    phase, child, after, last = (world.tasks[0][i] for i in (0, 1, 12, 15))
    Dependency.objects.create(predecessor=last, successor=world.tasks[1][15])
    Dependency.objects.create(predecessor=world.tasks[1][0], successor=world.tasks[1][1])
    rows = [_link(child, after), _link(phase, after, "FF"), _link(after, child)]
    with confirmed():
        links = rolled_back(world, rows)["links"]
    # The guard refuses the loop this project would hold on its own.
    assert [row["index"] for row in links["applied"]] == [1]
    assert [row["code"] for row in links["rejected"]] == ["cyclic_dependency"] * 2


def test_links_of_one_project_can_fill_the_program(world: World) -> None:
    """A project with no link outside itself is held to the size limit on its own."""
    side = 500
    assert side * side == MAX_EXPANDED_EDGES
    project = world.projects[1]
    paths = [p for phase in "89" for p in (phase, *(f"{phase}.{n + 1}" for n in range(side)))]
    wide = [
        Task(project=project, name="w", duration=1, wbs_path=path, short_id=f"w{n}")
        for n, path in enumerate(paths)
    ]
    Task.objects.bulk_create(wide)
    Dependency.objects.create(predecessor=wide[0], successor=wide[side + 1])
    a, b, c = world.tasks[0][12:15]
    # The first row loads the program, already at the limit, and is refused there.
    rows = [_link(world.tasks[1][12], world.tasks[2][12]), _link(a, b), _link(b, c)]
    links = _both_ways(world, rows)
    assert [row["index"] for row in links["applied"]] == [1, 2]
    with confirmed():
        rolled_back(world, rows)


def test_one_refusal_costs_few_engine_calls(world: World) -> None:
    """A link refused inside a batch does not send the rest back to one check each."""
    tasks = [t for i, t in enumerate(world.tasks[0]) if i not in (0, 4, 8)]
    rows = [_link(a, b) for i, a in enumerate(tasks) for b in tasks[i + 1 :]][:50]
    phase = world.tasks[0][0]
    rows[20] = _link(phase, world.tasks[0][15], "SS")
    counted = MagicMock(side_effect=find_cycle)
    with patch("trueppm_api.apps.projects.dependency_batch.find_cycle", counted):
        links = _both_ways(world, rows)
    assert 20 in [row["index"] for row in links["rejected"]]
    assert counted.call_count == 2


@contextmanager
def links_read_by_the_engine() -> Iterator[list[int]]:
    """How many links each engine check was given, in call order."""
    sizes: list[int] = []

    def cycle(edges: list[Any], *args: Any, **kwargs: Any) -> Any:
        sizes.append(len(edges))
        return find_cycle(edges, *args, **kwargs)

    def expand(tasks: list[Any], deps: list[Any], *args: Any) -> Any:
        sizes.append(len(deps))
        return expand_summary_dependencies(tasks, deps, *args)

    apps = "trueppm_api.apps"
    with (
        patch(f"{apps}.projects.serializers.find_cycle", cycle),
        patch(f"{apps}.projects.dependency_batch.find_cycle", cycle),
        patch(f"{apps}.scheduling.graph_guard.find_cycle", cycle),
        patch(f"{apps}.scheduling.graph_guard.expand_summary_dependencies", expand),
    ):
        yield sizes


def _chained(world: World) -> tuple[list[Task], list[Task], list[dict[str, Any]]]:
    """Link every leaf of the first project to the next; return phases, leaves, links."""
    phases = [world.tasks[0][i] for i in (0, 4, 8)]
    leaves = [t for i, t in enumerate(world.tasks[0]) if i not in (0, 4, 8)]
    chain = [_link(a, b, "SS") for a, b in pairwise(leaves)]
    for a, b in pairwise(leaves):
        Dependency.objects.create(predecessor=a, successor=b, dep_type="SS")
    return phases, leaves, chain


def _refused_rows(world: World, kind: str, size: int) -> list[dict[str, Any]]:
    """``size`` links the chain of :func:`_chained` refuses, for one reason or for all."""
    phases, leaves, chain = _chained(world)
    last_of_phase = leaves[8]
    kinds = {
        "circular": [_link(b, a) for i, a in enumerate(leaves) for b in leaves[i + 1 :]],
        "duplicate": chain,
        "conflicting": [_link(phases[2], leaves[9], "FS"), _link(phases[2], leaves[9], "FF")],
        "from a phase start": [_link(p, t, "SS") for p in phases for t in leaves[9:]],
        "too long": [_link(leaves[0], last_of_phase, lag=MAX_PROJECT_SPAN_DAYS)],
        "to itself": [_link(t, t) for t in leaves],
    }
    if kind == "mixed":
        kinds["accepted"] = [_link(leaves[0], t) for t in leaves[2:]]
        rows = [rows[n % len(rows)] for n in range(size) for rows in kinds.values()]
        return rows[:size]
    return [kinds[kind][n % len(kinds[kind])] for n in range(size)]


KINDS = (
    "circular",
    "duplicate",
    "conflicting",
    "from a phase start",
    "too long",
    "to itself",
    "mixed",
)


@pytest.mark.parametrize("kind", KINDS)
def test_refused_links_do_not_add_whole_graph_checks(world: World, kind: str) -> None:
    """The engine reads the whole graph as often for 50 refused links as for 25."""
    rows = _refused_rows(world, kind, 50)
    stored = Dependency.objects.count()

    def whole_graph_checks(size: int) -> int:
        with links_read_by_the_engine() as sizes:
            links = rolled_back(world, rows[:size])["links"]
        assert len(links["rejected"]) + len(links["applied"]) == size
        assert bool(links["applied"]) == (kind == "mixed")
        part = [n for n in sizes if n < stored]
        assert max(part, default=0) <= 3
        return len(sizes) - len(part)

    large = whole_graph_checks(50)
    assert large <= 4 * math.log2(50)
    assert whole_graph_checks(25) <= large


@pytest.mark.parametrize("kind", KINDS)
def test_a_batch_of_refusals_reads_as_one_at_a_time(world: World, kind: str) -> None:
    """Every link gets the same verdict and message; the first loops get their full path."""
    rows = _refused_rows(world, kind, 50)
    with one_link_at_a_time():
        expected = rolled_back(world, rows)
    outcome = rolled_back(world, rows)
    assert len(outcome["links"]["rejected"]) == len(expected["links"]["rejected"])
    loops = 0
    for got, single in zip(
        outcome["links"]["rejected"], expected["links"]["rejected"], strict=True
    ):
        if got["code"] == "cyclic_dependency":
            loops += 1
            if got["offending"] != single["offending"]:
                assert loops > MAX_NAMED_CYCLES
                row = rows[got["index"]]
                link = [row["predecessor"], row["successor"], row["predecessor"]]
                assert got.pop("offending") == link
                single.pop("offending")
        assert got == single
    assert outcome == expected


def test_many_separate_loops_are_decided_in_order(world: World) -> None:
    """Past the guard's own passes, the link that closes a loop is refused, not its partner."""
    leaves = [t for i, t in enumerate(world.tasks[0]) if i not in (0, 4, 8)]
    pairs = [(a, b) for i, a in enumerate(leaves) for b in leaves[i + 1 :]][: MAX_GUARD_PASSES + 3]
    rows = [row for a, b in pairs for row in (_link(a, b), _link(b, a))]
    links = _both_ways(world, rows)
    assert len(links["applied"]) == 3
    assert all(row["index"] % 2 == 0 for row in links["applied"])


def test_a_graph_the_engine_does_not_confirm_is_written_link_by_link(world: World) -> None:
    rows = _refused_rows(world, "mixed", 30)
    expected = rolled_back(world, rows)
    assert expected["links"]["applied"]
    with patch.object(DependencyBatchGraph, "confirm", return_value=False) as confirm:
        assert rolled_back(world, rows) == expected
    confirm.assert_called_once()


@pytest.mark.parametrize("stored", ["loop", "disagreement"])
def test_a_project_that_already_cannot_be_scheduled(world: World, stored: str) -> None:
    """A stored loop refuses the batch's links; a stored type disagreement does not."""
    phase, child = world.tasks[0][0], world.tasks[0][1]
    a, b, c, d = world.tasks[0][12:16]
    if stored == "loop":
        Dependency.objects.create(predecessor=a, successor=b)
        Dependency.objects.create(predecessor=b, successor=a)
    else:
        Dependency.objects.create(predecessor=child, successor=a, dep_type="SS")
        Dependency.objects.create(predecessor=phase, successor=a)
    links = _both_ways(world, [_link(c, d), _link(b, c), _link(phase, d, "SS")])
    assert len(links["applied"]) == (0 if stored == "loop" else 2)
