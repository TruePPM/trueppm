"""One fresh-database whole-project reading, keyset vs. page-number (#3381).

Usage: python keyset_probe.py <tasks> [<offset-walks>]

Seeds one project of N tasks (the harness's `seed`, which runs ANALYZE), then:

* keyset: 3 whole-project walks the way the Schedule reads since #3381
  (`pagination=keyset`, 500-row pages, following `next`), reporting the median
  walk and the median first / middle / last page time across the 3 walks;
* offset: the page-number walk the 2026-09-16 figures were measured with
  (200-row pages): first / middle / last page (median of 3 each), plus
  `<offset-walks>` measured whole walks (default 1; 0 skips them, for sizes where
  one walk takes many minutes).

Both modes run against the same build, database and seed, so the pair is a
same-host A/B of the pagination change alone.
"""

import statistics
import sys
import time
from urllib.parse import urlsplit

import requests
import run_capacity as rc

n = int(sys.argv[1])
offset_walks = int(sys.argv[2]) if len(sys.argv) > 2 else 1

t0 = time.perf_counter()
rc.seed(projects=1, tasks=n)
seed_s = time.perf_counter() - t0
c = rc.Client()
pid = c.first_project_id()
base = f"{rc.BASE_URL}/api/v1/tasks/"


def timed_get(url: str) -> tuple[float, dict, int]:
    c.ensure_fresh_token()
    s = time.perf_counter()
    r = requests.get(url, headers=c.headers, timeout=900)
    r.raise_for_status()
    ms = (time.perf_counter() - s) * 1000
    return ms, r.json(), len(r.content)


def keyset_walk() -> tuple[float, list[float], int, int]:
    url = f"{base}?project={pid}&page_size=500&pagination=keyset"
    pages: list[float] = []
    rows = 0
    size = 0
    s = time.perf_counter()
    while True:
        ms, body, nbytes = timed_get(url)
        pages.append(ms)
        rows += len(body["results"])
        size += nbytes
        nxt = body.get("next")
        if not nxt:
            break
        url = f"{base}?{urlsplit(nxt).query}"
    return (time.perf_counter() - s) * 1000, pages, rows, size


keyset_walk()  # warm-up, untimed
walks = [keyset_walk() for _ in range(3)]
rows = walks[0][2]
assert all(w[2] == n for w in walks), f"keyset walk returned {[w[2] for w in walks]} rows, want {n}"
kpages = len(walks[0][1])
k_full = statistics.median(w[0] for w in walks) / 1000
k_first = statistics.median(w[1][0] for w in walks)
k_mid = statistics.median(w[1][kpages // 2] for w in walks)
k_last = statistics.median(w[1][-1] for w in walks)
line = (
    f"KEYSET n={n} seed={seed_s:.0f}s pages={kpages} bytes={walks[0][3]} "
    f"first={k_first:.0f}ms middle={k_mid:.0f}ms last={k_last:.0f}ms "
    f"full_median={k_full:.2f}s full_all={[round(w[0] / 1000, 2) for w in walks]}"
)
print(line, flush=True)

opages = -(-n // 200)


def offset_page(p: int) -> float:
    return timed_get(f"{base}?project={pid}&page_size=200&page={p}")[0]


res = {
    label: statistics.median(offset_page(p) for _ in range(3))
    for label, p in (("first", 1), ("middle", max(1, opages // 2)), ("last", opages))
}
line = (
    f"OFFSET n={n} pages={opages} first={res['first']:.0f}ms "
    f"middle={res['middle']:.0f}ms last={res['last']:.0f}ms"
)
fulls = []
for _ in range(offset_walks):
    s = time.perf_counter()
    for p in range(1, opages + 1):
        offset_page(p)
    fulls.append(round(time.perf_counter() - s, 2))
if fulls:
    line += f" full_all={fulls}"
print(line, flush=True)
