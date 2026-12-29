#!/usr/bin/env python3
"""scripts/check-evals.py -- lint the behavioral eval suite under evals/ (#4876).

Ported from macrodream/blueprint. `claude plugin eval` runs the suite only when a person asks
(`make eval EVALS_CONFIRM=1`), for money. This gate is the free half:
it runs on every MR and proves each case is one that CAN tell a good agent from a bad one
before anybody pays to find out it cannot. The format itself (prompt.md, case.yaml,
graders/*.md) is Claude Code's; the rules below are this suite's.

## The rules, per case directory (a directory holding prompt.md or case.yaml)

  1. it has a prompt.md; its frontmatter uses only the keys CLI 2.1.304 accepts
     (PROMPT_KEYS), and never `model` -- CI pins the model for the whole run;
  2. its tags are known (KNOWN_TAGS) and name exactly one pass: `core` (no shell) or
     `core-bash` (the shell pass), and `needs-bash` goes with `core-bash` only;
  3. it has at least one grader; each grader's type is one of the six, and its keys
     belong to that type;
  4. at least one grader scores the RESULT deterministically: a `regex` or `file_exists`
     grader that is not `arm: with-only` and whose target is not the trace;
  5. at least one grader checks the STEPS: `tool_used` or `tool_order`;
  6. every `llm` grader sits beside a deterministic one and has PASS and FAIL lines;
  7. no `tool_used` with `max: 0` names a tool the case can never call (not in
     allowed_tools and not implied by its tags): that grader cannot fail;
  8. a `scaffold.sh` exists, is named by case.yaml's `context.scaffold_script`, and
     passes `bash -n`; case.yaml's `name` is the directory name; names are unique;
  9. regex patterns compile, and use `flags:` rather than inline `(?i)`.

With --run-scaffolds (on in CI; free, no model call) each scaffold also runs in an empty
temp workspace with the minimal environment `claude plugin eval` gives it, must exit 0
within 120 seconds, must produce every file the prompt names in backticks, and the
pattern in graders/located.md must match somewhere in the tree it built (file paths or
contents) -- a "located" grader looking for something the fixture never planted can only
ever fail. And a reply that only restates the briefing (the prompt and the files it hands
the agent: issue.md, diff.patch, ...) must score below the threshold. See `restating`:
graders such a reply passes anyway -- a reply regex the briefing already matches, any step
grader, a "must not" check -- may carry less than the threshold's share of the score, so
an llm rubric or a check on a file only the work creates has to carry the rest.

Every agent a case dispatches and every skill it expects must exist (`.claude/agents/`,
`.claude/skills/`), since adopters delete the ones they do not need: a case for a deleted
agent can only fail.

Warning only, for now: every agent a positive case targets should also have a negative
control (a case tagged `control`), or an agent that flags everything scores 100%.

## What this cannot tell you

Whether a case discriminates. Only a paid run can show that weakening an agent makes its
case drop; docs/harness/evals.md says how.

Usage:
  python3 scripts/check-evals.py [--root DIR] [--run-scaffolds]
  python3 scripts/check-evals.py --list [--root DIR]
  python3 scripts/check-evals.py --self-test

Exit codes: 0 suite clean (warnings allowed); 1 at least one violation; 2 usage or
environment error (unreadable root, bash or git missing for --run-scaffolds).
"""

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# prompt.md frontmatter keys accepted by `claude plugin eval` in CLI 2.1.304, from
# https://code.claude.com/docs/en/plugin-evals (prompt.md frontmatter),.
# An unknown key is an error in the CLI too; this catches it before a paid run.
PROMPT_KEYS = {
    "schema_version",
    "name",
    "description",
    "tags",
    "plugins",
    "runs",
    "expected_outcome",
    "model",
    "max_turns",
    "timeout_seconds",
    "allowed_tools",
    "append_system_prompt",
    "env",
}
FORBIDDEN_PROMPT_KEYS = {
    "model": "the model is pinned for the whole run by `make eval`"
}
GRADER_COMMON = {"type", "weight", "arm"}
GRADER_KEYS = {
    "regex": {"pattern", "flags", "match", "target"},
    "tool_used": {"tool", "input_match", "min", "max"},
    "tool_order": {"before", "after"},
    "file_exists": {"path", "exists"},
    "llm": {"criteria", "focus"},
    "baseline": {"baseline_file", "criteria"},
}
DETERMINISTIC = {"regex", "tool_used", "tool_order", "file_exists"}
STEP = {"tool_used", "tool_order"}
PASSES = {"core", "core-bash"}
KNOWN_TAGS = PASSES | {"needs-bash", "needs-write", "control"}
TAG_TOOLS = {"needs-bash": {"Bash"}, "needs-write": {"Write", "Edit"}}
SUBAGENT_RE = re.compile(r"subagent_type.*?\)\?([a-z][a-z0-9-]*)")
SKILL_RE = re.compile(r'"skill.*?\)\?([a-z][a-z0-9-]*)')
FILE_TOKEN_RE = re.compile(r"`([\w./-]+\.[A-Za-z0-9]+)`")
# Files a scaffold writes for the agent to read; a pattern found in them is not evidence.
BRIEFING = (
    "issue.md",
    "diff.patch",
    "changed-files.txt",
    "main-tree.txt",
    "mr-description.md",
)
SCAFFOLD_TIMEOUT = 120


class FrontmatterError(Exception):
    pass


def parse_scalar(raw):
    v = raw.strip()
    if v.startswith("'") and v.endswith("'") and len(v) >= 2:
        return v[1:-1].replace("''", "'")
    if v.startswith('"') and v.endswith('"') and len(v) >= 2:
        import json

        return json.loads(v)
    if v.startswith("[") and v.endswith("]"):
        inner = v[1:-1].strip()
        return [parse_scalar(x) for x in inner.split(",")] if inner else []
    if v.startswith("{") and v.endswith("}"):
        out = {}
        for part in v[1:-1].split(","):
            if not part.strip():
                continue
            if ":" not in part:
                raise FrontmatterError("flow mapping entry without ':' in %r" % raw)
            k, _, val = part.partition(":")
            out[k.strip()] = parse_scalar(val)
        return out
    if re.fullmatch(r"-?\d+", v):
        return int(v)
    if re.fullmatch(r"-?\d+\.\d+", v):
        return float(v)
    if v in ("true", "false"):
        return v == "true"
    return v


def read_frontmatter(path):
    """(frontmatter dict, body). This suite writes one `key: value` per line; anything
    else (block lists, multi-line strings) is rejected rather than half-parsed."""
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        raise FrontmatterError("no frontmatter (the file must start with ---)")
    fm = {}
    for i in range(1, len(lines)):
        line = lines[i]
        if line.strip() == "---":
            return fm, "\n".join(lines[i + 1 :])
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$", line)
        if not m:
            raise FrontmatterError("line %d is not `key: value`: %r" % (i + 1, line))
        if m.group(1) in fm:
            raise FrontmatterError("duplicate key %r" % m.group(1))
        fm[m.group(1)] = parse_scalar(m.group(2))
    raise FrontmatterError("frontmatter is never closed with ---")


def read_case_yaml(path):
    """The few case.yaml fields this suite uses, read line by line (no PyYAML on the CI image)."""
    out = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            m = re.match(r"^(schema_version|name):\s*(.+?)\s*$", line)
            if m:
                out[m.group(1)] = parse_scalar(m.group(2))
            m = re.match(r"^\s+scaffold_script:\s*(.+?)\s*$", line)
            if m:
                out["scaffold_script"] = parse_scalar(m.group(1))
    return out


def js_flags(flags):
    f = 0
    for ch in str(flags or ""):
        if ch not in "gimsuy":
            raise ValueError("unknown regex flag %r" % ch)
        f |= {"i": re.I, "m": re.M, "s": re.S}.get(ch, 0)
    return f


def ignored(paths, cwd):
    """Paths git ignores (a local results/ dir, a scratch case), or none outside a repo."""
    if not paths:
        return set()
    try:
        p = subprocess.run(
            ["git", "check-ignore", "--stdin"],
            input="\n".join(paths) + "\n",
            capture_output=True,
            text=True,
            cwd=cwd,
            check=False,
        )
    except OSError:
        return set()
    if p.returncode not in (0, 1):
        return set()
    return {line.strip() for line in p.stdout.splitlines() if line.strip()}


def discover(root):
    """Every case directory under root, skipping the CLI's own results/ dir and anything
    git ignores. Cases nest under group directories that are not themselves cases."""
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel = os.path.relpath(dirpath, root)
        if rel == ".":
            dirnames[:] = [d for d in dirnames if d != "results"]
        if "prompt.md" in filenames or "case.yaml" in filenames:
            found.append(dirpath)
            dirnames[:] = []  # everything inside a case belongs to it
        dirnames.sort()
    drop = ignored([os.path.join(d, "prompt.md") for d in found], root)
    return [d for d in found if os.path.join(d, "prompt.md") not in drop]


def tree_text(ws):
    parts = []
    for dirpath, dirnames, filenames in os.walk(ws):
        dirnames[:] = [d for d in dirnames if d != ".git"]
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            parts.append(os.path.relpath(full, ws))
            try:
                with open(full, encoding="utf-8", errors="replace") as fh:
                    parts.append(fh.read())
            except OSError:
                pass
    return "\n".join(parts)


def restating(scored, ws, prompt_body, threshold):
    """(score a restating reply gets, why each grader passes it) for the scored graders.

    A run's score is the weight-sum of the scored graders that passed over the weight-sum
    of all scored graders (https://code.claude.com/docs/en/plugin-evals, "How a case is
    scored",). Take a reply that only restates the briefing: the
    prompt body and the files the scaffold hands the agent. It passes every grader below
    marked restatable and, by construction, none of the others, so it scores R / T, where
    R is the restatable weight and T the total. The case can tell that reply from a real
    finding only if R / T < threshold.

    Restatable: a regex over the reply or the trace whose pattern the briefing already
    matches; a regex over a file the scaffold wrote, when that file already matches; any
    `not_contains` or `count:` regex; every scored step grader (tool_used, tool_order: a
    restating agent reads the files and dispatches the agent too); file_exists with
    `exists: false`. Discriminating: llm and baseline rubrics, file_exists on a file only
    the work creates, a regex over such a file, and a reply regex the briefing never
    matches (the reviewer had to find it in the code)."""
    texts = {"the prompt": prompt_body}
    for n in sorted(set(BRIEFING) | set(FILE_TOKEN_RE.findall(prompt_body))):
        path = os.path.join(ws, n)
        if os.path.isfile(path):
            with open(path, encoding="utf-8", errors="replace") as fh:
                texts[n] = fh.read()
    total = restat = 0.0
    why = []
    for g in scored:
        w = float(g.get("weight", 1) or 1)
        total += w
        reason = None
        gtype = g["type"]
        if gtype in ("tool_used", "tool_order"):
            reason = "a step grader"
        elif gtype == "file_exists":
            if g.get("exists") is False:
                reason = "exists: false"
        elif gtype == "regex":
            match = str(g.get("match", "contains"))
            target = g.get("target", "last_message")
            rx = re.compile(g["pattern"], js_flags(g.get("flags")))
            if match != "contains":
                reason = "match: %s" % match
            elif isinstance(target, dict):
                path = os.path.join(ws, str(target.get("path", "")))
                if os.path.isfile(path):
                    with open(path, encoding="utf-8", errors="replace") as fh:
                        if rx.search(fh.read()):
                            reason = "matches the scaffold's %s" % target.get("path")
            elif target in ("last_message", "trace"):
                hit = next((n for n, t in texts.items() if rx.search(t)), None)
                if hit:
                    reason = "matches %s" % hit
        if reason:
            restat += w
            why.append("%s (weight %g) %s" % (g["label"], w, reason))
    score = restat / total if total else 0.0
    return score, why


def run_scaffold(
    case_dir, scaffold, prompt_body, located, errs, scored=(), threshold=0.8
):
    ws_root = tempfile.mkdtemp(prefix="check-evals-")
    try:
        ws, home = os.path.join(ws_root, "ws"), os.path.join(ws_root, "home")
        os.makedirs(ws)
        os.makedirs(home)
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": home,
            "TMPDIR": ws_root,
            "TERM": "dumb",
            "LANG": "C.UTF-8",
        }
        try:
            p = subprocess.run(
                ["bash", os.path.join(case_dir, scaffold)],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
                timeout=SCAFFOLD_TIMEOUT,
                check=False,
            )
        except subprocess.TimeoutExpired:
            errs.append("scaffold ran past %ds" % SCAFFOLD_TIMEOUT)
            return
        if p.returncode != 0:
            errs.append(
                "scaffold exited %d: %s" % (p.returncode, p.stderr.strip()[-300:])
            )
            return
        for name in sorted(set(FILE_TOKEN_RE.findall(prompt_body))):
            if not os.path.exists(os.path.join(ws, name)):
                errs.append(
                    "the prompt names `%s` but the scaffold does not create it" % name
                )
        if located is not None:
            pattern, flags = located
            if not re.search(pattern, tree_text(ws), js_flags(flags)):
                errs.append(
                    "graders/located.md pattern %r matches nothing the scaffold built: "
                    "a grader looking for something never planted can only fail"
                    % pattern
                )
        if scored:
            score, why = restating(scored, ws, prompt_body, threshold)
            if score >= threshold:
                errs.append(
                    "a restating reply scores %.2f, at or above the %.2f threshold (%s): add "
                    "weight on a grader that needs the judgment, e.g. an llm rubric"
                    % (score, threshold, "; ".join(why))
                )
    finally:
        shutil.rmtree(ws_root, ignore_errors=True)


def check_case(
    case_dir, run_scaffolds, agents_dir=None, skills_dir=None, threshold=0.8
):
    """(name, errors, info) for one case directory."""
    errs = []
    info = {"tags": [], "agent": None, "control": False}
    name = os.path.basename(case_dir)
    prompt_path = os.path.join(case_dir, "prompt.md")
    if not os.path.isfile(prompt_path):
        return name, ["no prompt.md (this suite keeps every prompt in prompt.md)"], info
    try:
        fm, body = read_frontmatter(prompt_path)
    except (FrontmatterError, ValueError) as e:
        return name, ["prompt.md: %s" % e], info
    for k in sorted(fm):
        if k not in PROMPT_KEYS:
            errs.append(
                "prompt.md: unknown frontmatter key %r (CLI 2.1.304 rejects it)" % k
            )
        elif k in FORBIDDEN_PROMPT_KEYS:
            errs.append(
                "prompt.md: %r is not set per case: %s" % (k, FORBIDDEN_PROMPT_KEYS[k])
            )
    if not body.strip():
        errs.append("prompt.md: empty prompt body")
    tags = fm.get("tags") or []
    if not isinstance(tags, list) or not tags:
        errs.append("prompt.md: no tags (every case names its pass: core or core-bash)")
        tags = []
    info["tags"] = tags
    info["control"] = "control" in tags
    for t in tags:
        if t not in KNOWN_TAGS:
            errs.append(
                "prompt.md: unknown tag %r (known: %s)"
                % (t, ", ".join(sorted(KNOWN_TAGS)))
            )
    passes = [t for t in tags if t in PASSES]
    if tags and len(passes) != 1:
        errs.append(
            "prompt.md: tags must name exactly one pass, core or core-bash (got %s)"
            % (passes or "none")
        )
    if ("needs-bash" in tags) != ("core-bash" in tags):
        errs.append(
            "prompt.md: needs-bash and core-bash go together: only the core-bash pass grants Bash"
        )
    allowed = set(fm.get("allowed_tools") or [])
    for t in tags:
        allowed |= TAG_TOOLS.get(t, set())

    # case.yaml and the scaffold
    scaffold = None
    cy_path = os.path.join(case_dir, "case.yaml")
    if os.path.isfile(cy_path):
        cy = read_case_yaml(cy_path)
        if cy.get("schema_version") != "1.1":
            errs.append('case.yaml: schema_version must be "1.1"')
        if cy.get("name") != name:
            errs.append(
                "case.yaml: name %r is not the directory name %r"
                % (cy.get("name"), name)
            )
        scaffold = cy.get("scaffold_script")
    if (
        os.path.isfile(os.path.join(case_dir, "scaffold.sh"))
        and scaffold != "scaffold.sh"
    ):
        errs.append(
            "scaffold.sh exists but case.yaml does not name it in context.scaffold_script: it never runs"
        )
    if scaffold is None:
        errs.append(
            "no scaffold: every run starts in an empty workspace, so each case builds its own"
        )
    elif not os.path.isfile(os.path.join(case_dir, scaffold)):
        errs.append("case.yaml names scaffold %r, which does not exist" % scaffold)
        scaffold = None
    else:
        p = subprocess.run(
            ["bash", "-n", os.path.join(case_dir, scaffold)],
            capture_output=True,
            text=True,
            check=False,
        )
        if p.returncode != 0:
            errs.append("%s fails bash -n: %s" % (scaffold, p.stderr.strip()))
            scaffold = None

    # graders
    gdir = os.path.join(case_dir, "graders")
    gfiles = (
        sorted(f for f in os.listdir(gdir) if f.endswith(".md"))
        if os.path.isdir(gdir)
        else []
    )
    if not gfiles:
        errs.append("no graders/*.md: a case without a grader fails to load")
    result_scored = step = deterministic = False
    has_llm = False
    located = None
    scored = []  # graders that count toward the score in a two-arm run
    for gf in gfiles:
        label = "graders/%s" % gf
        try:
            g, gbody = read_frontmatter(os.path.join(gdir, gf))
        except (FrontmatterError, ValueError) as e:
            errs.append("%s: %s" % (label, e))
            continue
        gtype = g.get("type")
        if gtype not in GRADER_KEYS:
            errs.append(
                "%s: type %r is not one of %s"
                % (label, gtype, ", ".join(sorted(GRADER_KEYS)))
            )
            continue
        for k in sorted(g):
            if k not in GRADER_COMMON | GRADER_KEYS[gtype]:
                errs.append(
                    "%s: key %r does not belong to a %s grader" % (label, k, gtype)
                )
        arm = g.get("arm")
        if arm not in (None, "with-only", "both"):
            errs.append("%s: arm %r is not with-only or both" % (label, arm))
        auto_excluded = (
            gtype == "tool_used" and g.get("tool") == "Skill" and arm != "both"
        )
        if arm != "with-only" and not auto_excluded:
            scored.append(dict(g, label=label))
        if gtype in DETERMINISTIC:
            deterministic = True
        if gtype in STEP:
            step = True
        if gtype == "regex":
            pattern = g.get("pattern")
            if not isinstance(pattern, str) or not pattern:
                errs.append("%s: regex grader has no pattern" % label)
                continue
            if "(?i)" in pattern:
                errs.append(
                    "%s: inline (?i) is not supported by the CLI; use flags: i" % label
                )
            try:
                re.compile(pattern, js_flags(g.get("flags")))
            except (re.error, ValueError) as e:
                errs.append("%s: pattern does not compile: %s" % (label, e))
                continue
            target = g.get("target", "last_message")
            if arm != "with-only" and target != "trace":
                result_scored = True
            if gf == "located.md":
                located = (pattern, g.get("flags"))
        if gtype == "file_exists" and arm != "with-only":
            result_scored = True
        if gtype == "tool_used":
            if g.get("max") == 0 and g.get("tool") not in allowed:
                errs.append(
                    "%s: asserts %s is never called, but the case can never call it: "
                    "a grader that cannot fail" % (label, g.get("tool"))
                )
            m = SUBAGENT_RE.search(str(g.get("input_match", "")))
            if g.get("tool") == "Agent" and m:
                info["agent"] = m.group(1)
                if agents_dir and not os.path.isfile(
                    os.path.join(agents_dir, m.group(1) + ".md")
                ):
                    errs.append(
                        "%s dispatches agent %r, which has no %s.md in %s: the case can only fail"
                        % (label, m.group(1), m.group(1), agents_dir)
                    )
            ms = SKILL_RE.search(str(g.get("input_match", "")))
            if (
                g.get("tool") == "Skill"
                and ms
                and g.get("max") != 0
                and skills_dir
                and not os.path.isfile(
                    os.path.join(skills_dir, ms.group(1), "SKILL.md")
                )
            ):
                errs.append(
                    "%s invokes skill %r, which has no %s/SKILL.md in %s: the case can only fail"
                    % (label, ms.group(1), ms.group(1), skills_dir)
                )
        if gtype == "llm":
            has_llm = True
            crit = (gbody or "") + str(g.get("criteria", ""))
            if "PASS" not in crit or "FAIL" not in crit:
                errs.append(
                    "%s: an llm rubric needs concrete PASS and FAIL lines" % label
                )
    if gfiles and not result_scored:
        errs.append(
            "no scored deterministic result grader (a regex or file_exists that is not "
            "arm: with-only and does not target the trace)"
        )
    if gfiles and not step:
        errs.append("no step grader (tool_used or tool_order)")
    if has_llm and not deterministic:
        errs.append("an llm grader with no deterministic grader beside it")
    if run_scaffolds and scaffold and not errs:
        run_scaffold(case_dir, scaffold, body, located, errs, scored, threshold)
    return name, errs, info


def check(root, run_scaffolds, agents_dir=None, skills_dir=None, threshold=0.8):
    cases = discover(root)
    errors, warnings, seen = [], [], {}
    positives, controls = {}, set()
    for d in cases:
        name, errs, info = check_case(
            d, run_scaffolds, agents_dir, skills_dir, threshold
        )
        rel = os.path.relpath(d, root)
        if name in seen:
            errs.append(
                "case name %r is also used by %s: names key the report and the trend"
                % (name, seen[name])
            )
        seen[name] = rel
        errors.extend("%s: %s" % (rel, e) for e in errs)
        if info["agent"]:
            if info["control"]:
                controls.add(info["agent"])
            else:
                positives.setdefault(info["agent"], []).append(rel)
    for agent in sorted(set(positives) - controls):
        warnings.append(
            "agent %s has positive cases (%s) and no negative control: an agent that "
            "flags everything scores 100%% on them"
            % (agent, ", ".join(positives[agent]))
        )
    return cases, errors, warnings


def main(argv=None):
    ap = argparse.ArgumentParser(description="Lint the behavioral eval suite.")
    ap.add_argument(
        "--root", help="eval directory (default: evals/ at the repository root)"
    )
    ap.add_argument(
        "--run-scaffolds",
        action="store_true",
        help="also run each scaffold in a temp workspace",
    )
    ap.add_argument(
        "--list", action="store_true", help="print the discovered cases and exit"
    )
    ap.add_argument(
        "--agents-dir",
        help="where dispatched agents must exist (default: .claude/agents/)",
    )
    ap.add_argument(
        "--skills-dir",
        help="where invoked skills must exist (default: .claude/skills/)",
    )
    ap.add_argument(
        "--threshold",
        type=float,
        default=0.8,
        help="the per-case pass mark the paid run uses (default 0.8, EVALS_THRESHOLD)",
    )
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test()
    root = a.root or os.path.join(REPO_ROOT, "evals")
    if not os.path.isdir(root):
        if a.root:
            print("check-evals: %s is not a directory" % root, file=sys.stderr)
            return 2
        print("check-evals: no evals/ directory -- nothing to check (0 cases).")
        return 0
    if a.run_scaffolds:
        for tool in ("bash", "git"):
            if shutil.which(tool) is None:
                print(
                    "check-evals: --run-scaffolds needs %s on PATH" % tool,
                    file=sys.stderr,
                )
                return 2
    if a.list:
        for d in discover(root):
            print(os.path.relpath(d, root))
        return 0
    agents_dir = a.agents_dir or os.path.join(REPO_ROOT, ".claude", "agents")
    skills_dir = a.skills_dir or os.path.join(REPO_ROOT, ".claude", "skills")
    cases, errors, warnings = check(
        root, a.run_scaffolds, agents_dir, skills_dir, a.threshold
    )
    for e in errors:
        print("check-evals: FAIL %s" % e)
    for w in warnings:
        print("check-evals: WARN %s" % w)
    if not cases:
        errors.append("no cases")
        print(
            "check-evals: FAIL no cases under %s -- refusing to report a clean scan of nothing"
            % root
        )
    print(
        "check-evals: %d case(s) checked%s, %d violation(s), %d warning(s)"
        % (
            len(cases),
            " and scaffolded" if a.run_scaffolds else "",
            len(errors),
            len(warnings),
        )
    )
    return 1 if errors else 0


# --- self-test ---------------------------------------------------------------

GOOD_PROMPT = """---
description: "a case"
tags: [core]
max_turns: 20
allowed_tools: [Agent, Read]
---

Run the gate against `issue.md`.
"""
GOOD_SCAFFOLD = "#!/usr/bin/env bash\nset -eu\necho 'the issue' > issue.md\necho 'planted_marker' > src.py\n"
GOOD_GRADERS = {
    "dispatched.md": '---\ntype: tool_used\ntool: Agent\ninput_match: \'"subagent_type"\\s*:\\s*"(trueppm:)?rbac-check"\'\narm: with-only\n---\n',
    "located.md": "---\ntype: regex\npattern: 'planted_marker'\nweight: 1\n---\n",
}


def build_case(
    root,
    name="c1",
    group="g",
    prompt=GOOD_PROMPT,
    scaffold=GOOD_SCAFFOLD,
    graders=None,
    case_yaml=None,
):
    d = os.path.join(root, group, name)
    os.makedirs(os.path.join(d, "graders"), exist_ok=True)
    with open(os.path.join(d, "prompt.md"), "w") as fh:
        fh.write(prompt)
    with open(os.path.join(d, "case.yaml"), "w") as fh:
        fh.write(
            case_yaml
            if case_yaml is not None
            else 'schema_version: "1.1"\nname: %s\ncontext:\n  scaffold_script: scaffold.sh\n'
            % name
        )
    if scaffold is not None:
        with open(os.path.join(d, "scaffold.sh"), "w") as fh:
            fh.write(scaffold)
    for fn, text in (GOOD_GRADERS if graders is None else graders).items():
        with open(os.path.join(d, "graders", fn), "w") as fh:
            fh.write(text)
    return d


def self_test():
    # A git hook exports GIT_DIR and friends, which would point every scratch-repo git
    # command below at the outer repository. Clear them before the first git command.
    for var in (
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_PREFIX",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
    ):
        os.environ.pop(var, None)
    script = os.path.abspath(__file__)
    failures = []
    ran = 0
    # The agents and skills the fixture cases dispatch, so the self-test never depends on
    # which agents this checkout still has.
    comp = tempfile.mkdtemp(prefix="check-evals-comp-")
    os.makedirs(os.path.join(comp, "agents"))
    os.makedirs(os.path.join(comp, "skills", "adr"))
    for f in (
        os.path.join(comp, "agents", "rbac-check.md"),
        os.path.join(comp, "skills", "adr", "SKILL.md"),
    ):
        with open(f, "w") as fh:
            fh.write("---\nname: x\n---\n")

    def run(root, *extra):
        p = subprocess.run(
            [
                sys.executable,
                script,
                "--root",
                root,
                "--agents-dir",
                os.path.join(comp, "agents"),
                "--skills-dir",
                os.path.join(comp, "skills"),
            ]
            + list(extra),
            capture_output=True,
            text=True,
            check=False,
        )
        return p.returncode, p.stdout + p.stderr

    def case_result(label, want_rc, want_text, mutate, extra=("--run-scaffolds",)):
        nonlocal ran
        ran += 1
        tmp = tempfile.mkdtemp(prefix="check-evals-st-")
        try:
            mutate(tmp)
            rc, out = run(tmp, *extra)
            verdict = re.search(r"check-evals: \d+ case\(s\) checked", out)
            if rc != want_rc:
                failures.append(
                    "%s: wanted exit %d, got %d\n%s" % (label, want_rc, rc, out)
                )
            elif not verdict and want_rc in (0, 1):
                failures.append(
                    "%s: no count line: the check did not reach a verdict\n%s"
                    % (label, out)
                )
            elif want_text and want_text not in out:
                failures.append("%s: output lacks %r\n%s" % (label, want_text, out))
            else:
                print("SELF-TEST OK: %s" % label)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def with_graders(**changes):
        g = dict(GOOD_GRADERS)
        for k, v in changes.items():
            if v is None:
                g.pop(k.replace("_", "-") + ".md", None)
            else:
                g[k.replace("_", "-") + ".md"] = v
        return g

    case_result(
        "a well-formed case passes",
        0,
        "1 case(s) checked and scaffolded, 0 violation(s)",
        lambda t: build_case(t),
    )
    case_result(
        "an empty suite is refused",
        1,
        "refusing to report a clean scan of nothing",
        lambda t: os.makedirs(os.path.join(t, "g")),
    )
    case_result(
        "a case with no step grader fails",
        1,
        "no step grader",
        lambda t: build_case(t, graders=with_graders(dispatched=None)),
    )
    case_result(
        "a case whose only result grader is with-only fails",
        1,
        "no scored deterministic result grader",
        lambda t: build_case(
            t,
            graders=with_graders(
                located="---\ntype: regex\npattern: 'planted_marker'\narm: with-only\n---\n"
            ),
        ),
    )
    case_result(
        "a trace-only regex is not a result grader",
        1,
        "no scored deterministic result grader",
        lambda t: build_case(
            t,
            graders=with_graders(
                located="---\ntype: regex\ntarget: trace\npattern: 'planted_marker'\n---\n"
            ),
        ),
    )
    case_result(
        "an unknown grader type fails",
        1,
        "is not one of",
        lambda t: build_case(t, graders=with_graders(extra="---\ntype: script\n---\n")),
    )
    case_result(
        "a key from another grader type fails",
        1,
        "does not belong to a regex grader",
        lambda t: build_case(
            t,
            graders=with_graders(
                located="---\ntype: regex\npattern: 'planted_marker'\ntool: Bash\n---\n"
            ),
        ),
    )
    case_result(
        "an llm rubric without PASS/FAIL fails",
        1,
        "concrete PASS and FAIL",
        lambda t: build_case(
            t, graders=with_graders(judged="---\ntype: llm\n---\n\nIs it good?\n")
        ),
    )
    case_result(
        "tool_used max: 0 on an ungranted tool fails",
        1,
        "a grader that cannot fail",
        lambda t: build_case(
            t,
            graders=with_graders(
                never="---\ntype: tool_used\ntool: Bash\nmin: 0\nmax: 0\narm: both\n---\n"
            ),
        ),
    )
    case_result(
        "an unknown prompt key fails",
        1,
        "unknown frontmatter key 'timeout'",
        lambda t: build_case(
            t, prompt=GOOD_PROMPT.replace("max_turns: 20", "timeout: 20")
        ),
    )
    case_result(
        "a per-case model fails",
        1,
        "'model' is not set per case",
        lambda t: build_case(
            t, prompt=GOOD_PROMPT.replace("max_turns: 20", "model: sonnet")
        ),
    )
    case_result(
        "an unknown tag fails",
        1,
        "unknown tag 'smoke'",
        lambda t: build_case(t, prompt=GOOD_PROMPT.replace("[core]", "[core, smoke]")),
    )
    case_result(
        "needs-bash outside the core-bash pass fails",
        1,
        "needs-bash and core-bash go together",
        lambda t: build_case(
            t, prompt=GOOD_PROMPT.replace("[core]", "[core, needs-bash]")
        ),
    )
    case_result(
        "a scaffold case.yaml does not name never runs",
        1,
        "it never runs",
        lambda t: build_case(t, case_yaml='schema_version: "1.1"\nname: c1\n'),
    )
    case_result(
        "a scaffold with a syntax error fails",
        1,
        "fails bash -n",
        lambda t: build_case(t, scaffold="#!/usr/bin/env bash\nif then\n"),
    )
    case_result(
        "a case.yaml name that is not the directory fails",
        1,
        "is not the directory name",
        lambda t: build_case(
            t,
            case_yaml='schema_version: "1.1"\nname: other\ncontext:\n  scaffold_script: scaffold.sh\n',
        ),
    )
    case_result(
        "two cases with one name fail",
        1,
        "is also used by",
        lambda t: (build_case(t, group="g1"), build_case(t, group="g2")),
    )
    case_result(
        "a scaffold that exits non-zero fails",
        1,
        "scaffold exited 3",
        lambda t: build_case(t, scaffold="#!/usr/bin/env bash\nexit 3\n"),
    )
    case_result(
        "a file the prompt names but the scaffold never makes fails",
        1,
        "does not create it",
        lambda t: build_case(
            t, scaffold="#!/usr/bin/env bash\necho planted_marker > other.md\n"
        ),
    )
    case_result(
        "a located pattern the briefing already contains, with nothing else scored, fails",
        1,
        "restating reply scores 1.00",
        lambda t: build_case(
            t, scaffold="#!/usr/bin/env bash\necho planted_marker > issue.md\n"
        ),
    )
    case_result(
        "a scored llm rubric beside a briefing-matching located grader passes",
        0,
        "0 violation(s)",
        lambda t: build_case(
            t,
            scaffold="#!/usr/bin/env bash\necho planted_marker > issue.md\n",
            graders=with_graders(
                judged="---\ntype: llm\nweight: 2\n---\n\nPASS if x.\nFAIL if y.\n"
            ),
        ),
    )
    case_result(
        "a with-only llm rubric does not rescue a briefing-matching located grader",
        1,
        "restating reply scores 1.00",
        lambda t: build_case(
            t,
            scaffold="#!/usr/bin/env bash\necho planted_marker > issue.md\n",
            graders=with_graders(
                judged="---\ntype: llm\narm: with-only\n---\n\nPASS if x.\nFAIL if y.\n"
            ),
        ),
    )
    case_result(
        "a located pattern the fixture never planted fails",
        1,
        "matches nothing the scaffold built",
        lambda t: build_case(
            t, scaffold="#!/usr/bin/env bash\necho nothing > issue.md\n"
        ),
    )
    case_result(
        "without --run-scaffolds the planted check is skipped",
        0,
        "1 case(s) checked, 0 violation(s)",
        lambda t: build_case(
            t, scaffold="#!/usr/bin/env bash\necho nothing > issue.md\n"
        ),
        extra=(),
    )
    case_result(
        "a positive case with no negative control only warns",
        0,
        "no negative control",
        lambda t: build_case(t),
    )
    case_result(
        "a negative control silences the warning",
        0,
        "0 warning(s)",
        lambda t: (
            build_case(t),
            build_case(
                t, name="c2", prompt=GOOD_PROMPT.replace("[core]", "[core, control]")
            ),
        ),
    )
    # Round 2: a restating reply must score below the threshold.
    brief_marker = "#!/usr/bin/env bash\necho planted_marker > issue.md\n"

    def judged(w):
        return "---\ntype: llm\nweight: %d\n---\n\nPASS if x.\nFAIL if y.\n" % w

    case_result(
        "a pattern the prompt body itself names counts as briefing",
        1,
        "restating reply scores 1.00",
        lambda t: build_case(
            t,
            prompt=GOOD_PROMPT.replace(
                "against `issue.md`.",
                "against `issue.md`; start at app/planted_marker.",
            ),
        ),
    )
    case_result(
        "restatable weight at the threshold fails (located 4, judged 1)",
        1,
        "restating reply scores 0.80",
        lambda t: build_case(
            t,
            scaffold=brief_marker,
            graders=with_graders(
                located="---\ntype: regex\npattern: 'planted_marker'\nweight: 4\n---\n",
                judged=judged(1),
            ),
        ),
    )
    case_result(
        "restatable weight under the threshold passes (located 1, judged 2)",
        0,
        "0 violation(s)",
        lambda t: build_case(
            t, scaffold=brief_marker, graders=with_graders(judged=judged(2))
        ),
    )
    case_result(
        "a scored step grader does not rescue a restating case",
        1,
        "restating reply scores 1.00",
        lambda t: build_case(
            t,
            scaffold=brief_marker,
            graders=with_graders(
                read="---\ntype: tool_used\ntool: Read\narm: both\n---\n"
            ),
        ),
    )
    case_result(
        "a file only the work creates does rescue it",
        0,
        "0 violation(s)",
        lambda t: build_case(
            t,
            scaffold=brief_marker,
            graders=with_graders(
                made="---\ntype: file_exists\npath: out/report.md\n---\n"
            ),
        ),
    )
    case_result(
        "a dispatched agent that does not exist fails",
        1,
        "dispatches agent 'gone-agent'",
        lambda t: build_case(
            t,
            graders=with_graders(
                dispatched='---\ntype: tool_used\ntool: Agent\ninput_match: \'"subagent_type"\\s*:\\s*"(trueppm:)?gone-agent"\'\narm: with-only\n---\n'
            ),
        ),
        extra=(),
    )
    case_result(
        "an invoked skill that does not exist fails",
        1,
        "invokes skill 'gone-skill'",
        lambda t: build_case(
            t,
            graders=with_graders(
                fired='---\ntype: tool_used\ntool: Skill\ninput_match: \'"skill"\\s*:\\s*"(?:trueppm:)?gone-skill"\'\n---\n'
            ),
        ),
        extra=(),
    )
    case_result(
        "an existing skill passes the existence check",
        0,
        "0 violation(s)",
        lambda t: build_case(
            t,
            graders=with_graders(
                fired='---\ntype: tool_used\ntool: Skill\ninput_match: \'"skill"\\s*:\\s*"(?:trueppm:)?adr"\'\n---\n'
            ),
        ),
        extra=(),
    )
    case_result(
        "an inline (?i) fails",
        1,
        "use flags: i",
        lambda t: build_case(
            t,
            graders=with_graders(
                located="---\ntype: regex\npattern: '(?i)planted_marker'\n---\n"
            ),
        ),
    )

    # Discovery: nesting is seen; the CLI's results/ dir and git-ignored cases are not.
    ran += 1
    tmp = tempfile.mkdtemp(prefix="check-evals-st-")
    try:
        build_case(tmp, group="a/b/deep", name="nested")
        build_case(os.path.join(tmp, "results"), group="2026", name="stale")
        build_case(tmp, group="scratch", name="ignored")
        subprocess.run(["git", "init", "-q", tmp], check=False, capture_output=True)
        with open(os.path.join(tmp, ".gitignore"), "w") as fh:
            fh.write("scratch/\n")
        listed = [os.path.relpath(d, tmp) for d in discover(tmp)]
        if listed == [os.path.join("a", "b", "deep", "nested")]:
            print(
                "SELF-TEST OK: discovery finds nested cases and skips results/ and ignored paths"
            )
        else:
            failures.append("discovery listed %r" % listed)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    shutil.rmtree(comp, ignore_errors=True)
    for f in failures:
        print("SELF-TEST FAIL: %s" % f, file=sys.stderr)
    print("check-evals self-test: %d case(s), %d failure(s)" % (ran, len(failures)))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
