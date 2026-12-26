// Nightly perf/load regression harness for TruePPM's hot read endpoints (#2280).
//
// This is a RELATIVE-regression harness, not a capacity test. It runs against a
// single in-pipeline uvicorn process on shared CI hardware, so the absolute
// numbers are not representative of production — their value is the trend across
// nightly runs (same harness, same seed) and the gross-regression tripwires in
// `thresholds` below (a new N+1, a dropped index, an accidental full-table scan).
// Tighten the thresholds only when this runs against dedicated, quiet hardware.
//
// TWO WINDOWS, ONE AFTER THE OTHER (#5536). A closed loop of 20 VUs against one
// uvicorn process measures queueing: a 25 ms project list that waits behind other
// VUs' task reads is recorded as seconds. The project_list budget was breached two
// nights running while that endpoint had not changed; the TASK list had got slower.
// So each endpoint is now measured twice, and the two windows never overlap:
//
//   solo_reads  One VU, one request in flight, for at most SOLO_WINDOW_S. Each read
//               is divided by a reference request (GET /health/) sent just before
//               it, so the number is "how many trivial requests does this cost". A
//               slow or busy runner slows both halves, and most of it cancels out.
//               This separates what an endpoint costs from what it waits for, and it
//               gates all five. The budgets are wide: only a large slowdown breaches.
//   hot_reads   The original 20-VU mix, unchanged, so its rows stay comparable with
//               every earlier nightly. Only the two task rows keep a budget here, as
//               a check that the stack does not collapse under load. The list rows
//               are printed and not gated: their p95 is a wait for other requests.
//
// Alternatives weighed: a separate VU pool running at the same time still shares the
// one process, so it still measures the queue; an absolute budget for the solo window
// needs nightlies nobody has yet, and would carry the runner's speed in it; comparing
// against the previous night needs stored state and inherits that night's runner.
//
// What the ratio cannot see: a cost added to EVERY request (middleware, the renderer)
// raises the reference too, and a slower reference makes every multiple smaller. Read
// the `reference` row for that. It is sent without the token, so a slower
// authentication path does move the five measured rows.
//
// Endpoints mirror QA plan §9: project list (#1482 N+1 path), task list, program
// list, and the sync delta. The task/sync reads are data-driven off whatever the
// seed created, so the script adapts to the fixture without hard-coded UUIDs.
//
// FIXTURE SIZE IS PART OF THE MEASUREMENT. Until #2816 this script targeted
// `results[0]` of /projects/, which in CI was `seed_integration_fixtures`' project
// — a project holding exactly ONE task. Every `task_list` number the nightly ever
// reported was the latency of serializing one row, so none of the three regression
// classes named above was detectable: on one row a dropped index and a full-table
// scan produce the same plan, and an N+1 is one extra query. That is why #2767's
// 683 → 2225 ms swing survived a 20-commit bisect — no data-scale hypothesis can
// move a one-row query, and the real cause was per-request fixed cost plus runner
// contention. CI now also seeds a 1,000-task capacity project and this script
// targets it BY NAME, and the digest prints the row count it actually measured so
// the next investigation starts from the fixture size instead of guessing at it.
//
// Env:
//   BASE_URL           target origin (default http://127.0.0.1:8000)
//   PERF_TOKEN         JWT access token for an authenticated caller (required for
//                      real data; without it the endpoints 401 and the run
//                      measures the auth reject path only)
//   PERF_VUS           peak virtual users (default 20)
//   PERF_PROJECT_NAME  name of the project to target for the task/sync reads
//                      (default "Capacity project 1", what `seed_capacity` calls
//                      its first project). Falls back to the first project the
//                      caller can see, with a warning.

import http from "k6/http";
import { check, sleep } from "k6";
import { Gauge, Trend } from "k6/metrics";

const BASE = __ENV.BASE_URL || "http://127.0.0.1:8000";
const TOKEN = __ENV.PERF_TOKEN || "";
const PEAK_VUS = Number(__ENV.PERF_VUS || "20");
const PROJECT_NAME = __ENV.PERF_PROJECT_NAME || "Capacity project 1";

// The solo window ends here whether or not its iterations finished, and the loaded
// window starts at the same second. Both numbers come from this one constant so that
// nobody can move one and let the windows overlap.
const SOLO_WINDOW_S = 90;
const SOLO_ITERATIONS = 20;

// What the Schedule view actually asks for: `useScheduleTasks` requests page 1 at
// page_size=200 and fetches the remainder by explicit page number. Measuring the
// default 50 would measure a request the product does not make.
const TASK_PAGE_SIZE = 200;

// Row count behind the measured task list, published in the digest and in
// perf-summary.json. A p95 without its fixture size is the #2816 defect: a number
// that looks like a trend line and is not comparable to anything.
const fixtureTaskCount = new Gauge("fixture_task_count");
// The same for the two lists. `program_list` timed an empty page until #5536 because
// the measuring account belonged to no program.
const fixtureProjectCount = new Gauge("fixture_project_count");
const fixtureProgramCount = new Gauge("fixture_program_count");

// One sample per solo read: its duration divided by the reference request's.
const soloCost = new Trend("solo_cost");

const PARAMS = {
  headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
};

// k6's script transform (goja + a pinned Babel) does not support object spread,
// so `{ ...PARAMS, tags }` fails to parse. Build per-request params explicitly.
function taggedParams(endpoint) {
  return { headers: PARAMS.headers, tags: { endpoint } };
}

// A threshold expression that exists only to make k6 record a tagged submetric,
// never to gate it. True of every sample, so it can never breach. `handleSummary`
// treats an endpoint whose only threshold is this one as `untracked` rather than
// reporting a meaningless budget of 0.
const UNTRACKED_EXPR = "p(95)>=0";

// A solo budget: the median multiple of the reference request an endpoint may cost.
//
// The median, because a change in what an endpoint does moves every sample, while a
// busy moment on the runner moves a few. `min>0` is the half that keeps the gate
// honest: a window that recorded nothing (the endpoint or the reference failed) has a
// median of 0, which would pass any `med<` test.
function soloBudget(multiple) {
  return [`med<${multiple}`, "min>0"];
}

export const options = {
  scenarios: {
    solo_reads: {
      executor: "per-vu-iterations",
      exec: "soloIteration",
      vus: 1,
      iterations: SOLO_ITERATIONS,
      maxDuration: `${SOLO_WINDOW_S}s`,
      // The default 30 s grace would run into the loaded window.
      gracefulStop: "0s",
    },
    hot_reads: {
      executor: "ramping-vus",
      startTime: `${SOLO_WINDOW_S}s`,
      startVUs: 0,
      stages: [
        { duration: "15s", target: PEAK_VUS }, // ramp
        { duration: "30s", target: PEAK_VUS }, // sustain
        { duration: "10s", target: 0 }, // ramp down
      ],
    },
  },
  thresholds: {
    // Loose tripwires — see the file header on why these are not SLAs. k6 exits
    // non-zero if any threshold is breached; the CI job is `allow_failure: true`,
    // so a breach surfaces as a warning + artifact, never a red merge gate.
    //
    // Twice on purpose. The solo window adds about 200 requests that hardly ever fail,
    // so failures under load can stay under 1% of the whole run while they are over 1%
    // of the loaded one. The run-wide line still covers setup and the solo window.
    http_req_failed: ["rate<0.01"],
    "http_req_failed{scenario:hot_reads}": ["rate<0.01"],
    // Solo budgets, in multiples of the reference request. PROVISIONAL: they
    // are twice the highest median seen in repeated runs on one developer machine
    // (table in README.md), because no nightly has run this window on analyzed
    // tables yet; the one before #5539 does not count. Twice is wide
    // enough for the task and sync rows, whose multiple moved by up to 1.6x on code
    // that had not changed; the two lists moved by about 1.15x. Re-derive from 15
    // nightlies after #5539 (#5540). Until then only a large slowdown breaches: the 1.7x task
    // list that opened #5536 read about 30x here, against a budget of 50x.
    "solo_cost{endpoint:program_list}": soloBudget(7),
    "solo_cost{endpoint:project_list}": soloBudget(9),
    "solo_cost{endpoint:task_list}": soloBudget(50),
    "solo_cost{endpoint:task_list_deep}": soloBudget(60),
    "solo_cost{endpoint:sync_delta}": soloBudget(57),
    // The same reads in milliseconds, for the digest. Not budgets: they carry the
    // speed of whichever runner took the job.
    "http_req_duration{endpoint:solo_reference}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:solo_program_list}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:solo_project_list}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:solo_task_list}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:solo_task_list_deep}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:solo_sync_delta}": [UNTRACKED_EXPR],

    // Under load. The list rows had budgets (4,700 and 4,400 ms) until #5536; they
    // gated the length of the queue, so a breach named an endpoint that had not
    // changed. The rows stay so the trend continues.
    "http_req_duration{endpoint:project_list}": [UNTRACKED_EXPR],
    "http_req_duration{endpoint:program_list}": [UNTRACKED_EXPR],
    // Restricted to this window, so both stay comparable with nightlies that had no
    // solo window in them.
    "http_req_duration{scenario:hot_reads}": [UNTRACKED_EXPR],
    "iterations{scenario:hot_reads}": ["count>=0"],
    // The two task budgets are the worst p95 of 15 nightlies (#2826, table in
    // README.md) times about 1.3. Re-derive them from a fresh table the same way
    // rather than rounding. They measure contention as well, by design: they fail
    // when the stack stops keeping up, and the solo rows say what a request costs.
    //
    // Ceiling 50,447 ms (09-07). *1.3 would be ~65,600 ms, but k6's default
    // per-request timeout is 60 s (PARAMS sets no override) — a response that
    // actually took 65 s would already have aborted as a request error, counted
    // by http_req_failed, rather than recorded as a slow success. A budget above
    // ~60,000 can therefore never be exercised either way, so this is capped at
    // 58,000 instead of extrapolating past a ceiling the harness cannot produce.
    "http_req_duration{endpoint:task_list}": ["p(95)<58000"],
    // The OFFSET cliff from #2814 (~570 ms at page 1, ~4,900 ms at page 70 on a
    // 4,000-task project), on the trend line rather than found by a user.
    // Ceiling 38,850 ms (09-07); *1.3 headroom stays well clear of the 60 s
    // request-timeout wall discussed above, so no cap is needed here.
    "http_req_duration{endpoint:task_list_deep}": ["p(95)<50000"],
    // Not a budget. k6 only materializes a tagged submetric when a threshold
    // references the tag, so without this line `sync_delta` is requested on every
    // iteration and reported nowhere: it never reaches `data.metrics`, never
    // reaches perf-summary.json, and cannot be printed. `p(95)>=0` is true of any
    // sample, so it buys the submetric without inventing an SLA. Its cost is gated
    // in the solo window.
    "http_req_duration{endpoint:sync_delta}": [UNTRACKED_EXPR],
  },
};

// Walk every page of /projects/ collecting `{id, name}`. The capacity fixture is
// not guaranteed to be on page 1 — and picking whatever landed first is the bug
// this file exists to stop repeating.
function listAllProjects() {
  const projects = [];
  let url = `${BASE}/api/v1/projects/?page_size=100`;
  // Bounded so a malformed `next` cursor cannot spin setup() forever.
  for (let guard = 0; guard < 50 && url; guard++) {
    const res = http.get(url, PARAMS);
    if (res.status !== 200) {
      console.warn(`setup: ${url} returned ${res.status}`);
      return { projects: projects, ok: false };
    }
    const body = res.json();
    const results = Array.isArray(body) ? body : body.results || [];
    for (const result of results) projects.push(result);
    url = Array.isArray(body) ? null : body.next || null;
  }
  return { projects: projects, ok: true };
}

// Rows behind a paginated list, or 0 if it could not be read.
function countOf(path) {
  const res = http.get(`${BASE}/api/v1${path}`, PARAMS);
  if (res.status !== 200) {
    console.warn(`setup: ${path} returned ${res.status}`);
    return 0;
  }
  const body = res.json();
  return Array.isArray(body) ? body.length : body.count || 0;
}

function emptyTarget(projectCount, programCount) {
  return {
    projectId: null,
    taskCount: 0,
    deepPage: 1,
    projectCount: projectCount,
    programCount: programCount,
  };
}

/**
 * Resolve the target project ONCE, by name, and measure how big it actually is.
 *
 * Returned value is handed to every VU's default function.
 *
 * Resolving by name rather than by `results[0]` is load-bearing in two ways.
 * With two projects seeded, `results[0]` is whichever the list happens to order
 * first, so the measured endpoint would depend on list ordering — and !1953 has
 * already changed task ordering once. It is also what silently pinned this
 * harness to a one-task project for its entire life (#2816).
 */
export function setup() {
  const listed = listAllProjects();
  const programCount = countOf("/programs/?page_size=1");
  if (!programCount) {
    console.warn(
      "setup: the authenticated user can see no program, so program_list times an " +
        "empty page. Check that seed_capacity ran with --member-email.",
    );
  }
  if (!listed.ok && !listed.projects.length) {
    console.warn("setup: could not list projects; task/sync reads are skipped");
    return emptyTarget(listed.projects.length, programCount);
  }

  let target = null;
  for (const project of listed.projects) {
    if (project.name === PROJECT_NAME) {
      target = project;
      break;
    }
  }

  if (!target) {
    // Deliberately loud. A silent fallback here is how the harness spent its
    // whole life reporting a one-row p95 as a task-list trend (#2816): locally
    // this is a convenience, but in CI it means the capacity seed did not run and
    // the numbers are not comparable to any other night.
    console.warn(
      `setup: no project named "${PROJECT_NAME}" — falling back to the first ` +
        "visible project. task_list numbers are NOT comparable to a run that " +
        "found the capacity fixture. Check that seed_capacity ran and that the " +
        "authenticated user is a member of its project.",
    );
    target = listed.projects.length ? listed.projects[0] : null;
  }

  if (!target) {
    console.warn("setup: no visible projects; task/sync reads are skipped");
    return emptyTarget(listed.projects.length, programCount);
  }

  // One probe read to learn the fixture size, so the digest can publish it and so
  // `task_list_deep` targets the genuinely last page rather than a guessed one.
  const taskCount = countOf(`/tasks/?project=${target.id}&page_size=1`);

  const deepPage = Math.max(1, Math.ceil(taskCount / TASK_PAGE_SIZE));
  console.log(
    `setup: targeting "${target.name}" (${taskCount} tasks, ` +
      `deep page ${deepPage} @ page_size=${TASK_PAGE_SIZE})`,
  );

  return {
    projectId: target.id,
    taskCount: taskCount,
    deepPage: deepPage,
    projectCount: listed.projects.length,
    programCount: programCount,
  };
}

// The measured requests, once, so both windows time the same thing.
function endpointUrls(data) {
  const urls = {
    project_list: `${BASE}/api/v1/projects/`,
    program_list: `${BASE}/api/v1/programs/`,
  };
  if (data.projectId) {
    const tasks =
      `${BASE}/api/v1/tasks/?project=${data.projectId}` +
      `&page_size=${TASK_PAGE_SIZE}`;
    urls.task_list = tasks;
    // Same page size, last page. The gap between this and `task_list` IS the
    // OFFSET cost, so read them as a pair (#2814).
    urls.task_list_deep = `${tasks}&page=${data.deepPage}`;
    urls.sync_delta = `${BASE}/api/v1/projects/${data.projectId}/sync/`;
  }
  return urls;
}

/**
 * One pass over every endpoint with nothing else in flight.
 *
 * The reference is re-sent before each read rather than once per pass, so the two
 * halves of a ratio are milliseconds apart and see the same runner.
 */
export function soloIteration(data) {
  const urls = endpointUrls(data);
  for (const endpoint of Object.keys(urls)) {
    const reference = http.get(`${BASE}/api/v1/health/`, {
      tags: { endpoint: "solo_reference" },
    });
    const res = http.get(urls[endpoint], taggedParams(`solo_${endpoint}`));
    const measured = check(res, {
      [`solo ${endpoint} 200`]: (r) => r.status === 200,
    });
    // An error page is quick to serve. Counting it would make a broken endpoint
    // look like a fast one.
    if (measured && reference.status === 200) {
      soloCost.add(res.timings.duration / reference.timings.duration, {
        endpoint: endpoint,
      });
    }
  }
}

export default function vuIteration(data) {
  const urls = endpointUrls(data);
  fixtureProjectCount.add(data.projectCount);
  fixtureProgramCount.add(data.programCount);

  const projectList = http.get(urls.project_list, taggedParams("project_list"));
  check(projectList, { "project list 200": (r) => r.status === 200 });

  const programList = http.get(urls.program_list, taggedParams("program_list"));
  check(programList, { "program list 200": (r) => r.status === 200 });

  if (data.projectId) {
    // Emitted every iteration rather than once in setup(): a Gauge holds the last
    // value written, every write here is identical, and this is the only path
    // guaranteed to reach `data.metrics` in handleSummary().
    fixtureTaskCount.add(data.taskCount);

    const taskList = http.get(urls.task_list, taggedParams("task_list"));
    check(taskList, { "task list 200": (r) => r.status === 200 });

    const taskListDeep = http.get(
      urls.task_list_deep,
      taggedParams("task_list_deep"),
    );
    check(taskListDeep, { "task list deep 200": (r) => r.status === 200 });

    http.get(urls.sync_delta, taggedParams("sync_delta"));
  }

  sleep(1);
}

// Matches the tagged submetric k6 records per endpoint, e.g.
// `http_req_duration{endpoint:task_list}` → `task_list`.
const ENDPOINT_METRIC_RE = /^http_req_duration\{endpoint:([^}]+)\}$/;
const SOLO_METRIC_RE = /^solo_cost\{endpoint:([^}]+)\}$/;
const SOLO_PREFIX = "solo_";

// Pulls the budget out of a `p(95)<2000`-style threshold expression.
const P95_BUDGET_RE = /p\(95\)\s*<\s*(\d+(?:\.\d+)?)/;
const MEDIAN_BUDGET_RE = /med\s*<\s*(\d+(?:\.\d+)?)/;

// goja + k6's pinned Babel is an old target; hand-rolled rather than relying on
// String.prototype.padStart/padEnd being present.
function padRight(value, width) {
  let out = String(value);
  while (out.length < width) out += " ";
  return out;
}

function padLeft(value, width) {
  let out = String(value);
  while (out.length < width) out = " " + out;
  return out;
}

/**
 * One digest row per endpoint k6 recorded a tagged submetric for, under load.
 *
 * Derived from `data.metrics` rather than from a second hard-coded endpoint list:
 * a submetric exists if and only if `options.thresholds` references its tag, so
 * walking the metrics *is* walking the thresholds, and a threshold added later
 * cannot be silently missing from the digest.
 */
function endpointRows(metrics) {
  const rows = [];
  const names = Object.keys(metrics)
    .filter((name) => {
      const match = ENDPOINT_METRIC_RE.exec(name);
      return match !== null && match[1].indexOf(SOLO_PREFIX) !== 0;
    })
    .sort((a, b) => a.localeCompare(b));

  for (const name of names) {
    const metric = metrics[name] || {};
    const values = metric.values || {};
    const thresholds = metric.thresholds || {};
    const exprs = Object.keys(thresholds);

    let budget = null;
    let breached = false;
    for (const expr of exprs) {
      if (expr === UNTRACKED_EXPR) continue;
      const match = P95_BUDGET_RE.exec(expr);
      if (match) budget = Number(match[1]);
      // k6 reports the verdict itself — never re-derive it from the value, or the
      // digest can disagree with the exit code that actually gates the job.
      if (thresholds[expr] && thresholds[expr].ok === false) breached = true;
    }

    rows.push({
      endpoint: ENDPOINT_METRIC_RE.exec(name)[1],
      p95: typeof values["p(95)"] === "number" ? values["p(95)"] : null,
      budget: budget,
      breached: breached,
    });
  }
  return rows;
}

function formatRows(rows) {
  let width = 0;
  for (const row of rows) {
    width = Math.max(width, row.endpoint.length);
  }

  return rows.map((row) => {
    const measured = row.p95 === null ? "n/a" : String(Math.round(row.p95));
    const label =
      "  " + padRight(row.endpoint, width) + "  " + padLeft(measured, 6);

    if (row.budget === null) {
      return label + "  /     --  untracked";
    }
    let verdict = "ok";
    if (row.breached) {
      const over = Math.round(((row.p95 - row.budget) / row.budget) * 100);
      verdict = "BREACH (+" + over + "%)";
    }
    return label + "  / " + padLeft(row.budget, 6) + "  " + verdict;
  });
}

/**
 * The solo window: median milliseconds, and the multiple of the reference request
 * that is actually gated. Walks `solo_cost` for the reason `endpointRows` walks
 * `http_req_duration`: a gated endpoint cannot be missing from the digest.
 */
function soloRows(metrics) {
  const median = (name) =>
    metrics[name] && metrics[name].values ? metrics[name].values.med : null;
  const ms = (endpoint) =>
    median(`http_req_duration{endpoint:${SOLO_PREFIX}${endpoint}}`);
  const line = (endpoint, millis, rest) =>
    "  " +
    padRight(endpoint, 14) +
    "  " +
    padLeft(millis ? millis.toFixed(1) : "n/a", 8) +
    " ms" +
    rest;

  const rows = [
    { breached: false, text: line("reference", ms("reference"), "      1.0x") },
  ];
  const names = Object.keys(metrics)
    .filter((name) => SOLO_METRIC_RE.test(name))
    .sort((a, b) => a.localeCompare(b));
  for (const name of names) {
    const endpoint = SOLO_METRIC_RE.exec(name)[1];
    const thresholds = metrics[name].thresholds || {};
    const cost = median(name) || 0;
    let budget = 0;
    let breached = false;
    for (const expr of Object.keys(thresholds)) {
      const match = MEDIAN_BUDGET_RE.exec(expr);
      if (match) budget = Number(match[1]);
      // k6's own verdict, as in endpointRows.
      if (thresholds[expr] && thresholds[expr].ok === false) breached = true;
    }
    let verdict = "ok";
    if (breached) {
      verdict = cost
        ? "BREACH (+" + Math.round((cost / budget - 1) * 100) + "%)"
        : "BREACH (no samples)";
    }
    rows.push({
      breached: breached,
      text: line(
        endpoint,
        ms(endpoint),
        `  ${padLeft(cost.toFixed(1), 6)}x  / ${padLeft(budget, 4)}x  ${verdict}`,
      ),
    });
  }
  return rows;
}

// Self-contained summary — no jslib import (CI has no outbound network budget for
// it). Writes the full k6 metrics blob as an artifact and prints a compact digest
// to the job log.
//
// The digest reports p95 **per endpoint against its own budget**, because that is
// what `options.thresholds` gates on. It previously printed only the untagged
// `http_req_duration` p95 — an average across all endpoints that no threshold
// uses — so a breach showed a number that was neither the one that failed nor
// comparable to the budget it failed against, and triaging a regression meant
// downloading perf-summary.json from every pipeline and parsing it by hand
// (#2769).
export function handleSummary(data) {
  const m = data.metrics;
  const p95 = (name) =>
    m[name] && m[name].values ? Math.round(m[name].values["p(95)"]) : "n/a";
  const failed = (name) => {
    const metric = m[name];
    const thresholds = (metric && metric.thresholds) || {};
    // k6's own verdict, as in endpointRows.
    const breached = Object.keys(thresholds).some(
      (expr) => thresholds[expr].ok === false,
    );
    const rate =
      metric && metric.values ? (metric.values.rate * 100).toFixed(2) : "n/a";
    return { breached: breached, text: `${rate}%${breached ? "  BREACH" : ""}` };
  };
  const failedLoaded = failed("http_req_failed{scenario:hot_reads}");
  const failedAll = failed("http_req_failed");
  const iterations =
    m["iterations{scenario:hot_reads}"] &&
    m["iterations{scenario:hot_reads}"].values
      ? m["iterations{scenario:hot_reads}"].values.count
      : "n/a";
  // Printed on every run, breach or not. The p95 rows below are meaningless
  // without it: a task-list latency is only comparable to another night's if both
  // measured the same number of rows (#2816).
  const gauge = (name) =>
    m[name] && m[name].values ? m[name].values.value : "n/a";

  const rows = endpointRows(m);
  const solo = soloRows(m);
  const breaches = rows
    .concat(solo, [failedLoaded, failedAll])
    .filter((row) => row.breached);

  const digest = [
    "",
    "=== TruePPM perf/load digest ===",
    `iterations:            ${iterations} (under load)`,
    `http_req_failed:       ${failedLoaded.text}  (under load)`,
    `                       ${failedAll.text}  (whole run)`,
    `task_list fixture:     ${gauge("fixture_task_count")} tasks`,
    `list fixtures:         ${gauge("fixture_project_count")} projects, ` +
      `${gauge("fixture_program_count")} programs`,
    `p95 all endpoints:     ${p95("http_req_duration{scenario:hot_reads}")} ms  ` +
      "(aggregate under load — not gated)",
    "",
    "Alone, nothing else in flight (median, and multiple of the reference request):",
  ]
    .concat(solo.map((row) => row.text))
    .concat(["", "Under load, p95 by endpoint (ms):"])
    .concat(formatRows(rows))
    .concat([
      "",
      breaches.length
        ? `RESULT: ${breaches.length} threshold breach(es) — see above`
        : "RESULT: all thresholds within budget",
      "================================",
      "",
    ])
    .join("\n");

  return {
    "perf-summary.json": JSON.stringify(data, null, 2),
    stdout: digest,
  };
}
