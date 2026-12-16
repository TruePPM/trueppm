---
name: memory-audit
disable-model-invocation: true
description: >
  Sweep this project's Claude Code memory store and repair what makes it unrecallable: files
  with no description, name or type, files holding several facts, index lines that are bare
  pointers, wiki-links with no target, and claims naming files, flags or skills that no longer
  exist. Reports a ranked repair list and applies the safe fixes on confirmation. Run at each
  release close, or when recall starts returning the wrong things.
argument-hint: "[--report-only]"
---

# Memory Audit

Ported from blueprint (#4869). The policy is the **Memory discipline** section of the user's
global `CLAUDE.md`; this skill is its sweep. With `--report-only`, stop after Step 3 and change
nothing: no file written, moved or touched.

Two rules hold in every mode. **Never delete a memory to shrink the store** (demote it to
`MEMORY-archive.md`, or add a dated **Superseded** note). **Report before repairing.**

## Step 1: Mechanical scan (read-only)

The store is `~/.claude/projects/<slug>/memory/`, where `<slug>` is the main checkout's path with
every non-alphanumeric character replaced by `-` (a worktree shares the main checkout's store).
Run from anywhere inside the repo:

```bash
python3 -I - "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" <<'PY'
import os, pathlib, re, sys

LIMIT = int(os.environ.get("MEMORY_AUDIT_LIMIT", "25"))  # hits listed per category
repo = pathlib.Path(sys.argv[1])
store = pathlib.Path.home() / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(repo)) / "memory"
INDEXES = ("MEMORY.md", "MEMORY-archive.md")
files = sorted(p for p in store.glob("*.md") if p.name not in INDEXES)
if not files:
    sys.exit("no memory files in %s" % store)
exact = {p.stem for p in files}
stems = {p.stem.replace("-", "_") for p in files}  # lenient match: ignore - vs _
out = {k: [] for k in ("no description", "no name", "no metadata.type", "over 8 KB",
                       "several headings", "wiki-link with no target", "wiki-link resolving only via -/_ normalization",
                       "path not in the repo")}
for p in files:
    text = p.read_text(errors="replace")
    m = re.match(r"---\n(.*?)\n---\n", text, re.S)
    front, body = (m.group(1), text[m.end():]) if m else ("", text)
    for field, key in (("description", "no description"), ("name", "no name"), ("type", "no metadata.type")):
        if not re.search(r"^\s*%s:[ \t]*\S" % field, front, re.M):
            out[key].append(p.name)
    if len(text.encode()) > 8192:
        out["over 8 KB"].append(p.name)
    if len(re.findall(r"^##\s", body, re.M)) > 1:
        out["several headings"].append(p.name)
    for target in re.findall(r"\[\[([A-Za-z0-9_.-]+)\]\]", body):
        bare = target.removesuffix(".md")
        if bare.replace("-", "_") not in stems:
            out["wiki-link with no target"].append("%s -> %s" % (p.name, target))
        elif bare not in exact:
            out["wiki-link resolving only via -/_ normalization"].append("%s -> %s" % (p.name, target))
    for ref in set(re.findall(r"`((?:packages|scripts|docs|\.claude)/[A-Za-z0-9_./-]+)`", body)):
        if not (repo / ref.rstrip("/.")).exists():
            out["path not in the repo"].append("%s -> %s" % (p.name, ref))

print("store: %s: %d files, %d KB" % (store, len(files), sum(p.stat().st_size for p in files) // 1024))
for name in INDEXES:
    index = store / name
    if index.exists():
        text = index.read_text(errors="replace")
        print("%s: %d bytes" % (name, len(text.encode())))
        for link in re.findall(r"\]\(([^)#]+\.md)\)", text):
            if not (store / link).exists():
                out.setdefault("index link with no file", []).append("%s -> %s" % (name, link))
for key, hits in out.items():
    print("\n%s: %d" % (key, len(hits)))
    for hit in hits[:LIMIT]:
        print("  " + hit)
    if len(hits) > LIMIT:
        print("  ... %d more not shown (set MEMORY_AUDIT_LIMIT)" % (len(hits) - LIMIT))
PY
```

Each category lists at most `MEMORY_AUDIT_LIMIT` hits (default 25); the count line is always the
true total. **Before Step 3, for any category whose count exceeds the cap, re-run the scan with a
higher limit** (`MEMORY_AUDIT_LIMIT=500` in front of the `python3` command) so the ranked list
sees every hit, not the first 25.

`MEMORY.md` is truncated past roughly 24.4 KB, silently. If it is over, that outranks every
other finding, and the fix is the demotions in Step 2, not a larger budget.

## Step 2: Judgement checks

- **Bare-pointer index lines.** For each `MEMORY.md` line ask: would a session that never opens
  the file still make the right call? A hook such as `#2373-75 -> #2378` or `marketing sites`
  fails it and belongs in `MEMORY-archive.md`. Judge by the hook text, not the filename.
- **Several facts in one file.** Open the files the scan listed for size or headings; separate
  findings under sub-headings are separate memories.
- **Decayed grounding.** A path the scan did not find may have moved, may name another repo, or
  may be a branch name such as `docs/1234-foo` (not a file).
  Also check the flags, env vars, functions, skills and personas a memory names against the
  repo. Say what each names and whether it exists.
- **Broken links.** A link to a memory worth writing later is deliberate; a link to a renamed
  one is a defect. The scan matches `-` and `_` as equal so the "no target" count stays
  meaningful, but links that resolve *only* that way (e.g. `[[feedback-api-first-contract]]` vs
  `feedback_api_first_contract.md`) may be dangling: the store's own convention is that links
  resolve by exact filename stem, and nothing shows the harness accepts a hyphen form. List them
  as a lower-priority finding; do not claim either behavior.

## Step 3: Rank and report

Rank by recall damage: (0) index over budget, (1) no `description:`, (2) decayed grounding,
(3) several facts in one file, (4) bare-pointer index lines, (5) broken links and missing
`name:` / `metadata.type`, (6) links resolving only via `-`/`_` normalization (possibly
dangling if the harness matches by exact stem). Print the store size, then one table: file, issue, proposed repair.
Say what passed too. With `--report-only`, stop here.

## Step 4: Apply (on confirmation)

Safe once confirmed: write a missing `description:`, `name:` or `metadata.type` from the file's
own body; move a bare-pointer index line verbatim to `MEMORY-archive.md` under a dated
`## Archived <date>` heading; split a multi-fact file and link the parts.

Needs a decision per item: a decayed claim (prefer a dated **Superseded** note naming the change
over a silent rewrite) and any deletion, which is only for a memory that is wrong and not worth
keeping as superseded. Do not bulk-rewrite `name:` fields; links resolve by filename.

The store is shared by parallel sessions: re-read a file just before changing it.
