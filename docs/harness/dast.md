# DAST: the nightly ZAP scan

`api:zap` runs on the nightly schedule. It seeds a throwaway stack, imports the OpenAPI
schema into OWASP ZAP and applies the passive rules only (`zap-api-scan.py -S`), signed in
as the seeded project owner. The script is `scripts/ci/zap-api-scan.sh`. The schema import
sends every documented method, writes included, so the database must be disposable.

## Reading a run

The project's job logs are public, so the log shows only ZAP's exit status (0 clean, 1 a
`FAIL` rule, 2 a `WARN` rule, 3 the scan itself failed) and the coverage counts. The findings
are in the job's artifacts, which `access: developer` limits to the Developer role and above.
Do not copy an open finding into a public issue, MR or commit; use a confidential issue.
`scripts/check-zap-suppressions.sh` fails if the artifact limit or the redirect is removed.

- `zap-scan.log` is the scanner's own output: each rule's result and the URLs it matched.
- `zap-coverage.json` counts the distinct `/api/v1/` URLs that answered 2xx. Below
  `ZAP_MIN_OK_URLS` the job fails as NOT MEASURED, because a scan that never got in
  passes every passive rule. The first run reached 33; the floor is 25.
- `zap-report.json` holds the alerts. A `FAIL` or `WARN` rule turns the job red.
- Suppressions live in `.zap/api-scan.conf`. Each needs a `# Reason:` line, which
  `make zap-suppressions-check` (`lint:zap-suppressions` in `lint:repo-static`) enforces.

## What it does not reach

Path parameters are placeholders, so most object-level routes answer 404 and their
successful responses are never inspected. The web tier (nginx and the SPA) is not
scanned. It is not an authorization test: IDOR and role bypass are covered by the API
test suite.

## Promotion to a blocking job

The job starts with `allow_failure: true`. Remove it after the remaining warnings are
each fixed or suppressed with a reason and three consecutive nightly runs are green.
First-run triage and promotion are tracked on #4241.

## Active scan

Not yet. Graduate to an active scan only after the passive job is blocking, and then only
when there is a concrete driver, such as a request for DAST evidence, or path parameters
are filled from seeded ids so that an active scan reaches object routes. Run it as a
separate scheduled job: it is much slower and it mutates data. `api:fuzz` already covers
unhandled errors from generated input.
