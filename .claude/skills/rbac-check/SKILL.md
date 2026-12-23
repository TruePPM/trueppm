---
name: rbac-check
model: sonnet
description: >
  Role-based access control audit for TruePPM API endpoints. Use when adding or
  modifying any viewset, view, or serializer to verify authentication is required,
  permission classes enforce the 5-role model, and object-level access is correct.
  A missing permission check is a security vulnerability, not a quality issue.
---

# RBAC Check Skill

You are auditing TruePPM's role-based access control for a new or modified endpoint.

## Run with security-review

On a branch diff this is **Checklist A** of one shared gate: read the diff once, run this
checklist, then run `security-review`'s as Checklist B over the same read, following
"Pre-MR gate on a diff" in `.claude/skills/security-review/SKILL.md`. Report them under
separate headings and record both `gate: rbac-check` and `gate: security-review` ledger
lines. A role-matrix PASS does not answer the object-level or who-receives-the-output
questions; answer those in Checklist B. A full-codebase audit (`pre-release`) still runs
the two skills separately.

## TruePPM's 5-Role Model

| Role | Scope | Key Permissions |
|------|-------|-----------------|
| `Owner` | Project | All CRUD + delete project + manage members |
| `Admin` | Project | All CRUD, cannot delete project or demote Owner |
| `Scheduler` | Project | Read all + create/update tasks, dependencies, baselines |
| `Member` | Project | Read all + update own time entries |
| `Viewer` | Project | Read-only across all project data |

## Checklist

**Cross-surface rules:** read `.claude/security-invariants.md`. If the diff touches a rule listed there, check every surface in its table, not only the ones in the diff, and report a surface that does not enforce it.

### Authentication
- [ ] Every viewset/view has `permission_classes` explicitly set — no implicit defaults
- [ ] `IsAuthenticated` (or stricter) is always in the permission chain
- [ ] Unauthenticated requests return 401, not 403 or 200
- [ ] WebSocket consumers validate JWT on `connect()`, disconnect on invalid token

### Object-Level Access
- [ ] List endpoints filter by project membership — users cannot enumerate other projects' data
- [ ] Retrieve/update/delete endpoints verify the object belongs to a project the user is a member of
- [ ] Cross-project access (e.g., resource sharing) is explicitly gated and audited
- [ ] Nested resources (e.g., `/api/v1/tasks/{id}/dependencies/`) inherit parent project membership check
- [ ] **Org-wide permission classes pair with an object-level target check** — a permission class that grants access based on holding a role on *any* project/program (org-wide / "is a member somewhere" style) only proves the caller is *a* member, not a member of *this object's* project. Any write gated solely by such a class must add an object-level check in `perform_create`/`perform_update`/`has_object_permission` that the target object's project/program matches the caller's membership. Flag any mutation gated only by an org-wide role with no per-object scope check.
- [ ] **`IsAuthenticated` + an unscoped `get_queryset()` is an object-existence leak** — even when per-object role checks exist, an unscoped queryset on a membership-scoped resource lets a caller probe existence via 403-vs-404 (a valid PK returns 403, an invalid one 404). Queryset scoping is part of the permission surface, not just a performance detail: `get_queryset()` must filter to the caller's memberships so non-members get a uniform 404. Flag any membership-scoped viewset whose `get_queryset()` returns the full table.

### Role Enforcement
- [ ] **Per-action role mapping — one viewset-level permission class rarely fits every method.** Enumerate every mutating entry point on the viewset — `create`, `update`, **`partial_update` (PATCH)**, `destroy`, and each custom `@action` with an unsafe method — and map each to its minimum role. Verify the permission layer enforces that mapping *per action* (`get_permissions()` keyed on `self.action`, or an object-level `has_object_permission` that reads the action), not a single blanket class that grants any project member the same access for reads and writes. PATCH is the classic miss: `partial_update` routes through the same permission as `retrieve`, so a read-level "is a project member" class silently lets a Viewer or Member edit fields (e.g. project settings) the UI only exposes to Admin+.
- [ ] **An instance-conditional field gate skips on CREATE** — a field-level permission check inside `validate()` / `validate_<field>` guarded by `self.instance` (e.g. `if restricted_fields and self.instance is not None:`) only runs on UPDATE; on CREATE `self.instance is None`, so the gate is silently bypassed and any creator can set the restricted field at POST. This is the CREATE-side twin of the PATCH miss above (a Member setting Scheduler+-only fields like `capacity_points` while creating the parent object). Any serializer that restricts *who* may set a field must apply the check on create as well, or pair it with a create-path permission gate. Grep serializer `validate` methods for `self.instance is not None` / `if self.instance` guarding a permission or field-restriction branch.
- [ ] **A client-side route or nav guard must not be coarser than the API permissions it fronts.** The checks above ask whether the server is too permissive; this one asks whether the *client* is too restrictive, which strands capability rather than leaking it. When a diff adds or changes a route guard, a nav-visibility predicate, or any single boolean that admits a user to a screen containing several independently-permissioned sections, enumerate the server predicates behind those sections and compare grain. A page-level guard keyed on one coarse capability flag will silently swallow any section whose own endpoint is gated more permissively — a resource the user owns (rows keyed by `(entity, user)`), or a capability granted by a facet/attribute rather than a role ordinal. The symptom is a user who is redirected away from a screen the server would have let them write on, and it is invisible to API-side testing because the endpoint behaves correctly; only the client denies it. When the grains genuinely differ, either move the finer-grained section out from behind the coarse guard, or make the guard section-aware and render the remainder read-only — do not resolve it by hiding the entry point, which converts a functional lockout into a silent one.
- [ ] Write operations (create/update/delete) check the user's role in the project
- [ ] Scheduler-only actions (schedule trigger, baseline create) are gated to `Scheduler`+
- [ ] Admin-only actions (member management, project settings) are gated to `Admin`+
- [ ] Owner-only actions (delete project) are gated to `Owner`
- [ ] Role is checked from the `ProjectMembership` model, not from a user flag

### Serializer Safety
- [ ] Serializers do not expose fields from other projects
- [ ] Write serializers explicitly list `fields` — no `__all__`
- [ ] `read_only_fields` covers server-computed values (`server_version`, CPM outputs)
- [ ] User-controlled FK fields validate the related object belongs to the same project

### Who receives the output
- [ ] **A persisted job, artifact or download built with the requester's permissions is readable only by that requester** — the role matrix says who may create it; this row says who may read it. Check list, detail, download and de-duplication each: access keyed to the parent resource hands one caller's view to every role that can reach the parent.

### Gate parity across write paths
- [ ] For every model with more than one write path (REST, sync upload, importers, service helpers), the create/update/delete role gate is identical on every path, or the difference is documented at both sites. A gate added to REST later (e.g. a plan-author check) is the usual source of drift; enumerate the writers by grepping `.objects.create(`/`.save(`/`.soft_delete(` for the model, not by recalling them.
- [ ] **The permission class is the unit, not the endpoint.** For every permission class or `can_user_*` helper on a create/update/delete, grep its name across every non-REST writer of that model: sync upload, importers, bulk endpoints, MCP and agent tools, management commands. Zero hits outside the REST view means the gate exists on one path only. The model-writer grep above can miss these paths, because a sync or import path often creates rows through a helper that does not name the model at the call site. A comment claiming parity ("matches TaskViewSet create") is not evidence; diff the actual class lists.
- [ ] **A role that any account can grant itself is not a privilege boundary.** Creating a project makes the caller its Owner, so project Owner and Admin, and any "org admin" derived from them, are self-grantable. A gate or a triage note that reasons "only Admins can reach this" is a finding when the reach extends beyond that project: shared catalogs, other projects' data, outbound requests. Name the role that actually bounds the surface (`IsWorkspaceAdminStrict`, superuser) or record the exposure as accepted.

### Privilege Escalation
- [ ] Users cannot assign themselves a higher role than they currently hold
- [ ] Bulk operations enforce per-object permission checks, not just list-level
- [ ] Soft-delete or archive operations require the same role as hard delete

## Output Format

State the verdict first: **PASS**, **FAIL**, or **NEEDS REVIEW**.

For each issue found:
```
### [CRITICAL|HIGH|MEDIUM|LOW] Issue Title
**Endpoint/File**: path:line
**Problem**: What the gap is
**Fix**: Exact code change needed
```

If no issues: confirm which permission classes are applied and which roles they map to.
