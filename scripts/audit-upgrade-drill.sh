#!/usr/bin/env bash
# Upgrade drill for the agent-action hash chain (#4195).
#
# `manage.py audit_verify` re-derives every record hash from the stored row. A
# migration, or a change to agents/canonical.py, that alters how an EXISTING row
# canonicalizes breaks the chain on every self-hoster's install at upgrade time,
# and unit tests cannot see it: they write and verify with the same code.
#
# This writes a chain with a released version's code (reads, an MCP token read,
# refusals, an identity refusal, a write, then a prune with its checkpoint and
# more rows), upgrades that database to this checkout, and verifies the chain.
# It does so twice: from the newest release tag, and from the newest stable one
# (an operator on a stable release never ran the prereleases in between).
#
# Needs DATABASE_URL pointing at an EMPTY, disposable PostgreSQL database, git
# tags, and the API's dependencies installed for `python`. The public schema is
# dropped between the two runs. A previous release
# runs from its tagged source on this checkout's dependencies, not from its image.
# A dependency that release declares and this checkout has since dropped
# (networkx after v0.4.0) is pip-installed into a temporary directory that only
# that release's runs see, so the upgraded checkout cannot lean on it.
#
# Env: PREV_TAGS (space-separated; default: the newest v* tag and the newest
# stable vX.Y.Z tag merged into HEAD that do not contain HEAD), PYTHON
# (default: python).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PYTHON="${PYTHON:-python}"
: "${DATABASE_URL:?set DATABASE_URL to an empty, disposable database}"
export DJANGO_SETTINGS_MODULE="${DJANGO_SETTINGS_MODULE:-trueppm_api.settings.dev}"
export TRUEPPM_ALLOW_DEV_SETTINGS=1

if [ -z "${PREV_TAGS:-}" ]; then
  tags=$(git -C "$ROOT" tag --list 'v[0-9]*' --merged HEAD --no-contains HEAD --sort=-creatordate)
  newest=$(sed -n 1p <<<"$tags")
  stable=$(git -C "$ROOT" tag --list 'v[0-9]*' --merged HEAD --no-contains HEAD --sort=-version:refname |
    sed -n '/^v[0-9]*\.[0-9]*\.[0-9]*$/p' | sed -n 1p)
  # Fail closed: a shallow clone with no tags must not pass as "nothing to check".
  [ -n "$newest" ] && [ -n "$stable" ] || { echo "ERROR: no previous v* release tag and stable tag found (need full history and tags)" >&2; exit 2; }
  PREV_TAGS="$newest"
  [ "$stable" = "$newest" ] || PREV_TAGS="$newest $stable"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# manage <tree> <args...>: run manage.py from <tree>, and prove the import resolves there.
manage() {
  local tree="$1"
  shift
  (
    cd "$ROOT/packages/api"
    export PYTHONPATH="$tree/packages/api/src:$tree/packages/scheduler/src"
    [ ! -d "$tree/deps" ] || PYTHONPATH="$PYTHONPATH:$tree/deps"
    "$PYTHON" -c "import sys, trueppm_api; sys.exit(0 if trueppm_api.__file__.startswith('$tree/') else 'trueppm_api imported from ' + trueppm_api.__file__)"
    "$PYTHON" -m django "$@"
  )
}

# The schema is dropped between runs, so refuse a database that holds anything.
manage "$ROOT" shell -v 0 -c '
from django.db import connection
tables = connection.introspection.table_names()
assert not tables, "DATABASE_URL is not an empty database"
'

first=1
for tag in $PREV_TAGS; do
if [ -z "$first" ]; then
  manage "$ROOT" shell -v 0 -c '
from django.db import connection
with connection.cursor() as cursor:
    cursor.execute("DROP SCHEMA public CASCADE")
    cursor.execute("CREATE SCHEMA public")
'
fi
first=
prev="$work/$tag"
mkdir -p "$prev"
git -C "$ROOT" archive "$tag" packages/api/src packages/scheduler/src \
  packages/api/pyproject.toml packages/scheduler/pyproject.toml | tar -x -C "$prev"

# Only what is absent altogether: an installed package keeps this checkout's version.
missing=$("$PYTHON" - "$prev"/packages/{api,scheduler}/pyproject.toml <<'PY'
import sys, tomllib
from importlib.metadata import PackageNotFoundError, version

from packaging.requirements import Requirement

for path in sys.argv[1:]:
    with open(path, "rb") as handle:
        declared = tomllib.load(handle)["project"]["dependencies"]
    for requirement in map(Requirement, declared):
        if requirement.name == "trueppm-scheduler":  # comes from the tagged tree
            continue
        if requirement.marker and not requirement.marker.evaluate():
            continue
        try:
            version(requirement.name)
        except PackageNotFoundError:
            print(requirement)
PY
)
if [ -n "$missing" ]; then
  echo "== $tag also needs: ${missing//$'\n'/, }"
  "$PYTHON" -m pip install --quiet --target "$prev/deps" -r <(printf '%s\n' "$missing")
fi

echo "== previous release $tag: migrate and write a chain"
manage "$prev" migrate --noinput -v 0
manage "$prev" shell -v 0 -c '
import datetime
from django.contrib.auth import get_user_model
from django.db import transaction
from trueppm_api.apps.agents.models import AgentAction
from trueppm_api.apps.agents.services import prune_agent_actions, record_agent_action
from trueppm_api.apps.projects.models import ApiToken, Project

assert not AgentAction.objects.exists(), "DATABASE_URL is not an empty database"
user = get_user_model().objects.create(username="drill", email="drill@example.com")
project = Project.objects.create(name="Audit drill", start_date=datetime.date(2026, 1, 5))
token = ApiToken.objects.create(project=project, name="drill", token_prefix="0a1b2c3d",
                                token_hash="b" * 64, created_by=user)

def write(action, **extra):
    fields = dict(actor_token=None, principal=user, action=action, method="GET",
                  capability_used="mcp:read", verdict="allowed", payload_hash="a" * 64)
    fields.update(extra)
    with transaction.atomic():
        record_agent_action(**fields)

def chain():
    write("project.read", project_id=project.pk, object_type="project",
          object_id=str(project.pk), summary="Read éè \"quoted\"", source_ip="192.0.2.1")
    write("task.read")
    write("task.read", actor_token=token, project_id=project.pk, summary="MCP read")
    write("task.update", method="PATCH", verdict="refused", refusal_reason="missing scope",
          refusal_constraint="scope", projected_impact={})
    write("auth", principal=None, verdict="refused", refusal_reason="revoked token",
          source_ip="2001:db8::1")
    write("task.update", method="PATCH", capability_used="api:full", project_id=project.pk,
          occurred_at=datetime.datetime(2026, 1, 6, 12, tzinfo=datetime.timezone.utc))

chain()
prune_agent_actions(keep_last=2, commit=True)
chain()
assert AgentAction.objects.count() == 8, AgentAction.objects.count()
assert AgentAction.objects.filter(actor_token_prefix="0a1b2c3d").exists(), "no token-bearing row"
'
manage "$prev" audit_verify

echo "== upgrade to this checkout"
manage "$ROOT" migrate --noinput -v 0
out=$(manage "$ROOT" audit_verify)
echo "$out"
# An empty or truncated chain also verifies, so the count is part of the check.
case "$out" in
  *"8 records verified"*"checkpoint"*) echo "OK: the chain written by $tag verifies after the upgrade." ;;
  *) echo "ERROR: expected 8 records verified from a checkpoint" >&2; exit 1 ;;
esac
done
