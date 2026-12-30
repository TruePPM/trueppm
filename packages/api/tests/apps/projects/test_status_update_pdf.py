"""The one-page status-update PDF and the anonymous share read it pairs with (#4805).

PDF: members only, Letter and A4, drawn from the frozen snapshot, one page for the
longest allowed content, refused when the row no longer matches its seal. Share:
the anonymous read serves the frozen projection, and an unknown or expired token is
the same 404 (no enumeration oracle). Revoked tokens are covered in
``test_status_updates.py``.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import zlib
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import share_services, status_update_pdf, status_update_services
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Project,
    Risk,
    StatusUpdate,
    Task,
)
from trueppm_api.apps.scheduling.models import MonteCarloRun

User = get_user_model()


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Riverside",
        code="RIV",
        start_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
        public_sharing=True,
    )


def _member(project: Project, username: str, role: int) -> Any:
    user = User.objects.create_user(username=username, password="pw", first_name="Pat")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def pm_client(project: Project) -> APIClient:
    return _client(_member(project, "pm", Role.ADMIN))


def _post(client: APIClient, project: Project, narrative: str = "Vendor slipped.") -> Any:
    resp = client.post(
        f"/api/v1/projects/{project.pk}/status-updates/",
        {"rag": "amber", "narrative": narrative},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    return resp.json()


def _pdf_url(project: Project, update_id: Any, size: str | None = None) -> str:
    url = f"/api/v1/projects/{project.pk}/status-updates/{update_id}/pdf/"
    return f"{url}?size={size}" if size else url


def _pages(pdf: bytes) -> int:
    return len(re.findall(rb"/Type /Page\b(?!s)", pdf))


def _media_box(pdf: bytes) -> tuple[float, float]:
    m = re.search(rb"/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]", pdf)
    assert m is not None
    return float(m.group(1)), float(m.group(2))


def _text(pdf: bytes) -> bytes:
    m = re.search(rb"stream\n(.*?)\nendstream", pdf, re.S)
    assert m is not None
    return zlib.decompress(m.group(1))


# --- The endpoint --------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("size", "box"), [("letter", (612.0, 792.0)), ("a4", (595.28, 841.89)), (None, (612.0, 792.0))]
)
def test_pdf_is_one_page_in_each_size(
    project: Project, pm_client: APIClient, size: str | None, box: tuple[float, float]
) -> None:
    created = _post(pm_client, project)
    resp = pm_client.get(_pdf_url(project, created["id"], size))
    assert resp.status_code == 200
    assert resp["Content-Type"] == "application/pdf"
    assert resp["Cache-Control"] == "private, no-store"
    assert resp["Content-Disposition"].startswith('attachment; filename="RIV-status-update-1-')
    body = resp.content
    assert body.startswith(b"%PDF-1.4")
    assert _pages(body) == 1
    assert _media_box(body) == box
    assert b"/JavaScript" not in body and b"/Annots" not in body and b"/URI" not in body


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("role", "expected"),
    [
        (Role.VIEWER, 200),
        (Role.MEMBER, 200),
        (Role.SCHEDULER, 200),
        (Role.ADMIN, 200),
        (Role.OWNER, 200),
    ],
)
def test_every_member_can_download(
    project: Project, pm_client: APIClient, role: int, expected: int
) -> None:
    created = _post(pm_client, project)
    reader = _client(_member(project, f"r{role}", role))
    assert reader.get(_pdf_url(project, created["id"])).status_code == expected


@pytest.mark.django_db
def test_non_member_and_anonymous_are_refused(project: Project, pm_client: APIClient) -> None:
    created = _post(pm_client, project)
    stranger = _client(User.objects.create_user(username="stranger"))
    assert stranger.get(_pdf_url(project, created["id"])).status_code in (403, 404)
    assert APIClient().get(_pdf_url(project, created["id"])).status_code == 401


@pytest.mark.django_db
def test_update_of_another_project_is_404(project: Project, pm_client: APIClient) -> None:
    created = _post(pm_client, project)
    other = Project.objects.create(name="Other", start_date=date(2026, 1, 5))
    ProjectMembership.objects.create(
        project=other, user=User.objects.get(username="pm"), role=Role.ADMIN
    )
    assert pm_client.get(_pdf_url(other, created["id"])).status_code == 404


@pytest.mark.django_db
def test_unknown_size_is_400(project: Project, pm_client: APIClient) -> None:
    created = _post(pm_client, project)
    resp = pm_client.get(_pdf_url(project, created["id"], "legal"))
    assert resp.status_code == 400
    assert "size" in resp.json()


@pytest.mark.django_db
def test_pdf_prints_the_frozen_snapshot_not_the_live_plan(
    project: Project, pm_client: APIClient
) -> None:
    gate = Task.objects.create(
        project=project,
        name="Gate A",
        duration=0,
        is_milestone=True,
        early_start=date(2026, 3, 2),
        early_finish=date(2026, 3, 2),
    )
    created = _post(pm_client, project)
    Task.objects.filter(pk=gate.pk).update(early_finish=date(2026, 4, 1), name="Renamed")
    text = _text(pm_client.get(_pdf_url(project, created["id"])).content)
    assert b"(Gate A)" in text
    assert b"Mar 2, 2026" in text
    assert b"Renamed" not in text
    assert b"Apr 1, 2026" not in text


@pytest.mark.django_db
def test_tampered_row_is_not_printed(project: Project, pm_client: APIClient) -> None:
    created = _post(pm_client, project)
    with connection.cursor() as cur:
        cur.execute(
            "UPDATE projects_statusupdate SET narrative = 'Rewritten' WHERE id = %s",
            [created["id"]],
        )
    resp = pm_client.get(_pdf_url(project, created["id"]))
    assert resp.status_code == 409


@pytest.mark.django_db
def test_pdf_is_cached_per_update_and_follows_a_rename(
    project: Project, pm_client: APIClient
) -> None:
    created = _post(pm_client, project)
    first = pm_client.get(_pdf_url(project, created["id"])).content
    assert pm_client.get(_pdf_url(project, created["id"])).content == first
    Project.objects.filter(pk=project.pk).update(name="Riverside Phase 2")
    renamed = pm_client.get(_pdf_url(project, created["id"])).content
    assert b"Riverside Phase 2" in _text(renamed)


@pytest.mark.django_db
def test_mcp_read_token_can_download(project: Project, pm_client: APIClient, settings: Any) -> None:
    settings.TRUEPPM_MCP_ENABLED = True
    created = _post(pm_client, project)
    owner = User.objects.get(username="pm")
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="reader",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_MCP_READ],
        expires_at=timezone.now() + timedelta(days=30),
    )
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    resp = agent.get(_pdf_url(project, created["id"]))
    assert resp.status_code == 200
    assert resp.content.startswith(b"%PDF-1.4")


# --- One page for the longest allowed content --------------------------------------


def _longest_facts() -> status_update_pdf.PdfFacts:
    def metric(value: Any) -> dict[str, Any]:
        return {
            "value": value,
            "as_of": "2026-11-25T12:00:00+00:00",
            "definition": "A long definition sentence that wraps across the page. " * 12,
        }

    long = "W" * 200
    snapshot = {
        "as_of": "2026-11-25T12:00:00+00:00",
        "previous_seq": 41,
        "forecast": {
            "p50": metric("2027-01-04"),
            "p80": metric("2027-02-15"),
            "cpm_finish": metric("2027-01-11"),
            "baseline_finish": "2026-12-20",
            "baseline_finish_variance_days": metric(-12),
        },
        "milestones": [
            {
                "task_id": str(i),
                "name": long,
                "cpm_finish": "2027-01-01",
                "baseline_finish": "2026-12-01",
                "variance_days": 22,
            }
            for i in range(50)
        ],
        "milestones_truncated": True,
        "counts": {
            "completed_since_previous": metric(999),
            "slipped_since_previous": metric(50),
        },
        "risks": [
            {"title": long, "probability": 5, "impact": 5, "severity": 25, "owner": long}
            for _ in range(3)
        ],
        "decisions": [{"title": long, "due_date": "2027-01-01", "owner": long} for _ in range(10)],
    }
    return status_update_pdf.PdfFacts(
        project_name=long,
        project_code="ABCDEFGHIJ",
        seq=42,
        rag="red",
        narrative="",
        posted_at="2026-11-25T12:00:00+00:00",
        author=long,
        computed_health="critical",
        snapshot=snapshot,
    )


#: The narrative is the only text drawn in regular 10pt ink.
_NARRATIVE_OP = re.compile(
    rb"/F1 10\.00 Tf 0\.110 0\.120 0\.140 rg [\d.]+ [\d.]+ Td \((.*?)\) Tj ET"
)


def _drawn_narrative(text: bytes) -> str:
    """Every character the page drew for the narrative, in order, without whitespace."""
    drawn = [
        re.sub(rb"\\(.)", rb"\1", m.group(1)).decode("latin-1")
        for m in _NARRATIVE_OP.finditer(text)
    ]
    return "".join("".join(drawn).split())


def _widest_lines(chars: int) -> str:
    """Lines of '@' (the widest glyph) just too wide for two to share a run-in line."""
    return (("@" * 25 + "\n") * 30)[:chars]


@pytest.mark.parametrize("size", ["letter", "a4"])
@pytest.mark.parametrize(
    "narrative",
    [
        ("Wide words like MMMMMMMM make the longest wrap. " * 13)[:600],
        "a\n" * 300,  # the most lines 600 characters can ask for
        "a\n\n" * 200,  # the most lines and paragraph gaps
        "W" * 600,  # one unbroken word
        "@" * 600,  # the widest glyph, unbroken
        _widest_lines(600),
    ],
    ids=["wide-words", "300-lines", "200-paragraphs", "600-W", "600-at", "widest-lines"],
)
def test_longest_content_fits_one_page(size: str, narrative: str) -> None:
    """Any legal narrative prints in full, with every list at its longest, on one page."""
    assert len(narrative) <= 600
    facts = _longest_facts()
    facts = status_update_pdf.PdfFacts(**{**facts.__dict__, "narrative": narrative})
    page = status_update_pdf.layout_status_update(facts, size)
    width, height = status_update_pdf.PAGE_SIZES[size]
    # The definitions must overrun the footer cap, or the worst case is not tested.
    definition = facts.snapshot["forecast"]["p80"]["definition"]
    inner = width - 2 * status_update_pdf.MARGIN
    assert (
        len(status_update_pdf.wrap(f"P80: {definition}", inner, 7))
        > status_update_pdf.MAX_FOOTER_PARAGRAPH_LINES
    )
    assert page.body_bottom < page.footer_top, "body runs into the footer"
    assert page.lowest <= height - status_update_pdf.MARGIN + 10
    pdf = status_update_pdf.render_pdf(facts, size)
    assert _pages(pdf) == 1
    # Every character of the narrative is on the page; a run-in narrative adds only
    # the break marks.
    drawn = _drawn_narrative(_text(pdf))
    assert drawn.replace("/", "") == "".join(narrative.split())


def test_run_in_only_when_the_line_breaks_cannot_fit() -> None:
    facts = status_update_pdf.PdfFacts(**{**_longest_facts().__dict__, "narrative": "a\n" * 300})
    text = _text(status_update_pdf.render_pdf(facts, "letter"))
    assert b"(a / a / a" in text
    fits = status_update_pdf.PdfFacts(**{**facts.__dict__, "narrative": TWENTY_BULLETS})
    assert b" / " not in b"".join(
        m.group(1) for m in _NARRATIVE_OP.finditer(_text(status_update_pdf.render_pdf(fits, "a4")))
    )
    assert status_update_pdf.run_in("one\r\n\n  two \nthree") == "one / two / three"


#: Twenty bulleted lines of 29 characters each (579 characters with the breaks): legal,
#: and taller than the narrative's share of the page while every list is full.
TWENTY_BULLETS = "\n".join(f"- Bullet {i:02d} of the update xxxx"[:29] for i in range(20))


@pytest.mark.parametrize("size", ["letter", "a4"])
def test_a_many_line_narrative_prints_in_full_and_lists_give_way(size: str) -> None:
    assert len(TWENTY_BULLETS) <= 600
    assert all(len(ln) == 29 for ln in TWENTY_BULLETS.split("\n"))
    facts = status_update_pdf.PdfFacts(**{**_longest_facts().__dict__, "narrative": TWENTY_BULLETS})
    page = status_update_pdf.layout_status_update(facts, size)
    assert page.body_bottom < page.footer_top, "body runs into the footer"
    text = _text(status_update_pdf.render_pdf(facts, size))
    for line in TWENTY_BULLETS.split("\n"):
        assert status_update_pdf._pdf_string(line) + b" Tj" in text, line
    # The milestone rows gave way first, and their count line still names them all.
    assert b"(50+ milestones in TruePPM)" in text or b"more milestones in TruePPM" in text


# --- The optional phase section (#5610) ----------------------------------------------


def _phase_row(i: int, **over: Any) -> dict[str, Any]:
    return {
        "task_id": str(i),
        "short_id": f"T{i}",
        "name": f"Phase {i}",
        "cpm_start": "2026-03-02",
        "cpm_finish": "2026-04-17",
        "cpm_finish_at_day_start": False,
        "baseline_start": "2026-03-02",
        "baseline_finish": "2026-04-10",
        "baseline_finish_at_day_start": False,
        "variance_days": 5,
        "variance_reason": None,
        **over,
    }


def _with_phases(
    rows: list[dict[str, Any]] | None, *, show: bool = True, **over: Any
) -> status_update_pdf.PdfFacts:
    """The longest facts with ``rows`` as the snapshot's phases (None: never recorded)."""
    base = _longest_facts()
    snapshot = dict(base.snapshot)
    if rows is not None:
        snapshot |= {"phases": rows, "phases_truncated": len(rows) >= 50}
    return status_update_pdf.PdfFacts(
        **{**base.__dict__, "snapshot": snapshot, "show_phases": show, **over}
    )


@pytest.mark.parametrize("size", ["letter", "a4"])
@pytest.mark.parametrize(
    "narrative",
    [
        "",
        ("Wide words like MMMMMMMM make the longest wrap. " * 13)[:600],
        "a\n" * 300,
        "a\n\n" * 200,
        "W" * 600,
        "@" * 600,
        _widest_lines(600),
        TWENTY_BULLETS,
    ],
    ids=["none", "wide", "300-lines", "200-paragraphs", "600-W", "600-at", "widest", "bullets"],
)
def test_longest_content_with_50_phases_fits_one_page(size: str, narrative: str) -> None:
    rows = [_phase_row(i, name="W" * 200) for i in range(50)]
    facts = _with_phases(rows, narrative=narrative)
    page = status_update_pdf.layout_status_update(facts, size)
    assert page.body_bottom < page.footer_top, "body runs into the footer"
    pdf = status_update_pdf.render_pdf(facts, size)
    assert _pages(pdf) == 1
    text = _text(pdf)
    assert b"phases in TruePPM)" in text
    if narrative:
        drawn = _drawn_narrative(text).replace("/", "")
        assert drawn == "".join(narrative.split())


@pytest.mark.parametrize("size", ["letter", "a4"])
def test_phases_flag_off_draws_the_page_as_before(size: str) -> None:
    """Off, the page is byte for byte the one a snapshot without phases draws."""
    rows = [_phase_row(i) for i in range(50)]
    assert status_update_pdf.render_pdf(
        _with_phases(rows, show=False), size
    ) == status_update_pdf.render_pdf(_longest_facts(), size)


def test_milestones_give_way_before_phases() -> None:
    def drawn(narrative: str) -> tuple[bytes, int]:
        facts = _with_phases([_phase_row(i) for i in range(50)], narrative=narrative)
        text = _text(status_update_pdf.render_pdf(facts, "letter"))
        return text, len(re.findall(rb"\(Phase \d+\)", text))

    six_paragraphs = "\n\n".join(["word " * 18 + "end."] * 6)
    text, phases = drawn(six_paragraphs)
    assert phases == status_update_pdf.MAX_PHASE_ROWS
    assert b"(44+ more phases in TruePPM)" in text
    assert b"(47+ more milestones in TruePPM)" in text
    # Taller still: every milestone row is gone before the first phase row is.
    text, phases = drawn(TWENTY_BULLETS)
    assert 0 < phases < status_update_pdf.MAX_PHASE_ROWS
    assert b"(50+ milestones in TruePPM)" in text


def test_phase_rows_print_finish_and_slip_as_text() -> None:
    rows = [
        _phase_row(1),
        _phase_row(2, variance_days=-2),
        _phase_row(3, variance_days=0),
        _phase_row(4, variance_days=None, variance_reason="no_baseline", baseline_start=None),
        _phase_row(5, variance_days=None, variance_reason="not_in_baseline"),
        _phase_row(
            6, variance_days=None, variance_reason="no_cpm_finish", cpm_start=None, cpm_finish=None
        ),
    ]
    page = status_update_pdf.layout_status_update(_with_phases(rows), "letter")
    text = b"\n".join(page.ops)
    for shown in (
        b"(+5d late)",
        b"(-2d early)",
        b"(On commitment)",
        b"(No commitment set)",
        b"(Not in commitment)",
        b"(No computed finish)",
        b"(Apr 17, 2026)",
        b"(Mar 2, 2026)",
    ):
        assert shown in text, shown
    # Five plan bars and five commitment outlines: a span missing an end draws none.
    assert len(re.findall(rb"rg [\d. ]+ re f", text)) == 5
    ink_outline = rb"0\.110 0\.120 0\.140 RG 0\.75 w [\d. ]+ re S"
    assert len(re.findall(ink_outline, text)) == 5


def test_phase_bars_stay_inside_the_track() -> None:
    """A one-day phase at the far end of a long plan is visible and does not overrun."""
    rows = [
        _phase_row(1, cpm_start="2020-01-01", cpm_finish="2030-01-01"),
        _phase_row(2, cpm_start="2030-01-01", cpm_finish="2030-01-01"),
    ]
    page = status_update_pdf.layout_status_update(_with_phases(rows), "letter")
    inner = 612 - 2 * status_update_pdf.MARGIN
    left, right = status_update_pdf.MARGIN + inner * 0.28, status_update_pdf.MARGIN + inner * 0.68
    bars = [
        tuple(float(n) for n in m.groups())
        for m in re.finditer(rb"rg ([\d.]+) [\d.]+ ([\d.]+) [\d.]+ re f", b"\n".join(page.ops))
    ]
    assert len(bars) == 2
    for x, width in bars:
        assert width >= status_update_pdf.MIN_BAR_WIDTH
        assert left - 0.01 <= x and x + width <= right


def test_phases_not_recorded_and_no_phases_read_differently() -> None:
    never = _text(status_update_pdf.render_pdf(_with_phases(None), "letter"))
    assert b"(This update was posted before phases were recorded.)" in never
    empty = _text(status_update_pdf.render_pdf(_with_phases([]), "letter"))
    assert b"(The plan had no phases when this update was posted.)" in empty


@pytest.mark.django_db
def test_phases_are_opt_in_on_the_download_and_never_cross_the_cache(
    project: Project, pm_client: APIClient
) -> None:
    for path, name in (("1", "Design"), ("1.1", "Draft the drawings")):
        Task.objects.create(
            project=project,
            name=name,
            duration=5,
            wbs_path=path,
            early_start=date(2026, 3, 2),
            early_finish=date(2026, 3, 6),
        )
    url = _pdf_url(project, _post(pm_client, project)["id"])
    with_phases = _text(pm_client.get(f"{url}?phases=true").content)
    assert b"(Design)" in with_phases
    assert b"Draft the drawings" not in with_phases
    # Asked for second, so a shared cache entry would leak the phases into it.
    plain = _text(pm_client.get(url).content)
    assert b"(Design)" not in plain and b"(Phases)" not in plain
    assert _text(pm_client.get(f"{url}?phases=false").content) == plain
    assert b"(Design)" in _text(pm_client.get(f"{url}?phases=true&size=a4").content)
    for bad in ("1", "yes", "True", ""):
        resp = pm_client.get(f"{url}?phases={bad}")
        assert resp.status_code == 400, bad
        assert "phases" in resp.json()
    # The header's project summary takes no such parameter.
    summary = pm_client.get(f"/api/v1/projects/{project.pk}/summary/pdf/?phases=true")
    assert summary.status_code == 200
    assert b"(Design)" not in _text(summary.content)


def test_text_is_escaped_and_out_of_range_characters_are_replaced() -> None:
    assert status_update_pdf._pdf_string("a(b)c\\") == b"(a\\(b\\)c\\\\)"
    assert status_update_pdf._pdf_string("Zoë — 中") == b"(Zo\xeb \x97 ?)"


def test_wrap_splits_a_word_wider_than_the_line() -> None:
    lines = status_update_pdf.wrap("W" * 100, 100, 10)
    assert len(lines) > 1
    assert all(status_update_pdf.text_width(ln, 10) <= 100 for ln in lines)


# --- The anonymous share read the web render uses ----------------------------------


@pytest.mark.django_db
def test_anonymous_share_read_and_uniform_404(project: Project, pm_client: APIClient) -> None:
    created = _post(pm_client, project, "First paragraph.\n\nSecond paragraph.")
    minted = pm_client.post(
        f"/api/v1/projects/{project.pk}/share-links/",
        {"content_kind": "status_update", "status_update": created["id"]},
        format="json",
    ).json()
    listed = pm_client.get(f"/api/v1/projects/{project.pk}/share-links/").json()
    assert [(r["content_kind"], r["status_update_seq"]) for r in listed] == [("status_update", 1)]
    anon = APIClient()
    ok = anon.get(f"/api/v1/share/status-update/{minted['token']}/")
    assert ok.status_code == 200
    assert ok.json()["narrative"] == "First paragraph.\n\nSecond paragraph."
    assert ok["Referrer-Policy"] == "no-referrer"

    unknown = anon.get("/api/v1/share/status-update/not-a-real-token/")
    link = share_services.resolve_share_link(minted["token"], "status_update")
    assert link is not None
    link.expires_at = timezone.now() - timedelta(minutes=1)
    link.save(update_fields=["expires_at"])
    expired = anon.get(f"/api/v1/share/status-update/{minted['token']}/")
    assert unknown.status_code == expired.status_code == 404
    assert unknown.json() == expired.json()


# --- The project header's Export action (#1200) ---------------------------------------


def _summary_url(project: Project, size: str | None = None) -> str:
    url = f"/api/v1/projects/{project.pk}/summary/pdf/"
    return f"{url}?size={size}" if size else url


@pytest.mark.django_db
def test_summary_is_the_latest_posted_update(project: Project, pm_client: APIClient) -> None:
    _post(pm_client, project, "First report.")
    latest = _post(pm_client, project, "Second report.")
    resp = pm_client.get(_summary_url(project))
    assert resp.status_code == 200
    assert "RIV-status-update-2-letter.pdf" in resp["Content-Disposition"]
    assert resp.content == pm_client.get(_pdf_url(project, latest["id"])).content


@pytest.mark.django_db
def test_summary_without_an_update_is_live_labeled_and_saves_nothing(
    project: Project, pm_client: APIClient
) -> None:
    """Exporting must not post: an update is the Project Manager's own permanent call."""
    Risk.objects.create(project=project, title="Vendor insolvency", probability=5, impact=5)
    MonteCarloRun.objects.create(
        project=project,
        p50=date(2026, 5, 1),
        p80=date(2026, 6, 9),
        p95=date(2026, 7, 1),
        n_simulations=1000,
    )
    resp = pm_client.get(_summary_url(project, "a4"))
    assert resp.status_code == 200
    assert "RIV-summary-a4.pdf" in resp["Content-Disposition"]
    assert resp["Cache-Control"] == "private, no-store"
    text = _text(resp.content)
    for part in (
        b"Project summary",
        b"Not posted yet",
        b"No status update has been posted",
        b"read from the live plan",
        b"Computed health",
        b"Vendor insolvency",
        b"May 1, 2026",
        b"Jun 9, 2026",
    ):
        assert part in text, part
    assert b"frozen when update" not in text
    assert _pages(resp.content) == 1
    assert not StatusUpdate.objects.filter(project=project).exists()


@pytest.mark.django_db
def test_summary_is_for_members_only_and_checks_the_size(
    project: Project, pm_client: APIClient
) -> None:
    viewer = _client(_member(project, "viewer", Role.VIEWER))
    assert viewer.get(_summary_url(project)).status_code == 200
    outsider = _client(User.objects.create_user(username="outsider", password="pw"))
    assert outsider.get(_summary_url(project)).status_code in (403, 404)
    assert APIClient().get(_summary_url(project)).status_code == 401
    assert pm_client.get(_summary_url(project, "legal")).status_code == 400


@pytest.mark.django_db
def test_summary_refuses_an_altered_latest_update(project: Project, pm_client: APIClient) -> None:
    """Falling back to live facts would hide that the record was tampered with."""
    created = _post(pm_client, project)
    StatusUpdate._base_manager.filter(pk=created["id"]).update(narrative="Rewritten.")
    assert pm_client.get(_summary_url(project)).status_code == 409


def test_slip_is_labeled_in_the_unit_the_update_froze() -> None:
    """A snapshot with no ``slip_unit`` was posted when the figures were calendar days (#5626)."""
    assert status_update_pdf._fmt_variance(1, "working_days") == "+1 working day"
    assert status_update_pdf._fmt_variance(3, "calendar_days") == "+3 calendar days"
    assert status_update_services.snapshot_slip_unit({}) == "calendar_days"


def _slip_facts(**snapshot: Any) -> status_update_pdf.PdfFacts:
    """A small fixed page with one milestone and a headline slip."""
    return status_update_pdf.PdfFacts(
        project_name="Riverside",
        project_code="RIV",
        seq=1,
        rag="amber",
        narrative="Vendor slipped.",
        posted_at="2026-11-25T12:00:00+00:00",
        author="Pat",
        computed_health="at_risk",
        snapshot={
            "as_of": "2026-11-25T12:00:00+00:00",
            "forecast": {"baseline_finish_variance_days": {"value": 3}},
            "milestones": [{"name": "Handover", "variance_days": 3}],
            **snapshot,
        },
    )


@pytest.mark.parametrize(
    ("snapshot", "unit", "other"),
    [
        ({}, b"calendar", b"working"),
        ({"slip_unit": "working_days"}, b"working", b"calendar"),
    ],
    ids=["no-slip-unit", "working-days"],
)
def test_page_labels_both_slips_in_the_frozen_unit(
    snapshot: dict[str, Any], unit: bytes, other: bytes
) -> None:
    """The milestone column head and the headline both read the snapshot's unit (#5626)."""
    text = _text(status_update_pdf.render_pdf(_slip_facts(**snapshot), "letter"))
    assert b"(Slip, " + unit + b" days)" in text
    assert b"+3 " + unit + b" days" in text
    assert other + b" day" not in text


def test_a_changed_drawing_needs_a_new_layout_version() -> None:
    """Cached PDFs are keyed on ``LAYOUT_VERSION``, not on the drawing code.

    If this fails, the same stored facts now draw differently: bump ``LAYOUT_VERSION``
    and record the new digest under it. Never re-record a digest under the old number,
    or the old file is served for up to ``CACHE_SECONDS`` after deploy.
    """
    drawn = _text(status_update_pdf.render_pdf(_slip_facts(), "letter"))
    digests = {3: "95cbc64b60deb5c876b2ae2eb37df7b4069416ffc5c1b42bf7b5f6ce899a2586"}
    assert hashlib.sha256(drawn).hexdigest() == digests.get(status_update_pdf.LAYOUT_VERSION)
