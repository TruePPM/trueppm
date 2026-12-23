# Orphan route report (#3662)

`make orphan-route-report` lists API routes that no client and no doc refers to.
It is a report, not a gate: it exits 0 however long the list is. Only its
`--self-test` runs in CI (`lint:orphan-route-report` in `lint:repo-static`).

A route on the list is a question ("is this still wanted?"), not a defect. Check
for a live other half (a writer, a sibling route, an external integrator) before
removing anything.

## How it decides

Routes come from `docs/api/openapi.json`. Every path parameter, in the schema and
in the source, is reduced to `{}` and `/api/v1` is dropped. A route is referenced
when that path appears in a non-test file under `packages/{web,mobile,mcp}/src`,
`docs/` or the published website docs. `--ignore-docs` counts clients only, which
shows routes that are documented but that nothing calls.

`scripts/orphan-route-allowlist.txt` removes routes that are meant to have no
client. Each entry needs a reason. An entry is printed as stale when a client calls
its route or the route is gone. A mention in the docs does not make it stale: a
webhook or a probe is documented because no client calls it.

## Limits

- It matches paths, not methods: a used `GET` hides an unused `DELETE` on the same path.
- A client that builds a path from pieces (a base variable plus a suffix, or a
  server-returned status URL) is not seen, so the route is listed although used.
- A route excluded from the OpenAPI schema is not checked.
- A mention in an ADR counts as a reference. `--ignore-docs` removes that.
