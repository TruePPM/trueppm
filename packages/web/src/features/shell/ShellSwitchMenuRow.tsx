import { flushSync } from 'react-dom';

import { toast } from '@/components/Toast';
import { TOAST_ACTION_DURATION_MS } from '@/components/Toast/toastStore';
import { requestLeave } from '@/features/schedule/leaveGuard';
import { useSettingsSaveStore } from '@/features/settings/hooks/useSettingsSaveStore';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { setFeatureFlag, useFeatureFlag } from '@/lib/featureFlags';

/**
 * The account menu's switch between shell v2 and the frozen v1 shell (ADR-1774). It
 * sits in both shells, so whoever leaves one can always get back. The choice is this
 * browser's (localStorage) and outranks the install's default.
 *
 * The switch is not itself a navigation, so no router guard runs when the page remounts
 * (a page only v2 has then redirects itself). With a dirty settings form open it refuses
 * and says why. Every form registered with the leave guard (the task drawer and task page among them) is asked first
 * through `requestLeave` (rule 479). The menu that held focus is gone afterwards, so focus
 * goes to the page.
 */
export function ShellSwitchMenuRow({
  onClose,
  className,
}: {
  onClose: () => void;
  className: string;
}) {
  const v2 = useFeatureFlag(SHELL_V2_FLAG);

  function handleSwitch() {
    onClose();
    if (useSettingsSaveStore.getState().dirty) {
      toast.error('Save or discard your settings changes, then switch layouts.');
      return;
    }
    requestLeave(switchLayout);
  }

  function switchLayout() {
    flushSync(() => setFeatureFlag(SHELL_V2_FLAG, !v2));
    document.getElementById('main-content')?.focus();
    toast.info(
      v2
        ? 'You are using the previous layout, which 0.6 removes. Switch back from your account menu.'
        : 'You are using the new layout.',
      // Two facts to read, so it stays as long as a toast with a button.
      TOAST_ACTION_DURATION_MS,
    );
  }

  return (
    <button
      type="button"
      onClick={handleSwitch}
      className={`${className} w-full text-left text-sm text-neutral-text-primary`}
    >
      {v2 ? 'Switch to previous layout' : 'Switch to new layout'}
    </button>
  );
}
