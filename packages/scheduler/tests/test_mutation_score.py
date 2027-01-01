"""Tests for the mutation-score helper (scripts/check_mutation_score.py).

The helper lives in ``scripts/`` (a dev-only tool, never shipped in the wheel),
so it is imported here by file path. mutmut copies ``scripts/`` into its
``mutants/`` sandbox (``also_copy`` in pyproject) so this same import resolves
when the suite runs under mutation.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "check_mutation_score.py"
_spec = importlib.util.spec_from_file_location("check_mutation_score", _SCRIPT)
assert _spec is not None
assert _spec.loader is not None
cms = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cms)


@pytest.fixture(autouse=True)
def _no_job_floors(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the job's floors out of every case here.

    scheduler:mutation exports MUTATION_ENGINE_MIN, and its stats pass runs this
    file: a case that passes no --engine-min would inherit the real floor and read
    "not measured", killing the stats pass and the whole measurement (#3216 shape).
    """
    for var in (
        "MUTATION_MIN",
        "MUTATION_ENGINE_MIN",
        "MUTATION_MAX_NO_TESTS_SHARE",
        "MUTATION_MAX_TIMEOUTS",
        "MUTATION_ENGINE_MAX_TIMEOUTS",
    ):
        monkeypatch.delenv(var, raising=False)


class TestComputeScore:
    def test_all_killed_is_one(self) -> None:
        assert cms.compute_score({"killed": 10, "survived": 0}) == pytest.approx(1.0)

    def test_all_survived_is_zero(self) -> None:
        assert cms.compute_score({"killed": 0, "survived": 10}) == pytest.approx(0.0)

    def test_half_killed(self) -> None:
        assert cms.compute_score({"killed": 5, "survived": 5}) == pytest.approx(0.5)

    def test_timeout_counts_as_killed(self) -> None:
        # A mutant that hangs is caught by the per-mutant timeout → detected.
        assert cms.compute_score({"killed": 4, "timeout": 1, "survived": 5}) == pytest.approx(0.5)

    def test_no_tests_and_skipped_are_excluded_from_denominator(self) -> None:
        # 5 killed / 5 considered = 1.0 — the score measures assertion strength only.
        # The uncovered mutants are gated separately (TestNoTestsCeiling, #5032).
        stats = {"killed": 5, "survived": 0, "no_tests": 80, "skipped": 10}
        assert cms.compute_score(stats) == pytest.approx(1.0)

    def test_suspicious_and_segfault_are_not_detected(self) -> None:
        # Conservative: ambiguous outcomes count against the score.
        stats = {"killed": 2, "survived": 0, "suspicious": 1, "segfault": 1}
        assert cms.compute_score(stats) == pytest.approx(0.5)

    def test_empty_run_returns_none(self) -> None:
        assert cms.compute_score({"no_tests": 3, "skipped": 1}) is None

    def test_matches_real_smoke_run_shape(self) -> None:
        # The shape captured from a real `mutmut export-cicd-stats` on cli.py.
        stats = {
            "killed": 109,
            "survived": 107,
            "total": 216,
            "no_tests": 0,
            "skipped": 0,
            "suspicious": 0,
            "timeout": 0,
            "check_was_interrupted_by_user": 0,
            "segfault": 0,
        }
        assert cms.compute_score(stats) == pytest.approx(109 / 216)


class TestMainGate:
    def _write(self, tmp_path: Path, stats: dict[str, int]) -> Path:
        p = tmp_path / "stats.json"
        p.write_text(json.dumps(stats), "utf-8")
        return p

    def test_report_only_passes_even_when_low(self, tmp_path: Path) -> None:
        stats_path = self._write(tmp_path, {"killed": 1, "survived": 99})
        assert cms.main([str(stats_path), "--min", "0"]) == 0

    def test_gate_fails_below_floor(self, tmp_path: Path) -> None:
        stats_path = self._write(tmp_path, {"killed": 1, "survived": 99})
        assert cms.main([str(stats_path), "--min", "0.5"]) == 1

    def test_gate_passes_at_or_above_floor(self, tmp_path: Path) -> None:
        stats_path = self._write(tmp_path, {"killed": 80, "survived": 20})
        assert cms.main([str(stats_path), "--min", "0.8"]) == 0

    def test_missing_file_returns_error_code(self, tmp_path: Path) -> None:
        assert cms.main([str(tmp_path / "nope.json"), "--min", "0.5"]) == 2

    def test_unparseable_file_returns_not_measured(self, tmp_path: Path) -> None:
        """Exit 2 with a message, not exit 1 through an uncaught JSONDecodeError."""
        p = tmp_path / "stats.json"
        p.write_text("{ not json", "utf-8")
        assert cms.main([str(p), "--min", "0.5"]) == 2

    def test_non_object_json_returns_not_measured(self, tmp_path: Path) -> None:
        """A JSON array parses fine and would blow up on `.get` two frames away."""
        p = tmp_path / "stats.json"
        p.write_text("[1, 2, 3]", "utf-8")
        assert cms.main([str(p), "--min", "0.5"]) == 2

    def test_empty_run_at_a_real_floor_fails_closed(self, tmp_path: Path) -> None:
        """A floor was requested and could not be evaluated (#3216).

        This exited 0 until #3216, which made the nightly's thirteen-day blind
        spell (mutmut's stats pass died, every verdict came back 0) report as a
        healthy pass. Exit 2 rather than 1 keeps "could not measure" distinct from
        "measured and under the floor".
        """
        stats_path = self._write(tmp_path, {"no_tests": 5, "skipped": 1})
        assert cms.main([str(stats_path), "--min", "0.9"]) == 2

    def test_the_shape_the_blind_nightlies_wrote_fails_closed(self, tmp_path: Path) -> None:
        """The literal artifact body from 2026-08-18..30, at the shipped floor."""
        stats_path = self._write(
            tmp_path, {"killed": 0, "survived": 0, "total": 1120, "no_tests": 0}
        )
        assert cms.main([str(stats_path), "--min", "0.92"]) == 2

    def test_empty_run_at_floor_zero_is_not_gated(self, tmp_path: Path) -> None:
        """No floor was requested, so there is nothing to fail closed on."""
        stats_path = self._write(tmp_path, {"no_tests": 5, "skipped": 1})
        assert cms.main([str(stats_path), "--min", "0"]) == 0


class TestNoTestsCeiling:
    """Uncovered mutants cannot be a free way to raise the score (#5032)."""

    def _write(self, tmp_path: Path, stats: dict[str, int]) -> Path:
        p = tmp_path / "stats.json"
        p.write_text(json.dumps(stats), "utf-8")
        return p

    def test_share_excludes_skipped(self) -> None:
        stats = {"killed": 90, "survived": 5, "no_tests": 5, "skipped": 900}
        assert cms.compute_no_tests_share(stats) == pytest.approx(0.05)

    def test_share_is_none_for_an_empty_run(self) -> None:
        assert cms.compute_no_tests_share({"skipped": 3}) is None

    def test_issue_synthetic_run_fails_despite_a_passing_score(self, tmp_path: Path) -> None:
        stats = {"killed": 1500, "survived": 120, "no_tests": 1400}
        assert cms.compute_score(stats) > 0.92
        assert cms.main([str(self._write(tmp_path, stats)), "--min", "0.92"]) == 1

    def test_ceiling_boundary(self, tmp_path: Path) -> None:
        at = self._write(tmp_path, {"killed": 95, "survived": 0, "no_tests": 5})
        assert cms.main([str(at), "--min", "0.9"]) == 0
        over = self._write(tmp_path, {"killed": 94, "survived": 0, "no_tests": 6})
        assert cms.main([str(over), "--min", "0.9"]) == 1

    def test_ceiling_is_report_only_at_floor_zero(self, tmp_path: Path) -> None:
        p = self._write(tmp_path, {"killed": 5, "no_tests": 80})
        assert cms.main([str(p), "--min", "0"]) == 0

    def test_ceiling_is_tunable(self, tmp_path: Path) -> None:
        p = self._write(tmp_path, {"killed": 5, "no_tests": 80})
        assert cms.main([str(p), "--min", "0.9", "--max-no-tests-share", "0.95"]) == 0


class TestPerScopeFloors:
    """The engine core and the beachhead are gated on their own mutants (#4687)."""

    def _write(self, tmp_path: Path, lines: str) -> tuple[Path, Path]:
        stats = tmp_path / "stats.json"
        stats.write_text(json.dumps({"killed": 90, "survived": 10}), "utf-8")
        results = tmp_path / "results.txt"
        results.write_text(lines, "utf-8")
        return stats, results

    @staticmethod
    def _lines(n: int, module: str, status: str) -> str:
        return "".join(f"    {module}.x_f__mutmut_{i}: {status}\n" for i in range(n))

    def test_split_counts_each_scope_in_export_key_spelling(self) -> None:
        text = (
            "⠋ Running mutation testing\n"
            "    trueppm_scheduler.models.x_a__mutmut_1: killed\n"
            "    trueppm_scheduler.engine.digraph.x_b__mutmut_2: survived\n"
            "    trueppm_scheduler.engine.calendar_math.x_c__mutmut_3: no tests\n"
            "    trueppm_scheduler.engine.calendar_math.x_c__mutmut_4: timeout\n"
            "    trueppm_scheduler.cli.x_d__mutmut_5: not checked\n"
        )
        beachhead, engine = cms.split_results(text)
        assert beachhead == {"killed": 1}
        assert engine == {"survived": 1, "no_tests": 1, "timeout": 1}

    def test_engine_montecarlo_counts_as_engine(self) -> None:
        _, engine = cms.split_results(
            "    trueppm_scheduler.engine.montecarlo.forward.x_s__mutmut_1: survived\n"
        )
        assert engine == {"survived": 1}

    def test_engine_below_its_floor_fails_under_a_passing_beachhead(self, tmp_path: Path) -> None:
        stats, results = self._write(
            tmp_path,
            self._lines(90, "trueppm_scheduler.derive", "killed")
            + self._lines(8, "trueppm_scheduler.engine.digraph", "killed")
            + self._lines(2, "trueppm_scheduler.engine.digraph", "survived"),
        )
        argv = [str(stats), "--min", "0.95", "--results", str(results)]
        assert cms.main([*argv, "--engine-min", "0.9"]) == 1
        assert cms.main([*argv, "--engine-min", "0.8"]) == 0

    def test_beachhead_floor_ignores_engine_survivors(self, tmp_path: Path) -> None:
        stats, results = self._write(
            tmp_path,
            self._lines(90, "trueppm_scheduler.derive", "killed")
            + self._lines(10, "trueppm_scheduler.engine.digraph", "survived"),
        )
        # Blended this is 90%, under 0.95; split, the beachhead is 100%.
        assert cms.main([str(stats), "--min", "0.95", "--results", str(results)]) == 0

    def test_engine_floor_cannot_be_evaluated_without_results(self, tmp_path: Path) -> None:
        stats, _ = self._write(tmp_path, "")
        assert cms.main([str(stats), "--min", "0.8", "--engine-min", "0.9"]) == 2
        missing = ["--results", str(tmp_path / "absent.txt"), "--engine-min", "0.9"]
        assert cms.main([str(stats), "--min", "0.8", *missing]) == 2

    def test_engine_floor_with_no_engine_mutants_is_not_measured(self, tmp_path: Path) -> None:
        stats, results = self._write(tmp_path, self._lines(90, "trueppm_scheduler.cli", "killed"))
        argv = [str(stats), "--min", "0.8", "--results", str(results), "--engine-min", "0.9"]
        assert cms.main(argv) == 2

    def test_require_engine_measured_fails_at_floor_zero(self, tmp_path: Path) -> None:
        flags = ["--min", "0", "--engine-min", "0", "--require-engine-measured"]
        stats, results = self._write(tmp_path, self._lines(90, "trueppm_scheduler.cli", "killed"))
        assert cms.main([str(stats), "--results", str(results), *flags]) == 2
        stats, results = self._write(tmp_path, "")
        assert cms.main([str(stats), "--results", str(results), *flags]) == 2
        assert cms.main([str(stats), *flags]) == 2

    def test_require_engine_measured_passes_when_engine_scored(self, tmp_path: Path) -> None:
        flags = ["--min", "0", "--engine-min", "0", "--require-engine-measured"]
        stats, results = self._write(
            tmp_path, self._lines(5, "trueppm_scheduler.engine.digraph", "survived")
        )
        assert cms.main([str(stats), "--results", str(results), *flags]) == 0

    def test_engine_floor_reads_the_job_variable(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        stats, results = self._write(
            tmp_path, self._lines(10, "trueppm_scheduler.engine.digraph", "survived")
        )
        monkeypatch.setenv("MUTATION_ENGINE_MIN", "0.5")
        assert cms.main([str(stats), "--min", "0", "--results", str(results)]) == 1

    def test_self_test_ignores_the_job_floors(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("MUTATION_ENGINE_MIN", "0.9")
        assert cms.main(["--self-test"]) == 0


class TestTimeoutCaps:
    """A timeout counts as a kill, so each gated scope caps how many there may be (#5447)."""

    @pytest.mark.parametrize(
        ("beach_timeouts", "engine_timeouts", "expected"), [(1, 2, 0), (2, 2, 1), (1, 3, 1)]
    )
    def test_over_the_cap_fails(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        beach_timeouts: int,
        engine_timeouts: int,
        expected: int,
    ) -> None:
        def lines(n: int, module: str, status: str) -> str:
            return "".join(f"    {module}.x_f__mutmut_{i}: {status}\n" for i in range(n))

        stats = tmp_path / "stats.json"
        stats.write_text(json.dumps({"killed": 1}), "utf-8")
        results = tmp_path / "results.txt"
        results.write_text(
            lines(9, "trueppm_scheduler.models", "killed")
            + lines(beach_timeouts, "trueppm_scheduler.derive", "timeout")
            + lines(9, "trueppm_scheduler.engine.digraph", "killed")
            + lines(engine_timeouts, "trueppm_scheduler.engine.cpm", "timeout"),
            "utf-8",
        )
        monkeypatch.setenv("MUTATION_MAX_TIMEOUTS", "1")
        monkeypatch.setenv("MUTATION_ENGINE_MAX_TIMEOUTS", "2")
        argv = [str(stats), "--results", str(results), "--min", "0.9", "--engine-min", "0.9"]
        assert cms.main(argv) == expected

    def test_cap_applies_to_a_report_only_scope(self, tmp_path: Path) -> None:
        stats = tmp_path / "stats.json"
        stats.write_text(json.dumps({"killed": 5, "timeout": 2}), "utf-8")
        assert cms.main([str(stats), "--min", "0", "--max-timeouts", "1"]) == 1
