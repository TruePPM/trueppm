"""Import-hardening tests for the MS Project importer.

Covers three red-team findings:

* #1720 — non-finite (nan/inf/1e999) numeric fields must be rejected/clamped at
  the parser choke point (they bypass the model validators via ``bulk_create``
  and would poison CPM / Monte Carlo math and emit invalid JSON), and
  ``Task.percent_complete`` must carry range validators for the interactive path.
* #1721 — the parser must cap the task / resource / dependency row count (the
  upload SIZE cap alone does not bound the row count), and every ``bulk_create``
  must be chunked with a ``batch_size``.
* #1722 — ``parse_mpp`` must bound the MPXJ subprocess stdout so a
  decompression-bomb ``.mpp`` cannot OOM the worker.
"""

from __future__ import annotations

import base64
import math
import xml.etree.ElementTree as ET
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.core.exceptions import ValidationError
from django.test import override_settings

from trueppm_api.apps.msproject.dataclasses import ProjectData, TaskData
from trueppm_api.apps.msproject.importer import _build_wbs_paths, import_project
from trueppm_api.apps.msproject.models import ImportRequest, ImportRequestStatus
from trueppm_api.apps.msproject.parser import (
    MAX_CALENDAR_CLOSURE_DAYS,
    MAX_OUTLINE_DEPTH,
    MsProjectImportError,
    _finite_float,
    parse_mpp,
    parse_xml,
)
from trueppm_api.apps.msproject.tasks import import_msproject
from trueppm_api.apps.projects.models import Project, Task

_NS = "http://schemas.microsoft.com/project"


def _build_xml(
    tasks: list[dict] | None = None,
    resources: list[dict] | None = None,
    assignments: list[dict] | None = None,
) -> bytes:
    """Build a minimal MSPDI document (mirrors test_msproject._build_sample_xml)."""
    root = ET.Element(f"{{{_NS}}}Project")
    ET.SubElement(root, f"{{{_NS}}}Name").text = "Hardening Test"
    ET.SubElement(root, f"{{{_NS}}}StartDate").text = "2026-01-05T08:00:00"

    tasks_el = ET.SubElement(root, f"{{{_NS}}}Tasks")
    for t in tasks or []:
        task_el = ET.SubElement(tasks_el, f"{{{_NS}}}Task")
        for k, v in t.items():
            if k == "PredecessorLinks":
                for pl in v:
                    pl_el = ET.SubElement(task_el, f"{{{_NS}}}PredecessorLink")
                    for pk2, pv in pl.items():
                        ET.SubElement(pl_el, f"{{{_NS}}}{pk2}").text = str(pv)
            else:
                ET.SubElement(task_el, f"{{{_NS}}}{k}").text = str(v)

    if resources:
        res_el = ET.SubElement(root, f"{{{_NS}}}Resources")
        for r in resources:
            r_el = ET.SubElement(res_el, f"{{{_NS}}}Resource")
            for k, v in r.items():
                ET.SubElement(r_el, f"{{{_NS}}}{k}").text = str(v)

    if assignments:
        asgn_el = ET.SubElement(root, f"{{{_NS}}}Assignments")
        for a in assignments:
            a_el = ET.SubElement(asgn_el, f"{{{_NS}}}Assignment")
            for k, v in a.items():
                ET.SubElement(a_el, f"{{{_NS}}}{k}").text = str(v)

    return ET.tostring(root, encoding="unicode").encode("utf-8")


# ---------------------------------------------------------------------------
# #1720 — finite guard + clamp on imported numeric fields
# ---------------------------------------------------------------------------


class TestFiniteFloatHelper:
    def test_rejects_nan(self) -> None:
        assert _finite_float("nan", 0.0, low=0.0, high=1.0) == 0.0

    def test_rejects_positive_inf(self) -> None:
        assert _finite_float("inf", 7.0, low=0.0, high=1.0) == 7.0

    def test_rejects_negative_inf(self) -> None:
        assert _finite_float("-inf", 3.0, low=0.0, high=1.0) == 3.0

    def test_rejects_1e999_overflow(self) -> None:
        # float("1e999") == inf — the classic "valid literal, non-finite" case.
        assert math.isinf(float("1e999"))
        assert _finite_float("1e999", 1.0, low=0.0, high=1000.0) == 1.0

    def test_clamps_above_high(self) -> None:
        assert _finite_float("500", 1.0, low=0.0, high=100.0) == 100.0

    def test_clamps_below_low(self) -> None:
        assert _finite_float("-5", 1.0, low=0.0, high=100.0) == 0.0

    def test_finite_in_range_passes_through(self) -> None:
        assert _finite_float("42.5", 1.0, low=0.0, high=100.0) == 42.5

    def test_unparseable_falls_back(self) -> None:
        assert _finite_float("abc", 9.0, low=0.0, high=100.0) == 9.0


class TestPercentCompleteFiniteGuard:
    @pytest.mark.parametrize("bad", ["nan", "inf", "-inf", "1e999"])
    def test_non_finite_percent_becomes_zero(self, bad: str) -> None:
        data = parse_xml(_build_xml(tasks=[{"UID": "1", "Name": "T", "PercentComplete": bad}]))
        pc = data.tasks[0].percent_complete
        assert math.isfinite(pc)
        assert pc == 0.0

    def test_over_100_percent_clamped_to_100(self) -> None:
        # 0-100 scale (#1759): an out-of-range 150 clamps to the 100 ceiling.
        data = parse_xml(_build_xml(tasks=[{"UID": "1", "Name": "T", "PercentComplete": "150"}]))
        assert data.tasks[0].percent_complete == 100.0

    def test_normal_percent_unchanged(self) -> None:
        # 75% stays on the 0-100 scale as 75.0, not the fraction 0.75 (#1759).
        data = parse_xml(_build_xml(tasks=[{"UID": "1", "Name": "T", "PercentComplete": "75"}]))
        assert data.tasks[0].percent_complete == 75.0


class TestUnitsFiniteGuard:
    @pytest.mark.parametrize("bad", ["nan", "inf", "1e999"])
    def test_non_finite_max_units_falls_back(self, bad: str) -> None:
        data = parse_xml(_build_xml(resources=[{"UID": "1", "Name": "R", "MaxUnits": bad}]))
        mu = data.resources[0].max_units
        assert math.isfinite(mu)
        assert mu == 1.0

    def test_huge_max_units_clamped(self) -> None:
        data = parse_xml(_build_xml(resources=[{"UID": "1", "Name": "R", "MaxUnits": "1000000"}]))
        assert data.resources[0].max_units == 1000.0

    def test_non_finite_assignment_units_falls_back(self) -> None:
        data = parse_xml(
            _build_xml(
                tasks=[{"UID": "1", "Name": "T"}],
                resources=[{"UID": "1", "Name": "R", "MaxUnits": "1.0"}],
                assignments=[{"TaskUID": "1", "ResourceUID": "1", "Units": "nan"}],
            )
        )
        units = data.tasks[0].resource_assignments[0].units
        assert math.isfinite(units)
        assert units == 1.0


class TestPercentCompleteModelValidator:
    """The FloatField now carries MinValueValidator(0)/MaxValueValidator(100)."""

    def _field(self) -> Any:
        return Task._meta.get_field("percent_complete")

    def test_rejects_above_100(self) -> None:
        with pytest.raises(ValidationError):
            self._field().run_validators(150)

    def test_rejects_negative(self) -> None:
        with pytest.raises(ValidationError):
            self._field().run_validators(-1)

    def test_accepts_in_range(self) -> None:
        # No exception for the valid boundary values.
        self._field().run_validators(0)
        self._field().run_validators(100)


# ---------------------------------------------------------------------------
# #1721 — row-count cap + bulk_create batch_size
# ---------------------------------------------------------------------------


class TestRowCap:
    @override_settings(MSPROJECT_MAX_ROWS=2)
    def test_task_count_over_cap_rejected(self) -> None:
        xml = _build_xml(tasks=[{"UID": str(i), "Name": f"T{i}"} for i in range(1, 5)])
        with pytest.raises(MsProjectImportError, match="too many tasks"):
            parse_xml(xml)

    @override_settings(MSPROJECT_MAX_ROWS=2)
    def test_resource_count_over_cap_rejected(self) -> None:
        xml = _build_xml(
            tasks=[{"UID": "1", "Name": "T"}],
            resources=[{"UID": str(i), "Name": f"R{i}"} for i in range(1, 5)],
        )
        with pytest.raises(MsProjectImportError, match="too many resources"):
            parse_xml(xml)

    @override_settings(MSPROJECT_MAX_ROWS=2)
    def test_dependency_count_over_cap_rejected(self) -> None:
        links = [{"PredecessorUID": str(i), "Type": "1", "LinkLag": "0"} for i in range(1, 5)]
        xml = _build_xml(tasks=[{"UID": "10", "Name": "T", "PredecessorLinks": links}])
        with pytest.raises(MsProjectImportError, match="too many dependencies"):
            parse_xml(xml)

    @override_settings(MSPROJECT_MAX_ROWS=100)
    def test_under_cap_parses(self) -> None:
        xml = _build_xml(tasks=[{"UID": str(i), "Name": f"T{i}"} for i in range(1, 5)])
        data = parse_xml(xml)
        assert len(data.tasks) == 4


# ---------------------------------------------------------------------------
# Outline-depth and calendar-closure limits
# ---------------------------------------------------------------------------


def _levels(depth: int, *, base: int = 1) -> bytes:
    """A flat-numbered file whose hierarchy is carried by ``OutlineLevel`` alone."""
    return _build_xml(
        tasks=[
            {"UID": str(i), "Name": f"T{i}", "OutlineNumber": str(i), "OutlineLevel": base + i - 1}
            for i in range(1, depth + 1)
        ]
    )


def _dotted(depth: int) -> bytes:
    return _build_xml(
        tasks=[
            {"UID": str(i), "Name": f"T{i}", "OutlineNumber": ".".join(["1"] * i)}
            for i in range(1, depth + 1)
        ]
    )


def _with_closure(start: str, end: str, *, legacy: bool = False) -> bytes:
    """A one-task file whose Standard calendar is closed from ``start`` to ``end``."""
    period = f"<TimePeriod><FromDate>{start}</FromDate><ToDate>{end}</ToDate></TimePeriod>"
    closure = (
        f"<WeekDays><WeekDay><DayType>0</DayType><DayWorking>0</DayWorking>{period}"
        "</WeekDay></WeekDays>"
        if legacy
        else f"<Exceptions><Exception><Name>Closed</Name>{period}</Exception></Exceptions>"
    )
    return (
        f'<Project xmlns="{_NS}"><CalendarUID>1</CalendarUID><Calendars><Calendar><UID>1</UID>'
        f"<Name>Standard</Name><IsBaseCalendar>1</IsBaseCalendar>{closure}</Calendar></Calendars>"
        "<Tasks><Task><UID>1</UID><Name>T</Name></Task></Tasks></Project>"
    ).encode()


class TestOutlineDepthLimit:
    @pytest.mark.parametrize("build", [_levels, _dotted])
    def test_outline_at_the_limit_imports(self, build: Any) -> None:
        data = parse_xml(build(MAX_OUTLINE_DEPTH))
        assert max(p.count(".") + 1 for p in _build_wbs_paths(data.tasks)) == MAX_OUTLINE_DEPTH

    @pytest.mark.parametrize("build", [_levels, _dotted])
    def test_outline_past_the_limit_is_rejected_naming_it(self, build: Any) -> None:
        with pytest.raises(MsProjectImportError, match="101 levels deep; the import limit is 100"):
            parse_xml(build(MAX_OUTLINE_DEPTH + 1))

    def test_a_skipped_level_counts_as_the_levels_it_opens(self) -> None:
        xml = _build_xml(
            tasks=[
                {"UID": "1", "Name": "A", "OutlineNumber": "1", "OutlineLevel": "1"},
                {"UID": "2", "Name": "B", "OutlineNumber": "2", "OutlineLevel": "500"},
            ]
        )
        with pytest.raises(MsProjectImportError, match="500 levels deep"):
            parse_xml(xml)

    def test_depth_is_counted_from_the_shallowest_level_present(self) -> None:
        """Levels are relative, as the paths built from them are."""
        data = parse_xml(_levels(3, base=400))
        assert _build_wbs_paths(data.tasks) == ["1", "1.1", "1.1.1"]

    def test_levels_are_ignored_when_outline_numbers_carry_the_hierarchy(self) -> None:
        xml = _build_xml(
            tasks=[
                {"UID": "1", "Name": "A", "OutlineNumber": "1", "OutlineLevel": "1"},
                {"UID": "2", "Name": "B", "OutlineNumber": "1.1", "OutlineLevel": "500"},
            ]
        )
        assert _build_wbs_paths(parse_xml(xml).tasks) == ["1", "1.1"]

    def test_a_file_without_tasks_parses(self) -> None:
        assert parse_xml(_build_xml()).tasks == []


class TestCalendarClosureLimit:
    @pytest.mark.parametrize("legacy", [False, True])
    def test_closure_at_the_limit_imports(self, legacy: bool) -> None:
        end = date(2026, 1, 1) + timedelta(days=MAX_CALENDAR_CLOSURE_DAYS - 1)
        data = parse_xml(_with_closure("2026-01-01", end.isoformat(), legacy=legacy))
        assert [(e.start, e.end) for e in data.calendars[0].exceptions] == [
            ("2026-01-01", end.isoformat())
        ]

    @pytest.mark.parametrize("legacy", [False, True])
    def test_closure_past_the_limit_is_rejected_naming_it(self, legacy: bool) -> None:
        end = date(2026, 1, 1) + timedelta(days=MAX_CALENDAR_CLOSURE_DAYS)
        with pytest.raises(MsProjectImportError, match=r"36526 days.*limit is 36525 days"):
            parse_xml(_with_closure("2026-01-01", end.isoformat(), legacy=legacy))


@pytest.mark.django_db
def test_a_limit_refusal_is_terminal_writes_nothing_and_names_the_limit() -> None:
    project = Project.objects.create(name="Shell", start_date="2026-01-05")
    payload = base64.b64encode(_levels(MAX_OUTLINE_DEPTH + 1)).decode("ascii")
    req = ImportRequest.objects.create(
        project=project, filename="deep.xml", file_content_b64=payload, creates_project=True
    )
    with patch("trueppm_api.apps.msproject.importer._build_wbs_paths") as build_paths:
        result = import_msproject.apply(
            kwargs={
                "project_id": str(project.pk),
                "file_content_b64": payload,
                "filename": "deep.xml",
                "import_request_id": str(req.id),
                "creates_project": True,
            }
        )
    assert result.failed()
    build_paths.assert_not_called()
    req.refresh_from_db()
    assert req.status == ImportRequestStatus.DEAD
    assert "the import limit is 100 levels" in req.result_summary["error"]
    assert not Task.objects.filter(project=project).exists()


@pytest.mark.django_db
class TestBatchSizeExercised:
    def _project(self) -> Project:
        return Project.objects.create(name="Batch Test", start_date="2026-01-05")

    @override_settings(IMPORT_BULK_BATCH_SIZE=2)
    def test_import_across_multiple_batches_creates_all_tasks(self) -> None:
        project = self._project()
        data = ProjectData(
            name="Batch",
            tasks=[
                TaskData(uid=i, name=f"T{i}", outline_number=str(i), outline_level=0)
                for i in range(1, 6)
            ],
        )
        summary = import_project(str(project.pk), data)
        assert summary["tasks_created"] == 5
        assert Task.objects.filter(project_id=project.pk).count() == 5

    @override_settings(IMPORT_BULK_BATCH_SIZE=2)
    def test_bulk_create_receives_batch_size(self) -> None:
        project = self._project()
        data = ProjectData(
            name="Batch",
            tasks=[
                TaskData(uid=i, name=f"T{i}", outline_number=str(i), outline_level=0)
                for i in range(1, 4)
            ],
        )
        original = Task.objects.bulk_create
        seen: dict[str, Any] = {}

        def _spy(objs: Any, *args: Any, **kwargs: Any) -> Any:
            seen["batch_size"] = kwargs.get("batch_size")
            return original(objs, *args, **kwargs)

        with patch.object(Task.objects, "bulk_create", side_effect=_spy):
            import_project(str(project.pk), data)

        assert seen["batch_size"] == 2


# ---------------------------------------------------------------------------
# #1722 — bounded MPXJ subprocess stdout
# ---------------------------------------------------------------------------


class _FakeStream:
    """Minimal stand-in for a subprocess pipe."""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)

    def read(self, _n: int = -1) -> bytes:
        if self._chunks:
            return self._chunks.pop(0)
        return b""


class _FakePopen:
    def __init__(self, stdout_chunks: list[bytes], returncode: int = 0) -> None:
        self.stdout = _FakeStream(stdout_chunks)
        self.stderr = _FakeStream([b""])
        self.returncode = returncode
        self.killed = False

    def kill(self) -> None:
        self.killed = True

    def wait(self, timeout: float | None = None) -> int:
        return self.returncode


class TestMpxjStdoutBound:
    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_stdout_over_cap_aborts(self) -> None:
        # ~2 MB of output against a 1 MB cap → abort as a likely bomb.
        chunks = [b"x" * 65536 for _ in range(32)]
        popen = _FakePopen(chunks)
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
            pytest.raises(RuntimeError, match="decompression bomb"),
        ):
            parse_mpp(b"fake-mpp-bytes")
        assert popen.killed is True

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_small_output_parses_normally(self) -> None:
        xml = _build_xml(tasks=[{"UID": "1", "Name": "Only Task"}])
        popen = _FakePopen([xml, b""])
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
        ):
            data = parse_mpp(b"fake-mpp-bytes")
        assert [t.name for t in data.tasks] == ["Only Task"]
        assert popen.killed is False

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_nonzero_exit_raises(self) -> None:
        popen = _FakePopen([b""], returncode=1)
        popen.stderr = _FakeStream([b"boom"])
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
            pytest.raises(RuntimeError, match="MPXJ could not convert"),
        ):
            parse_mpp(b"fake-mpp-bytes")


class _InstantTimer:
    """Timer that fires its callback synchronously on start() — deterministic timeout."""

    def __init__(self, _interval: float, fn: Any) -> None:
        self._fn = fn

    def start(self) -> None:
        self._fn()

    def cancel(self) -> None:
        pass


class TestMpxjStderrDrain:
    """#4385 — stderr drained concurrently and never surfaced to the user."""

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_nonzero_exit_hides_stderr_and_logs_it(self, caplog: Any) -> None:
        popen = _FakePopen([b""], returncode=1)
        popen.stderr = _FakeStream([b"at com.secret.Internal /opt/mpxj/x.jar"])
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
            caplog.at_level("WARNING"),
            pytest.raises(RuntimeError) as exc,
        ):
            parse_mpp(b"fake-mpp-bytes")
        msg = str(exc.value)
        assert "com.secret" not in msg and "/opt/mpxj" not in msg
        assert "reference" in msg
        assert "com.secret.Internal" in caplog.text

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_over_cap_error_has_no_stderr(self) -> None:
        popen = _FakePopen([b"x" * 65536 for _ in range(32)])
        popen.stderr = _FakeStream([b"SECRET-STDERR"])
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
            pytest.raises(RuntimeError) as exc,
        ):
            parse_mpp(b"fake-mpp-bytes")
        assert "SECRET-STDERR" not in str(exc.value)

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_timeout_error_has_no_stderr(self) -> None:
        popen = _FakePopen([b""], returncode=-9)
        popen.stderr = _FakeStream([b"SECRET-STDERR"])
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", return_value=popen),
            patch("trueppm_api.apps.msproject.parser.threading.Timer", _InstantTimer),
            pytest.raises(RuntimeError) as exc,
        ):
            parse_mpp(b"fake-mpp-bytes")
        assert "SECRET-STDERR" not in str(exc.value)

    @override_settings(MPXJ_JAR_PATH="/tmp/fake-mpxj.jar", MPXJ_MAX_OUTPUT_MB=1)
    def test_chatty_stderr_does_not_deadlock_real_process(self, tmp_path: Any) -> None:
        """A real child writing 1 MB to stderr before stdout must return promptly."""
        import sys
        import time

        script = tmp_path / "fake_java.py"
        script.write_text(
            "import sys\nsys.stderr.write('E' * 1048576)\nsys.stderr.flush()\nsys.exit(1)\n"
        )
        import subprocess as sp

        real_popen = sp.Popen

        def _popen(_cmd: list[str], **kw: Any) -> Any:
            return real_popen([sys.executable, str(script)], **kw)

        started = time.monotonic()
        with (
            patch("os.path.isfile", return_value=True),
            patch("subprocess.Popen", side_effect=_popen),
            pytest.raises(RuntimeError) as exc,
        ):
            parse_mpp(b"fake-mpp-bytes")
        assert time.monotonic() - started < 20
        assert "EEEE" not in str(exc.value)


class TestMpxjJarMissingHidesPath:
    @override_settings(MPXJ_JAR_PATH="/srv/secret/mpxj-cli.jar")
    def test_missing_jar_message_has_no_path_but_log_does(self, caplog: Any) -> None:
        with caplog.at_level("ERROR"), pytest.raises(RuntimeError) as exc:
            parse_mpp(b"fake-mpp-bytes")
        msg = str(exc.value)
        assert "/srv/secret" not in msg and "MPXJ_JAR_PATH" not in msg
        assert "reference" in msg
        assert "/srv/secret/mpxj-cli.jar" in caplog.text
