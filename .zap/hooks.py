"""ZAP scan hook: record what the scan actually reached.

A scan of 401s passes every passive rule, so the job asserts on this file.
"""

import json
import re


def zap_pre_shutdown(zap):
    ok, refused, total = set(), set(), 0
    start = 0
    while True:
        batch = zap.core.messages(start=start, count=500)
        if not batch:
            break
        start += len(batch)
        for message in batch:
            total += 1
            url = message["requestHeader"].split(" ", 2)[1].split("?")[0]
            match = re.match(r"HTTP/\S+ (\d{3})", message["responseHeader"])
            code = int(match.group(1)) if match else 0
            if "/api/v1/" in url and 200 <= code < 300:
                ok.add(url)
            elif code == 401:
                refused.add(url)
    with open("/zap/wrk/zap-coverage.json", "w", encoding="utf-8") as handle:
        json.dump(
            {"messages": total, "ok_urls": len(ok), "unauthorized_urls": len(refused)},
            handle,
        )
