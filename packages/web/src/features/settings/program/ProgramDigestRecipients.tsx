import { useId, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { Button } from '@/components/Button';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { useProgramMembers } from '@/features/programs/hooks/useProgramMembers';
import { SettingsCard } from '../SettingsShell';
import {
  useAddProgramDigestRecipient,
  useProgramDigestRecipients,
  useRemoveProgramDigestRecipient,
  type ProgramDigestRecipient,
} from './useProgramDigestRecipients';

/** The server's own reason for a 4xx; it names what to do and is safe to show. */
function refusalText(err: unknown, fallback: string): string {
  if (isAxiosError<{ detail?: unknown }>(err) && (err.response?.status ?? 500) < 500) {
    const detail = err.response?.data?.detail;
    if (typeof detail === 'string' && detail) return detail;
  }
  return fallback;
}

interface Props {
  programId: string;
  /** Program Manager or above: the only people the server shows the list to. */
  isAdmin: boolean;
  /** False for a manager of a closed program, where the server refuses changes. */
  canEdit: boolean;
}

/**
 * Who is emailed this program's weekly health digest (ADR-1738).
 *
 * Someone who opted out stays listed without a Remove button: the record is what stops
 * them from being added again, and showing it saves a manager from trying.
 */
export function ProgramDigestRecipients({ programId, isAdmin, canEdit }: Props) {
  const headingId = useId();
  const selectId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [picked, setPicked] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const list = useProgramDigestRecipients(programId, isAdmin);
  const members = useProgramMembers(isAdmin && canEdit ? programId : undefined);
  const add = useAddProgramDigestRecipient(programId);
  const remove = useRemoveProgramDigestRecipient(programId);

  const recipients = list.data?.recipients ?? [];
  const listed = new Set(recipients.map((r) => r.user));
  const candidates = (members.data ?? []).filter((m) => !listed.has(m.user));
  const emailReady = list.data?.email_ready ?? false;

  async function handleAdd() {
    setError(null);
    setAnnouncement('');
    try {
      const row = await add.mutateAsync(Number(picked));
      setPicked('');
      setAnnouncement(`${row.name} will get the weekly email.`);
    } catch (err) {
      setError(refusalText(err, 'Couldn’t add this person. Try again.'));
    }
  }

  async function handleRemove(row: ProgramDigestRecipient) {
    setError(null);
    setAnnouncement('');
    try {
      await remove.mutateAsync(row.id);
      setAnnouncement(`${row.name} will no longer get the weekly email.`);
      // The button that had focus is gone with its row.
      headingRef.current?.focus();
    } catch (err) {
      setError(refusalText(err, `Couldn’t remove ${row.name}. Try again.`));
    }
  }

  return (
    <section data-settings-field="Weekly email" aria-labelledby={headingId} className="mt-6" data-testid="digest-recipients">
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-[13px] font-semibold text-neutral-text-primary mb-1 focus:outline-none"
      >
        Weekly email
      </h2>
      <p className="text-[12px] text-neutral-text-secondary mb-3 leading-snug max-w-[480px]">
        Send this program’s weekly health email to members who rarely sign in. It shows only what
        each person can see in TruePPM, and every email has a link to stop it.
      </p>

      {!isAdmin ? (
        <p className="text-[12px] text-neutral-text-secondary max-w-[480px]">
          Only a program manager can see or change who gets it.
        </p>
      ) : list.isLoading ? (
        <LoadingSkeleton variant="rows" rows={2} label="Loading recipients" />
      ) : list.isError || !list.data ? (
        <div role="alert" className="text-[12px] text-neutral-text-primary">
          <p className="mb-2">Couldn’t load who gets this email.</p>
          <Button variant="secondary" size="sm" onClick={() => void list.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          {!emailReady && (
            <p className="mb-3 text-[12px] text-neutral-text-primary max-w-[480px]">
              This email can’t be sent yet: the server has no public web address set, so there would
              be no link to stop it. Ask your system administrator to set TRUEPPM_FRONTEND_BASE_URL.
            </p>
          )}
          <SettingsCard>
            {recipients.length === 0 ? (
              <p className="px-4 py-3 text-[12px] text-neutral-text-secondary">
                Nobody has been added.
              </p>
            ) : (
              <ul aria-label="Weekly email recipients">
                {recipients.map((row) => (
                  <li
                    key={row.id}
                    className="flex items-center justify-between gap-3 px-4 py-2 border-b border-neutral-border/55 last:border-b-0"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium text-neutral-text-primary">
                        {row.name}
                      </span>
                      <span className="block text-[12px] text-neutral-text-secondary">
                        {row.opted_out_at
                          ? 'Opted out. Only they can turn a digest back on.'
                          : row.added_by_name
                            ? `Added by ${row.added_by_name}`
                            : 'Gets the weekly email'}
                      </span>
                    </span>
                    {canEdit && !row.opted_out_at && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${row.name}`}
                        disabled={remove.isPending}
                        onClick={() => void handleRemove(row)}
                      >
                        Remove
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SettingsCard>

          {canEdit && emailReady && (
            <div className="mt-3">
              <label
                htmlFor={selectId}
                className="block mb-1 text-[12px] font-medium text-neutral-text-primary"
              >
                Program member
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  id={selectId}
                  value={picked}
                  onChange={(e) => {
                    setPicked(e.target.value);
                    setError(null);
                  }}
                  className="h-8 min-w-0 max-w-full rounded-control border border-neutral-border bg-neutral-surface px-2 text-[13px] text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
                >
                  <option value="">Choose a member</option>
                  {candidates.map((m) => (
                    <option key={m.user} value={String(m.user)}>
                      {m.user_detail.username}
                    </option>
                  ))}
                </select>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!picked || add.isPending}
                  onClick={() => void handleAdd()}
                >
                  Add recipient
                </Button>
              </div>
              {members.isError && (
                <p className="mt-2 text-[12px] text-neutral-text-primary">
                  Couldn’t load the program’s members. Reload the page to try again.
                </p>
              )}
            </div>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="mt-2 text-[12px] text-semantic-critical max-w-[480px]">
          {error}
        </p>
      )}
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </section>
  );
}
