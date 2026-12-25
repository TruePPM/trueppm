# ruff: noqa: B018, F821 -- bare names are the vulture whitelist syntax
# Reviewed vulture allowlist for scripts/check-dead-code.py (#1309).
#
# Vulture reads a bare name here as a use of that name. Matching is by name
# across the whole scan, so add an entry only for a parameter that a framework
# signature forces us to declare, and say which framework.

app_configs  # Django system check signature (core/security_checks.py, valkey_checks.py)
auto_schema  # drf-spectacular extension signature (apps/projects/authentication.py)
retval  # Celery task_postrun signal receiver keyword (apps/scheduling/apps.py)
expression  # Django ORM Field.from_db_value signature (fields.py)
