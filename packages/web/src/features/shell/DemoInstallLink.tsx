import { useDemoMode } from '@/hooks/useDemoMode';
import { DEMO_INSTALL_HREF } from '@/lib/demoInstall';

/**
 * The evaluator's next step (#4116) on the public share pages, which render
 * outside the shell and are where a `/` visitor lands on the demo (#3911). The
 * signed-in shell uses `DemoMarker`. Text weight, not a CTA.
 */
function DemoInstallLinkAnchor({ className = '' }: { className?: string }) {
  return (
    <a
      href={DEMO_INSTALL_HREF}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="demo-install-link"
      className={`flex-shrink-0 whitespace-nowrap font-semibold underline underline-offset-2
        hover:no-underline rounded focus-visible:outline-none focus-visible:ring-2
        focus-visible:ring-brand-primary focus-visible:ring-offset-1 ${className}`}
    >
      Install your own
    </a>
  );
}

/** Renders nothing while the edition read is unsettled or on a normal install. */
export function DemoInstallLink({ className = '' }: { className?: string }) {
  const demo = useDemoMode();
  if (demo.isLoading || !demo.isDemoReadOnly) return null;
  return <DemoInstallLinkAnchor className={className} />;
}
