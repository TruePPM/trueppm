"""Tests for scripts/mutation_shards.py, the sharded mutation driver and merge (#5447).

The CI file is not read here: it is absent from mutmut's sandbox. The
``--self-test --ci-file`` step in ``lint:repo-static`` checks the real one.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "mutation_shards.py"
_spec = importlib.util.spec_from_file_location("mutation_shards", _SCRIPT)
assert _spec is not None
assert _spec.loader is not None
ms = importlib.util.module_from_spec(_spec)
# dataclass() looks the module up in sys.modules.
sys.modules["mutation_shards"] = ms
_spec.loader.exec_module(ms)

_FLOORS = ["--min", "0.95", "--engine-min", "0.9"]
_FLOORS += ["--max-timeouts", "3", "--engine-max-timeouts", "28"]


def _shards(status: str = "killed") -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    for index in range(1, ms.total_shards() + 1):
        scope, shard = ms.slot(index, ms.total_shards())
        prefix = scope.patterns[0][:-1]
        names = sorted(
            f"{prefix}x_f__mutmut_{i}"
            for i in range(11 * scope.shards if scope.name == "beachhead" else 11)
        )
        out.append(
            {
                "scope": scope.name,
                "shard": shard,
                "shards": scope.shards,
                "universe": names,
                "results": dict.fromkeys(ms.deal(names, shard, scope.shards), status),
            }
        )
    return out


def _report(tmp_path: Path, shards: list[dict[str, object]]) -> int:
    for i, data in enumerate(shards):
        (tmp_path / f"shard-{i}.json").write_text(json.dumps(data), "utf-8")
    return int(ms.report(tmp_path, _FLOORS))


def test_round_robin_covers_every_name_once_with_even_sizes() -> None:
    names = [str(i) for i in range(722)]
    parts = [ms.deal(names, k, 4) for k in range(4)]
    assert sorted(n for p in parts for n in p) == sorted(names)
    assert max(map(len, parts)) - min(map(len, parts)) <= 1


@pytest.mark.parametrize(("index", "total"), [(1, 5), (1, 13), (0, 12), (13, 12)])
def test_slot_rejects_a_node_count_that_would_leave_a_scope_unrun(index: int, total: int) -> None:
    with pytest.raises(ValueError):
        ms.slot(index, total)


def test_complete_run_is_scored_and_writes_beachhead_stats(tmp_path: Path) -> None:
    assert _report(tmp_path, _shards()) == 0
    stats = json.loads((tmp_path / "mutmut-cicd-stats.json").read_text("utf-8"))
    assert stats["killed"] == 22  # two beachhead shards of 11 names
    assert stats["total"] == 22
    # The conformance report reads the engine counts from their own file (#5114).
    engine = json.loads((tmp_path / "mutmut-engine-stats.json").read_text("utf-8"))
    assert engine["killed"] == engine["total"] > 0


def test_survivors_fail_the_floor(tmp_path: Path) -> None:
    assert _report(tmp_path, _shards("survived")) == 1


def test_missing_shard_is_not_measured(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    shards = [d for d in _shards() if (d["scope"], d["shard"]) != ("engine", 3)]
    assert _report(tmp_path, shards) == 2
    assert "missing engine shard 4/4" in capsys.readouterr().err
    assert not (tmp_path / "mutmut-cicd-stats.json").exists()


def test_duplicate_shard_is_not_measured(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    shards = _shards()
    assert _report(tmp_path, [*shards, shards[2]]) == 2
    assert "duplicate of engine shard 1/4" in capsys.readouterr().err


@pytest.mark.parametrize("status", ["not checked", "check was interrupted by user"])
def test_partial_run_is_not_measured(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], status: str
) -> None:
    shards = _shards()
    results = shards[3]["results"]
    assert isinstance(results, dict)
    results[next(iter(results))] = status
    assert _report(tmp_path, shards) == 2
    assert "1 engine mutants have no verdict" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"universe": ["x"]}, "different engine mutant set"),
        ({"results": {}}, "did not run its own slice"),
        ({"shards": 9}, "SCOPES says 4 shards"),
    ],
)
def test_inconsistent_shard_is_not_measured(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], change: dict[str, object], message: str
) -> None:
    shards = _shards()
    last = max(i for i, d in enumerate(shards) if d["scope"] == "engine")
    shards[last] = {**shards[last], **change}
    assert _report(tmp_path, shards) == 2
    assert message in capsys.readouterr().err


@pytest.mark.parametrize("missing", [False, True])
def test_report_only_scope_never_changes_the_verdict(tmp_path: Path, missing: bool) -> None:
    shards = [
        d if d["scope"] != "passes" else {**d, "results": dict.fromkeys(d["results"], "survived")}  # type: ignore[call-overload]
        for d in _shards()
    ]
    assert _report(tmp_path, shards[:-1] if missing else shards) == 0
    gated = (tmp_path / "mutmut-results.txt").read_text("utf-8")
    assert "engine.forward." not in gated and "engine.backward." not in gated
    assert "survived" in (tmp_path / "mutmut-passes-results.txt").read_text("utf-8")
    # A partial run must not leave a score a floor could be set from.
    assert (tmp_path / "mutmut-passes-stats.json").exists() is not missing


def test_passes_names_are_not_also_engine_names() -> None:
    names = [
        "trueppm_scheduler.engine.forward.x_f__mutmut_1",
        "trueppm_scheduler.engine.backward.x_f__mutmut_1",
        "trueppm_scheduler.engine.digraph.x_f__mutmut_1",
    ]
    by_scope = {s.name: ms.scope_names(s, names) for s in ms.SCOPES}
    assert by_scope["engine"] == names[2:]
    assert by_scope["passes"] == sorted(names[:2])


def test_ci_file_parallel_must_match_the_shard_count() -> None:
    job = f"{ms.SHARD_JOB}:\n  stage: test\n  parallel: {{}}\n"
    assert ms.check_ci_file(job.format(ms.total_shards())) == []
    assert ms.check_ci_file(job.format(ms.total_shards() - 1))
    assert ms.check_ci_file("other:\n  parallel: 5\n")


def test_parse_results_reads_names_and_statuses() -> None:
    text = "spinner\n    a.x_f__mutmut_1: killed\n    a.x_f__mutmut_2: not checked\n"
    assert ms.parse_results(text) == {
        "a.x_f__mutmut_1": "killed",
        "a.x_f__mutmut_2": "not checked",
    }


def _run_shard_with_fakes(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    names: list[str],
    verdicts: str,
    index: int,
) -> tuple[int, dict[str, object]]:
    """Drive ``run_shard`` with mutmut and ``timeout`` faked; return (rc, shard json)."""
    monkeypatch.setattr(ms, "MUTANTS_DIR", tmp_path)
    monkeypatch.setattr(ms, "generate_names", lambda workers: names)

    class _Done:
        returncode = 0
        stdout = verdicts

    monkeypatch.setattr(ms.subprocess, "run", lambda *a, **k: _Done())
    rc = int(ms.run_shard(index, ms.total_shards(), 2, 60))
    data = json.loads((tmp_path / f"shard-{index}.json").read_text("utf-8"))
    return rc, data


def test_run_shard_writes_its_round_robin_slice_of_the_scope(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    engine = [f"trueppm_scheduler.engine.calendar_math.x_f__mutmut_{i}" for i in range(10)]
    other = ["trueppm_scheduler.models.x_g__mutmut_1", "elsewhere.x_h__mutmut_1"]
    index = 3  # engine scope, shard 0 of 4 (beachhead is jobs 1 and 2)
    scope, shard = ms.slot(index, ms.total_shards())
    assert scope.name == "engine"
    want = sorted(engine)[shard :: scope.shards]  # independent of ms.deal
    assert len(want) == 3 and shard == 0
    verdicts = "".join(f"    {n}: killed\n" for n in want)
    rc, data = _run_shard_with_fakes(monkeypatch, tmp_path, engine + other, verdicts, index)
    assert rc == 0
    assert data["results"] == dict.fromkeys(want, "killed")
    assert data["universe"] == sorted(engine)
    assert data["scope"] == "engine"
    assert data["shard"] == shard
    assert data["shards"] == scope.shards


def test_run_shard_fills_unreported_names_as_not_checked(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    names = [f"trueppm_scheduler.models.x_f__mutmut_{i}" for i in range(8)]
    verdicts = f"    {names[0]}: killed\n"
    rc, data = _run_shard_with_fakes(monkeypatch, tmp_path, names, verdicts, 1)
    assert rc == 0
    results = data["results"]
    assert isinstance(results, dict)
    assert results[names[0]] == "killed"
    assert {results[n] for n in names[2::2]} == {"not checked"}


def test_run_shard_exits_2_when_nothing_was_checked(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    names = [f"trueppm_scheduler.models.x_f__mutmut_{i}" for i in range(3)]
    rc, data = _run_shard_with_fakes(monkeypatch, tmp_path, names, "", 1)
    assert rc == 2
    assert set(data["results"].values()) == {"not checked"}  # type: ignore[attr-defined]
