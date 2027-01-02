"""Tool text never says the governance label acts (#5688).

The label blocks nothing. A tool description is what a model reads before it answers a
person, so "how the task is governed" there comes back to them as a rule.
"""

from __future__ import annotations

import re

from trueppm_mcp.client import TruePPMClient
from trueppm_mcp.config import Settings
from trueppm_mcp.server import build_server

FORBIDDEN = re.compile(r"\b(governs|governed|enforces?|enforced|requires?)\b", re.IGNORECASE)


async def test_no_tool_text_about_governance_says_it_acts(settings: Settings) -> None:
    client = TruePPMClient(settings)
    try:
        tools = await build_server(client).list_tools()
    finally:
        await client.aclose()
    paragraphs = [p for t in tools for p in re.split(r"\n\s*\n", t.description or "")]
    about = [p for p in paragraphs if re.search(r"\bgovern", p, re.IGNORECASE)]
    assert about
    assert [p for p in about if FORBIDDEN.search(p)] == []
