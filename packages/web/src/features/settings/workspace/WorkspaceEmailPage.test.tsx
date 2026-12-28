import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AxiosError, type AxiosResponse } from 'axios';
import { WorkspaceEmailPage } from './WorkspaceEmailPage';
import { useSettingsSaveStore } from '../hooks/useSettingsSaveStore';
import type { EmailSettings } from '@/hooks/useEmailSettings';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

/** A realistic DRF 400 rejection (a real `apiClient` write rejects with an AxiosError). */
function axios400(data: unknown): AxiosError {
  const err = new AxiosError('Request failed with status code 400');
  err.response = { status: 400, data } as AxiosResponse;
  return err;
}

const useEmailSettings = vi.fn();
const useUpdateEmailSettings = vi.fn();
const useSendTestEmail = vi.fn();
const useEmailHealth = vi.fn();

vi.mock('@/hooks/useEmailSettings', () => ({
  useEmailSettings: () => useEmailSettings() as unknown,
  useUpdateEmailSettings: () => useUpdateEmailSettings() as unknown,
  useSendTestEmail: () => useSendTestEmail() as unknown,
  useEmailHealth: () => useEmailHealth() as unknown,
}));

const DATA: EmailSettings = {
  transport_mode: 'cloud',
  host: '',
  port: 587,
  security: 'tls',
  username: '',
  password_is_set: false,
  from_name: 'TrueScope',
  from_email: 'notify@truescope.io',
  reply_to: '',
  dkim_selector: '',
  max_recipients: 50,
  throttle_per_min: 0,
  can_edit: true,
  configured_via: 'environment',
  host_configured: false,
  frontend_base_url: 'https://app.example.com',
  frontend_base_url_configured: true,
};

function mockHooks(overrides: Partial<EmailSettings> = {}) {
  useEmailSettings.mockReturnValue({
    data: { ...DATA, ...overrides },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  });
  useUpdateEmailSettings.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
  useSendTestEmail.mockReturnValue({ mutate: vi.fn(), isPending: false, data: undefined });
  useEmailHealth.mockReturnValue({ data: undefined, isFetching: false, refetch: vi.fn() });
}

beforeEach(() => {
  useEmailSettings.mockReset();
  useUpdateEmailSettings.mockReset();
  useSendTestEmail.mockReset();
  useEmailHealth.mockReset();
  mockHooks();
  // The dirty-form save contract publishes onSave/onReset into this global
  // store; reset it so a prior test's registration can't leak into the next.
  useSettingsSaveStore.getState().reset();
});

describe('WorkspaceEmailPage (writable)', () => {
  it('shows a loading state', () => {
    useEmailSettings.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      refetch: vi.fn(),
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText('Loading email settings')).toBeInTheDocument();
  });

  it('renders the provider picker and From identity for an operator', () => {
    render(<WorkspaceEmailPage />);
    expect(screen.getByRole('heading', { name: 'Email & SMTP' })).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('cloud');
    expect(screen.getByLabelText<HTMLInputElement>('From address').value).toBe(
      'notify@truescope.io',
    );
    // Cloud is the default → the server-default explainer shows and there is no Host field.
    expect(screen.getByText(/No credentials needed/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('SMTP host')).not.toBeInTheDocument();
  });

  it('orders providers server-default first, then Custom, then branded presets alphabetically', () => {
    render(<WorkspaceEmailPage />);
    const select = screen.getByLabelText<HTMLSelectElement>('Provider');
    const options = Array.from(select.options).map((o) => o.textContent);
    expect(options).toEqual([
      'Server default (built-in)',
      'Custom (generic) SMTP',
      'Amazon SES',
      'Fastmail',
      'Gmail',
      'Microsoft 365 / Outlook',
      'SendGrid',
    ]);
    // The default fallback is no longer branded "TruePPM cloud".
    expect(screen.queryByText('TruePPM cloud')).not.toBeInTheDocument();
  });

  it('reveals SMTP fields when the Custom provider is selected', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'custom' } });
    expect(screen.getByLabelText('SMTP host')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
  });

  it('derives the Gmail provider from a saved smtp.gmail.com host and shows the App-Password help', () => {
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com', port: 587, security: 'tls' });
    render(<WorkspaceEmailPage />);
    // (transport_mode, host) projects back onto the Gmail preset.
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('gmail');
    // The credential is labeled App password and carries the guided FieldHelp.
    expect(screen.getByLabelText('App password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Gmail App password/i })).toBeInTheDocument();
    // Host/port/security are collapsed behind Advanced (defaults match), with a summary strip.
    const advanced = screen.getByRole('button', { name: /Advanced — server settings/i });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('smtp.gmail.com · 587 · STARTTLS')).toBeInTheDocument();
  });

  it('pre-fills host/port/security when the Gmail preset is picked', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'gmail' } });
    expect(screen.getByText('smtp.gmail.com · 587 · STARTTLS')).toBeInTheDocument();
    // Expand Advanced to confirm the fields are editable and pre-filled.
    fireEvent.click(screen.getByRole('button', { name: /Advanced — server settings/i }));
    expect(screen.getByLabelText<HTMLInputElement>('SMTP host').value).toBe('smtp.gmail.com');
  });

  it('shows the plaintext warning when Security is set to None', () => {
    mockHooks({ transport_mode: 'smtp', host: 'mail.internal', security: 'none' });
    render(<WorkspaceEmailPage />);
    // Custom provider (unknown host) → transport fields flat; None → warning callout.
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('custom');
    expect(screen.getByText('Unencrypted connection')).toBeInTheDocument();
  });

  it('shows the write-only "set" placeholder when a secret exists', () => {
    mockHooks({ transport_mode: 'smtp', host: 'mail.x', password_is_set: true });
    render(<WorkspaceEmailPage />);
    const pw = screen.getByLabelText<HTMLInputElement>('Password');
    expect(pw.value).toBe('');
    expect(pw.placeholder).toMatch(/leave blank to keep/i);
  });

  it('disables the form and shows a note for a non-operator', () => {
    mockHooks({ can_edit: false });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Only a workspace operator/i)).toBeInTheDocument();
    expect(screen.getByLabelText('From address')).toBeDisabled();
    // The action cards are hidden for a viewer.
    expect(screen.queryByRole('button', { name: 'Send test email' })).not.toBeInTheDocument();
  });

  it('renders the send-test success result', () => {
    useSendTestEmail.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      data: { sent: true, recipient: 'root@corp.test' },
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Sent — check your inbox/i)).toBeInTheDocument();
  });

  it('surfaces the read-only Public URL with a copy button when configured', () => {
    render(<WorkspaceEmailPage />);
    const publicUrl = screen.getByLabelText<HTMLInputElement>('Public URL (read-only)');
    expect(publicUrl.value).toBe('https://app.example.com');
    expect(publicUrl.readOnly).toBe(true);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.queryByText(/emailed links are broken/i)).not.toBeInTheDocument();
  });

  it('warns that emailed links are broken when the Public URL is unset', () => {
    mockHooks({ frontend_base_url: '', frontend_base_url_configured: false });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Public URL not set/i)).toBeInTheDocument();
    // Settings search links to "Public URL" either way, so the warning is its anchor.
    expect(screen.getByRole('alert')).toHaveAttribute('data-settings-field', 'Public URL');
    expect(screen.getByText(/won.t open/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Public URL (read-only)')).not.toBeInTheDocument();
  });

  it('shows an error + retry', () => {
    const refetch = vi.fn();
    useEmailSettings.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch,
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Couldn.t load email settings/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });
});

describe('WorkspaceEmailPage — SES provider', () => {
  it('shows the region select and derives the relay host when SES is picked', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    const region = screen.getByLabelText<HTMLSelectElement>('SES region');
    expect(region.value).toBe('us-east-1');
    expect(
      screen.getByText('email-smtp.us-east-1.amazonaws.com · 587 · STARTTLS'),
    ).toBeInTheDocument();
    // Credential placeholder switches to the API-key wording.
    expect(screen.getByLabelText<HTMLInputElement>('API key / SMTP password').placeholder).toMatch(
      /Paste API key/i,
    );
  });

  it('recomputes the relay host when the region changes', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    fireEvent.change(screen.getByLabelText('SES region'), { target: { value: 'eu-west-1' } });
    expect(
      screen.getByText('email-smtp.eu-west-1.amazonaws.com · 587 · STARTTLS'),
    ).toBeInTheDocument();
  });

  it('derives the SES provider and region from a saved SES relay host', () => {
    mockHooks({ transport_mode: 'ses', host: 'email-smtp.ap-southeast-2.amazonaws.com' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('ses');
    expect(screen.getByLabelText<HTMLSelectElement>('SES region').value).toBe('ap-southeast-2');
  });
});

describe('WorkspaceEmailPage — SendGrid provider', () => {
  it('shows the SendGrid relay card and API-key credential label', () => {
    mockHooks({ transport_mode: 'sendgrid', host: 'smtp.sendgrid.net' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('sendgrid');
    expect(screen.getByText(/smtp\.sendgrid\.net · 587 · STARTTLS/)).toBeInTheDocument();
    expect(screen.getByLabelText('API key / SMTP password')).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — credential field', () => {
  it('toggles the password between hidden and visible', () => {
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    render(<WorkspaceEmailPage />);
    const pw = screen.getByLabelText<HTMLInputElement>('Password');
    expect(pw.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByLabelText<HTMLInputElement>('Password').type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.getByLabelText<HTMLInputElement>('Password').type).toBe('password');
  });

  it('shows the Fastmail App-Password hint when no secret is set', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'fastmail' } });
    expect(screen.getByLabelText('App password')).toBeInTheDocument();
    expect(screen.getByText(/Use an App Password, not your account password/i)).toBeInTheDocument();
  });

  it('auto-expands Advanced when a preset host diverges from its default', () => {
    // Gmail host but a non-default port → prior customization must be visible.
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com', port: 2525, security: 'tls' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('gmail');
    expect(screen.getByRole('button', { name: /Advanced — server settings/i })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});

describe('WorkspaceEmailPage — Security select', () => {
  it('updates the inline hint as the security mode changes', () => {
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com', security: 'tls' });
    render(<WorkspaceEmailPage />);
    // Security select is present (custom provider renders transport fields flat).
    fireEvent.change(screen.getByRole('combobox', { name: 'Security' }), {
      target: { value: 'ssl' },
    });
    expect(screen.getByText(/Encrypted from the first byte/i)).toBeInTheDocument();
    // Back to None → the plaintext warning callout appears.
    fireEvent.change(screen.getByRole('combobox', { name: 'Security' }), {
      target: { value: 'none' },
    });
    expect(screen.getByText('Unencrypted connection')).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — save contract', () => {
  it('composes the SES relay host and PUTs the form on save', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    fireEvent.change(screen.getByLabelText('SES region'), { target: { value: 'eu-central-1' } });
    // Make the form dirty so triggerSave runs this section.
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        transport_mode: 'ses',
        host: 'email-smtp.eu-central-1.amazonaws.com',
      }),
    );
  });

  it('saves a Custom SMTP relay with no authentication — blank username and password (#4190)', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('SMTP host'), { target: { value: 'mail.internal' } });
    // Username and Password are both left blank — the no-auth relay path.
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        transport_mode: 'smtp',
        host: 'mail.internal',
        username: '',
        password: '',
      }),
    );
  });

  it('PUTs the edited From name and re-snapshots clean on success', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('From name'), { target: { value: 'Ops Bot' } });
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ from_name: 'Ops Bot' }));
    // Success re-snapshots initial to the saved values → section is clean again.
    await waitFor(() => expect(useSettingsSaveStore.getState().dirty).toBe(false));
  });

  it('surfaces a DRF field error inline and keeps the entered values on save failure', async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValue(axios400({ host: ['Could not connect to that host.'] }));
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SMTP host'), { target: { value: 'bad.host' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText('Transport validation failed')).toBeInTheDocument();
    // The field is highlighted inline and marked invalid for assistive tech.
    expect(screen.getByText('Could not connect to that host.')).toBeInTheDocument();
    expect(screen.getByLabelText('SMTP host')).toHaveAttribute('aria-invalid', 'true');
    // The bad value is kept for the operator to correct.
    expect(screen.getByLabelText<HTMLInputElement>('SMTP host').value).toBe('bad.host');
    // Editing the field clears its inline error.
    fireEvent.change(screen.getByLabelText('SMTP host'), { target: { value: 'better.host' } });
    expect(screen.queryByText('Could not connect to that host.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('SMTP host')).not.toHaveAttribute('aria-invalid');
  });

  it('falls back to a generic message for a non-DRF error', async () => {
    const mutateAsync = vi.fn().mockRejectedValue(new Error('network down'));
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SMTP host'), { target: { value: 'other.host' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText(/Could not save the email settings/i)).toBeInTheDocument();
  });

  it('reverts every field and re-derives the provider on discard', async () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('From name'), { target: { value: 'Changed' } });
    expect(useSettingsSaveStore.getState().dirty).toBe(true);

    act(() => {
      useSettingsSaveStore.getState().triggerDiscard();
    });

    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('From name').value).toBe('TrueScope'),
    );
    expect(useSettingsSaveStore.getState().dirty).toBe(false);
  });
});

describe('WorkspaceEmailPage — send test email', () => {
  it('dispatches the test-send mutation when the saved form is clean', () => {
    const mutate = vi.fn();
    useSendTestEmail.mockReturnValue({ mutate, isPending: false, data: undefined });
    render(<WorkspaceEmailPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Send test email' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('disables the test-send button and explains why while the form is dirty', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('From name'), { target: { value: 'Dirty' } });
    expect(screen.getByRole('button', { name: 'Send test email' })).toBeDisabled();
    expect(
      screen.getByText(/Save your changes first to test the new transport/i),
    ).toBeInTheDocument();
  });

  it('renders the send-test failure result', () => {
    useSendTestEmail.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      data: { sent: false, error: 'Connection refused' },
    });
    render(<WorkspaceEmailPage />);
    // The fail state now leads with the house XMarkIcon SVG (issue 1749), not a "✗" glyph.
    const failMsg = screen.getByText('Connection refused');
    expect(failMsg).toBeInTheDocument();
    expect(failMsg.querySelector('svg')).toBeInTheDocument();
  });

  it('renders the SSRF-egress-blocked send-test error verbatim (#4189)', () => {
    // useSendTestEmail normalizes ANY body carrying a boolean `sent` into `data`
    // (including the 502 the egress-blocked path now returns), so the component
    // renders `data.error` unchanged — this proves the specific, allowlist-
    // pointing message reaches the screen rather than a generic fallback.
    const egressMessage =
      'The mail server host is not permitted — it resolves to a non-public ' +
      'address. If this is a trusted internal relay on a private network, add ' +
      'its hostname to TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP on the API, Celery ' +
      'worker, and Celery beat processes, restart or redeploy them (the setting ' +
      'is read at startup), then save these settings again.';
    useSendTestEmail.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      data: { sent: false, error: egressMessage },
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(egressMessage)).toBeInTheDocument();
    expect(screen.queryByText(/check the transport configuration/i)).not.toBeInTheDocument();
  });

  it('shows the pending label while a test send is in flight', () => {
    useSendTestEmail.mockReturnValue({ mutate: vi.fn(), isPending: true, data: undefined });
    render(<WorkspaceEmailPage />);
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
  });

  it('surfaces a throttled or crashed test send instead of showing nothing (#2887)', () => {
    // The hook only normalizes a body carrying a boolean `sent`; a 429 (this endpoint
    // is throttled at 6/min, tight enough that a double-click reaches it), a 500, or a
    // network error reject with no such key. `isError` was never read, so the button
    // simply returned to idle with no outcome rendered at all.
    useSendTestEmail.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      isError: true,
      data: undefined,
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Could not send the test email/i)).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — delivery-limit copy matches the field it describes', () => {
  it('describes the batch cap as queued emails per pass, not addresses per message', () => {
    // #2860 rebound max_recipients from "addresses per message" (which nothing
    // implemented) to "rows per drain tick" (which the drain enforces) and updated the
    // docs page, but not this UI. Every message TruePPM sends has exactly one recipient
    // and no Cc/Bcc, so the old copy described a behavior that cannot occur (#2887).
    render(<WorkspaceEmailPage />);
    expect(screen.queryByText(/Per single message/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/To, Cc, and Bcc/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Max queued emails per batch')).toBeInTheDocument();
  });

  it('caps the batch input at the ceiling the server enforces', () => {
    // A larger value used to be accepted, persisted and echoed back, then silently
    // discarded by the drain's unconditional min(EMAIL_BATCH_SIZE, ...).
    render(<WorkspaceEmailPage />);
    const input = screen.getByLabelText<HTMLInputElement>('Max queued emails per batch');
    expect(input.max).toBe('50');
    expect(input.min).toBe('0');
  });

  it('points the delivery-limit help at the delivery-limits anchor, not rate limits', () => {
    // #rate-limits documents API endpoint throttling — a different subject entirely.
    render(<WorkspaceEmailPage />);
    fireEvent.click(
      screen.getByRole('button', { name: /About the Max queued emails per batch options/i }),
    );
    expect(screen.getByRole('link', { name: /Delivery limits/i }).getAttribute('href')).toContain(
      '#from-identity-and-delivery-limits',
    );
  });
});

describe('WorkspaceEmailPage — deliverability health', () => {
  it('triggers the health check and renders per-record chips with their statuses', () => {
    const refetch = vi.fn();
    useEmailHealth.mockReturnValue({
      data: { available: true, domain: 'truescope.io', spf: 'pass', dkim: 'warn', dmarc: 'fail' },
      isFetching: false,
      refetch,
    });
    render(<WorkspaceEmailPage />);
    // Button reads "Re-check" once data exists.
    fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    expect(refetch).toHaveBeenCalled();
    // Each record's word-status renders.
    expect(screen.getByText('Pass')).toBeInTheDocument();
    expect(screen.getByText('Warn')).toBeInTheDocument();
    expect(screen.getByText('Fail')).toBeInTheDocument();
    // Pass/Fail chips now lead with house CheckIcon/XMarkIcon SVGs (issue 1749), not glyphs.
    expect(screen.getByText('Pass').querySelector('svg')).toBeInTheDocument();
    expect(screen.getByText('Fail').querySelector('svg')).toBeInTheDocument();
  });

  it('shows the unavailable message when the server cannot run checks', () => {
    useEmailHealth.mockReturnValue({
      data: { available: false, domain: '', spf: 'unknown', dkim: 'unknown', dmarc: 'unknown' },
      isFetching: false,
      refetch: vi.fn(),
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText(/Deliverability checks are unavailable/i)).toBeInTheDocument();
  });

  it('shows the checking label and disables the button while fetching', () => {
    useEmailHealth.mockReturnValue({ data: undefined, isFetching: true, refetch: vi.fn() });
    render(<WorkspaceEmailPage />);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
  });
});

describe('WorkspaceEmailPage — contextual help (#2266)', () => {
  it('opens a docs popover on the Provider field pointing at the provider guide', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.click(screen.getByRole('button', { name: /About the Provider options/i }));
    expect(screen.getByRole('link', { name: /Choosing a provider/i })).toHaveAttribute(
      'href',
      'https://docs.trueppm.com/administration/email/#choosing-a-provider',
    );
  });

  it('carries an ⓘ on every jargon/policy delivery field', () => {
    render(<WorkspaceEmailPage />);
    for (const name of [
      /About the Reply-to address options/i,
      /About the DKIM selector options/i,
      /About the Max queued emails per batch options/i,
      /About the Throttle options/i,
    ]) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
  });

  it('does not render a Bounce webhook field — there is no ingest endpoint (#2860)', () => {
    // It persisted, validated through the SSRF egress guard, rendered back and was
    // documented, while nothing in apps/notifications/ ever POSTed to it. Removed
    // from the serializer and this page; #2872 builds the endpoint and restores it.
    render(<WorkspaceEmailPage />);
    expect(screen.queryByLabelText('Bounce webhook URL')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /About the Bounce webhook options/i }),
    ).not.toBeInTheDocument();
  });

  it('does not add an ⓘ to self-evident fields (From name, From address)', () => {
    render(<WorkspaceEmailPage />);
    expect(
      screen.queryByRole('button', { name: /About the From name options/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /About the From address options/i }),
    ).not.toBeInTheDocument();
  });

  it('opens a docs popover on the SES region field', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    fireEvent.click(screen.getByRole('button', { name: /About the SES region options/i }));
    expect(screen.getByRole('link', { name: /Amazon SES setup/i })).toHaveAttribute(
      'href',
      'https://docs.trueppm.com/administration/email',
    );
  });
});

describe('WorkspaceEmailPage — field editing', () => {
  it('edits every From-identity and delivery field and PUTs the new values', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('Reply-to address'), {
      target: { value: 'support@truescope.io' },
    });
    fireEvent.change(screen.getByLabelText('DKIM selector'), { target: { value: 'sel1' } });
    fireEvent.change(screen.getByLabelText('Max queued emails per batch'), {
      target: { value: '25' },
    });
    fireEvent.change(screen.getByLabelText('Throttle per minute'), { target: { value: '10' } });

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        reply_to: 'support@truescope.io',
        dkim_selector: 'sel1',
        max_recipients: 25,
        throttle_per_min: 10,
      }),
    );
  });

  it('edits the SES username and the write-only credential', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    mockHooks({ transport_mode: 'ses', host: 'email-smtp.us-east-1.amazonaws.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SES SMTP username'), { target: { value: 'AKIA123' } });
    fireEvent.change(screen.getByLabelText('API key / SMTP password'), {
      target: { value: 'secret-key' },
    });

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'AKIA123', password: 'secret-key' }),
    );
  });
});

describe('WorkspaceEmailPage — provider derivation and switching', () => {
  it('derives Microsoft 365 from its saved host and keeps Advanced collapsed at defaults', () => {
    mockHooks({ transport_mode: 'smtp', host: 'smtp.office365.com', port: 587, security: 'tls' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('m365');
    expect(screen.getByText('smtp.office365.com · 587 · STARTTLS')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Advanced — server settings/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // M365 is not Gmail → no App-Password walkthrough, and the label is plain.
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Gmail App password/i })).not.toBeInTheDocument();
  });

  it('pre-fills the Microsoft 365 host/port/security when the preset is picked', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'm365' } });
    expect(screen.getByText('smtp.office365.com · 587 · STARTTLS')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Advanced — server settings/i }));
    expect(screen.getByLabelText<HTMLInputElement>('SMTP host').value).toBe('smtp.office365.com');
    expect(screen.getByLabelText<HTMLInputElement>('SMTP port').value).toBe('587');
  });

  it('derives Fastmail from its saved host and uses the app-password placeholder', () => {
    mockHooks({ transport_mode: 'smtp', host: 'smtp.fastmail.com', port: 465, security: 'ssl' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('fastmail');
    expect(screen.getByText('smtp.fastmail.com · 465 · SSL/TLS')).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLInputElement>('App password').placeholder).toBe(
      'Paste your app password',
    );
  });

  it('uses the 16-character App Password placeholder for Gmail', () => {
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLInputElement>('App password').placeholder).toBe(
      'Paste the 16-character App Password',
    );
  });

  it('auto-expands Advanced when a preset security setting diverges from its default', () => {
    // Gmail host + port, but SSL instead of STARTTLS → the divergence must be visible.
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com', port: 587, security: 'ssl' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByRole('button', { name: /Advanced — server settings/i })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('switches to SendGrid from the dropdown and saves its relay transport', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'sendgrid' } });
    expect(screen.getByText(/smtp\.sendgrid\.net · 587 · STARTTLS/)).toBeInTheDocument();

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        transport_mode: 'sendgrid',
        host: 'smtp.sendgrid.net',
        port: 587,
        security: 'tls',
      }),
    );
  });

  it('switches back to the server default and drops the credential fields', () => {
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText('SMTP host')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'cloud' } });

    expect(screen.getByText(/No credentials needed/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('SMTP host')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it('keeps the custom host when refining an unknown SMTP server', () => {
    mockHooks({ transport_mode: 'smtp', host: 'relay.internal' });
    render(<WorkspaceEmailPage />);
    // Bounce through Gmail and back to Custom — Custom keeps whatever host is there.
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'gmail' } });
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'custom' } });
    expect(screen.getByLabelText<HTMLInputElement>('SMTP host').value).toBe('smtp.gmail.com');
  });

  it('falls back to the first SES region when the saved relay host is unrecognized', () => {
    mockHooks({ transport_mode: 'ses', host: 'legacy-relay.example.com' });
    render(<WorkspaceEmailPage />);
    expect(screen.getByLabelText<HTMLSelectElement>('SES region').value).toBe('us-east-1');
  });

  it('re-derives the provider lens on discard after a provider switch', async () => {
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com' });
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });
    expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('ses');

    act(() => {
      useSettingsSaveStore.getState().triggerDiscard();
    });

    await waitFor(() =>
      expect(screen.getByLabelText<HTMLSelectElement>('Provider').value).toBe('gmail'),
    );
    expect(screen.getByText('smtp.gmail.com · 587 · STARTTLS')).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — numeric field clearing', () => {
  it('coerces a cleared Port, batch cap, and Throttle to 0 rather than NaN', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(undefined);
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com', max_recipients: 50 });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SMTP port'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Max queued emails per batch'), {
      target: { value: '' },
    });
    fireEvent.change(screen.getByLabelText('Throttle per minute'), { target: { value: '' } });

    expect(screen.getByLabelText<HTMLInputElement>('SMTP port').value).toBe('0');

    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ port: 0, max_recipients: 0, throttle_per_min: 0 }),
    );
  });
});

describe('WorkspaceEmailPage — save-failure surfacing', () => {
  it('leads with the DRF form-level message when the server sends one', async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValue(axios400({ detail: 'SMTP handshake timed out after 10s.' }));
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SMTP host'), { target: { value: 'slow.host' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText('SMTP handshake timed out after 10s.')).toBeInTheDocument();
    expect(screen.queryByText(/correct the highlighted fields/i)).not.toBeInTheDocument();
  });

  it('surfaces the SSRF-egress-blocked message verbatim, not a generic connect failure (#4189)', async () => {
    // The API now distinguishes a host the outbound egress guard rejects from a
    // real connect failure, and gives it a specific, actionable message instead
    // of "check the host, port, security, and credentials". The page renders
    // whatever `non_field_errors` says (extractFormLevelMessage), so no
    // component-side branching is needed — this just proves that path reaches
    // the screen for this specific message shape.
    const egressMessage =
      'The mail server host is not permitted — it resolves to a non-public ' +
      'address. If this is a trusted internal relay on a private network, add ' +
      'its hostname to TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP on the API, Celery ' +
      'worker, and Celery beat processes, restart or redeploy them (the setting ' +
      'is read at startup), then save these settings again.';
    const mutateAsync = vi.fn().mockRejectedValue(axios400({ non_field_errors: [egressMessage] }));
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('SMTP host'), {
      target: { value: 'mail.internal.test' },
    });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText(egressMessage)).toBeInTheDocument();
    expect(
      screen.queryByText(/check the host, port, security, and credentials/i),
    ).not.toBeInTheDocument();
  });

  it('summarizes field-only rejections and highlights the credential inline', async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValue(axios400({ password: ['Authentication failed.'] }));
    mockHooks({ transport_mode: 'smtp', host: 'mail.example.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText(/correct the highlighted fields/i)).toBeInTheDocument();
    expect(screen.getByText('Authentication failed.')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'true');
    // The typed secret is kept so the operator can correct it.
    expect(screen.getByLabelText<HTMLInputElement>('Password').value).toBe('wrong');
  });

  it('expands the collapsed Advanced reveal so a rejected transport field is visible', async () => {
    const mutateAsync = vi.fn().mockRejectedValue(axios400({ port: ['Port is closed.'] }));
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    const advanced = screen.getByRole('button', { name: /Advanced — server settings/i });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');

    fireEvent.change(screen.getByLabelText('From name'), { target: { value: 'Ops' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    await waitFor(() => expect(advanced).toHaveAttribute('aria-expanded', 'true'));
    expect(screen.getByText('Port is closed.')).toBeInTheDocument();
  });

  it('leaves Advanced collapsed when only a non-transport field is rejected', async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValue(axios400({ from_email: ['Enter a valid email address.'] }));
    mockHooks({ transport_mode: 'smtp', host: 'smtp.gmail.com' });
    useUpdateEmailSettings.mockReturnValue({ mutateAsync, isPending: false });
    render(<WorkspaceEmailPage />);

    fireEvent.change(screen.getByLabelText('From address'), { target: { value: 'nope' } });
    await act(async () => {
      await useSettingsSaveStore.getState().triggerSave();
    });

    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Advanced — server settings/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});

describe('WorkspaceEmailPage — Public URL copy', () => {
  it('confirms the copy and writes the origin to the clipboard', async () => {
    const writeText = vi.fn<(v: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<WorkspaceEmailPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    expect(writeText).toHaveBeenCalledWith('https://app.example.com');
    expect(await screen.findByRole('button', { name: /Copied/ })).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — health and test-send fallbacks', () => {
  it('offers a first check and shows every record as not-checked before one runs', () => {
    render(<WorkspaceEmailPage />);
    expect(screen.getByRole('button', { name: 'Check now' })).toBeEnabled();
    expect(screen.getAllByText('Not checked')).toHaveLength(3);
  });

  it('falls back to a generic failure line when the server reports no reason', () => {
    useSendTestEmail.mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
      data: { sent: false },
    });
    render(<WorkspaceEmailPage />);
    expect(screen.getByText('Send failed.')).toBeInTheDocument();
  });
});

describe('WorkspaceEmailPage — Username guidance (#2552)', () => {
  it('answers "is a username required with an app password?" in the shared help body', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'gmail' } });

    fireEvent.click(screen.getByRole('button', { name: 'About the SMTP username options' }));
    expect(
      screen.getByText(/so this field is required whenever a password is/i),
    ).toBeInTheDocument();
  });

  it('gives Gmail the address-that-owns-the-app-password hint and placeholder', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'gmail' } });

    expect(screen.getByText(/Required — the full Gmail address/i)).toBeInTheDocument();
    expect(screen.getByLabelText<HTMLInputElement>('SMTP username').placeholder).toBe(
      'you@gmail.com',
    );

    fireEvent.click(screen.getByRole('button', { name: 'About the SMTP username options' }));
    expect(screen.getByText('535 Username and Password not accepted')).toBeInTheDocument();
  });

  it('warns Microsoft 365 admins that Authenticated SMTP is off by default', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'm365' } });

    expect(screen.getByText(/Required — the full sign-in address/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About the SMTP username options' }));
    expect(screen.getByText(/off by default on new tenants/i)).toBeInTheDocument();
  });

  it('tells SES admins the username is the AKIA SMTP key, not an ordinary IAM key', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'ses' } });

    expect(screen.getByText(/begins AKIA\), not an ordinary IAM key/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About the SES SMTP username options' }));
    expect(screen.getByText(/has to go through SES/i)).toBeInTheDocument();
  });

  it('tells Custom SMTP admins a blank Username + Password means no authentication (#4190)', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'custom' } });

    expect(
      screen.getByText(/Leave blank, with Password, for a relay with no authentication/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'About the SMTP username options' }));
    expect(
      screen.getByText(/if your relay accepts unauthenticated connections/i),
    ).toBeInTheDocument();
    // Credential hint mirrors it from the other side of the pair.
    expect(
      screen.getByText(/Leave blank, with Username, for a relay that accepts unauthenticated/i),
    ).toBeInTheDocument();
  });

  it('describes the username input by its hint so the requirement reaches AT', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'gmail' } });

    const input = screen.getByLabelText('SMTP username');
    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toMatch(
      /Required — the full Gmail/i,
    );
  });

  it('shows no username field for SendGrid, whose username is server-fixed', () => {
    render(<WorkspaceEmailPage />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'sendgrid' } });

    expect(screen.queryByLabelText('SMTP username')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'About the SMTP username options' }),
    ).not.toBeInTheDocument();
  });
});
