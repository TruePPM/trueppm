"""Django signals for the workspace app.

The ``audit_event_created`` signal is the OSS extension point for the Enterprise
operational-audit layer (immutable/signed storage, retention policy, SOC-2
export). Enterprise receivers connect via their own ``AppConfig.ready()`` without
modifying OSS code — OSS never imports ``trueppm_enterprise`` (ADR-0157, #859).

Usage (Enterprise side, never imported by OSS)::

    # trueppm_enterprise/audit/apps.py
    def ready(self):
        from trueppm_api.apps.workspace.signals import audit_event_created
        audit_event_created.connect(immutable_audit_receiver)

.. warning::
    The signal is emitted from ``transaction.on_commit()`` so a receiver only
    ever sees a committed ``AuditEvent`` row (no phantom events on rollback).
    Receivers that perform further I/O (HTTP calls, cross-DB writes) own the
    durability of that downstream work.
"""

from __future__ import annotations

import django.dispatch

# Sent after an AuditEvent row is committed (ADR-0157, #859). This is the stable
# seam Enterprise registers against to layer immutable/signed/SOC-2 storage on
# top of the OSS event stream.
#
# Keyword arguments (payload schema is STABLE — do not change):
#   sender       — the AuditEvent class
#   audit_event  — the committed AuditEvent instance. DEPRECATED for new
#                  receivers (#3807): retained only because this payload is
#                  stable; withdrawn in a coordinated, announced release (step 2,
#                  still tracked by the open #3807).
#   audit_event_id — stringified UUID of the committed row (additive, #3807). New
#                  receivers bind to this and re-read the durable row by id, which
#                  couples Enterprise to a UUID rather than the OSS model's shape.
#
# Fired via record_audit_event() using transaction.on_commit + send_robust, so a
# raising enterprise receiver is swallowed-and-logged and can never break the OSS
# write path. OSS connects no receiver.
audit_event_created = django.dispatch.Signal()

# Sent inside the settings write's transaction when one or more area switches
# actually flip (ADR-1460, #4888). The webhooks app connects the OSS receiver that
# writes ``capabilities.changed`` delivery rows, so they commit or roll back with
# the switch.
#
# Keyword arguments:
#   sender  — the Workspace class
#   changes — list of ``{"key": str, "enabled": bool}``
capabilities_changed = django.dispatch.Signal()
