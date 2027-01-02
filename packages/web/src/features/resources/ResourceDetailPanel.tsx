import { useState, useEffect, useMemo, useRef } from 'react';
import axios from 'axios';
import { WarningIcon } from '@/components/Icons';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { CreateResourcePayload, OrgResource } from '@/hooks/useResources';
import { useResourcePreview } from '@/hooks/useResourcePreview';
import {
  useUpdateResource,
  useDeactivateResource,
  useRestoreResource,
  useCreateResource,
  useLinkResourceUser,
} from '@/hooks/useResources';
import { EntitySelectCombobox, type EntityOption } from '@/components/EntitySelectCombobox';
import { useWorkspaceMembers } from '@/features/settings/hooks/useWorkspaceMembers';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { FOCUS_RING } from '@/components/page2/classes';
import { isSameUser } from '@/lib/userId';
import {
  useResourceSkills,
  useAddResourceSkill,
  useRemoveResourceSkill,
} from '@/hooks/useResourceSkills';
import { SkillChip } from '@/features/roster/SkillChip';
import { CapacityInput } from '@/features/roster/CapacityInput';
import { SkillCombobox } from '@/features/roster/SkillCombobox';
import { ResourceAssignmentsSection } from './ResourceAssignmentsSection';
import { ResourceRateField } from './ResourceRateField';
import { JobRoleInput } from './JobRoleInput';
import { ReasonRadioGroup } from '@/components/page2/ReasonRadioGroup';
import { NonHumanTile } from '@/components/page2/NonHumanTile';
import type { ResourceKind } from '@/api/types';
import { ProfileFields } from './ProfileFields';
import { ReviewVerdict, TaskKindVerdicts } from './ReviewVerdict';
import { NotCosted } from './NotCosted';
import {
  EMPTY_PROFILE,
  RESOURCE_KINDS,
  fieldErrors,
  kindLabel,
  profileBody,
  storedTaskKinds,
  tileKind,
  withoutTaskKindErrors,
  type ProfileValues,
} from './resourceKind';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { PROFICIENCY_LABEL } from '@/types';
import type { Proficiency } from '@/types';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ViewProps {
  mode: 'view';
  resource: OrgResource;
  onDeactivated: () => void;
  onRestored: () => void;
}

interface CreateProps {
  mode: 'create';
  onCreated: (id: string) => void;
  onCancel: () => void;
}

type Props = ViewProps | CreateProps;

// ---------------------------------------------------------------------------
// View / edit panel
// ---------------------------------------------------------------------------

function ViewPanel({ resource, onDeactivated, onRestored }: Omit<ViewProps, 'mode'>) {
  // Catalog writes are workspace-Admin only (#3583); a project Admin sees the row read-only.
  // Fails closed while /auth/me is loading. The server stays the enforcement point.
  const { user } = useCurrentUser();
  const canEdit = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;
  const updateMutation = useUpdateResource();
  const deactivateMutation = useDeactivateResource();
  const restoreMutation = useRestoreResource();
  const { data: skills = [] } = useResourceSkills(resource.id);
  const addSkill = useAddResourceSkill(resource.id);
  const removeSkill = useRemoveResourceSkill(resource.id);

  // `email` is absent from the payload when the caller may not see it, which is the
  // common case since #3569 — distinct from an empty string, which means the resource
  // genuinely has no address. Keep the input controlled either way.
  const emailWithheld = resource.email === undefined;
  const [name, setName] = useState(resource.name);
  const [email, setEmail] = useState(resource.email ?? '');
  const [jobRole, setJobRole] = useState(resource.jobRole);
  const [maxUnits, setMaxUnits] = useState(resource.maxUnits);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const kind = resource.kind ?? 'person';
  const stored = useMemo(() => storedProfile(resource), [resource]);
  const [profile, setProfile] = useState(stored);
  const [calendarId, setCalendarId] = useState(resource.calendarId ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    setProfile(stored);
    setCalendarId(resource.calendarId ?? '');
    setErrors({});
  }, [stored, resource.calendarId]);

  // Sync form when selection changes
  useEffect(() => {
    setName(resource.name);
    setEmail(resource.email ?? '');
    setJobRole(resource.jobRole);
    setMaxUnits(resource.maxUnits);
    setSaveError(null);
    setConfirmDeactivate(false);
  }, [resource.id, resource.name, resource.email, resource.jobRole, resource.maxUnits]);

  function handleSave() {
    setSaveError(null);
    setErrors({});
    const onError = (err: Error) => {
      setErrors(errorsFrom(err));
      setSaveError(extractValidationMessage(err, err.message ?? 'Save failed.'));
    };
    if (kind !== 'person') {
      updateMutation.mutate(
        {
          id: resource.id,
          name,
          jobRole,
          calendarId: calendarId || null,
          profile: profileBody(kind, profile, stored),
        },
        { onError },
      );
      return;
    }
    updateMutation.mutate(
      // Omit `email` when it was withheld: sending the '' placeholder would erase an
      // address the caller could not see. `useUpdateResource` skips undefined keys.
      { id: resource.id, name, email: emailWithheld ? undefined : email, jobRole, maxUnits },
      {
        onError: (err) => {
          setSaveError(
            err.message ?? 'Save failed. You may not have permission to edit resources.',
          );
        },
      },
    );
  }

  // Both paths need onError. Since #3569 deactivate/restore require workspace ADMIN,
  // but the buttons are rendered for anyone who reaches this page — so a 403 is a
  // real outcome for a project admin who holds no workspace role. Without this the
  // click clears its pending state and nothing whatsoever happens, which reads as a
  // broken button rather than a refusal. Reuses the same saveError banner as handleSave.
  function handleDeactivate() {
    setSaveError(null);
    deactivateMutation.mutate(resource.id, {
      onSuccess: onDeactivated,
      onError: (err) =>
        setSaveError(
          err.message ??
            'Deactivate failed. You need workspace Admin access to deactivate a resource.',
        ),
    });
    setConfirmDeactivate(false);
  }

  function handleRestore() {
    setSaveError(null);
    restoreMutation.mutate(resource.id, {
      onSuccess: onRestored,
      onError: (err) =>
        setSaveError(
          err.message ?? 'Restore failed. You need workspace Admin access to restore a resource.',
        ),
    });
  }

  const isSaving = updateMutation.isPending;
  const hasChanges =
    (kind !== 'person' &&
      (Object.keys(profileBody(kind, profile, stored)).length > 0 ||
        calendarId !== (resource.calendarId ?? ''))) ||
    name !== resource.name ||
    (!emailWithheld && email !== resource.email) ||
    jobRole !== resource.jobRole ||
    maxUnits !== resource.maxUnits;

  return (
    <div className="flex flex-col h-full">
      {/* Slot: resources_page.detail_managed_by — Enterprise injects badge here */}
      <div data-slot="resources_page.detail_managed_by" />

      {resource.isDeleted && (
        <div
          role="status"
          className="mx-4 mt-4 px-3 py-2 rounded border border-neutral-border bg-neutral-surface-raised text-xs text-neutral-text-secondary"
        >
          This resource is deactivated and hidden from new assignments.
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {saveError && (
          <div
            role="alert"
            className="px-3 py-2 rounded border border-semantic-critical/40 bg-semantic-critical-bg text-xs text-semantic-critical"
          >
            {saveError}
          </div>
        )}

        <Field label="Name" htmlFor="resource-name">
          <input
            id="resource-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={resource.isDeleted || !canEdit}
            // not a placeholder (rule 122 scope): disabled for a deactivated person or without permission
            className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </Field>

        {kind === 'person' && (
          <>
            {/*
          The server omits `email` entirely unless the caller holds workspace ADMIN
          or is the resource's own user (#891/#3569). An editable input bound to an
          undefined value would render blank for a resource that *does* have an
          address, and anything typed into it would overwrite the address the caller
          was never allowed to see. So when it is withheld, say so and do not offer
          the field — the value is still there, it is just not ours to edit.
        */}
            <Field label="Email" htmlFor="resource-email">
              {emailWithheld ? (
                <p
                  id="resource-email"
                  className="text-xs text-neutral-text-secondary h-8 flex items-center"
                >
                  Hidden — requires workspace Admin
                </p>
              ) : (
                <input
                  id="resource-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={resource.isDeleted || !canEdit}
                  // not a placeholder (rule 122 scope): disabled for a deactivated person or without permission
                  className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
                />
              )}
            </Field>
          </>
        )}

        <Field label="Job role" htmlFor="resource-job-role">
          <JobRoleInput
            id="resource-job-role"
            value={jobRole}
            onChange={(e) => setJobRole(e.target.value)}
            disabled={resource.isDeleted || !canEdit}
            // not a placeholder (rule 122 scope): disabled for a deactivated person or without permission
            className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </Field>

        {kind === 'person' ? (
          <>
            <Field label="Capacity">
              <CapacityInput
                value={maxUnits}
                onChange={setMaxUnits}
                disabled={resource.isDeleted || !canEdit}
              />
            </Field>

            {/* The account behind "me" / My tasks (#5237). The server sends `user` only to a
            workspace Admin, so `undefined` means withheld and the field is not shown. */}
            {kind === 'person' && canEdit && resource.linkedUserId !== undefined && (
              <LinkedAccountField
                resource={resource}
                onError={setSaveError}
                disabled={resource.isDeleted && resource.linkedUserId === null}
              />
            )}

            {/* Sent only to people who may see rates (ADR-1462). Never on a project screen. */}
            {kind === 'person' && resource.costRate !== undefined && (
              <ResourceRateField resource={resource} />
            )}
          </>
        ) : (
          <>
            <div className="flex items-center gap-3">
              <NonHumanTile kind={tileKind(kind)!} label={kindLabel(kind)} size={36} />
              <p className="m-0 text-sm text-p1-text-1">{kindLabel(kind)}</p>
            </div>
            {resource.review && <ReviewVerdict review={resource.review} />}
            <TaskKindVerdicts kinds={resource.taskKinds ?? []} />
            <ProfileFields
              kind={kind}
              values={profile}
              onChange={(patch) => {
                setProfile((v) => ({ ...v, ...patch }));
                if (patch.task_kinds) setErrors(withoutTaskKindErrors);
              }}
              calendarId={calendarId}
              onCalendarChange={setCalendarId}
              errors={errors}
              storedNames={{ reviewer: resource.reviewerName, agent: resource.agentName }}
              withheld={{
                reviewer: resource.reviewerId === undefined,
                agent: resource.agentId === undefined,
              }}
              disabled={resource.isDeleted || !canEdit}
            />
            <NotCosted />
          </>
        )}

        {/* Skills */}
        <div>
          <p className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2">
            Skills
          </p>
          {skills.length === 0 ? (
            <p className="text-xs text-neutral-text-secondary">No skills tagged.</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5">
              {skills.map((rs) => (
                <li key={rs.id} className="flex items-center gap-0.5">
                  <SkillChip name={rs.skill.name} proficiency={rs.proficiency} />
                  {!resource.isDeleted && canEdit && (
                    <button
                      type="button"
                      aria-label={`Remove ${rs.skill.name} skill`}
                      onClick={() => removeSkill.mutate(rs.id)}
                      /* Standalone chip-remove button: focus: not focus-visible: — Firefox/Safari
                         skip :focus-visible on pointer focus (rule 214). Inputs above keep focus-visible:. */
                      className="ml-0.5 text-neutral-text-secondary hover:text-semantic-critical
                        focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
                    >
                      <svg
                        width="10"
                        height="10"
                        viewBox="0 0 10 10"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <path
                          d="M2 2l6 6M8 2l-6 6"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!resource.isDeleted && canEdit && (
            <AddSkillRow
              excludeSkillIds={skills.map((rs) => rs.skillId)}
              isAdding={addSkill.isPending}
              onAdd={(skillId, proficiency) => addSkill.mutate({ skillId, proficiency })}
            />
          )}
        </div>

        {/* Assignments — what this person is working on across projects (#2047).
            Admin-gated inside the section; shown for deactivated resources too. */}
        <ResourceAssignmentsSection resourceId={resource.id} personName={resource.name} />
      </div>

      {/* Footer actions */}
      {!resource.isDeleted && canEdit && (
        <div className="shrink-0 border-t border-neutral-border px-4 py-3 flex items-center justify-between">
          {confirmDeactivate ? (
            <div className="flex flex-wrap items-center gap-2 w-full">
              <p className="text-xs text-neutral-text-secondary flex-1">
                Deactivate {resource.name}?
              </p>
              {/* Truthfulness, not a permission (#3584): deactivating the catalog row is
                  not off-boarding. Name what survives and where each is managed. */}
              <p
                data-testid="deactivate-not-revoked-note"
                className="basis-full order-last text-xs text-neutral-text-secondary"
              >
                {kind !== 'person' ? (
                  'This removes it from rosters and capacity.'
                ) : (
                  <>
                    This only removes the person from rosters and capacity. It does{' '}
                    <strong className="font-semibold text-neutral-text-primary">not</strong> revoke
                    their login, their project memberships, or their API tokens. Manage login and
                    API tokens in{' '}
                    <Link to="/settings/members" className="underline text-brand-primary">
                      workspace Members
                    </Link>
                    ; project memberships in each project&rsquo;s Settings &rarr; Access.
                  </>
                )}
              </p>
              <button
                type="button"
                onClick={() => setConfirmDeactivate(false)}
                className="min-h-11 md:min-h-7 px-3 rounded text-xs border border-neutral-border text-neutral-text-secondary hover:border-brand-primary
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeactivate}
                disabled={deactivateMutation.isPending}
                // not a placeholder (rule 122 scope): disabled while the request is pending
                className="min-h-11 md:min-h-7 px-3 rounded text-xs bg-semantic-critical text-semantic-on-critical hover:bg-semantic-critical/90
                  disabled:opacity-40
                  focus:outline-none focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1"
              >
                Deactivate
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setConfirmDeactivate(true)}
                className="min-h-11 md:min-h-7 px-3 rounded text-xs text-semantic-at-risk border border-semantic-at-risk/40 hover:bg-semantic-at-risk/5
                  focus:outline-none focus:ring-2 focus:ring-semantic-at-risk focus:ring-offset-1"
              >
                <WarningIcon aria-hidden="true" className="inline-block h-3 w-3 align-[-0.125em]" />{' '}
                Deactivate
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={isSaving || !hasChanges}
                // not a placeholder (rule 122 scope): disabled while the request is pending, or while there are no changes
                className="min-h-11 md:min-h-7 px-3 rounded text-xs bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary/90
                  disabled:opacity-40 disabled:cursor-not-allowed
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                {isSaving ? 'Saving…' : 'Save changes'}
              </button>
            </>
          )}
        </div>
      )}

      {resource.isDeleted && (
        <div className="shrink-0 border-t border-neutral-border px-4 py-3">
          <button
            type="button"
            onClick={handleRestore}
            disabled={restoreMutation.isPending}
            // not a placeholder (rule 122 scope): no disabled prop is set, so these disabled: classes never apply
            className="min-h-11 md:min-h-7 px-3 rounded text-xs border border-neutral-border text-neutral-text-secondary hover:border-brand-primary hover:text-neutral-text-primary
              disabled:opacity-40
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            {restoreMutation.isPending ? 'Restoring…' : 'Restore resource'}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Linked account (#5237)
// ---------------------------------------------------------------------------

interface LinkedAccountFieldProps {
  resource: OrgResource;
  onError: (message: string | null) => void;
  disabled: boolean;
}

/**
 * Link or unlink the user account a resource represents. `is_me`, the Board's
 * My tasks and `?mine=true` match a resource only through this link (#3665), so a
 * resource with none is nobody's. Reuses the member picker the group drawer uses;
 * the server refuses a person who already has a linked resource and names it.
 */
function LinkedAccountField({ resource, onError, disabled }: LinkedAccountFieldProps) {
  const { members, isLoading, isError } = useWorkspaceMembers();
  const link = useLinkResourceUser();
  const linkedId = resource.linkedUserId ?? null;
  const linked = linkedId === null ? undefined : members.find((m) => isSameUser(m.id, linkedId));

  // Deactivated members cannot sign in, so linking work to one makes it nobody's.
  const options: EntityOption[] = useMemo(
    () =>
      members
        .filter((m) => m.status !== 'deactivated')
        .map((m) => ({
          id: m.id,
          primaryText: m.name,
          secondaryText: m.email,
          initials: m.initials,
        })),
    [members],
  );

  function save(userId: number | null) {
    onError(null);
    link.mutate(
      { id: resource.id, userId },
      {
        onError: (err) => {
          // The members list reports a Django-inactive account as `active`, so the
          // picker can offer one the server refuses; say why instead of echoing the
          // generic "No active user with that id.".
          if (
            userId !== null &&
            axios.isAxiosError(err) &&
            (err.response?.data as { code?: unknown } | undefined)?.code === 'user_not_found'
          ) {
            onError('That account is inactive and cannot be linked to a resource.');
            return;
          }
          onError(
            extractValidationMessage(
              err,
              userId === null
                ? 'Could not unlink the account. Try again.'
                : 'Could not link the account. Try again.',
            ),
          );
        },
      },
    );
  }

  return (
    <div>
      <p className="block text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1">
        Linked account
      </p>
      {linkedId === null ? (
        <>
          <p
            id={`resource-linked-account-hint-${resource.id}`}
            className="text-xs text-neutral-text-secondary mb-1.5"
          >
            Not linked. Tasks assigned to this resource appear in nobody&rsquo;s My tasks.
          </p>
          {!disabled && isError && (
            <p role="alert" className="text-xs text-semantic-critical">
              Could not load workspace members. Reload to link an account.
            </p>
          )}
          {!disabled && !isError && (
            <EntitySelectCombobox
              value={null}
              options={options}
              onChange={(id) => {
                if (id) save(Number(id));
              }}
              label="account"
              nullable={false}
              isLoading={isLoading}
              disabled={link.isPending}
              unassignLabel="Link an account…"
              triggerLabel={{ set: 'Link', unset: 'Link' }}
              describedBy={`resource-linked-account-hint-${resource.id}`}
            />
          )}
        </>
      ) : (
        <div className="flex items-center gap-2 min-h-8">
          <span data-testid="resource-linked-account" className="flex-1 min-w-0 truncate text-xs">
            <span className="text-neutral-text-primary">
              {linked ? linked.name : isLoading ? 'Loading…' : `User ${linkedId}`}
            </span>
            {linked?.email && (
              <span className="ml-1.5 text-neutral-text-secondary">{linked.email}</span>
            )}
          </span>
          <button
            type="button"
            onClick={() => save(null)}
            disabled={link.isPending}
            aria-label={`Unlink ${linked ? linked.name : 'the account'} from ${resource.name}`}
            className="shrink-0 min-h-11 md:min-h-7 px-2 rounded text-xs font-medium text-semantic-critical hover:underline
              disabled:cursor-not-allowed disabled:text-neutral-text-secondary
              focus:outline-none focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1"
          >
            {link.isPending ? 'Unlinking…' : 'Unlink'}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create panel
// ---------------------------------------------------------------------------

function CreatePanel({ onCreated, onCancel }: Omit<CreateProps, 'mode'>) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [jobRole, setJobRole] = useState('');
  const [maxUnits, setMaxUnits] = useState(1.0);
  const [kind, setKind] = useState<ResourceKind>('person');
  const [profile, setProfile] = useState<ProfileValues>(EMPTY_PROFILE);
  const [calendarId, setCalendarId] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const createMutation = useCreateResource();
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  const payload: CreateResourcePayload =
    kind === 'person'
      ? { name: name.trim(), email, jobRole, maxUnits }
      : {
          name: name.trim(),
          jobRole,
          kind,
          calendarId: calendarId || null,
          profile: profileBody(kind, profile),
        };

  function handleCreate() {
    if (!name.trim()) return;
    setError(null);
    setErrors({});
    createMutation.mutate(payload, {
      onSuccess: (created) => onCreated(created.id),
      onError: (err) => {
        setErrors(errorsFrom(err));
        setError(extractValidationMessage(err, err.message ?? 'Failed to create resource.'));
      },
    });
  }

  return (
    <div className="flex flex-col h-full">
      {/* Slot: resources_page.create_form_extension — Enterprise injects extra fields */}
      <div data-slot="resources_page.create_form_extension" />

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {error && (
          <div
            role="alert"
            className="px-3 py-2 rounded border border-semantic-critical/40 bg-semantic-critical-bg text-xs text-semantic-critical"
          >
            {error}
          </div>
        )}

        <ReasonRadioGroup
          legend="Kind"
          name="create-resource-kind"
          options={[...RESOURCE_KINDS]}
          value={kind}
          onChange={(v) => {
            setKind(v as ResourceKind);
            setProfile(EMPTY_PROFILE);
            setErrors({});
            setError(null);
          }}
        />

        <Field label="Name" htmlFor="create-resource-name" required>
          <input
            ref={nameRef}
            id="create-resource-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={kind === 'person' ? 'e.g. Maria Chen' : 'e.g. Planner bot'}
            // not a placeholder (rule 122 scope): no disabled prop is set, so these disabled: classes never apply
            className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </Field>

        {kind === 'person' && (
          <Field label="Email" htmlFor="create-resource-email">
            <input
              id="create-resource-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="e.g. maria@company.com"
              // not a placeholder (rule 122 scope): no disabled prop is set, so these disabled: classes never apply
              className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </Field>
        )}

        <Field label="Job role" htmlFor="create-resource-job-role">
          <JobRoleInput
            id="create-resource-job-role"
            value={jobRole}
            onChange={(e) => setJobRole(e.target.value)}
            placeholder="e.g. Senior Engineer"
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="w-full h-8 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary bg-neutral-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </Field>

        {kind === 'person' ? (
          <Field label="Capacity">
            <CapacityInput value={maxUnits} onChange={setMaxUnits} />
          </Field>
        ) : (
          <>
            <ProfileFields
              kind={kind}
              values={profile}
              onChange={(patch) => {
                setProfile((v) => ({ ...v, ...patch }));
                if (patch.task_kinds) setErrors(withoutTaskKindErrors);
              }}
              calendarId={calendarId}
              onCalendarChange={setCalendarId}
              errors={errors}
            />
            <Preview payload={payload} kind={kind} profile={profile} />
          </>
        )}
      </div>

      <div className="shrink-0 border-t border-neutral-border px-4 py-3 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="min-h-11 md:min-h-7 px-3 rounded text-xs border border-neutral-border text-neutral-text-secondary hover:border-brand-primary
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleCreate}
          disabled={!name.trim() || createMutation.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
          className="min-h-11 md:min-h-7 px-3 rounded text-xs bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary/90
            disabled:opacity-40 disabled:cursor-not-allowed
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          {createMutation.isPending ? 'Creating…' : 'Create resource'}
        </button>
      </div>
    </div>
  );
}

/**
 * "How it appears": the row, the entered numbers and the server's review verdict on them.
 * The client never works the verdict out: with no answer it says so and shows no rate.
 */
function Preview({
  payload,
  kind,
  profile,
}: {
  payload: CreateResourcePayload;
  kind: Exclude<ResourceKind, 'person'>;
  profile: ProfileValues;
}) {
  const notes = [
    profile.concurrency && `Holds ${profile.concurrency} tasks at once.`,
    profile.throughput && `Finishes ${profile.throughput} units a day.`,
    profile.review_hours_per_day && `${profile.review_hours_per_day} hours of review a day.`,
    profile.review_minutes_per_unit &&
      `${profile.review_minutes_per_unit} minutes of review a unit.`,
  ].filter(Boolean);
  return (
    <section
      aria-labelledby="create-resource-preview"
      className="flex flex-col gap-2 rounded-lg border border-p1-hairline bg-p1-surface-2 p-3"
    >
      <h2 id="create-resource-preview" className="m-0 text-xs font-medium text-p1-text-2">
        How it appears
      </h2>
      <div className="flex items-center gap-3">
        <NonHumanTile kind={tileKind(kind)!} label={kindLabel(kind)} />
        <span className="min-w-0 break-words text-sm font-medium text-p1-text-1">
          {payload.name || 'Unnamed'}
        </span>
      </div>
      {notes.length > 0 && <p className="m-0 text-sm text-p1-text-1">{notes.join(' ')}</p>}
      <PreviewVerdict payload={payload} />
    </section>
  );
}

function PreviewVerdict({ payload }: { payload: CreateResourcePayload }) {
  const { review, taskKinds, isStale, error, isOffline, retry } = useResourcePreview(payload);
  if (error) {
    const refused = isClientRejection(error);
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="status" className="m-0 text-sm text-p1-text-1">
          {refused
            ? `No review limit yet: ${extractValidationMessage(error, 'the server refused these values.')}`
            : 'Couldn’t work out the review limit. You can still create the resource.'}
        </p>
        {!refused && (
          <button
            type="button"
            onClick={retry}
            className={`min-h-[44px] rounded-md border border-p1-hairline bg-p1-surface-1 px-3 text-sm text-p1-text-1 ${FOCUS_RING}`}
          >
            Try again
          </button>
        )}
      </div>
    );
  }
  return (
    <div role="status" className="flex flex-col gap-1">
      {isOffline ? (
        <p className="m-0 text-sm text-p1-text-2">
          You’re offline. The review limit needs a connection.
        </p>
      ) : (
        <>
          {review && (
            <div
              data-stale={isStale || undefined}
              className={`flex flex-col gap-2 ${isStale ? 'italic' : ''}`}
            >
              <ReviewVerdict review={review} />
              <TaskKindVerdicts kinds={taskKinds} />
            </div>
          )}
          {(isStale || review === undefined) && (
            <p className="m-0 text-xs text-p1-text-2">
              {review ? 'From the earlier numbers. Updating…' : 'Working out the review limit…'}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function errorsFrom(err: unknown): Record<string, string> {
  return axios.isAxiosError(err) ? fieldErrors(err.response?.data) : {};
}

function storedProfile(r: OrgResource): ProfileValues {
  return {
    throughput: r.throughput ?? '',
    concurrency: r.concurrency == null ? '' : String(r.concurrency),
    review_hours_per_day: r.reviewHoursPerDay ?? '',
    review_minutes_per_unit: r.reviewMinutesPerUnit ?? '',
    reviewer: r.reviewerId ?? '',
    usage_ceiling: r.usageCeiling == null ? '' : String(r.usageCeiling),
    usage_ceiling_unit: r.usageCeilingUnit ?? '',
    agent: r.agentId ?? '',
    task_kinds: storedTaskKinds(r.taskKinds),
  };
}

// ---------------------------------------------------------------------------
// Exported component
// ---------------------------------------------------------------------------

export function ResourceDetailPanel(props: Props) {
  if (props.mode === 'create') {
    return <CreatePanel onCreated={props.onCreated} onCancel={props.onCancel} />;
  }
  return (
    <ViewPanel
      resource={props.resource}
      onDeactivated={props.onDeactivated}
      onRestored={props.onRestored}
    />
  );
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface FieldProps {
  label: string;
  htmlFor?: string;
  required?: boolean;
  children: ReactNode;
}

function Field({ label, htmlFor, required, children }: FieldProps) {
  return (
    <div>
      <label
        htmlFor={htmlFor}
        className="block text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1"
      >
        {label}
        {required && (
          <span aria-hidden="true" className="text-semantic-critical ml-0.5">
            *
          </span>
        )}
      </label>
      {children}
    </div>
  );
}

// Inline add-skill row. A collapsed "+ Add skill" trigger expands to a
// proficiency selector plus the shared SkillCombobox (issue 1612). Selecting a
// skill calls onAdd(skillId, proficiency) and clears the combobox so several
// skills can be added in a row; Escape or Cancel collapses the control.
const PROFICIENCY_ORDER: readonly Proficiency[] = [1, 2, 3];

interface AddSkillRowProps {
  excludeSkillIds: readonly string[];
  isAdding: boolean;
  onAdd: (skillId: string, proficiency: Proficiency) => void;
}

function AddSkillRow({ excludeSkillIds, isAdding, onAdd }: AddSkillRowProps) {
  const [expanded, setExpanded] = useState(false);
  const [proficiency, setProficiency] = useState<Proficiency>(2);

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="mt-2 min-h-11 md:min-h-7 px-2.5 rounded text-xs border border-neutral-border text-neutral-text-secondary
          hover:border-brand-primary hover:text-neutral-text-primary
          focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        + Add skill
      </button>
    );
  }

  return (
    <div className="mt-2 space-y-2" aria-busy={isAdding}>
      <div role="group" aria-label="Proficiency" className="flex gap-1">
        {PROFICIENCY_ORDER.map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={proficiency === level}
            onClick={() => setProficiency(level)}
            className={[
              'min-h-11 md:min-h-7 px-2 rounded text-xs border transition-colors',
              'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
              proficiency === level
                ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
                : 'border-neutral-border text-neutral-text-secondary hover:border-brand-primary',
            ].join(' ')}
          >
            {PROFICIENCY_LABEL[level]}
          </button>
        ))}
      </div>

      <SkillCombobox
        label="Search skills to add…"
        excludeSkillIds={excludeSkillIds}
        onSelect={(skill) => onAdd(skill.id, proficiency)}
        onDismiss={() => setExpanded(false)}
      />

      <button
        type="button"
        onClick={() => setExpanded(false)}
        className="min-h-11 md:min-h-7 px-2.5 rounded text-xs text-neutral-text-secondary hover:text-neutral-text-primary
          focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        Cancel
      </button>
    </div>
  );
}
