import { useNavigate } from 'react-router';
import { toast } from '@/components/Toast/toast';
import { ToolbarOverflowMenu } from '@/components/toolbar/ToolbarOverflowMenu';
import type { WorkCreateDialog } from '@/features/shell/CreateWorkModals';
import { useLoadSampleProgram } from '@/hooks/useProgramSeedIo';
import { formatDrfErrorSummary } from '@/lib/apiError';

interface ScopeLaunchpadProps {
  /** The scope that has nothing in it yet. */
  scope: 'program' | 'project';
  /** The segment's visible label. */
  label: string;
  triggerClassName: string;
  /**
   * Opens a create or import dialog. The caller owns it because this menu unmounts as
   * soon as the refetched list is no longer empty, which can be before an import has
   * shown its result.
   */
  onOpenDialog: (dialog: WorkCreateDialog) => void;
}

/**
 * The empty Program/Project segment of the settings scope switcher (#2256).
 *
 * It opens a menu and never routes by itself, so rule 125's "never navigate to a blank
 * page" holds: every way out of here lands on something that now exists. Nothing is
 * gated on a role; the server decides who may create, and each path shows its refusal.
 */
export function ScopeLaunchpad({
  scope,
  label,
  triggerClassName,
  onOpenDialog,
}: Readonly<ScopeLaunchpadProps>) {
  const navigate = useNavigate();
  const loadSample = useLoadSampleProgram();
  const loading = loadSample.isPending;

  function loadDemo() {
    loadSample.mutate(undefined, {
      onSuccess: (result) => {
        void navigate(
          scope === 'project' && result.landing_project_id
            ? `/projects/${result.landing_project_id}/settings`
            : `/programs/${result.program.id}/settings`,
        );
      },
      onError: (err) =>
        toast.error(formatDrfErrorSummary(err, "Couldn't load the demo data. Try again.")),
    });
  }

  return (
    <ToolbarOverflowMenu
      className="grid"
      align="left"
      triggerLabel={loading ? 'Loading…' : label}
      triggerAriaLabel={
        loading ? `${label}: loading demo data` : `${label}: create, import, or use demo data`
      }
      triggerClassName={`inline-flex items-center justify-center gap-1 ${triggerClassName}`}
      items={[
        {
          kind: 'action',
          id: 'create',
          label: `Create a ${scope}`,
          onSelect: () => onOpenDialog(scope),
        },
        {
          kind: 'action',
          id: 'import',
          label: 'Import a project',
          onSelect: () => onOpenDialog('import'),
        },
        {
          kind: 'action',
          id: 'demo',
          label: 'Use demo data',
          disabled: loading,
          onSelect: loadDemo,
        },
      ]}
    />
  );
}
