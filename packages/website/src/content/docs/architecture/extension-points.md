---
title: Extension points
description: The catalog of every seam the community edition exposes to Enterprise and other extensions — extension signals, registration hooks, provider registries, frontend slots — and the backend settings and URL composition contract they sit beside.
documentedFor: "0.5"
---

TruePPM is open-core. The community edition (Apache 2.0) never imports the
Enterprise package; Enterprise imports the community edition and attaches to the
seams listed here. This page is the single catalog of those seams, what each one
carries, when it fires and how stable it is.

Each entry is also pinned by a test
(`packages/api/tests/test_enterprise_composition_contract.py`): adding a signal or
a `register_*` hook without a row on this page fails CI.

## Backend composition contract

The community edition has **no** settings-include, `EXTRA_APPS` or URL-include
extension point. An earlier version of the project instructions named those seams;
they do not exist, and this section replaces that claim with what is actually
true. Adding a named seam (for example a `TRUEPPM_EXTRA_APPS` setting plus a URL
module resolved by setting) was considered and deliberately not done: the
composition below is small, and a hook nobody consumes would be another
unowned promise. Revisit it when the Enterprise repository needs more than this
contract provides.

Enterprise composes the backend by **wrapping** the base settings and **extending**
the root URL configuration:

| Name | Where | Contract |
|---|---|---|
| `DJANGO_APPS`, `THIRD_PARTY_APPS`, `LOCAL_APPS` | `trueppm_api.settings.base` | Module-level `list[str]`. Enterprise builds its own settings module that star-imports `trueppm_api.settings.prod` (or `.dev`), then appends its apps to `INSTALLED_APPS` (or to `LOCAL_APPS` before recomputing it). |
| `INSTALLED_APPS` | `trueppm_api.settings.base` | `DJANGO_APPS + THIRD_PARTY_APPS + LOCAL_APPS`, computed once at import. Extending `LOCAL_APPS` afterwards does not change it; reassign `INSTALLED_APPS` too. |
| `DJANGO_SETTINGS_MODULE` | environment | Selects the settings module. The Helm chart sets `trueppm_api.settings.prod`; Enterprise points it at its own module instead. |
| `ROOT_URLCONF` | `trueppm_api.settings.base` | `"trueppm_api.urls"`. Enterprise either sets its own `ROOT_URLCONF` whose module does `from trueppm_api.urls import urlpatterns` and extends the list, or appends to `trueppm_api.urls.urlpatterns` at app-ready. |
| `urlpatterns` | `trueppm_api.urls` | A module-level `list` of URL patterns. App routes mount under the private `_API_V1_PREFIX` (`api/v1/`); Enterprise mounts its own routes under `api/v1/` as well and must not reuse an OSS route name. |
| `ASGI_APPLICATION` | `trueppm_api.settings.base` | `"trueppm_api.asgi.application"`. WebSocket routing is not extensible by setting. |

Stability: these names are **stable in the sense that Enterprise depends on them**,
so renaming or retyping one is a breaking change for Enterprise. They are *not* a
declared public API for third parties, and `_API_V1_PREFIX` is private. The
number and order of OSS apps in `LOCAL_APPS` is not part of the contract.

Because nothing registers apps for Enterprise, an Enterprise app that needs a
model, signal or service from an OSS app imports it directly. That import is the
dependency the one-way boundary allows (Enterprise to community); the reverse
import is what `make enterprise-boundary-check` forbids.

## Extension signals

Receivers connect in the extension's own `AppConfig.ready()`. Every signal is
dispatched with `dispatch_extension_signal()`
(`trueppm_api.core.extension_signals`), which uses `send_robust()` semantics: a
receiver's exception is logged with the receiver, signal and sender, and is not
propagated to the OSS write that fired it. When the dispatch happens inside a
transaction, each *external* receiver (code outside the `trueppm_api` package,
such as Enterprise) also runs in its own savepoint, so a `DatabaseError` rolls
back only that receiver's work. First-party receivers get no savepoint, so a
failing query in one can still poison the caller's transaction. Receivers must be
synchronous: an `async def` receiver is skipped inside a transaction. One signal is fail-closed: `agent_action_prune_requested`
uses plain `send()` on purpose, because a receiver raising is the legal-hold veto.

**Conventions.** `sender` is the OSS model class the signal is about, or `None`
when it is not about a model row (the Celery family). Payloads carry identifiers
and scalars by default; a model instance is passed only on a signal dispatched
*inline*, where the row may still roll back and a receiver must treat it as a
read-only snapshot. Signals dispatched from `transaction.on_commit()` carry
durable rows. `agent_action_recorded` and `audit_event_created` predate that rule
and carry both an id and a deprecated instance kwarg; the instance will be
withdrawn in a coordinated, announced release.

| Signal | Module | Sender | Payload kwargs | Dispatch | Stability |
|---|---|---|---|---|---|
| `celery_task_started` | `apps.scheduling.signals` | `None` | `task_id`, `task_name`, `args`, `kwargs` | inline (worker) | Documented extension point |
| `celery_task_succeeded` | `apps.scheduling.signals` | `None` | `task_id`, `task_name`, `runtime_seconds` | inline (worker) | Documented extension point |
| `celery_task_failed` | `apps.scheduling.signals` | `None` | `task_id`, `task_name`, `exception`, `traceback_str` | inline (worker) | Documented extension point |
| `celery_task_retried` | `apps.scheduling.signals` | `None` | `task_id`, `task_name`, `attempt`, `exception` | inline (worker) | Documented extension point |
| `celery_task_permanently_failed` | `apps.scheduling.signals` | `None` | `task_id`, `task_name`, `exception`, `traceback_str`, `project_id` | dead-letter recorder | Documented extension point |
| `forecast_recompute_requested` | `apps.scheduling.signals` | `MonteCarloRun` | `project_id`, `run_id`, `staleness`, `plan_version`, `plan_version_current` | recalc task | Supply-only; receivers must enqueue, never simulate inline |
| `risk_changed` | `apps.projects.signals` | `Risk` | `risk`, `action` | inline | Documented; receivers defer I/O to `on_commit` |
| `task_status_changed` | `apps.projects.signals` | `Task` | `task`, `old_status`, `new_status` | inline | Documented; receivers defer I/O to `on_commit` |
| `sprint_scope_changed` | `apps.projects.signals` | `SprintScopeChange` | `scope_change`, `task` | inline | Notify-only (ADR-0102): no receiver may change the status |
| `milestone_forecast_recomputed` | `apps.projects.signals` | `ForecastSnapshot` | `project_id`, `milestone_id`, `cpm_finish`, `p50`, `p80`, `confidence`, `unmodeled_dependency` | `on_commit` | Read-only seam; band and dates only, consent applies (ADR-0106) |
| `team_signal_consent_changed` | `apps.projects.signals` | `ProjectSignalPrivacyPolicy` | `project_id`, `signal_key`, `change`, `old`, `new` | `on_commit` | Supply-only |
| `team_signal_ceiling_proposal_changed` | `apps.projects.signals` | `SignalCeilingRaiseProposal` | `project_id`, `signal_key`, `proposal_id`, `status` | `on_commit` | Supply-only; also consumed by OSS notifications |
| `audit_event_created` | `apps.workspace.signals` | `AuditEvent` | `audit_event_id`, `audit_event` (deprecated) | `on_commit` | Payload schema stable (ADR-0157); instance kwarg deprecated for new receivers |
| `capabilities_changed` | `apps.workspace.signals` | `Workspace` | `changes` (list of `{key, enabled}`) | inside the settings transaction | Ships in 0.5 (ADR-1460). Fired only when a switch flips |
| `agent_action_recorded` | `apps.agents.signals` | `AgentAction` | `action_id`, `action` (deprecated; the recorded fields are attributes of this `AgentAction` row) | `on_commit` | Additive-only kwargs (ADR-0112); instance kwarg deprecated for new receivers |
| `agent_action_prune_requested` | `apps.agents.signals` | `AgentAction` | `cutoff_sequence`, `cutoff_at`, `actor` | inline, plain `send()` | Fail-closed legal-hold veto (ADR-0361); additive-only kwargs |
| `history_record_created` | `apps.history.signals` | `Historical<Model>` | `instance`, `history_instance`, `history_type` | inline | Documented; skipped by bulk history paths |
| `timesheet_review_changed` | `apps.timetracking.signals` | `TimesheetSubmission` | `submission_id`, `user_id`, `week_start`, `from_status`, `to_status`, `actor_id` | after each review transition | Identifiers and scalars only (ADR-1495) |
| `time_entry_changed` | `apps.timetracking.signals` | `TimeEntryChange` | `change_id`, `entry_id`, `owner_id` | inline; after commit for an entry removed by a cascade | Ships in 0.5 (ADR-1810). Identifiers only; the history is private to the owner and, in part, their reviewer |
| `webhook_auto_deactivated` | `apps.webhooks.signals` | `Webhook` | `webhook_id`, `project_id`, `program_id`, `user_id`, `reason`, `failure_count`, `deactivated_at` | `on_commit` | Identifiers and scalars only |

The module docstring of `trueppm_api/core/extension_signals.py` is the
authority for the sender and kwarg rules; each signal's own declaration is the
authority for its payload.

## Registration hooks

A module-level `register_*` function, called once from Enterprise's
`AppConfig.ready()`. Single-slot hooks go through `guard_single_provider`: clearing
with `None` is allowed, re-registering the same callable is a no-op, and replacing
a live provider with a different one raises. OSS invokes the single-provider hooks and the calendar resolver through
`invoke_extension_provider()`, so a raising provider is logged and replaced by the
call site's safe fallback. Two cases are not contained yet: `register_migration`
transforms are called directly, and the provider registries do not isolate a raising
provider (tracked in #5157). With nothing registered, every hook degrades to the
community default.

| Hook | Module | Provider shape | Community default |
|---|---|---|---|
| `register_provider_hook` | `apps.observability.otel.provider` | callback receiving the OTel bootstrap context (ADR-0223) | none registered |
| `register_portfolio_access_provider` | `apps.profiles.services` | `(access: Callable[[Any], bool], path: Callable[[Any], str])` | no portfolio access |
| `register_attachment_policy_enforcement_provider` | `apps.projects.attachment_policy` | `Callable[[], bool] \| None` | policy not enforced |
| `register_calendar_enforcement_provider` | `apps.projects.calendar_settings` | `Callable[[], bool] \| None` | not enforced |
| `register_terminology_enforcement_provider` | `apps.projects.iteration_label` | `Callable[[], bool] \| None` | not enforced |
| `register_methodology_enforcement_provider` | `apps.projects.methodology` | `Callable[[], bool] \| None` | not enforced |
| `register_sharing_enforcement_provider` | `apps.projects.sharing_settings` | `Callable[[], bool] \| None` | not enforced |
| `register_duration_policy_enforcement_provider` | `apps.projects.task_duration_settings` | `Callable[[], bool] \| None` | not enforced |
| `register_default_posture_provider` | `apps.projects.signal_privacy_services` | `Callable[[Project], dict[str, dict[str, str]]] \| None` | team-signal defaults |
| `register_surface` | `apps.projects.schema_migrations` | `(surface: str, current_version: int)` | OSS surfaces only |
| `register_migration` | `apps.projects.schema_migrations` | `(surface, from_version, fn)` | OSS migrations only |
| `register_calendar_layer_resolver` | `apps.scheduling.calendars` | resolver contributing calendars to a project's composed mask; idempotent | no extra layers |
| `register_forecast_history_enforcement_provider` | `apps.scheduling.forecast_history_settings` | `Callable[[], bool] \| None` | not enforced |
| `register_initiator_rule` | `apps.taskruns.attribution` | `(task_name: str, rule: Callable[[request, project], bool])` audience for who started a run (0.5, ADR-0144) | a restricted task type names nobody |
| `register_oidc_identity_mapper` | `apps.sso.extensions` | `Callable[[dict, SsoProviderPolicy], int] \| None` claims-to-role mapper, clamped below `OWNER` | the provider's `default_role` |
| `register_local_login_policy_provider` | `apps.sso.extensions` | `Callable[[Any], bool] \| None` | password login always allowed |

`scripts/check-extension-points.py` (run by CI) separately requires that every
seam names an owner on the Enterprise side or says why it has none.

### Provider registries

Keyed registries that raise on a duplicate key instead of using last-write-wins.

| Registry | Module | Registers |
|---|---|---|
| `TASK_LINK_PROVIDERS` | `apps.integrations.registry` | task-link providers |
| `OUTGOING_CHANNEL_PROVIDERS` | `apps.integrations.registry` | outgoing channel providers |
| `NOTIFICATION_CHANNELS` | `apps.integrations.registry` | notification channels |
| `EXTERNAL_TASK_SOURCES` | `apps.integrations.external_sources` | user-scoped, read-only external task sources (ADR-0097) |
| `WORKFLOWS` | `workflows.registry` | workflow definitions; a duplicate name raises |

Write-side seams, where Enterprise calls OSS and registers nothing, carry a
`*_CONTRACT_VERSION` constant instead (`COST_CONTRACT_VERSION` in
`apps.projects.cost`, `EXTERNAL_GUARDRAIL_POLICY_CONTRACT_VERSION` in
`apps.projects.guardrail_policy_source`).

## Frontend slots

The web app exposes a slot registry (`packages/web/src/lib/widget-registry.ts`,
ADR-0029). OSS components call `registry.get(slot)` and render whatever is
registered beside their defaults; an empty slot renders nothing, so no OSS
component checks the edition. `SlotId` is the public contract: adding a slot is
non-breaking, renaming or removing one is a major-version change. A slot is
**live** when an OSS component renders it today and **reserved** when the name is
frozen but no OSS render point exists yet.

The overlay loader that would let an Enterprise bundle call `register()` at
startup is not built yet, so nothing can register against any slot today, live
or reserved.

:::note[Ships in 0.5]
Per-slot typing of registrations ships in 0.5. Until then `register()` accepts one
loosely typed registration shape for every slot.
:::

`register()` and `get()` are typed per slot. `SlotPropsMap` declares the props the OSS
host passes to a slot's component, `SlotContextMap` the context it passes to
`canRender` and `isPopulated`, and `SlotRegistrationFor<S>` the registration shape
that results. Slot-specific options (`title`, `tab`, `isPopulated` on
`task_detail.section`) exist only on that slot's shape. An Enterprise registration
that needs a prop the host does not pass, or still uses a prop OSS renamed, fails
`tsc` in the Enterprise repo instead of failing at render. Changing an entry in
either map is a breaking extension-point change. A new slot must add an entry to
both maps; the build fails without one.

The untyped `SlotRegistration` export is removed. Use `SlotRegistrationFor<S>` (or
`DrawerSectionRegistration` for `task_detail.section`) in Enterprise code that imported it.

<!-- slot-table:start -->
| Slot | Status |
|---|---|
| `nav.portfolio_section` | Live: an OSS component renders it |
| `resources_heatmap.level_loads` | Live: an OSS component renders it |
| `task_detail.section` | Live: an OSS component renders it |
| `project_settings.integrations` | Live: an OSS component renders it |
| `user_settings.connected_accounts` | Live: an OSS component renders it |
| `today_view.gate_status` | Live: an OSS component renders it |
| `project_overview.kpi_row` | Reserved: name frozen, no OSS render point yet |
| `project_overview.hero_right` | Reserved: name frozen, no OSS render point yet |
| `project_overview.below_hero` | Reserved: name frozen, no OSS render point yet |
| `top_bar.context` | Reserved: name frozen, no OSS render point yet |
| `routes` | Reserved: name frozen, no OSS render point yet |
| `resources_page.toolbar_end` | Reserved: name frozen, no OSS render point yet |
| `resources_page.detail_managed_by` | Reserved: name frozen, no OSS render point yet |
| `resources_page.create_form_extension` | Reserved: name frozen, no OSS render point yet |
| `task_detail.external_links` | Reserved: name frozen, no OSS render point yet |
<!-- slot-table:end -->

The table is checked against `LIVE_SLOTS` and `RESERVED_SLOTS` in that file by a
unit test, so it cannot drift from the code. Live means OSS renders the slot
once something is registered; it does not mean anything can register yet.

## Stability, in one paragraph

Everything above is an Enterprise-facing contract: do not rename, retype or
remove an entry without announcing it as a breaking extension-point change.
Adding a kwarg to a signal, a slot, or a hook is non-breaking. A new
extension point needs a row on this page in the same change, which the contract
test enforces for signals and `register_*` hooks.
