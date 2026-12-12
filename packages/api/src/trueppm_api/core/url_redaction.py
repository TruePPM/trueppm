"""Redaction of credential-bearing URLs, shared by the webhook and summary reads."""

from __future__ import annotations

from urllib.parse import urlsplit


def redact_webhook_url(url: str) -> str:
    """Reduce a webhook URL to scheme and host (#5307).

    An incoming-webhook URL (Slack, Teams and similar) is a bearer credential: its
    path, query or userinfo is the secret. Only readers below Admin get this form.
    """
    try:
        parts = urlsplit(url)
    except ValueError:
        return ""
    host = parts.netloc.rpartition("@")[2]
    return f"{parts.scheme}://{host}" if parts.scheme and host else ""
