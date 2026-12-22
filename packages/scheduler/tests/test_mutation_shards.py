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
        names = sorted(f"{prefix}x_f__mutmut_{i}" for i in range(11))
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


@pytest.mark.parametrize(("index", "total"), [(1, 4), (1, 6), (0, 5), (6, 5)])
def test_slot_rejects_a_node_count_that_would_leave_a_scope_unrun(index: int, total: int) -> None:
    with pytest.raises(ValueError):
        ms.slot(index, total)


def test_complete_run_is_scored_and_writes_beachhead_stats(tmp_path: Path) -> None:
    assert _report(tmp_path, _shards()) == 0
    stats = json.loads((tmp_path / "mutmut-cicd-stats.json").read_text("utf-8"))
    assert stats["killed"] == 11
    assert stats["total"] == 11


def test_survivors_fail_the_floor(tmp_path: Path) -> None:
    assert _report(tmp_path, _shards("survived")) == 1


def test_missing_shard_is_not_measured(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert _report(tmp_path, _shards()[:-1]) == 2
    assert "missing engine shard 4/4" in capsys.readouterr().err
    assert not (tmp_path / "mutmut-cicd-stats.json").exists()


def test_duplicate_shard_is_not_measured(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    shards = _shards()
    assert _report(tmp_path, [*shards, shards[1]]) == 2
    assert "duplicate of engine shard 1/4" in capsys.readouterr().err


@pytest.mark.parametrize("status", ["not checked", "check was interrupted by user"])
def test_partial_run_is_not_measured(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], status: str
) -> None:
    shards = _shards()
    results = shards[2]["results"]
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
    shards[-1] = {**shards[-1], **change}
    assert _report(tmp_path, shards) == 2
    assert message in capsys.readouterr().err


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
