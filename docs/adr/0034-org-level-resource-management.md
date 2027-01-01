# ADR-0034: Org-Level Resource Management Page

> **Amended (2026-09-07, #3569).** This ADR's permission model — org authority
> derived from holding ADMIN+ on at least one project — is retained for ordinary
> catalog curation but is **no longer the gate on the catalog's destructive and
> disclosing surfaces**. It never evaluated the self-creation path: nothing gates
> `POST /api/v1/projects/` and `perform_create` makes the caller `Role.OWNER`, so
> every account can reach `IsOrgAdmin` in two requests. `DELETE /resources/{id}/`,
> `POST /resources/{id}/restore/`, `?include_deleted=true`, and `email` exposure and
> email search now require **`IsWorkspaceAdminStrict`** — the stored
> `WorkspaceRole.ADMIN` of ADR-0087 §6. The derivation itself additionally stopped
> counting memberships on archived and soft-deleted projects. Creating and editing
> catalog rows is unchanged.
>
> **On the choice of principal.** This ADR's §1 states "OSS has no first-class 'org
> admin' concept" and derives one from project membership. That was true when written
> and stopped being true when ADR-0087 landed `WorkspaceMembership`. The defect #3569
> fixes is not "the principal is too weak" but "the principal is *self-grantable*":
> creating a project makes you its Owner, by design. A workspace role is stored and
> granted only by an existing workspace admin or by SSO provisioning, so it is not
> reachable that way — while remaining an in-app role a workspace owner can hand out,
> unlike a Django superuser. An earlier revision of this amendment named
> `IsWorkspaceOperator` (superuser, ADR-0213 C1); that was corrected because the
> install operator is the right floor for set-once infrastructure such as mail
> transport, not for routine catalog lifecycle work. Superusers are unaffected:
> `workspace_role_for_user` resolves a superuser with no membership row to implicit
> OWNER.
>
> **Two surfaces were deliberately left on `IsOrgAdmin`, and that is a decision, not
> an oversight.** (1) The shared **calendar library** (`CalendarViewSet`,
> `CalendarExceptionViewSet`) meets the disclosure/destruction test on its face — a
> calendar edit fans a CPM recompute to every project bound to it, including projects
> the actor cannot see — but #3174 already chose a different remedy for exactly that
> reach (an audit event naming the actor) and closed on it. Reopening the gate
> question here would re-decide a closed ADR under a hardening fix; it is recorded as
> a known residual instead. (2) Two endpoints outside this ADR's serializer
> hand-build their payload and still return `email` to a caller holding a project
> role they can grant themselves: the project and program **`resource-allocation`**
> views (#3599). So the #891 harvest control is tightened on the catalog by this
> amendment, not completed — the invariant "`Resource.email` is workspace-Admin-only"
> holds for `ResourceSerializer` and for nothing else yet. A related asymmetry this
> amendment creates: `email` is now *readable* only at workspace ADMIN but remains
> *writable* at the derived org gate (#3625). Tracked as #3600, #3599, and #3625;
> none should be read as this ADR endorsing the derivation for them.
>
> **Update (2026-09-08, #3627).** A third such hand-built-payload endpoint existed
> at amendment time and is not part of the residual above: the project/program
> **seed export** (`GET /api/v1/projects/{id}/export/`, `GET
> /api/v1/programs/{id}/export/`, and their async bundle counterparts) also
> hand-built its `resources[]`/`accounts[]` blocks outside `ResourceSerializer` and
> was reachable through the same self-grantable project/program Admin path. It now
> withholds `email` unless the requester holds workspace Admin+, matching this
> amendment's invariant rather than re-arguing it.
>
> **Amended 2026-09-08 (#3647) — "Creating and editing catalog rows is unchanged"
> above is true of the catalog and silent on a fifth surface that changed with it.**
> `ProjectResourceSerializer.resource_detail` (`apps/resources/serializers.py`) nests
> `ResourceSerializer` to expand the project roster, so the #3569 email-exposure gate
> on `ResourceSerializer.to_representation` also strips `email` from
> `GET /api/v1/project-resources/` — a project-scoped roster read, previously visible
> to any project ADMIN+, now workspace-Admin-only like the catalog. This was not a
> deliberate decision revisited here; it is the same code path as the catalog gate,
> reached through nesting the #3569 amendment did not enumerate. No further gate
> change follows from this — it only names what already shipped with #3569. The
> invariant stated two paragraphs above already covered this correctly ("holds for
> `ResourceSerializer` and for nothing else yet"); the surface-list framing elsewhere
> (this ADR's "Creating and editing catalog rows is unchanged" and the #3569
> changelog fragment) did not.

> **Amended (2026-09-22, #3600) — the calendar residual above is closed, and the
> residual list is now one item shorter, not empty.** The #3569 amendment recorded
> the shared **calendar library** (`CalendarViewSet`, `CalendarExceptionViewSet`) as
> a deliberate residual: the surface met the disclosure/destruction test on its face,
> but #3174 had already met that exact reach and chosen a different remedy (a
> `CALENDAR_CHANGED` audit event naming the actor), and a hardening fix was not the
> place to re-decide a closed ADR. #3600 is the place. Both viewsets now gate every
> unsafe method on **`IsWorkspaceAdminStrict`**, the same stored `WorkspaceRole.ADMIN`
> this amendment's predecessor applied to the catalog's destructive surfaces. Reads
> are unchanged: the calendar library stays listable by any authenticated user,
> because a project member has to be able to see which calendar schedules their plan.
>
> **What the attribution half could not do.** #3174's remedy is correct and stays —
> nothing here makes it redundant, because the fan-out itself is unchanged: a
> calendar edit still reaches every bound project, including ones the actor cannot
> see, and `_recalc_projects_for_calendar` still does not filter `is_archived`. What
> an audit row cannot do is stop the write. Three requests from a fresh account
> (`POST /projects/` → Owner, `GET /calendars/` → the whole library, `PATCH
> /calendars/{id}/` → `working_days`) moved finish dates across the entire install,
> and on the workspace default calendar that is every project with no override. The
> audit row named who did it, after it was done.
>
> **On the choice of `IsWorkspaceAdminStrict` over `IsWorkspaceOperator`.** Calendar
> curation is routine PM work — holidays, shutdowns, an hours-per-day correction —
> and the Resource Manager persona must keep it. Putting it on superuser
> (`IsWorkspaceOperator`, ADR-0213 C1) would be the same mistake an earlier revision
> of the #3569 amendment made and corrected: the install operator is the right floor
> for set-once infrastructure, not for lifecycle work an in-app admin does. The
> stored workspace ADMIN is also already the gate on the **workspace default-calendar
> FK**, so before this change editing a shared calendar's *contents* was easier than
> pointing a project at a different one — the weaker gate on the more dangerous verb.
> Superusers are unaffected: `workspace_role_for_user` resolves a superuser with no
> membership row to implicit OWNER.
>
> **The 409 body was the other half, and it was a project-name oracle.**
> `DELETE /calendars/{id}/` names up to ten referencing projects, unfiltered by
> membership and unthrottled. Its docstring justified that by "the `IsOrgAdmin` gate
> on this endpoint" — a premise this ADR's #3569 amendment and ADR-0499's already
> disproved, and which #3600 removes outright. The describer is now built per request
> (`_calendar_reference_describer(user)`) and withholds `name` for projects **and
> programs** the caller is not a member of, following
> `resources.views._skill_reference_describer`. Programs are included because
> `ProgramViewSet.get_queryset` is membership-scoped exactly as `ProjectViewSet`'s is,
> and a workspace ADMIN is a stronger principal than `IsOrgAdmin` but is still not
> membership. `reference_count` continues to count **all** blockers, named or not, so
> the refusal stays honest about how much is blocking even where it cannot say what.
> Resource and workspace names are not filtered — the resource catalog is readable by
> any authenticated user and the workspace is the install itself.
>
> **What remains.** `IsOrgAdmin` is no longer an enforcement gate anywhere outside the
> resources app: its only remaining site is `ResourceViewSet`'s ordinary catalog
> create/edit, which this ADR's #3569 amendment deliberately left ("Creating and
> editing catalog rows is unchanged"). #3583 and #3600's siblings #3599/#3625 are
> unaffected by this change.

> **Amended (2026-09-28, #4009) — Django `is_staff` retired as an undocumented
> second admin axis; the dead-letter queue and observability endpoints move to
> `IsWorkspaceOperator`.** #4009 was a `decide` issue: `IsAdminUser` (Django
> `is_staff`) gated `FailedTaskViewSet` (dead-letter requeue/drop/list, all
> projects) and the observability app's System Health, Prometheus metrics,
> retention policy, and telemetry-export endpoints. `is_staff` is set via Django
> admin or `create_admin`/`createsuperuser` only, so it is not self-grantable —
> this was never the vulnerability the `IsOrgAdmin` self-creation path was — but
> it is a **second RBAC axis with no relationship to `WorkspaceRole`** and no
> mention anywhere in the RBAC docs. The issue's decision thread briefly recorded
> a choice to keep `is_staff` and document it as a separate install-operator axis
> (2026-09-28 17:05); that decision was **superseded the same day** (17:54) by the
> final call: **retire the axis**. Both surfaces now use `IsWorkspaceOperator`
> (superuser-gated, ADR-0213 C1), joining mail transport and the notification
> transport views on the same stored/implicit principal.
>
> **Why `IsWorkspaceOperator` and not `IsWorkspaceAdminStrict`.** The choice
> follows the rule this ADR's #3600 amendment already recorded: pick by *who is
> allowed to do the work at all*, not by how often it happens. Dead-letter
> recovery discloses tracebacks, args, and kwargs that may carry internal paths or
> partial secrets, and lets the caller re-enqueue or discard any project's failed
> jobs — a blast radius wider than one workspace ADMIN's ordinary lifecycle work.
> Observability internals (retention windows, telemetry export config, the raw
> `X-Forwarded-For` proxy chain) are the same class of set-once/rarely-touched
> install configuration mail transport already sits on. Neither surface has an
> in-app delegation path today, so superuser is the correct floor — not because
> the work is *infrequent* (dead-letter triage is routine incident response, not
> set-once), but because nothing here is a role a workspace owner grants.
>
> **Superusers are unaffected.** `IsWorkspaceOperator.has_permission` calls
> `is_workspace_operator()`, which checks `user.is_superuser` directly — it does
> not route through `workspace_role_for_user`, so it needs no `WorkspaceMembership`
> row at all. A Django superuser passes exactly as it did under `IsAdminUser`.
>
> **What narrows.** An `is_staff=True` account that is not also a superuser
> (a Django-admin-only account) loses access to both surfaces. `create_admin` has
> set `is_superuser` alongside `is_staff` since its introducing commit
> (`912d98425`), so this account shape is not something `create_admin` ever
> produced — it can only come from Django admin or a hand-rolled `is_staff=True`
> assignment. A stored `WorkspaceRole.ADMIN` membership also does **not** pass —
> `IsWorkspaceOperator` is a different, narrower principal than
> `IsWorkspaceAdminStrict`, and that is deliberate here for the reasons above.
>
> **Scope.** This amendment covers exactly `packages/api/src/trueppm_api/apps/scheduling/views.py`
> (`FailedTaskViewSet` and its four write actions) and
> `packages/api/src/trueppm_api/apps/observability/views.py` (`beat_health`,
> `dead_letter_metrics`, `email_metrics`, `system_health`, `retention_settings`,
> `retention_impact`, `retention_runs`, `telemetry_test_export`). No other
> `IsAdminUser` call sites exist in the OSS tree as of this amendment (verified by
> grep across `packages/api/src`). Non-endpoint `is_staff` reads — `create_admin`
> (sets the flag), and two seed/sample-data management commands that check it —
> are unrelated to this RBAC boundary and are out of scope.
>
> **Amended (2027-01-01, #5670) — the scrape targets also accept the metrics token.**
> `beat_health`, `dead_letter_metrics` and `email_metrics`, plus the later
> `mcp_metrics`, now use `IsMetricsScraperOrWorkspaceOperator`: the
> `TRUEPPM_METRICS_TOKEN` credential on `GET`, or the same `IsWorkspaceOperator` check
> for a person. The token is not a user and holds no role, so this adds no admin axis.
> The other endpoints listed above stay `IsWorkspaceOperator` only.

## Status
Accepted (2026-05-31) — implemented in #155

## Context

Issue #155: TruePPM has a `Resource` model and a fully-featured project roster
(#149) and skill catalog (#150), but no UI to **create** a Resource. Today,
`Resource` rows can only be created via Django admin or direct API call —
which means a fresh OSS install has zero resources, and the project roster
combobox returns an empty list. Sarah (PM) currently cannot self-serve onto
TruePPM without engineering help.

VoC panel average **4.6/10** — David (Resource Manager, 8/10) is the hero
user; Sarah (PM, 6/10) wants inline create from the roster combobox; Marcus
(PMO, 5/10) flags this as the LDAP upsell signal and is anxious about a
"shadow directory" forming in OSS that drifts from the corporate IdP; Priya
(Team Member, 3/10) needs a read-only self-view; Janet (COO, 1/10) sees this
as the wrong layer for her needs.

**P3M Layer**: Programs and Projects (supporting infrastructure). The
`Resource` table is org-level, but its consumers are project-scoped.
Cross-project resource heat maps and demand forecasting remain Enterprise
per ADR-0030 / ADR-0033.

### VoC top blockers driving design

🔴 Extension slot for "Managed by directory" badge **and** Create-button
suppression when the Enterprise LDAP/SCIM sync is active. Without this, an
OSS shadow directory will form alongside Active Directory and drift —
exactly what Marcus is worried about.

🔴 Soft-delete only. Hard delete from this page is forbidden. Resources
that have ever been assigned to a task must remain queryable forever for
historical capacity reports and audit trails. Use the existing
`VersionedModel.is_deleted` field.

🟡 Read-only self-view for non-admin authenticated users (Priya). Surface
the catalog via `GET /api/v1/resources/` for any authenticated user; gate
write operations behind a new permission.

🟡 Inline create from `AddToRosterCombobox` so Sarah does not leave the
project context. ("Maria Chen is not on this project" → "+ Create resource
'Maria Chen' and add to project").

🟡 Reserve toolbar slot for future CSV import (David's #2 ask, deferred).

### Existing foundation (do not duplicate)

- `Resource` model — name, email, job_role, max_units, optional Calendar FK,
  `VersionedModel` base providing `id` (UUID), `server_version`, `is_deleted`,
  `deleted_version`. Already has `?exclude_project=` filter and `?task=`
  skill-fit annotation from #149/#150.
- `ResourceViewSet` (resources/views.py:329) — currently
  `permission_classes = [IsAuthenticated, IsProjectMember]`. Not adequate for
  org-level write: anyone with Viewer role on any project can currently create
  resources, and no role gates DELETE specifically. We tighten this.
- `IsProjectMember`, `IsProjectScheduler`, `IsProjectAdmin`, `CanAssignResource`
  in apps/access/permissions.py — all **project-scoped** (require a
  `project_id` to resolve membership). None apply to an org-wide write.
- ADR-0029 — frontend slot registry + `useEditionFeatures()` is the established
  Enterprise injection mechanism. We declare new slots; we do not invent a new
  pattern.
- ADR-0033 — `ProjectResource` and `TaskResource` rely on `Resource` rows; their
  cascade behaviour (CASCADE on `Resource` delete) is **broken by design**
  for this feature. We never hard-delete a `Resource`; soft-delete preserves
  the FK targets and historical assignments.
- Sidebar — currently shows Portfolio / Projects sections (ADR-0030). A top-
  level "Resources" entry slots in below "Projects".

### Relevant prior ADRs

- ADR-0027 — schedule-affecting mutations call
  `scheduling/services.py::enqueue_recalculate(project_id, ...)`. Deactivating a
  resource with open assignments triggers recalc per project.
- ADR-0029 — slot registry; we declare three new slot IDs.
- ADR-0030 — OSS is single-project / Operations layer; cross-project resource
  rollups are Enterprise. This ADR holds that line — the resource page is a
  catalog, not an analytics view.
- ADR-0033 — established `Resource`-related conventions; this ADR builds on
  them and adds **the missing CRUD shell**.

## Decision

A single new top-level page `/resources/`, a tightened `ResourceViewSet`
permission gate, three new slot registrations, and a new
`useEditionFeatures().directorySync` flag. No new models. No new endpoints —
the existing `ResourceViewSet` handles everything.

### 1. RBAC: `IsOrgAdmin` permission

OSS has no first-class "org admin" concept (membership is project-scoped).
Rather than introduce a new entity, we derive org-admin from project
membership: **anyone with `Role.ADMIN` (Project Manager) or higher on at
least one project is an org admin** for resource catalog purposes.

```python
# apps/access/permissions.py

class IsOrgAdmin(BasePermission):
    """Org-level admin gate.

    OSS has no separate org-admin entity. We derive admin authority from
    project membership: a user with PM (ADMIN) or Owner role on at least
    one project may manage the global resource catalog.

    Enterprise installs override this via ProjectMembership-independent
    role grants (LDAP group mapping, SAML claims) — but the OSS check
    stays correct: Enterprise admins always also have project ADMIN.
    """
    message = (
        "You need Project Manager role on at least one project to manage "
        "the resource catalog."
    )

    def has_permission(self, request, view):
        if not request.user.is_authenticated:
            return False
        if request.user.is_superuser:
            return True
        return ProjectMembership.objects.filter(
            user=request.user,
            role__gte=Role.ADMIN,
        ).exists()
```

`ResourceViewSet` permission becomes:

| Method            | Permission                          |
|-------------------|-------------------------------------|
| GET (list/detail) | `IsAuthenticated`                   |
| POST              | `IsAuthenticated` + `IsOrgAdmin`    |
| PATCH/PUT         | `IsAuthenticated` + `IsOrgAdmin`    |
| DELETE            | `IsAuthenticated` + `IsOrgAdmin`    |

Read access remains open to all authenticated users (so the roster
combobox, self-view, and assignment picker continue to function for team
members). Write access narrows to PMs/Owners.

### 2. Soft-delete on DELETE

`ResourceViewSet.perform_destroy` is overridden to set `is_deleted=True`
and bump `server_version`, **never** running an actual SQL DELETE.
`ProjectResource` and `TaskResource` rows referencing the resource remain
intact and queryable for historical capacity reports.

```python
def perform_destroy(self, instance: Resource) -> None:
    instance.is_deleted = True
    instance.server_version = (instance.server_version or 0) + 1
    instance.deleted_version = instance.server_version
    instance.save(update_fields=["is_deleted", "server_version", "deleted_version"])
    # Recalc each project where this resource has open task assignments.
    affected_project_ids = (
        TaskResource.objects
        .filter(resource_id=instance.pk)
        .values_list("task__project_id", flat=True)
        .distinct()
    )
    for project_id in affected_project_ids:
        enqueue_recalculate(project_id, reason=f"resource_deactivated:{instance.pk}")
```

The default queryset filter (`is_deleted=False`) hides deactivated rows.
A new `?include_deleted=true` query param surfaces them for the admin
"Show deactivated" toggle. A `POST /api/v1/resources/{id}/restore/`
custom action flips `is_deleted` back to `False`.

> **Amended 2026-09-08 (#3572) — the `ProjectResource` half of this section no
> longer holds.** The decision above is retained as written because it explains
> why the code looked the way it did, but two of its claims have since changed:
>
> 1. **`ProjectResource` rows no longer "remain intact".** Deactivation now
>    cascades: every live roster row is soft-deleted and stamped
>    `deactivated_with_resource`, and `restore` reverses exactly those rows.
>    `TaskResource` rows *are* still retained, and that half of the reasoning
>    above stands — assignment history has to survive an off-boarding.
> 2. **The "queryable for historical capacity reports" framing was the bug.**
>    Nothing downstream read `is_deleted` at all, so a deactivated person kept
>    appearing in every *current* capacity surface — roster, heat map, headcount,
>    and the team-utilization denominator — not merely in historical ones. Those
>    reads now filter through `ResourceScopedManager.active()`; the audit reads
>    deliberately do not.
>
> The `perform_destroy` listing above is the pre-#3572 implementation and is kept
> for the record. See `packages/api/src/trueppm_api/apps/resources/views.py` for
> the current one.

### 3. Frontend page: `/resources/`

A two-pane layout consistent with the project roster page from #149:

- **Left pane** (list): table of resources with name, email, job role,
  capacity (max_units rendered as "% FTE" or "h/day" via `CapacityInput`
  read-only mode), skill count, calendar name. Toolbar: search,
  "Show deactivated" toggle, "+ Add resource" button.
- **Right pane** (detail): full resource detail. Editable form for
  fields; `SkillEditor` from #150 for managing skills; "Deactivate"
  button (or "Restore" if deactivated). Read-only when the viewer is not
  an org admin (Priya's self-view).

Sidebar entry: top-level "Resources" link below the Projects section.
Visibility gated by `useCurrentUserRole().hasOrgAdminAccess` —
non-admins still see the link **but** it lands them on a read-only
filtered view (just their own resource record if linked, plus the catalog
in read-only mode).

### 4. Enterprise extension slots (ADR-0029)

Three new `SlotId` values declared in
`packages/web/src/lib/widget-registry.ts`:

| Slot ID                              | Purpose                                                                                  |
|--------------------------------------|------------------------------------------------------------------------------------------|
| `resources_page.toolbar_end`         | Enterprise injects "Sync from LDAP" button + "Last synced 4 min ago" timestamp here.     |
| `resources_page.detail_managed_by`   | "Managed by Active Directory · DN: cn=maria,dc=acme" badge above the detail-pane name.   |
| `resources_page.create_form_extension` | Extra fields (employee ID, cost center) injected into the create form.                 |

A new edition feature flag `directorySync.enabled` (consumed via existing
`useEditionFeatures()` hook from ADR-0029) controls Create-button
suppression: when true, the "+ Add resource" button is replaced by an
Enterprise-supplied chip ("Resources are synced from Active Directory");
the rest of the page remains read-only for everyone, including org admins.
This prevents shadow-directory drift.

### 5. Inline create from roster combobox (#149 enhancement)

The `AddToRosterCombobox` (project Team page) already calls
`/resources/?search=&exclude_project=`. We extend the empty-state of the
combobox with a "+ Create '{query}' as a new resource" entry that opens a
mini create form (name + email only — full editing happens from
`/resources/`). On success, the new resource is auto-added to the
project roster.

This entry is suppressed when `directorySync.enabled=true`.

## Alternatives Considered

| Option                                                                                | Pros                                                                       | Cons                                                                                                                                                    |
|---------------------------------------------------------------------------------------|----------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------|
| **A. Pure inline create from roster combobox; no dedicated page**                    | Lowest scope; preserves Sarah's flow                                       | David has no admin home; bulk view impossible; deactivation flow has nowhere to live; doesn't address the "shadow directory" concern (no admin surface) |
| **B. Embed resource management as a project Settings tab**                           | Reuses project tab pattern                                                 | Conceptually wrong — Resource is org-scoped, not project-scoped; appears N times if user has N projects                                                 |
| **C. Build full `/resources/` page (chosen)**                                         | Org-level home; clean Enterprise extension story; David's hero workflow    | More UI scope; needs RBAC clarification (resolved by `IsOrgAdmin` deriving from membership)                                                             |
| **D. Defer to Enterprise (LDAP-only)**                                                | Simpler OSS                                                                | Breaks self-serve; OSS becomes unusable without an Enterprise add-on; product positioning fail (open-core promise)                                      |
| **E. New `is_org_admin` boolean on User model**                                       | Explicit, simple                                                           | Requires migration on auth model; new bootstrap problem (who's the first admin?); violates "ProjectMembership is the source of role truth"              |

## Consequences

**What becomes easier:**
- Fresh OSS installs are usable end-to-end with no Django shell access.
- Sarah can stay in the project context and create a resource without leaving.
- David has a single page that lists everyone, supports deactivation, and
  shows skill counts at a glance.
- Enterprise has a clean, named injection surface (three slots + one flag)
  to wire LDAP/SCIM sync without forking the OSS shell.

**What becomes harder:**
- A new permission class to maintain (`IsOrgAdmin`).
- The "deactivate" semantic is subtle — UI must consistently use
  "Deactivate" / "Restore" wording, not "Delete".
- We must guarantee the Resource detail form remains read-only when
  `directorySync.enabled` — easy to regress.

**Risks:**
- Without strict E2E coverage of the soft-delete path, a future contributor
  could replace `perform_destroy` with the default DRF behaviour and silently
  introduce hard delete. Mitigation: pytest assertion that `Resource` count
  is unchanged after DELETE, plus explicit assertion on `is_deleted=True`.
- `IsOrgAdmin` derives from membership — if all projects are deleted, every
  user loses admin access. Mitigation: project soft-delete (existing) means
  membership rows persist; we test this explicitly.

## Implementation Notes

- **P3M layer**: Programs and Projects (org-level supporting catalog).
- **Affected packages**: api / web.
- **Migration required**: no — existing fields suffice.
- **API changes**:
  - Tighten `ResourceViewSet` permissions (breaking for any client that
    relies on Member-role write access — none in OSS).
  - Override `perform_destroy` to soft-delete.
  - Add `?include_deleted=true` query param on list.
  - Add `POST /api/v1/resources/{id}/restore/` custom action.
- **OSS or Enterprise**: OSS. Enterprise registers against the new slots
  and implements the `directorySync` flag.

### Durable Execution

1. **Broker-down behaviour**: Deactivating a `Resource` that has open
   `TaskResource` assignments triggers recalc per affected project via
   the existing `enqueue_recalculate()` outbox path (ADR-0027). No new
   outbox category. Create/Update on `Resource` are pure DB writes with no
   async dispatch — N/A.

2. **Drain task**: Reuses the existing schedule-recalculate outbox drain
   (Beat: every 30 s, `@idempotent_task(on_contention="skip")`). No new drain
   task; semantics match exactly (a recalc is a recalc).

3. **Orphan window**: 10 minutes (matches existing schedule-recalc orphan
   window). Resource deactivation is wrapped in `transaction.atomic()` and
   fans out to per-project recalc requests inside `transaction.on_commit`.

4. **Service layer**: `scheduling/services.py::enqueue_recalculate(project_id,
   reason=...)` — already exists, no new function. Called once per affected
   project inside the deactivation transaction.

5. **API response on best-effort dispatch**: `DELETE /resources/{id}/`
   returns `204 No Content` synchronously. The recalc fan-out is
   fire-and-forget via the outbox; clients do not wait. The Resource page
   surfaces a toast: "{Name} deactivated. Schedules will recalculate."

6. **Outbox cleanup**: Existing nightly purge (7-day retention). No change.

7. **Idempotency**: Deactivation is idempotent — running twice yields the
   same `is_deleted=True` state. The recalc outbox row uses
   `(project_id, reason)` for de-dup; multiple deactivations in the same
   minute coalesce to one recalc per project.

8. **Dead-letter / failure handling**: Recalc task DLQ already exists.
   On permanent recalc failure the project's last-recalc status surfaces
   the error via the existing schedule-status endpoint. Resource
   deactivation itself is a single DB write — failure modes are uniqueness
   collisions (handled by DRF) or DB unavailability (returns 503; client
   retries).

> **Amendment 2026-11-29 (#3583).** `IsOrgAdmin` and `IsOrgScheduler` are retired and
> deleted. Catalog writes (resource create/edit, skill create/edit, resource-skill
> tagging) are now gated on the stored workspace `ADMIN` role, because a project role is
> self-grantable by creating a project. The statements above that catalog create/edit
> is "unchanged" or that `IsOrgAdmin` has a remaining site describe the state at the time
> they were written and are kept for history.
>
> The seed import and MS Project import can still create catalog rows without workspace Admin; that is tracked in #5216.

> **Amendment 2026-12-06 (#5216).** Decision: the seed import
> (`POST /programs/import_seed/`, `POST /programs/import/`) and the MS Project import
> (`IsProjectAdmin` on the caller's own project) **keep** creating catalog `Resource`,
> `Skill` and `ResourceSkill` rows without workspace Admin. This is the one deliberate
> exception to "catalog writes are workspace-Admin only". An import has to land its people
> somewhere (#2485, #4939), and requiring workspace Admin would make a project Admin's own
> migration impossible. Options (b) reuse-or-queue and (c) require Admin were rejected for
> that reason. The abuse bound is a per-import cap, not a role: `IMPORT_MAX_RESOURCES_CREATED`
> (default 200) for Resources and `TRUEPPM_IMPORT_MAX_SKILLS_CREATED` (default 200, #5168)
> for Skills on a generic seed import. Past a cap the importer reuses existing rows, creates
> nothing new, skips the dependent links and adds a warning to the result. A bundled sample
> load is server-curated and uncapped. The generic seed path never matches an existing
> Resource by email, so an import cannot bind a real user's resource into a program. The
> importing account still cannot edit or delete catalog rows through the catalog endpoints.
