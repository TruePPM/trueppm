import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@/components/Button';
import { useUpdateOnboarding, useWorkspaceOnboarding } from './useWorkspaceOnboarding';

/**
 * Settings → General: the way back into first-run setup for an admin who chose
 * "Set up later". Renders nothing unless the server says setup is `dismissed`;
 * the onboarding read is Admin-only, so for anyone else it 403s and this stays
 * hidden. `completed` is terminal on the server, so there is nothing to resume.
 */
export function ResumeSetupCard() {
  const navigate = useNavigate();
  const onboarding = useWorkspaceOnboarding();
  const update = useUpdateOnboarding();
  const [failed, setFailed] = useState(false);

  if (onboarding.data?.state !== 'dismissed') return null;

  async function onResume() {
    setFailed(false);
    try {
      await update.mutateAsync({ state: 'pending' });
      void navigate('/onboarding');
    } catch {
      setFailed(true);
    }
  }

  return (
    <section
      aria-labelledby="resume-setup-heading"
      className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-md border border-neutral-border bg-neutral-surface-raised px-4 py-3"
    >
      <div>
        <h2 id="resume-setup-heading" className="text-sm font-semibold text-neutral-text-primary">
          Workspace setup isn’t finished
        </h2>
        <p className="text-xs text-neutral-text-secondary">
          Pick up where you left off: planning style, a first project, and inviting your team.
        </p>
        {failed && (
          <p role="alert" className="mt-1 text-xs font-medium text-semantic-critical">
            We couldn’t reopen setup. Try again.
          </p>
        )}
      </div>
      <Button
        variant="secondary"
        className="min-h-[44px] px-4 text-sm"
        onClick={() => void onResume()}
        disabled={update.isPending}
      >
        Resume setup
      </Button>
    </section>
  );
}
