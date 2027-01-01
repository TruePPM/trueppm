import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { revealSettingsField } from './settingsFields';

/**
 * `?field=<label>` deep link for a settings page that has no `SettingsShell` (the
 * personal pages). The param is dropped once handled, so picking the same field
 * again works.
 */
export function useSettingsFieldReveal(): void {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const field = new URLSearchParams(search).get('field');
  useEffect(() => {
    if (!field) return;
    return revealSettingsField(document.body, field, () => {
      const rest = new URLSearchParams(window.location.search);
      rest.delete('field');
      void navigate({ search: rest.toString(), hash }, { replace: true });
    });
  }, [field, hash, navigate]);
}
