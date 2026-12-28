# ADR-1720: Correct, retire and trim a project template

- **Status:** Accepted
- **Date:** 2026-12-27
- **Issues:** #3039, #3423, #3087
- **Amends:** ADR-0789 (project templates) and ADR-0799 (seeded landing)
- **Relates to:** ADR-0773 (role matrix), ADR-0786 (seed provenance)

## Context

Publishing was the only door on a template. A new version could replace an old one (#2909),
but the gallery kept listing both, so every PM had to be told which was current. Nothing
could take a template out of the gallery. A project created blank had no way to a template
at all, and an apply always wrote the whole shape, including a phase the team does not run.

## Decision

### 1. The gallery offers one version: the newest that is not retired

`GET /project-templates/` drops a row that a later version supersedes and a row that is
retired. `?all_versions=true` lists them too; the project's Settings → Templates page uses
it for its publishing history. The detail read reaches every version and lists its chain in
`versions`.

A successor hides the row it replaced only when everyone who can see the old row can see
the new one (same program, or workspace-wide). Links written before #3309 could cross
programs, and such a link must not empty another program's gallery.

A superseded version can still be applied by id. A failed apply of v1 stays retryable after
v2 is published.

### 2. Retire withdraws a version and everything before it

`POST /project-templates/{id}/retire/` stamps `retired_at` on the row and on each earlier
version in its chain.

- **Why the earlier versions go too.** The gallery shows the newest version that is not
  retired. If only the current row were stamped, the version it replaced would come back in
  front of every PM, which is the opposite of what a retirement asks for. A later version is
  never touched.
- **Never a delete.** Applications, undo and the divergence summary keep working, and the
  row stays readable by id.
- **Authority is the authority to supersede** (#5302): its publisher, or a workspace admin.
  A project role is not enough, because any account can give itself one by creating a
  project. A bundled starter has no publisher, so only a workspace admin can retire it.
- **Idempotent**, and audited once as `template_retired`.
- **`apply` and `preview` answer `409 template_retired`.** An apply that was accepted before
  the retirement still runs: failing it would strand the project it was meant to fill.
- **The name stays reserved.** Projects record "Rollout v3" by name and version. Publishing
  the name again continues the chain at v4, which is also how a retired name comes back.
  There is no un-retire.

There is still no rename and no edit of a published structure. Both would change what an
adoption record says after the fact.

### 3. A project with no rows can be filled from a template; a project with rows is not offered it

The blank Schedule canvas offers **Apply a template** to people the server lets apply:
Project Manager (Admin) and above, on a project that is not archived. It uses the same
gallery as the New project sheet, and hands the application to the same seeding state, seed
banner and failure banner as `?templateApplication=`.

The entry point is also withheld while the application this page is following is `pending`
or `running`, including after the seeding state gives up at 60 seconds. A stalled job that
recovers would otherwise be joined by a second one. A reload forgets the application, and
an API client never had it, so the server refuses too (#5581): while the project has no
rows, a different template is `409 apply_in_progress` for as long as another application
is in flight. A project with rows still queues it (#3015).

An unknown status withholds it too: if the read and its retry fail, the job may still be
writing. The cost is that a permanent `404` or `403` on the followed application keeps the
entry away until a reload. The followed id belongs to one project and is not carried to
another when the view stays mounted across a project switch.

**A project that already has rows gets no entry point.** The server does not refuse it (the
refusal above is for an empty project only): an
apply there appends the template after the existing rows (#3061), and undo removes exactly
what it wrote. That stays as it is for API clients. The UI does not offer it because the
result is two unconnected plans in one outline, and nothing in the product helps a person
join them. If a need appears, it needs its own design (where the rows go, what they link
to), not a button on a canvas.

### 4. Whole top-level rows can be left out of an apply

`apply` takes an optional `exclude_phases`: the `wbs_path` of each top-level row to leave
out, as the detail read's `outline` reports it.

- The path is the key, not the document's internal `ref`. A `ref` is a task id from the
  source project, and the gallery's readers are a wider audience than that project's members.
- Each entry must name a top-level row of the frozen structure. An unknown or nested path is
  a `400`, and so is leaving out every row. Nothing is written in either case.
- The subtree goes, and so does every link with an end in it. The links are not bridged. If
  Plan is left out between Initiate and Execute, Execute starts free, because an invented
  Initiate → Execute link would be a dependency nobody drew. The seed banner says how many
  links were dropped.
- Remaining rows keep their document paths, as they do after a phase is deleted by hand.
- The application records the rows left out in `excluded_phases`. The divergence page names
  them as a choice made at apply time. They are never counted as **Removed**, because they
  were never written. A retry from the failure banner sends the same choice again.
- An apply of the same template that is still in flight is adopted, as before (#3015), but
  only when it leaves out the same rows. Otherwise the answer is `409 apply_in_progress`:
  returning the other job would report a selection the caller did not make.

Omitting the field writes the whole template, exactly as before.

The onboarding first-project flow applies the whole template. It promises the dates its
preview shows, and the preview schedules the whole shape.

## Alternatives considered

- **Show the previous version again when the current one is retired.** It reads as an undo,
  but a retired method's older edition is the worst thing to hand to every PM by default.
- **Reuse `is_published=False`.** That flag hides a row from every read, including the audit
  read this decision exists to keep.
- **Update a published structure in place.** ADR-0789 already refused it: the adoption record
  would describe a shape nobody applied.
- **Bridge the links around a phase that is left out.** See decision 4.
- **Refuse a second apply to a project with rows.** A breaking change for API clients that
  do it today, for a case the UI does not offer.

## Consequences

- A template corrected five times is one card in the gallery.
- A client that listed the gallery to find a superseded version must add
  `?all_versions=true` or follow `versions` from the detail read.
- A PM who retires a template by mistake publishes a new version from any project that has
  the shape. If no such project is left, the template cannot be brought back.
- A template whose source project was deleted, and a bundled starter, are on no project's
  Settings page. Retiring those is an API call.
- The 0.4 seeding migration matches bundled starters by name only, so a workspace that
  already had a template with a starter's name was silently never given that starter. The
  migration has shipped and is not changed. Migration `0217` adds each starter lost that way
  as `<name> (bundled)`, so the workspace's own template keeps a name that publishing can
  still resolve to one row (#5580).

### Durable execution

Retire is one short transaction with no job and no fan-out. The apply path is unchanged: the
application row is the outbox entry, and `excluded_phases` is written with it, so a
re-dispatched job leaves out the same rows.
