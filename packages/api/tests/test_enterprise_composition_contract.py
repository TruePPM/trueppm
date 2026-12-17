"""Pins the OSS names Enterprise composes against (#4105).

Enterprise wraps the base settings and extends ``trueppm_api.urls.urlpatterns``;
nothing in OSS declares those names, so this file is the declaration. It also
keeps the extension-point catalog honest: the signal, hook and registry names on
``architecture/extension-points.md`` must equal the ones in code.

The catalog is parsed rather than mirrored in a list here. A list in the test
would have to be edited in the same change as the code, which is exactly the step
a new signal's author forgets; parsing the page makes the page the single place to
update, and the test fails with the missing name.
"""

from __future__ import annotations

import importlib
import re
from pathlib import Path

from django.conf import settings
from django.db.models import signals as model_signals
from django.dispatch import Signal

import trueppm_api

DOC = (
    Path(__file__).resolve().parents[3]
    / "packages/website/src/content/docs/architecture/extension-points.md"
)

# Registration helpers that are internal wiring, not an Enterprise seam.
_INTERNAL_REGISTER_FUNCTIONS = {"register_sequence_receivers"}


def _section(heading: str, level: str = "##") -> str:
    text = DOC.read_text()
    pattern = "^" + level + " " + re.escape(heading) + r"\n(.*?)(?=^#{2,3} |\Z)"
    match = re.search(pattern, text, re.S | re.M)
    assert match, f"catalog section {heading!r} missing from {DOC}"
    return match.group(1)


def _table_names(section: str) -> set[str]:
    return set(re.findall(r"^\| `(\w+)` \|", section, re.M))


def _signals_in_code() -> set[str]:
    # Filesystem walk, not pkgutil: ``apps/`` has no ``__init__.py`` so
    # ``walk_packages`` never descends into it.
    src = Path(trueppm_api.__file__).parent
    framework = {id(v) for v in vars(model_signals).values()}
    found: set[str] = set()
    for path in src.rglob("signals.py"):
        dotted = ".".join(("trueppm_api", *path.relative_to(src).with_suffix("").parts))
        module = importlib.import_module(dotted)
        found |= {
            name
            for name, value in vars(module).items()
            if isinstance(value, Signal)
            and not name.startswith("_")
            # Framework signals a module imports (post_save, ...) are not ours.
            and id(value) not in framework
        }
    return found


def _register_functions_in_code() -> set[str]:
    src = Path(trueppm_api.__file__).parent
    found: set[str] = set()
    for path in src.rglob("*.py"):
        if "migrations" in path.parts:
            continue
        found |= set(re.findall(r"^def (register_\w+)\(", path.read_text(), re.M))
    return found - _INTERNAL_REGISTER_FUNCTIONS


def test_settings_lists_exist_with_documented_types() -> None:
    from trueppm_api.settings import base

    for name in ("DJANGO_APPS", "THIRD_PARTY_APPS", "LOCAL_APPS"):
        value = getattr(base, name)
        assert isinstance(value, list), name
        assert all(isinstance(item, str) for item in value), name
    assert base.INSTALLED_APPS == base.DJANGO_APPS + base.THIRD_PARTY_APPS + base.LOCAL_APPS
    assert base.ROOT_URLCONF == "trueppm_api.urls"
    assert base.ASGI_APPLICATION == "trueppm_api.asgi.application"
    assert settings.ROOT_URLCONF == "trueppm_api.urls"


def test_urlpatterns_is_an_extendable_module_level_list() -> None:
    urls = importlib.import_module("trueppm_api.urls")
    assert isinstance(urls.urlpatterns, list)
    assert urls._API_V1_PREFIX == "api/v1/"


def test_every_extension_signal_is_cataloged() -> None:
    documented = _table_names(_section("Extension signals"))
    in_code = _signals_in_code()
    assert in_code, "signal discovery found nothing; the walk is broken"
    assert in_code - documented == set(), "signal without a catalog row"
    assert documented - in_code == set(), "catalog row for a signal that no longer exists"


def test_every_registration_hook_is_cataloged() -> None:
    documented = _table_names(_section("Registration hooks"))
    in_code = _register_functions_in_code()
    assert in_code, "hook discovery found nothing; the scan is broken"
    assert in_code - documented == set(), "register_* hook without a catalog row"
    assert documented - in_code == set(), "catalog row for a hook that no longer exists"


def _provider_registries_in_code() -> set[str]:
    """Every module-level ``ProviderRegistry`` instance under the apps tree."""
    from trueppm_api.apps.integrations.registry import ProviderRegistry

    src = Path(trueppm_api.__file__).parent
    found: set[str] = set()
    for path in src.rglob("*.py"):
        if "migrations" in path.parts or "ProviderRegistry(" not in path.read_text():
            continue
        dotted = ".".join(("trueppm_api", *path.relative_to(src).with_suffix("").parts))
        module = importlib.import_module(dotted)
        found |= {
            name for name, value in vars(module).items() if isinstance(value, ProviderRegistry)
        }
    return found


def test_provider_registries_are_cataloged() -> None:
    from trueppm_api.workflows import registry as workflows

    # WORKFLOWS is a WorkflowRegistry, not a ProviderRegistry (it mirrors the
    # pattern, ADR-0049), so discovery by type cannot see it. It is an
    # Enterprise-facing registry, so it is added explicitly and verified to exist.
    assert hasattr(workflows, "WORKFLOWS")
    in_code = _provider_registries_in_code() | {"WORKFLOWS"}
    assert len(in_code) > 1, "registry discovery found nothing; the scan is broken"
    documented = _table_names(_section("Provider registries", "###"))
    assert in_code - documented == set(), "registry without a catalog row"
    assert documented - in_code == set(), "catalog row for a registry that no longer exists"
