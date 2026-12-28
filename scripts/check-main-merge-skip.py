#!/usr/bin/env python3
"""Check the reduced main pipeline for MR merge pushes stays consistent (#5086).

A push to `main` that is a GitLab MR merge commit sets `MAIN_MERGE_PUSH=true`
in `workflow:rules`, and every job the MR pipeline already proved carries
`!reference [.skip-on-main-merge, rules]` so it does not run a second time.
Under semi-linear history the merge commit's tree is byte-identical to the MR
head the MR pipeline tested, so the second run proved nothing new.
docs/harness/reduced-main-pipeline.md is the full contract.

The skip is opt-in per job, so a job that misses it still runs on main: the
failure mode is over-running, never under-validating. This check removes the
silence around the two ways that contract can still rot:

1. A job that runs on a main push neither carries the skip nor is on the KEEP
   list below. That is an over-run nobody decided on, and the list stops
   saying what main runs.
2. A job carries the skip although its MR arm does not cover its main arm: the
   main rule matches paths the MR rule does not (or runs where the MR rule is
   manual or absent). Skipping that job on main drops validation the MR never
   did. Either keep it, or record the narrowing in NARROWED with the reason
   the nightly full run is an acceptable backstop.

It also fails when a kept job `needs:` a skipped job without `optional: true`
(the merge-push pipeline would fail to create), when ANY non-optional `needs:`
target can be absent from a pipeline that creates the dependent job (MR, main,
tag, schedule or web run; GitLab then rejects the pipeline with zero jobs), so
a dependent's `changes:` must be a subset of its target's, when a KEEP/NARROWED
entry is stale, and when the workflow rules stop routing the three pipeline kinds the
way the design requires: an MR merge push gets MAIN_MERGE_PUSH, while the
direct-push release commit, the nightly schedule and a web-triggered run on
main keep the full set.

What this cannot see: it evaluates `rules:` with `changes:`/`exists:` assumed
true, so it reasons about which jobs CAN run, not which ran on a given diff;
and it cannot prove that GitLab's merge-commit message still carries "See
merge request" (the first post-merge main pipeline does that, see the doc).

Usage: scripts/check-main-merge-skip.py [--self-test] [--root DIR] [--report]
"""

from __future__ import annotations

import argparse
import copy
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml

SKIP_ANCHOR = ".skip-on-main-merge"

# Jobs that still run on an MR merge push, and why. Everything else with a
# main arm must carry the skip.
KEEP: dict[str, str] = {
    "pages": "deploys the website from main; nothing on an MR deploys",
    "website:build": "pages needs it; .rules-website is deliberately not skipped",
    "helm:demo-upgrade": "main-only drill (no MR arm)",
    "ci:build-deploy-images": "the drills' non-optional root; must co-occur with them",
    "helm:install": "deploy drill, main arm path-filtered, not interruptible",
    "helm:install:helm4": "deploy drill, main-only helm 4 leg",
    "helm:upgrade": "deploy drill",
    "helm:upgrade:helm4": "deploy drill, main-only helm 4 leg",
    "helm:demo": "deploy drill",
    "helm:walkthrough": "deploy drill",
    "helm:restricted": "deploy drill",
    "helm:netpol": "deploy drill",
    "helm:cnpg-failover": "deploy drill",
    "helm:valkey-failover": "deploy drill",
    "compose:prod": "deploy drill",
    "compose:prod:tls": "deploy drill",
    "compose:dev": "deploy drill",
    "compose:demo": "deploy drill",
    "backup:restore-drill": "deploy drill",
    "web:integration": "main arm is broader than its MR arm (full-stack paths)",
    "api:audit-upgrade-drill": "main arm is unconditional, MR arm path-filtered",
    "api:test-durations": "manual on main; costs nothing unless clicked",
    "ci:build-api-image": "registry feeder, content-tagged, change-gated",
    "ci:build-scheduler-image": "registry feeder",
    "ci:build-wasm-image": "registry feeder",
    "ci:build-integration-image": "registry feeder",
    "ci:build-keycloak-image": "registry feeder",
    "ci:mirror-playwright-base": "registry feeder",
    "boundary:check": "reads tracker state, main/schedule only",
    "tracker:release-labels": "reads tracker state, main/schedule only",
    "security:gitleaks:history": "full-history scan, main only",
    "release:backfill-sbom-attestation": "manual, main only",
    "scheduler:test-lowest": "#5319: main arm deliberately broader than MR arm",
    "scheduler:test:compat": "#5319: main arm deliberately broader than MR arm",
    "scheduler:lint": "the #5319 compat legs need it non-optionally",
}

# Jobs that must run on EVERY MR merge push and ONLY there: the guard that
# checks the merge-push claim (#5086, ADR-1600). They never carry the skip,
# must not be allow_failure, and are exempt from KEEP (they did not run on main
# before the skip existed).
GUARDS: dict[str, str] = {
    "main:merge-provenance": "asserts the merged tree is the one a green MR pipeline tested",
}

# Skipped jobs whose main arm is broader than their MR arm, accepted because the
# nightly SONAR_SCHEDULED run on main (changes: evaluates true) covers the gap
# within a day. Keep this short: every entry is validation main used to do.
NARROWED: dict[str, str] = {
    "scheduler:test": ".gitlab-ci.yml-only change; MR keys on .gitlab/ci/scheduler.yml (#5319)",
    "scheduler:post-test": "same as scheduler:test",
    "scheduler:snapshot-regression": "same as scheduler:test",
}

KEYWORDS = {
    "workflow",
    "default",
    "include",
    "stages",
    "variables",
    "image",
    "services",
    "cache",
    "before_script",
    "after_script",
}

MERGE_MSG = (
    "Merge branch 'feat/1-x' into 'main'\n\nfeat(web): x\n\nCloses #1\n\n"
    "See merge request trueppm/trueppm!3814\n"
)
RELEASE_MSG = "chore(release): bump version to 0.5.0\n"
BASE = {
    "CI_COMMIT_BRANCH": "main",
    "CI_DEFAULT_BRANCH": "main",
    "CI_COMMIT_REF_NAME": "main",
}
CONTEXTS: dict[str, dict[str, str]] = {
    "merge_push": {
        **BASE,
        "CI_PIPELINE_SOURCE": "push",
        "CI_COMMIT_MESSAGE": MERGE_MSG,
    },
    "release_push": {
        **BASE,
        "CI_PIPELINE_SOURCE": "push",
        "CI_COMMIT_MESSAGE": RELEASE_MSG,
    },
    "sonar_schedule": {
        **BASE,
        "CI_PIPELINE_SOURCE": "schedule",
        "SONAR_SCHEDULED": "true",
        "CI_COMMIT_MESSAGE": MERGE_MSG,
    },
    "web_run": {**BASE, "CI_PIPELINE_SOURCE": "web", "CI_COMMIT_MESSAGE": MERGE_MSG},
    "mr_event": {
        "CI_PIPELINE_SOURCE": "merge_request_event",
        "CI_DEFAULT_BRANCH": "main",
        "CI_MERGE_REQUEST_EVENT_TYPE": "detached",
        "CI_COMMIT_REF_NAME": "feat/1-x",
        "CI_MERGE_REQUEST_IID": "1",
        "CI_COMMIT_MESSAGE": "feat(web): x\n",
    },
}


class Ref(list):  # type: ignore[type-arg]
    """A `!reference [...]` node, resolved after the whole config is loaded."""


class _Loader(yaml.SafeLoader):
    pass


_Loader.add_constructor("!reference", lambda ld, n: Ref(ld.construct_sequence(n)))


def load(root: Path) -> dict[str, Any]:
    doc: dict[str, Any] = yaml.load(
        (root / ".gitlab-ci.yml").read_text(), Loader=_Loader
    )
    for inc in doc.get("include", []) or []:
        local = inc["local"] if isinstance(inc, dict) else inc
        sub = yaml.load((root / local.lstrip("/")).read_text(), Loader=_Loader) or {}
        for k, v in sub.items():
            doc.setdefault(k, v)
    return doc


def _merge(base: Any, over: Any) -> Any:
    if isinstance(base, dict) and isinstance(over, dict):
        out = dict(base)
        for k, v in over.items():
            out[k] = _merge(base[k], v) if k in base else v
        return out
    return over


def _extends(doc: dict[str, Any], name: str) -> dict[str, Any]:
    job = doc[name]
    ext = job.get("extends") or []
    merged: dict[str, Any] = {}
    for e in [ext] if isinstance(ext, str) else ext:
        merged = _merge(merged, _extends(doc, e))
    return _merge(merged, {k: v for k, v in job.items() if k != "extends"})


def _refs(doc: dict[str, Any], node: Any) -> Any:
    if isinstance(node, Ref):
        tgt: Any = _extends(doc, node[0])
        for k in node[1:]:
            tgt = tgt[k]
        return _refs(doc, copy.deepcopy(tgt))
    if isinstance(node, list):
        out: list[Any] = []
        for x in node:
            r = _refs(doc, x)
            out.extend(r) if isinstance(x, Ref) and isinstance(r, list) else out.append(
                r
            )
        return out
    if isinstance(node, dict):
        return {k: _refs(doc, v) for k, v in node.items()}
    return node


def jobs(doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        n: _refs(doc, _extends(doc, n))
        for n, v in doc.items()
        if n not in KEYWORDS and not n.startswith(".") and isinstance(v, dict)
    }


_TOK = re.compile(
    r"""\s*(\(|\)|&&|\|\||==|!=|=~|!~|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"""
    r"""|/(?:[^/\\]|\\.)*/[a-z]*|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|null)"""
)


def evaluate(expr: str, env: dict[str, str]) -> bool:
    """Evaluate a GitLab `rules:if` expression (the subset this repo uses)."""
    toks: list[str] = []
    pos, s = 0, expr.strip()
    while pos < len(s):
        m = _TOK.match(s, pos)
        if not m:
            raise ValueError(f"cannot parse rules:if {expr!r} at {s[pos:]!r}")
        toks.append(m.group(1))
        pos = m.end()
    i = 0

    def val(t: str) -> str | None:
        if t.startswith("$"):
            return env.get(t.strip("${}"))
        if t[0] in "\"'":
            return t[1:-1]
        return None if t == "null" else t

    def atom() -> bool:
        nonlocal i
        t = toks[i]
        i += 1
        if t == "(":
            r = disj()
            i += 1
            return r
        if i < len(toks) and toks[i] in ("==", "!=", "=~", "!~"):
            op, rhs = toks[i], toks[i + 1]
            i += 2
            lv = val(t)
            if op in ("==", "!="):
                return (lv == val(rhs)) == (op == "==")
            m = re.fullmatch(r"/(.*)/([a-z]*)", rhs, re.S)
            assert m, rhs
            hit = (
                lv is not None
                and re.search(m.group(1), lv, re.I if "i" in m.group(2) else 0)
                is not None
            )
            return hit == (op == "=~")
        return bool(val(t))

    def conj() -> bool:
        nonlocal i
        r = atom()
        while i < len(toks) and toks[i] == "&&":
            i += 1
            r = atom() and r
        return r

    def disj() -> bool:
        nonlocal i
        r = conj()
        while i < len(toks) and toks[i] == "||":
            i += 1
            r = conj() or r
        return r

    out = disj()
    if i != len(toks):
        raise ValueError(f"trailing tokens in rules:if {expr!r}")
    return out


def first_rule(
    rules: list[dict[str, Any]] | None, env: dict[str, str]
) -> dict[str, Any] | None:
    if rules is None:
        return {}
    for r in rules:
        if "if" not in r or evaluate(r["if"], env):
            return r
    return None


def runs(job: dict[str, Any], env: dict[str, str]) -> bool:
    r = first_rule(job.get("rules"), env)
    return r is not None and r.get("when", "on_success") != "never"


def workflow_env(
    doc: dict[str, Any], ctx: str
) -> tuple[dict[str, str] | None, dict[str, Any] | None]:
    env = dict(CONTEXTS[ctx])
    for r in doc["workflow"]["rules"]:
        if "if" in r and not evaluate(r["if"], env):
            continue
        if r.get("when") == "never":
            return None, r
        env.update({k: str(v) for k, v in (r.get("variables") or {}).items()})
        return env, r
    return None, None


def _paths(rule: dict[str, Any]) -> set[str] | None:
    ch = rule.get("changes")
    if ch is None:
        return None
    return set(ch["paths"] if isinstance(ch, dict) else ch)


def mr_covers_main(
    job: dict[str, Any], main_env: dict[str, str], mr_env: dict[str, str]
) -> str | None:
    """None if the MR arm runs wherever the main arm does, else why not."""
    main_r = first_rule(job.get("rules"), main_env)
    mr_r = first_rule(job.get("rules"), mr_env)
    assert main_r is not None
    if mr_r is None or mr_r.get("when") == "never":
        return "no MR arm"
    if mr_r.get("when") == "manual" and main_r.get("when") != "manual":
        return "manual on MR, automatic on main"
    mp, rp = _paths(main_r), _paths(mr_r)
    if rp is None:
        return None
    if mp is None:
        return "main arm unconditional, MR arm path-filtered"
    extra = mp - rp
    return f"main arm also matches {sorted(extra)}" if extra else None


TAG_ENV = {
    "CI_PIPELINE_SOURCE": "push",
    "CI_COMMIT_TAG": "v1.0.0",
    "CI_COMMIT_REF_NAME": "v1.0.0",
    "CI_DEFAULT_BRANCH": "main",
    "CI_COMMIT_MESSAGE": RELEASE_MSG,
}


def _schedules(
    job: dict[str, Any], env: dict[str, str], diffed: bool
) -> bool | set[str]:
    """When `job` is created: True always, else the `changes:` paths (empty: never).

    `diffed` is False where GitLab evaluates every `changes:` as true.
    """
    if job.get("rules") is None:
        return True
    paths: set[str] = set()
    for r in job["rules"]:
        if "if" in r and not evaluate(r["if"], env):
            continue
        never = r.get("when") == "never"
        p = _paths(r) if diffed else None
        if p is None:
            return paths if never else True
        if not never:
            paths |= p
    return paths


def _covered(path: str, by: set[str]) -> bool:
    """Exact entry, or under a `dir/**/*` entry. Anything subtler fails closed."""
    return path in by or any(
        q.endswith(("/**/*", "/**")) and path.startswith(q[: q.index("**")]) for q in by
    )


def needs_gaps(doc: dict[str, Any], js: dict[str, dict[str, Any]]) -> list[str]:
    """Non-optional `needs:` whose target can be absent beside the dependent."""
    envs = {"tag": TAG_ENV}
    for ctx in CONTEXTS:
        env, _ = workflow_env(doc, ctx)
        if env is not None:
            envs[ctx] = env
    found: dict[tuple[str, str, str], list[str]] = {}
    for n, j in js.items():
        for need in j.get("needs") or []:
            if isinstance(need, dict) and ("job" not in need or need.get("optional")):
                continue
            name = need if isinstance(need, str) else need["job"]
            for ctx, env in envs.items():
                diffed = (
                    env["CI_PIPELINE_SOURCE"] in ("push", "merge_request_event")
                    and "CI_COMMIT_TAG" not in env
                )
                mine = _schedules(j, env, diffed)
                theirs = _schedules(js[name], env, diffed) if name in js else set()
                if not mine or theirs is True:
                    continue
                if not theirs:
                    why = "which is not created there"
                elif mine is True:
                    why = "which is path-filtered while the dependent is not"
                else:
                    miss = sorted(p for p in mine if not _covered(p, theirs))
                    if not miss:
                        continue
                    why = f"whose changes: lack {miss}"
                found.setdefault((n, name, why), []).append(ctx)
    return [
        f"{n} needs {name} without optional: true, {why} ({', '.join(ctxs)}): "
        "GitLab would reject that pipeline with zero jobs"
        for (n, name, why), ctxs in found.items()
    ]


def check(root: Path, report: bool = False) -> list[str]:
    doc = load(root)
    js = jobs(doc)
    errors: list[str] = []
    if SKIP_ANCHOR not in doc:
        return [f"{SKIP_ANCHOR} is not defined"]

    envs: dict[str, dict[str, str]] = {}
    for ctx in CONTEXTS:
        env, rule = workflow_env(doc, ctx)
        if env is None:
            errors.append(f"workflow: a {ctx} pipeline is not created")
            continue
        envs[ctx] = env
        flagged = env.get("MAIN_MERGE_PUSH") == "true"
        if flagged != (ctx == "merge_push"):
            errors.append(
                f"workflow: {ctx} {'sets' if flagged else 'does not set'} MAIN_MERGE_PUSH"
            )
        if (
            ctx == "merge_push"
            and rule
            and (rule.get("auto_cancel") or {}).get("on_new_commit") != "none"
        ):
            errors.append(
                "workflow: the MAIN_MERGE_PUSH rule must set auto_cancel.on_new_commit: none"
            )
    if errors:
        return errors

    full = dict(envs["merge_push"])
    full.pop("MAIN_MERGE_PUSH")  # what main ran before the skip existed
    on_main = {n for n, j in js.items() if runs(j, full)}
    kept = {n for n, j in js.items() if runs(j, envs["merge_push"])}
    skipped = on_main - kept
    if kept - on_main - set(GUARDS):
        errors.append(
            f"jobs run ONLY because of MAIN_MERGE_PUSH: {sorted(kept - on_main - set(GUARDS))}"
        )
    for n in sorted(GUARDS):
        if n not in js:
            errors.append(f"{n} is missing: every MR merge push must run it")
            continue
        if n not in kept:
            errors.append(
                f"{n} does not run on an MR merge push: every one must run it"
            )
        if n in on_main:
            errors.append(f"{n} must run only on an MR merge push (MAIN_MERGE_PUSH)")
        if js[n].get("allow_failure"):
            errors.append(
                f"{n} must not be allow_failure: a soft guard under-validates silently"
            )

    for n in sorted(set(KEEP) - set(js)):
        errors.append(f"KEEP lists {n}, which is not a job (stale entry)")
    for n in sorted(set(KEEP) & skipped):
        errors.append(f"{n} is on KEEP but carries the skip")
    for n in sorted(kept - set(KEEP) - set(GUARDS)):
        errors.append(
            f"{n} runs on a main merge push but is not on KEEP: add the skip "
            f"(!reference [{SKIP_ANCHOR}, rules]) or list it with a reason"
        )
    for n in sorted(set(NARROWED) - skipped):
        errors.append(
            f"NARROWED lists {n}, which is not skipped on a merge push (stale entry)"
        )
    for n in sorted(skipped):
        gap = mr_covers_main(js[n], full, envs["mr_event"])
        if gap and n not in NARROWED:
            errors.append(
                f"{n} is skipped on main but its MR pipeline does not cover it ({gap}): "
                "keep it, or record the narrowing in NARROWED"
            )
        elif not gap and n in NARROWED:
            errors.append(
                f"NARROWED lists {n}, but its MR arm already covers main (stale entry)"
            )
    for n in sorted(kept):
        for need in js[n].get("needs") or []:
            name = need if isinstance(need, str) else need.get("job")
            optional = isinstance(need, dict) and need.get("optional") is True
            if name in skipped and not optional:
                errors.append(
                    f"{n} (kept) needs {name} (skipped) without optional: true"
                )
    errors.extend(needs_gaps(doc, js))
    # The release commit is a direct push: it must get exactly what main ran
    # before the skip existed, which is what tag:wait-for-main waits on.
    if {n for n, j in js.items() if runs(j, envs["release_push"])} != on_main:
        errors.append("release_push: job set differs from the unskipped main set")
    # A NARROWED job's only backstop on main is the nightly full run.
    nightly = {n for n, j in js.items() if runs(j, envs["sonar_schedule"])}
    for n in sorted(set(NARROWED) - nightly):
        errors.append(
            f"NARROWED lists {n}, but the SONAR_SCHEDULED nightly does not run it"
        )

    if report:
        print(
            f"jobs={len(js)} on_main_push={len(on_main)} kept={len(kept)} skipped={len(skipped)} "
            f"narrowed={len(NARROWED)}"
        )
        print("kept:", " ".join(sorted(kept)))
        print("skipped:", " ".join(sorted(skipped)))
    return errors


_FIXTURE_WORKFLOW = """
workflow:
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_COMMIT_BRANCH == "main" && $CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_MESSAGE =~ /See merge request trueppm\\/trueppm!\\d+/'
      variables:
        MAIN_MERGE_PUSH: "true"
      auto_cancel:
        on_new_commit: none
    - if: '$CI_COMMIT_BRANCH == "main"'
      auto_cancel:
        on_new_commit: none
.skip-on-main-merge:
  rules:
    - if: '$MAIN_MERGE_PUSH == "true"'
      when: never
pages:
  needs: [website:build]
  rules:
    - if: '$CI_COMMIT_BRANCH == "main"'
website:build:
  rules:
    - if: '$CI_COMMIT_BRANCH == "main" || $CI_PIPELINE_SOURCE == "merge_request_event"'
main:merge-provenance:
  rules:
    - if: '$MAIN_MERGE_PUSH == "true"'
"""
_FIXTURE_SKIPPED = """
api:test:
  rules:
    - !reference [.skip-on-main-merge, rules]
    - if: '$CI_COMMIT_BRANCH == "main" || $CI_PIPELINE_SOURCE == "merge_request_event"'
      changes: [packages/api/**/*]
"""


_FIXTURE_NEEDS = """
.paths:
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
      changes: &build-paths [charts/**/*, scripts/a.sh]
web:build-images:
  rules:
    - !reference [.skip-on-main-merge, rules]
    - !reference [.paths, rules]
.drill:
  needs: [web:build-images]
web:drill:
  extends: .drill
  rules:
    - !reference [.skip-on-main-merge, rules]
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
      changes: *build-paths
"""


def self_test() -> int:
    global KEEP, NARROWED
    saved = (KEEP, NARROWED)
    KEEP, NARROWED = {"pages": "t", "website:build": "t"}, {}
    cases: list[tuple[str, str, str | None]] = [
        ("good config passes", _FIXTURE_WORKFLOW + _FIXTURE_SKIPPED, None),
        (
            "unlisted job without the skip",
            _FIXTURE_WORKFLOW
            + _FIXTURE_SKIPPED
            + "lint:x:\n  rules:\n    - if: '$CI_COMMIT_BRANCH == \"main\"'\n",
            "lint:x runs on a main merge push",
        ),
        (
            "skipped job whose main arm is broader",
            _FIXTURE_WORKFLOW
            + "web:x:\n  rules:\n    - !reference [.skip-on-main-merge, rules]\n"
            "    - if: '$CI_COMMIT_BRANCH == \"main\"'\n"
            "    - if: '$CI_PIPELINE_SOURCE == \"merge_request_event\"'\n      changes: [a]\n",
            "web:x is skipped on main but its MR pipeline does not cover it",
        ),
        (
            "skipped job that is manual on MR, automatic on main",
            _FIXTURE_WORKFLOW
            + "web:m:\n  rules:\n    - !reference [.skip-on-main-merge, rules]\n"
            "    - if: '$CI_COMMIT_BRANCH == \"main\"'\n"
            "    - if: '$CI_PIPELINE_SOURCE == \"merge_request_event\"'\n"
            "      when: manual\n",
            "manual on MR, automatic on main",
        ),
        (
            "kept job needs a skipped job",
            _FIXTURE_WORKFLOW.replace("needs: [website:build]", "needs: [api:test]")
            + _FIXTURE_SKIPPED,
            "pages (kept) needs api:test (skipped)",
        ),
        (
            "optional need on a skipped job is fine",
            _FIXTURE_WORKFLOW.replace(
                "needs: [website:build]", "needs: [{job: api:test, optional: true}]"
            )
            + _FIXTURE_SKIPPED,
            None,
        ),
        (
            "dependent paths inside the need's (anchor, extends, !reference)",
            _FIXTURE_WORKFLOW + _FIXTURE_NEEDS,
            None,
        ),
        (
            "dependent path under the need's glob",
            _FIXTURE_WORKFLOW
            + _FIXTURE_NEEDS.replace("changes: *build-paths", "changes: [charts/x/y]"),
            None,
        ),
        (
            "dependent triggers on a path its need does not",
            _FIXTURE_WORKFLOW
            + _FIXTURE_NEEDS.replace("changes: *build-paths", "changes: [docs/x.md]"),
            "web:drill needs web:build-images without optional: true, "
            "whose changes: lack ['docs/x.md']",
        ),
        (
            "unfiltered dependent of a path-filtered need",
            _FIXTURE_WORKFLOW
            + _FIXTURE_NEEDS.replace("      changes: *build-paths\n", ""),
            "which is path-filtered while the dependent is not",
        ),
        (
            "need not created where the dependent is",
            _FIXTURE_WORKFLOW
            + _FIXTURE_NEEDS.replace(
                "changes: *build-paths\n",
                "changes: *build-paths\n    - if: '$CI_COMMIT_TAG'\n",
            ),
            "which is not created there (tag)",
        ),
        (
            "merge rule below the plain main rule",
            _FIXTURE_WORKFLOW.replace(
                "  rules:\n    - if: '$CI_PIPELINE_SOURCE == \"merge_request_event\"'\n",
                "  rules:\n    - if: '$CI_PIPELINE_SOURCE == \"merge_request_event\"'\n"
                "    - if: '$CI_COMMIT_BRANCH == \"main\"'\n",
                1,
            )
            + _FIXTURE_SKIPPED,
            "merge_push does not set MAIN_MERGE_PUSH",
        ),
        (
            "regex also matching the release commit",
            _FIXTURE_WORKFLOW.replace("See merge request trueppm\\/trueppm!\\d+", ".")
            + _FIXTURE_SKIPPED,
            "release_push sets MAIN_MERGE_PUSH",
        ),
        (
            "provenance guard missing",
            _FIXTURE_WORKFLOW.replace("main:merge-provenance:", "main:other:")
            + _FIXTURE_SKIPPED,
            "main:merge-provenance is missing",
        ),
        (
            "provenance guard soft-failing",
            _FIXTURE_WORKFLOW.replace(
                "main:merge-provenance:\n",
                "main:merge-provenance:\n  allow_failure: true\n",
            )
            + _FIXTURE_SKIPPED,
            "must not be allow_failure",
        ),
        (
            "provenance guard also on the release push",
            _FIXTURE_WORKFLOW.replace(
                "main:merge-provenance:\n  rules:\n    - if: '$MAIN_MERGE_PUSH == \"true\"'\n",
                "main:merge-provenance:\n  rules:\n    - if: '$CI_COMMIT_BRANCH == \"main\"'\n",
            )
            + _FIXTURE_SKIPPED,
            "must run only on an MR merge push",
        ),
        (
            "provenance guard skipped on the merge push",
            _FIXTURE_WORKFLOW.replace(
                "main:merge-provenance:\n  rules:\n",
                "main:merge-provenance:\n  rules:\n    - !reference [.skip-on-main-merge, rules]\n",
            )
            + _FIXTURE_SKIPPED,
            "does not run on an MR merge push",
        ),
        (
            "stale KEEP entry",
            _FIXTURE_WORKFLOW.replace("website:build:", "website:other:").replace(
                "needs: [website:build]", "needs: [website:other]"
            )
            + _FIXTURE_SKIPPED,
            "KEEP lists website:build, which is not a job",
        ),
    ]
    failed = 0
    try:
        for label, text, expect in cases:
            with tempfile.TemporaryDirectory() as tmp:
                Path(tmp, ".gitlab-ci.yml").write_text(text)
                errs = check(Path(tmp))
            ok = (not errs) if expect is None else any(expect in e for e in errs)
            failed += not ok
            print(
                f"{'ok  ' if ok else 'FAIL'} {label}" + ("" if ok else f": got {errs}")
            )
    finally:
        KEEP, NARROWED = saved
    print(f"self-test: {len(cases) - failed}/{len(cases)} passed")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument(
        "--report", action="store_true", help="print the kept and skipped job sets"
    )
    ap.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    errors = check(a.root, report=a.report)
    for e in errors:
        print(f"main-merge-skip: {e}", file=sys.stderr)
    if not errors:
        print("main-merge-skip: OK")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
