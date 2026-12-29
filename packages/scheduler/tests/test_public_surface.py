"""Public-surface contract tests for the trueppm-scheduler package (#1353, #1355).

These freeze the pip package's public API ahead of the 1.0 signature freeze: the
exported names (validator caps + the SchedulerError base), the exception
hierarchy, the consistent InvalidScheduleInput contract for degenerate input, the
enum value casing that PyPI consumers round-trip to disk, and the presence of
docstrings on the (de)serialization surface.
"""

from __future__ import annotations

import dataclasses
import importlib
import re
import subprocess
import tomllib
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest

import trueppm_scheduler as ts
from trueppm_scheduler import (
    DeliveryMode,
    DependencyType,
    InvalidScheduleInput,
    Project,
    SchedulerError,
    Task,
    monte_carlo,
    schedule,
)

_VALIDATOR_CAPS = (
    "MAX_DEPENDENCIES",
    "MAX_DURATION_DAYS",
    "MAX_LAG_DAYS",
    "MAX_CALENDAR_SCAN_DAYS",
    "MAX_PROJECT_SPAN_DAYS",
    "MAX_PROJECT_WORK_DAYS",
    "MAX_EXPANDED_EDGES",
    "MAX_CALENDAR_EXCEPTIONS",
    "MAX_LAG_DELTA_CELLS",
    "MAX_INDEX_CELLS",
    "MAX_VELOCITY_SPRINTS",
    "MC_SENSITIVITY_CAP",
)


def _one_task_project() -> Project:
    return Project(
        id="p",
        name="P",
        start_date=date(2026, 1, 1),
        tasks=[Task(id="A", name="A", duration=timedelta(days=1))],
    )


def _empty_project() -> Project:
    return Project(id="p", name="P", start_date=date(2026, 1, 1), tasks=[])


def _is_mutmut_trampoline_member(name: str) -> bool:
    """True for a class attribute mutmut's trampoline injected, not one we wrote.

    Under ``scheduler:mutation`` the suite imports the package from mutmut's
    ``mutants/`` sandbox, where every mutated method gains sibling attributes
    such as ``xǁDateRangeǁ__post_init____mutmut_orig`` and ``..._mutmut_3``. They
    do not start with ``_``, and a copy of an exempt dunder carries no docstring,
    so a ``vars(cls)`` walk reads them as undocumented public API. mutmut's stats
    pass runs the suite with ``-x`` before mutating anything, so that one false
    failure measures zero mutants for the whole night (#3720).

    The predicate mirrors mutmut's own ``is_mutated_method_name``
    (``mutmut/utils/format_utils.py``) rather than a looser ``"mutmut" in name``,
    so it cannot hide a genuinely undocumented method we shipped.
    """
    return name.startswith(("x_", "xǁ")) and "__mutmut" in name


class TestExportedNames:
    @pytest.mark.parametrize("name", _VALIDATOR_CAPS)
    def test_validator_caps_are_importable_from_package_root(self, name: str) -> None:
        # The caps exist precisely so downstream validators can enforce the same
        # bounds; the comment promising they're "exported" is now true (#1353).
        assert name in ts.__all__, f"{name} missing from __all__"
        assert isinstance(getattr(ts, name), int)

    def test_scheduler_error_is_exported(self) -> None:
        assert "SchedulerError" in ts.__all__
        assert ts.SchedulerError is SchedulerError

    def test_every_exported_name_appears_in_the_library_docs(self) -> None:
        # DateRange, the type you build to populate Calendar.exceptions, went
        # unmentioned while the README promised holiday support, so a name can ship
        # exported yet undiscoverable. Since #5490 the README is a short overview,
        # so the library pages on the docs site count too.
        root = Path(__file__).resolve()
        docs = next(
            (
                candidate
                for parent in root.parents
                if (candidate := parent / "website/src/content/docs/embedding").is_dir()
            ),
            None,
        )
        if docs is None:
            pytest.skip("website docs tree is not present (standalone scheduler package)")
        text = (root.parents[1] / "README.md").read_text()
        for page in sorted(docs.glob("*.md")):
            text += page.read_text()
        missing = [n for n in ts.__all__ if not re.search(rf"\b{re.escape(n)}\b", text)]
        assert not missing, f"Exported but never mentioned in the README or docs: {missing}"


class TestExceptionHierarchy:
    def test_scheduler_error_subclasses_value_error(self) -> None:
        assert issubclass(SchedulerError, ValueError)

    @pytest.mark.parametrize(
        "exc",
        [
            ts.CyclicDependencyError,
            ts.SimulationCapExceeded,
            ts.SimulationTimeExceeded,
            ts.InvalidScheduleInput,
            ts.UnknownTaskError,
        ],
    )
    def test_concrete_exceptions_subclass_scheduler_error(self, exc: type) -> None:
        assert issubclass(exc, SchedulerError)
        # Backward compatible: still a ValueError, so existing handlers keep working.
        assert issubclass(exc, ValueError)

    def test_every_exported_exception_subclasses_scheduler_error(self) -> None:
        """No exported exception may escape ``except SchedulerError`` (#2180).

        The whole point of the ``SchedulerError`` base is that one handler catches
        every scheduler-originated failure. Enumerate the public surface rather
        than a hand-maintained list so a newly exported exception (e.g. the next
        ``UnknownTaskError``, which shipped subclassing a bare ``ValueError``) is
        caught here instead of silently escaping the contract.
        """
        exported_exceptions = [
            obj
            for name in ts.__all__
            if isinstance(obj := getattr(ts, name), type) and issubclass(obj, BaseException)
        ]
        # SchedulerError itself is the base; every other exported exception is a
        # strict subclass of it.
        assert SchedulerError in exported_exceptions
        for exc in exported_exceptions:
            assert issubclass(exc, SchedulerError), (
                f"{exc.__name__} is exported but does not subclass SchedulerError; "
                "it would escape `except SchedulerError`."
            )


class TestDegenerateInputContract:
    """Empty-project / runs<1 raise the documented InvalidScheduleInput (#1353)."""

    def test_schedule_empty_project_raises_invalid_schedule_input(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="at least one task"):
            schedule(_empty_project())

    def test_monte_carlo_empty_project_raises_invalid_schedule_input(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="at least one task"):
            monte_carlo(_empty_project(), runs=10)

    def test_monte_carlo_runs_below_one_raises_invalid_schedule_input(self) -> None:
        with pytest.raises(InvalidScheduleInput, match="positive integer"):
            monte_carlo(_one_task_project(), runs=0)

    def test_degenerate_input_is_catchable_as_scheduler_error(self) -> None:
        # A consumer can now catch any scheduler-originated failure with one type.
        with pytest.raises(SchedulerError):
            schedule(_empty_project())


class TestDataclassKeywordOnlyContract:
    """Every exported dataclass is constructed by keyword only (#3788).

    A positional constructor makes declaration order a permanent public
    contract, and dataclasses do no runtime type validation, so an insertion
    mid-sequence silently re-binds every later argument (#2836 shifted twelve
    ``Task`` fields with no ``TypeError``). Keyword-only construction removes the
    failure mode, so new fields may be declared wherever they read best.

    The check reads the generated ``__init__`` signature rather than the
    ``kw_only`` flag so it also covers ``MonteCarloResult``, which writes its own
    ``__init__`` (``init=False``).
    """

    @staticmethod
    def _exported() -> list[type]:
        return sorted(
            (
                obj
                for name in ts.__all__
                if dataclasses.is_dataclass(obj := getattr(ts, name)) and isinstance(obj, type)
            ),
            key=lambda c: c.__name__,
        )

    def test_the_export_scan_finds_the_dataclasses(self) -> None:
        # Guards the guard: an empty scan would make the parametrized-free
        # assertion below vacuously true.
        assert {"Task", "Project", "Calendar", "MonteCarloResult"} <= {
            c.__name__ for c in self._exported()
        }

    def test_every_exported_dataclass_init_is_keyword_only(self) -> None:
        import inspect

        offenders = {
            cls.__name__: [
                p.name
                for p in inspect.signature(cls).parameters.values()
                if p.kind is not inspect.Parameter.KEYWORD_ONLY
            ]
            for cls in self._exported()
        }
        offenders = {k: v for k, v in offenders.items() if v}
        assert not offenders, (
            "Exported dataclasses must be keyword-only (`@dataclass(kw_only=True)`, or a "
            f"leading `*` in a hand-written __init__): {offenders}"
        )

    def test_positional_construction_raises_type_error(self) -> None:
        # Negative control: the exact shape a pre-#3788 consumer wrote.
        with pytest.raises(TypeError, match="positional"):
            Task("t1", "Build", timedelta(days=5))  # type: ignore[misc]
        with pytest.raises(TypeError, match="positional"):
            Project("p", "P", date(2026, 1, 5))  # type: ignore[misc]
        with pytest.raises(TypeError, match="positional"):
            ts.MonteCarloResult("p", 3, date(2026, 1, 5))  # type: ignore[misc]

    def test_keyword_construction_schedules(self) -> None:
        task = Task(id="t1", name="Build", duration=timedelta(days=5))
        result = schedule(Project(id="p", name="P", start_date=date(2026, 1, 5), tasks=[task]))
        assert result.tasks[0].id == "t1"


class TestEnumCasingContract:
    """Frozen value casing — round-tripped to disk by PyPI consumers (#1355)."""

    def test_dependency_type_values_are_uppercase_acronyms(self) -> None:
        assert {m.value for m in DependencyType} == {"FS", "FF", "SS", "SF"}
        for m in DependencyType:
            assert m.value == m.name  # acronym: value == (uppercase) name

    def test_delivery_mode_values_are_lowercase_words(self) -> None:
        assert {m.value for m in DeliveryMode} == {"waterfall", "scrum"}
        for m in DeliveryMode:
            assert m.value == m.name.lower()


class TestDerivationVocabulary:
    """The published derivation enums (#4291). Removing or renaming a value breaks consumers."""

    def test_contribution_kind_values_are_frozen(self) -> None:
        assert {m.value for m in ts.ContributionKind} == {
            "project_start",
            "data_date",
            "planned_start_snet",
            "actual_start",
            "actual_finish",
            "predecessor_fs",
            "predecessor_ss",
            "predecessor_ff",
            "predecessor_sf",
            "project_finish",
            "deadline",
            "successor_fs",
            "successor_ss",
            "successor_ff",
            "successor_sf",
            "early_start",
            "early_finish",
            "late_start",
            "successor_free_slack",
            "total_float",
            "duration_from_early_start",
            "early_finish_pullback",
            "duration_from_late_finish",
            "duration_from_late_start",
            "late_window_floor",
            "full_duration_backoff",
        }
        for m in ts.ContributionKind:
            assert m.value == m.name.lower()

    def test_every_contribution_kind_has_an_emission_site(self) -> None:
        # Read the module's file, not derive_value.__code__.co_filename: mutmut
        # wraps mutated functions, so under mutation testing the function's code
        # object lives in another file and the stats pass dies here.
        source = Path(importlib.import_module("trueppm_scheduler.derive").__file__).read_text()
        unused = [m.name for m in ts.ContributionKind if f"ContributionKind.{m.name}" not in source]
        assert not unused

    def test_derivation_pass_values_are_frozen(self) -> None:
        assert {m.value for m in ts.DerivationPass} == {"forward", "backward", "float"}

    def test_enums_stay_string_compatible_and_serialize_as_plain_str(self) -> None:
        project = Project(
            id="p",
            name="P",
            start_date=date(2026, 1, 5),
            tasks=[
                Task(id="A", name="A", duration=timedelta(days=1)),
                Task(id="B", name="B", duration=timedelta(days=1)),
            ],
            dependencies=[
                ts.Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)
            ],
        )
        d = ts.derive_value(project, "B", "early_start")
        assert d.quantity == "early_start" and d.pass_ == "forward"
        assert d.binding is not None
        assert d.binding.kind == "predecessor_fs" and d.binding.dep_type == "FS"
        edge = schedule(project).driving_edges[0]
        assert edge.dep_type is DependencyType.FS and edge.dep_type == "FS"
        payload = d.to_dict()
        binding = payload["binding"]
        for value in (
            payload["quantity"],
            payload["pass"],
            binding["kind"],
            binding["dep_type"],
            edge.to_dict()["dep_type"],
        ):
            assert type(value) is str


class TestSerializationDocstrings:
    """The PyPI (de)serialization contract is documented (#1353)."""

    @pytest.mark.parametrize(
        ("cls", "method"),
        [
            (ts.DateRange, "to_dict"),
            (ts.DateRange, "from_dict"),
            (ts.Task, "to_dict"),
            (ts.Task, "from_dict"),
            (ts.Dependency, "to_dict"),
            (ts.Dependency, "from_dict"),
            (ts.Calendar, "to_dict"),
            (ts.Calendar, "from_dict"),
            (ts.Project, "to_dict"),
            (ts.Project, "from_dict"),
            (ts.Project, "to_json"),
            (ts.Project, "from_json"),
        ],
    )
    def test_serialization_methods_have_docstrings(self, cls: type, method: str) -> None:
        doc = getattr(cls, method).__doc__
        assert doc is not None and doc.strip(), f"{cls.__name__}.{method} lacks a docstring"

    def test_every_public_method_on_every_exported_class_has_a_docstring(self) -> None:
        """Discovery, not a list — the list above is why eight of them were missed.

        CLAUDE.md requires a docstring on every exported function/class in
        ``packages/scheduler`` because it is a pip package, and the parametrized
        list above enforced that for the twelve (de)serialization methods someone
        thought to enumerate. Meanwhile ``to_dict()`` on ``ScheduleResult``,
        ``MonteCarloResult``, ``TaskSensitivity``, ``DrivingEdge``, ``CycleCheck``,
        ``Derivation`` and ``DerivationContribution`` — and ``Calendar``'s
        ``is_working_day()``, the predicate the whole engine rests on — shipped
        undocumented, because a hand-maintained list only covers what was already
        remembered.

        This walks ``__all__`` instead, so a new export is covered the moment it is
        added rather than the moment someone adds it here too (#2837).
        """
        undocumented: list[str] = []
        for name in ts.__all__:
            obj = getattr(ts, name)
            if isinstance(obj, type):
                if not (obj.__doc__ or "").strip():
                    undocumented.append(f"{name} (class)")
                for attr, member in vars(obj).items():
                    if attr.startswith("_") or not callable(member):
                        continue
                    if _is_mutmut_trampoline_member(attr):
                        continue
                    if not (getattr(member, "__doc__", None) or "").strip():
                        undocumented.append(f"{name}.{attr}()")
            elif callable(obj) and not (obj.__doc__ or "").strip():
                undocumented.append(f"{name}()")

        assert not undocumented, (
            "These exported names have no docstring, and this package's README "
            "defines the public API as exactly the __all__ surface:\n  "
            + "\n  ".join(sorted(undocumented))
        )

    @pytest.mark.parametrize(
        "cls",
        [ts.MonteCarloResult, ts.CyclicDependencyError],
    )
    def test_documented_constructor_has_a_docstring(self, cls: type) -> None:
        """``__init__`` is skipped by the ``_``-prefix filter above, yet it IS the API.

        ``MonteCarloResult.__init__`` takes eleven parameters and a hand-written
        dual-form contract (legacy ``p50``/``p80``/``p95`` or ``percentiles=``), so
        it must say so (#4735). ruff ``D107`` guards the source tree; this guards
        the runtime object.
        """
        init = vars(cls)["__init__"]
        assert (init.__doc__ or "").strip(), f"{cls.__name__}.__init__ lacks a docstring"

    @pytest.mark.parametrize(
        ("name", "expected"),
        [
            # The exact members that broke the stats pass under mutmut 3.8.0.
            ("xǁDateRangeǁ__post_init____mutmut_orig", True),
            ("xǁDateRangeǁ__post_init____mutmut_3", True),
            ("xǁTaskǁto_dict__mutmut_12", True),
            ("x_derive_value__mutmut_1", True),
            # Real public members must stay visible to the docstring walk above.
            ("to_dict", False),
            ("from_json", False),
            ("is_working_day", False),
            ("x_offset", False),
            ("xǁ", False),
            ("mutmut_orig", False),
        ],
    )
    def test_trampoline_filter_matches_only_mutmut_members(self, name: str, expected: bool) -> None:
        """Both bounds: the filter must not widen into hiding a real undocumented method."""
        assert _is_mutmut_trampoline_member(name) is expected


class TestReleaseMetadataConsistency:
    """The release-notes step is manual and had no gate at all (#2837).

    Three surfaces describe the same release — ``pyproject.toml``'s ``version`` and
    trove classifier, the top ``CHANGELOG.md`` heading, and the README's stated
    maturity — and nothing compared them. All three had drifted at once: the
    version said ``0.4.0b1`` while every 0.4 change still sat under
    ``## [Unreleased]``, and the README claimed ``3 - Alpha`` while the classifier
    PyPI actually renders said ``4 - Beta``.

    The wheel force-includes ``CHANGELOG.md``, and the README *is* the PyPI
    long-description, so both are consumer-facing artifacts rather than internal
    notes. That is what makes a mismatch a shipped defect.

    The two version/changelog tests below are scoped to *tagged* versions only.
    ``pyproject.toml``'s version is routinely bumped ahead of the actual tag as
    prep work (see ``scripts/rotate-scheduler-changelog.sh``), and that script
    deliberately leaves the dated section uncut — and everything under
    ``[Unreleased]`` — until ``release.sh`` rotates it at tag time. Asserting the
    match unconditionally would fail for the entire prep window on every release,
    which is what broke #2605's fix (a hand-written dated heading, added to quiet
    this exact assertion ahead of the tag). Gating on tag existence mirrors that
    script's own idempotency check and keeps the real invariant — no untagged
    version ships with mismatched release notes — without demanding the
    changelog be cut before the tag exists to create it.
    """

    @staticmethod
    def _pkg_root() -> Path:
        return Path(__file__).resolve().parents[1]

    @classmethod
    def _pyproject(cls) -> dict[str, Any]:
        return tomllib.loads((cls._pkg_root() / "pyproject.toml").read_text())

    @classmethod
    def _tag_exists(cls, version: str) -> bool:
        tag = f"scheduler-v{version}"
        try:
            result = subprocess.run(
                ["git", "rev-parse", "--verify", "--quiet", f"refs/tags/{tag}"],
                capture_output=True,
                cwd=cls._pkg_root(),
            )
        except FileNotFoundError:
            # No git binary (the wheel smoke run in the slim CI image, where the
            # tests execute outside any checkout). Without tag data the tagged-only
            # assertions cannot apply, so treat the version as untagged and skip.
            return False
        return result.returncode == 0

    def _citation(self) -> str:
        path = self._pkg_root() / "CITATION.cff"
        if not path.exists():
            pytest.skip("CITATION.cff is not shipped outside a checkout")
        return path.read_text()

    def test_citation_version_matches_pyproject(self) -> None:
        """CITATION.cff is what 'Cite this repository' renders and Zenodo archives (#3857)."""
        version = self._pyproject()["project"]["version"]
        m = re.search(r"^version:\s*(\S+)\s*$", self._citation(), flags=re.MULTILINE)
        assert m, "CITATION.cff has no top-level 'version:'"
        assert m.group(1) == version, (
            f"CITATION.cff says {m.group(1)} but pyproject declares {version}; "
            f"scripts/release.sh bumps both at the release cut."
        )

    def test_citation_date_released_matches_the_changelog_section(self) -> None:
        version = self._pyproject()["project"]["version"]
        changelog = (self._pkg_root() / "CHANGELOG.md").read_text()
        heading = re.search(
            rf"^## \[{re.escape(version)}\] - (\d{{4}}-\d{{2}}-\d{{2}})",
            changelog,
            flags=re.MULTILINE,
        )
        if heading is None:
            pytest.skip(f"CHANGELOG.md has no dated section for {version} yet (untagged)")
        m = re.search(r"^date-released:\s*(\S+)\s*$", self._citation(), flags=re.MULTILINE)
        assert m, "CITATION.cff has no top-level 'date-released:'"
        assert m.group(1) == heading.group(1), (
            f"CITATION.cff date-released {m.group(1)} != CHANGELOG {version} date "
            f"{heading.group(1)}."
        )

    def test_scholarly_metadata_carries_no_placeholder_orcid_or_doi(self) -> None:
        """A syntactically valid fake ORCID/DOI is consumed by tooling as if real (#3857)."""
        found = False
        for name in ("CITATION.cff", "paper.md"):
            path = self._pkg_root() / name
            if not path.exists():
                continue
            found = True
            text = path.read_text()
            assert "0000-0000-0000-0000" not in text, f"{name} carries a placeholder ORCID"
            assert "zenodo.0000000" not in text, f"{name} carries a placeholder DOI"
        if not found:
            pytest.skip("scholarly metadata files are not present outside a checkout")

    def test_the_declared_version_has_a_changelog_section(self) -> None:
        version = self._pyproject()["project"]["version"]
        if not self._tag_exists(version):
            pytest.skip(
                f"scheduler-v{version} is not tagged yet — release.sh cuts the dated "
                f"CHANGELOG section at tag time, not before."
            )
        changelog = (self._pkg_root() / "CHANGELOG.md").read_text()
        assert f"## [{version}]" in changelog, (
            f"pyproject declares version {version}, and scheduler-v{version} is "
            f"tagged, but CHANGELOG.md has no '## [{version}]' section. The wheel "
            f"force-includes the changelog, so it is the only migration note an "
            f"upgrader gets — release.sh should have cut this section at tag time."
        )

    def test_the_changelog_top_section_is_unreleased_or_the_declared_version(self) -> None:
        """The newest version heading must be the one being shipped, once tagged.

        Catches the inverse drift: a section cut for a version that was then bumped
        past, leaving the changelog describing a release that never existed.
        """
        version = self._pyproject()["project"]["version"]
        if not self._tag_exists(version):
            pytest.skip(
                f"scheduler-v{version} is not tagged yet — the changelog legitimately "
                f"still describes the last tagged release until release.sh rotates it."
            )
        changelog = (self._pkg_root() / "CHANGELOG.md").read_text()
        headings = re.findall(r"^## \[([^\]]+)\]", changelog, flags=re.MULTILINE)
        assert headings, "CHANGELOG.md has no version headings"
        newest = next(h for h in headings if h != "Unreleased")
        assert newest == version, (
            f"The newest CHANGELOG version section is [{newest}] but pyproject declares {version}."
        )

    def test_the_readme_maturity_matches_the_trove_classifier(self) -> None:
        """The README is the long-description PyPI renders next to the classifier."""
        classifiers = self._pyproject()["project"]["classifiers"]
        declared = next(c for c in classifiers if c.startswith("Development Status ::"))
        stage = declared.split("::")[-1].strip()  # e.g. "4 - Beta"
        readme = (self._pkg_root() / "README.md").read_text()

        assert f"`Development Status :: {stage}`" in readme, (
            f"pyproject declares '{declared}' but README.md does not state it. PyPI "
            f"renders the README beside the classifier badge, so a mismatch puts the "
            f"two maturity claims side by side on the project page."
        )
        other_stages = {"3 - Alpha", "4 - Beta", "5 - Production/Stable"} - {stage}
        for wrong in other_stages:
            assert f"Development Status :: {wrong}" not in readme, (
                f"README.md still claims 'Development Status :: {wrong}' while the "
                f"classifier says '{stage}'."
            )

    def test_the_readme_does_not_claim_pypi_holds_only_pre_releases_once_final(self) -> None:
        """A final ``version`` makes "PyPI holds only pre-releases" a false claim (#4721).

        The README is the PyPI long description, and its pip-resolution paragraph
        described the pre-release-only state long after 0.4.0 final shipped, so it
        explained the opposite of what pip does. The wording must not depend on the
        release state; this fails if the state-dependent phrasing returns while the
        declared version has no pre-release segment.
        """
        version = self._pyproject()["project"]["version"]
        if re.search(r"(a|b|rc|\.dev|\.post)\d*", version):
            pytest.skip(f"{version} is itself a pre-release; the claim may be true.")
        readme = " ".join((self._pkg_root() / "README.md").read_text().split())
        for phrase in ("only pre-releases", "no version has reached final"):
            assert phrase not in readme, (
                f"README.md says '{phrase}' but pyproject declares final version "
                f"{version}. Describe pip's rule (--pre, or no final satisfies the "
                f"requirement) without tying it to the current release state."
            )

    def test_the_readmes_pinned_version_example_is_the_declared_version(self) -> None:
        """``trueppm-scheduler==X`` in the README must be installable and current."""
        version = self._pyproject()["project"]["version"]
        readme = (self._pkg_root() / "README.md").read_text()
        pins = set(re.findall(r"trueppm-scheduler==([0-9][^\s`\)]*)", readme))
        assert pins, "README.md shows no `trueppm-scheduler==<version>` pin example"
        assert pins == {version}, (
            f"README.md pins {sorted(pins)} but pyproject declares {version} — the "
            f"copy-paste install line would give the reader the wrong release."
        )

    def test_scholarly_metadata_does_not_call_lag_working_time(self) -> None:
        """Lag is calendar days snapped forward, not working time (#4722, #2534).

        ``.zenodo.json`` is published verbatim by a Zenodo archive action and
        ``paper.md`` is the JOSS submission, so a wrong lag claim becomes a
        permanent record. The library guide (``embedding/scheduler-guide.md`` on the
        docs site) is the oracle for the real rule.
        """
        forbidden = (
            "working-time lag",
            "working time lag",
            "calendar-aware lag",
            "calendar-aware working-time lag",
            "rather than raw calendar days",
            "deterministic for a fixed seed",
        )
        present = [
            n
            for n in (".zenodo.json", "paper.md", "CITATION.cff", "PUBLISHING.md")
            if (self._pkg_root() / n).exists()
        ]
        if not present:
            # The wheel smoke run executes outside a checkout, where these
            # repo-level metadata files are not shipped.
            pytest.skip("scholarly metadata files are not present outside a checkout")
        for name in present:
            text = " ".join((self._pkg_root() / name).read_text().lower().split())
            for phrase in forbidden:
                assert phrase not in text, (
                    f"{name} contains '{phrase}'. Lag is counted in calendar days and "
                    f"only the resulting date is snapped to a working day (see "
                    f"'Duration and lag are counted in different units' in "
                    f"embedding/scheduler-guide.md); seeded runs are reproducible only "
                    f"on the same numpy and scheduler versions."
                )


def _exported_dataclasses() -> list[type]:
    return [
        obj
        for name in ts.__all__
        if dataclasses.is_dataclass(obj := getattr(ts, name)) and isinstance(obj, type)
    ]


def test_exported_dataclasses_document_every_field_under_attributes() -> None:
    """Each exported dataclass has a Google ``Attributes:`` section naming every field (#4471).

    The field contract used to live in ``#`` source comments that ``help()``, IDE
    hovers and generated API references cannot see. Private (``_``-prefixed)
    fields are internal caches and are exempt.
    """
    exported = _exported_dataclasses()
    assert len(exported) >= 13  # guards against the discovery silently matching nothing
    problems: list[str] = []
    for cls in exported:
        doc = cls.__doc__ or ""
        _, sep, section = doc.partition("Attributes:")
        if not sep:
            problems.append(f"{cls.__name__}: no Attributes: section")
            continue
        for f in dataclasses.fields(cls):
            if f.name.startswith("_"):
                continue
            if not re.search(rf"^\s+{re.escape(f.name)}: ", section, re.MULTILINE):
                problems.append(f"{cls.__name__}.{f.name}: not documented under Attributes:")
    assert not problems, "\n".join(problems)


# Exported for request-scoped embedders, but counted in the implementation's own
# units, so they are held out of the 1.x signature freeze (#4472). Each pair is
# (monte_carlo parameter, its default constant).
_PROVISIONAL_MC_CEILINGS = (
    ("max_lag_delta_cells", "MAX_LAG_DELTA_CELLS"),
    ("max_index_cells", "MAX_INDEX_CELLS"),
)


@pytest.mark.parametrize(("param", "constant"), _PROVISIONAL_MC_CEILINGS)
def test_implementation_unit_ceilings_are_declared_provisional(param: str, constant: str) -> None:
    """A ceiling counted in implementation cells says it is provisional where callers read it.

    Locking ``max_lag_delta_cells`` into 1.x would force any Monte Carlo rewrite to
    keep a knob whose meaning is today's table layout. The reference page's API-stability
    section and the parameter's own docstring entry both have to say so, and the
    constant must still be the parameter's default, so the pair moves together.
    """
    import inspect

    assert inspect.signature(monte_carlo).parameters[param].default == getattr(ts, constant)
    # Indentation-agnostic: Python 3.13+ strips a docstring's common indent at compile
    # time, so the built wheel's __doc__ is not indented like the source.
    doc = monte_carlo.__doc__ or ""
    start = re.search(rf"^( +){param}:", doc, re.MULTILINE)
    assert start, f"monte_carlo's docstring has no {param} entry"
    next_entry = re.compile(rf"^{start.group(1)}\w+:", re.MULTILINE).search(doc, start.end())
    entry = doc[start.start() : next_entry.start() if next_entry else len(doc)]
    assert "Provisional" in entry, f"monte_carlo's {param} entry does not say it is provisional"

    # The API-stability section lives on the docs site since #5490; a standalone
    # package tree has no website, so only the docstring half is checked there.
    page = next(
        (
            candidate
            for parent in Path(__file__).resolve().parents
            if (
                candidate := parent / "website/src/content/docs/embedding/scheduler-reference.md"
            ).is_file()
        ),
        None,
    )
    if page is None:
        pytest.skip("website docs tree is not present (standalone scheduler package)")
    reference = page.read_text()
    stability = reference[reference.index("## API stability and versioning") :]
    stability = stability[: stability.index("\n### ")]
    flat = " ".join(stability.split())
    assert "provisional" in flat.lower()
    for name in (f"`monte_carlo({param}=…)`", f"`{constant}`"):
        assert name in flat, f"API-stability section does not name {name} as provisional"
