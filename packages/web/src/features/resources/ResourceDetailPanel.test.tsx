import { screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import { ProfileFields } from './ProfileFields';
import { ResourceDetailPanel } from './ResourceDetailPanel';
import { EMPTY_PROFILE } from './resourceKind';
import type { OrgResource } from '@/hooks/useResources';
import type { ReviewLimit } from '@/api/types';

// Mock apiClient so resource-skill reads and the add mutation are controllable.
const { getMock, postMock, patchMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  patchMock: vi.fn(),
  deleteMock: vi.fn(),
}));

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock, patch: patchMock, delete: deleteMock },
}));

const userRef = vi.hoisted(() => ({ role: 300 as number }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { workspace_role: userRef.role } }),
}));

const SKILL_CATALOG = [
  { id: 'sk-react', name: 'React', normalized_name: 'react', category: 'Frontend' },
];

const RESOURCE: OrgResource = {
  id: 'res-1',
  name: 'Alice Nguyen',
  email: 'alice@example.com',
  jobRole: 'Frontend Engineer',
  calendarId: null,
  maxUnits: 1,
  isDeleted: false,
  skills: [],
};

const DEACTIVATED: OrgResource = { ...RESOURCE, isDeleted: true };

/** Wire-shape resource (snake_case) returned by the write endpoints. */
const RESOURCE_WIRE = {
  id: 'res-1',
  server_version: 2,
  name: 'Alice Nguyen',
  email: 'alice@example.com',
  job_role: 'Frontend Engineer',
  calendar: null,
  max_units: '1.0',
  is_deleted: false,
  skills: [],
};

const UNKNOWN_REVIEW: ReviewLimit = {
  status: 'not_computable',
  reason: 'no_review_minutes',
  throughput: '12.00',
  review_hours_per_day: null,
  review_minutes_per_unit: null,
  review_rate: null,
  effective_rate: null,
};

const paginated = (results: object[]) => ({
  data: { count: results.length, next: null, previous: null, results },
});

beforeEach(() => {
  getMock.mockReset();
  postMock.mockReset();
  patchMock.mockReset();
  deleteMock.mockReset();
  userRef.role = 300;
  getMock.mockImplementation((url: string, config?: { params?: { search?: string } }) => {
    if (url === '/resource-skills/') return Promise.resolve(paginated([]));
    if (url === '/skills/') {
      const search = (config?.params?.search ?? '').toLowerCase();
      return Promise.resolve(
        paginated(SKILL_CATALOG.filter((s) => s.name.toLowerCase().includes(search))),
      );
    }
    return Promise.resolve(paginated([]));
  });
  postMock.mockResolvedValue({
    data: {
      id: 'rs-new',
      resource: 'res-1',
      skill: 'sk-react',
      skill_name: 'React',
      proficiency: 3,
    },
  });
  patchMock.mockResolvedValue({ data: RESOURCE_WIRE });
  deleteMock.mockResolvedValue({ data: null });
});

function renderPanel(resource: OrgResource = RESOURCE) {
  const onDeactivated = vi.fn();
  const onRestored = vi.fn();
  const view = renderWithProviders(
    <MemoryRouter>
      <ResourceDetailPanel
        mode="view"
        resource={resource}
        onDeactivated={onDeactivated}
        onRestored={onRestored}
      />
    </MemoryRouter>,
  );
  return { ...view, onDeactivated, onRestored };
}

function renderCreate() {
  const onCreated = vi.fn<(id: string) => void>();
  const onCancel = vi.fn();
  const view = renderWithProviders(
    <ResourceDetailPanel mode="create" onCreated={onCreated} onCancel={onCancel} />,
  );
  return { ...view, onCreated, onCancel };
}

describe('ResourceDetailPanel — inline add skill (issue 1612)', () => {
  it('no longer shows the placeholder text and offers an add-skill trigger', () => {
    renderPanel();
    expect(
      screen.queryByText(/use the project team tab to manage skills/i),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /\+ add skill/i })).toBeInTheDocument();
  });

  it('adds a skill with the chosen proficiency via the shared combobox', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole('button', { name: /\+ add skill/i }));

    // Pick Expert proficiency before choosing the skill.
    await user.click(screen.getByRole('button', { name: 'Expert' }));

    await user.type(screen.getByRole('combobox'), 'react');
    await user.click(await screen.findByRole('option', { name: /react/i }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/resource-skills/', {
        resource: 'res-1',
        skill: 'sk-react',
        proficiency: 3,
      }),
    );
  });

  it('collapses the picker when Escape is pressed in the combobox', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole('button', { name: /\+ add skill/i }));
    await user.type(screen.getByRole('combobox'), '{Escape}');

    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /\+ add skill/i })).toBeInTheDocument();
  });

  it('collapses the picker when Cancel is pressed', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole('button', { name: /\+ add skill/i }));
    expect(screen.getByRole('combobox')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /cancel/i }));
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /\+ add skill/i })).toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — view/edit form', () => {
  it('seeds the form from the selected resource', () => {
    renderPanel();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Alice Nguyen');
    expect(screen.getByRole('textbox', { name: 'Email' })).toHaveValue('alice@example.com');
    expect(screen.getByRole('textbox', { name: 'Job role' })).toHaveValue('Frontend Engineer');
    // 1.0 FTE renders as 100% in the default percent unit.
    expect(screen.getByRole('spinbutton')).toHaveValue(100);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('disables Save until a field actually changes', async () => {
    const user = userEvent.setup();
    renderPanel();
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    expect(save).toBeEnabled();
  });

  // #3569: the server omits `email` for callers who are neither the resource's own
  // user nor a workspace ADMIN, which is the common case for a catalog admin. An
  // input bound to that undefined value renders blank for a resource that *does* have
  // an address, and saving would overwrite an address the caller never saw.
  describe('when the server withheld email', () => {
    const WITHHELD: OrgResource = { ...RESOURCE, email: undefined };

    it('shows an explanation instead of a blank editable field', () => {
      renderPanel(WITHHELD);
      expect(screen.queryByRole('textbox', { name: 'Email' })).not.toBeInTheDocument();
      expect(screen.getByText('Hidden — requires workspace Admin')).toBeInTheDocument();
    });

    it('still renders the editable field when email is genuinely empty', () => {
      // '' means "no address on file" and must stay editable — the distinction between
      // absent and empty is the whole point of the key being dropped rather than nulled.
      renderPanel({ ...RESOURCE, email: '' });
      expect(screen.getByRole('textbox', { name: 'Email' })).toBeInTheDocument();
    });

    it('omits email from the PATCH so a withheld address is not erased', async () => {
      const user = userEvent.setup();
      renderPanel(WITHHELD);
      await user.clear(screen.getByRole('textbox', { name: 'Job role' }));
      await user.type(screen.getByRole('textbox', { name: 'Job role' }), 'Staff Engineer');
      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/resources/res-1/', {
          name: 'Alice Nguyen',
          job_role: 'Staff Engineer',
          max_units: 1,
        }),
      );
    });
  });

  it('re-disables Save when an edit is typed back to the original value', async () => {
    const user = userEvent.setup();
    renderPanel();
    const email = screen.getByRole('textbox', { name: 'Email' });
    await user.type(email, 'x');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();

    await user.type(email, '{backspace}');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('enables Save when only the capacity changes and patches the decimal value', async () => {
    const user = userEvent.setup();
    renderPanel();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '50' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/resources/res-1/', {
        name: 'Alice Nguyen',
        email: 'alice@example.com',
        job_role: 'Frontend Engineer',
        max_units: 0.5,
      }),
    );
  });

  it('patches the edited fields when Save is pressed', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.clear(screen.getByRole('textbox', { name: 'Job role' }));
    await user.type(screen.getByRole('textbox', { name: 'Job role' }), 'Staff Engineer');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/resources/res-1/', {
        name: 'Alice Nguyen',
        email: 'alice@example.com',
        job_role: 'Staff Engineer',
        max_units: 1,
      }),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the server error message when the save is rejected', async () => {
    const user = userEvent.setup();
    patchMock.mockRejectedValue(new Error('Resource name already taken'));
    renderPanel();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Resource name already taken');
  });

  it('falls back to the permission hint when the rejection carries no message', async () => {
    const user = userEvent.setup();
    // A non-Error rejection (e.g. an interceptor rejecting with a bare payload).
    patchMock.mockRejectedValue({ status: 403 });
    renderPanel();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /you may not have permission to edit resources/i,
    );
  });

  it('shows a pending label while the save is in flight', async () => {
    const user = userEvent.setup();
    patchMock.mockReturnValue(new Promise(() => {}));
    renderPanel();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const saving = await screen.findByRole('button', { name: 'Saving…' });
    expect(saving).toBeDisabled();
  });

  it('resets the form when a different resource is selected', async () => {
    const user = userEvent.setup();
    const { rerender } = renderPanel();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), ' (edited)');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Alice Nguyen (edited)');

    rerender(
      <ResourceDetailPanel
        mode="view"
        resource={{ ...RESOURCE, id: 'res-2', name: 'Bo Chen', jobRole: 'Designer' }}
        onDeactivated={vi.fn()}
        onRestored={vi.fn()}
      />,
    );

    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Bo Chen');
    expect(screen.getByRole('textbox', { name: 'Job role' })).toHaveValue('Designer');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });
});

describe('ResourceDetailPanel — deactivate/restore', () => {
  it('does not describe a machine as a person with a login', async () => {
    const user = userEvent.setup();
    renderPanel({ ...RESOURCE, kind: 'machine' });
    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    const note = screen.getByTestId('deactivate-not-revoked-note');
    expect(note).toHaveTextContent('This removes it from rosters and capacity.');
    expect(note).not.toHaveTextContent(/person|login/);
  });

  it('requires confirmation before deactivating and can back out', async () => {
    const user = userEvent.setup();
    const { onDeactivated } = renderPanel();

    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    expect(screen.getByText('Deactivate Alice Nguyen?')).toBeInTheDocument();
    // #3584: the dialog says what deactivation does NOT revoke, and links to where.
    const note = screen.getByTestId('deactivate-not-revoked-note');
    expect(note).toHaveTextContent(
      /not revoke their login, their project memberships, or their API tokens/i,
    );
    expect(within(note).getByRole('link', { name: 'workspace Members' })).toHaveAttribute(
      'href',
      '/settings/members',
    );
    expect(note).toHaveTextContent('each project’s Settings → Access');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Deactivate Alice Nguyen?')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deactivate' })).toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(onDeactivated).not.toHaveBeenCalled();
  });

  it('deactivates and notifies the parent on confirm', async () => {
    const user = userEvent.setup();
    const { onDeactivated } = renderPanel();

    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    await user.click(screen.getByRole('button', { name: 'Deactivate' }));

    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/resources/res-1/'));
    await waitFor(() => expect(onDeactivated).toHaveBeenCalledTimes(1));
    // The confirm row collapses again.
    expect(screen.getByRole('button', { name: 'Deactivate' })).toBeInTheDocument();
  });

  it('surfaces a refusal when deactivate is forbidden', async () => {
    // #3569 made 403 the expected outcome here for an ordinary catalog admin, since
    // the buttons render for anyone who reaches the page but the endpoint now requires
    // workspace ADMIN. Without an onError the click silently did nothing, which
    // reads as a broken button rather than a refusal.
    const user = userEvent.setup();
    deleteMock.mockRejectedValue(
      new Error('You need workspace Admin access to perform this action.'),
    );
    const { onDeactivated } = renderPanel();

    await user.click(screen.getByRole('button', { name: 'Deactivate' }));
    await user.click(screen.getByRole('button', { name: 'Deactivate' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You need workspace Admin access to perform this action.',
    );
    expect(onDeactivated).not.toHaveBeenCalled();
  });

  it('renders the deactivated read-only state instead of the edit footer', () => {
    renderPanel(DEACTIVATED);

    expect(screen.getByRole('status')).toHaveTextContent(/deactivated and hidden/i);
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore resource' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deactivate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+ add skill/i })).not.toBeInTheDocument();
  });

  it('restores a deactivated resource and notifies the parent', async () => {
    const user = userEvent.setup();
    postMock.mockResolvedValue({ data: RESOURCE_WIRE });
    const { onRestored } = renderPanel(DEACTIVATED);

    await user.click(screen.getByRole('button', { name: 'Restore resource' }));

    await waitFor(() => expect(postMock).toHaveBeenCalledWith('/resources/res-1/restore/'));
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1));
  });

  it('shows a pending label while the restore is in flight', async () => {
    const user = userEvent.setup();
    postMock.mockReturnValue(new Promise(() => {}));
    renderPanel(DEACTIVATED);

    await user.click(screen.getByRole('button', { name: 'Restore resource' }));
    expect(await screen.findByRole('button', { name: 'Restoring…' })).toBeDisabled();
  });
});

describe('ResourceDetailPanel — skills list', () => {
  const TAGGED_SKILL = {
    id: 'rs-1',
    resource: 'res-1',
    skill: 'sk-react',
    skill_name: 'React',
    proficiency: 2,
  };

  function withTaggedSkill() {
    getMock.mockImplementation((url: string) => {
      if (url === '/resource-skills/') return Promise.resolve(paginated([TAGGED_SKILL]));
      return Promise.resolve(paginated([]));
    });
  }

  it('shows the empty hint when no skills are tagged', () => {
    renderPanel();
    expect(screen.getByText('No skills tagged.')).toBeInTheDocument();
  });

  it('lists tagged skills with a remove control', async () => {
    withTaggedSkill();
    const user = userEvent.setup();
    renderPanel();

    const remove = await screen.findByRole('button', { name: 'Remove React skill' });
    expect(screen.queryByText('No skills tagged.')).not.toBeInTheDocument();
    expect(remove.className).toContain('text-neutral-text-secondary');
    expect(remove.className).not.toContain('text-neutral-text-disabled');

    await user.click(remove);
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/resource-skills/rs-1/'));
  });

  it('hides the remove control on a deactivated resource', async () => {
    withTaggedSkill();
    renderPanel(DEACTIVATED);

    expect(await screen.findByText('React')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove React skill' })).not.toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — create mode', () => {
  it('focuses the name field and marks it required', () => {
    renderCreate();
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveFocus();
    expect(name).toHaveAttribute('placeholder', 'e.g. Maria Chen');
    // The required marker is decorative but present next to the label.
    expect(screen.getByText('Name').textContent).toContain('*');
  });

  it('keeps Create disabled until a non-blank name is entered', async () => {
    const user = userEvent.setup();
    renderCreate();
    const create = screen.getByRole('button', { name: 'Create resource' });
    expect(create).toBeDisabled();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), '   ');
    expect(create).toBeDisabled();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Maria Chen');
    expect(create).toBeEnabled();
  });

  it('creates the resource with the trimmed name and reports the new id', async () => {
    const user = userEvent.setup();
    postMock.mockResolvedValue({ data: { ...RESOURCE_WIRE, id: 'res-new' } });
    const { onCreated } = renderCreate();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), '  Maria Chen  ');
    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'maria@company.com');
    await user.type(screen.getByRole('textbox', { name: 'Job role' }), 'Senior Engineer');
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '75' } });
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/resources/', {
        name: 'Maria Chen',
        email: 'maria@company.com',
        job_role: 'Senior Engineer',
        max_units: 0.75,
      }),
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('res-new'));
  });

  it('creates an AI agent with concurrency and no capacity units or email', async () => {
    const user = userEvent.setup();
    postMock.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/resources/preview/'
            ? { resource_kind: 'ai_agent', review: UNKNOWN_REVIEW }
            : { id: 'res-bot', max_units: '3.00', skills: [] },
      }),
    );
    renderCreate();

    await user.click(screen.getByRole('radio', { name: 'AI agent' }));
    expect(screen.queryByRole('textbox', { name: 'Email' })).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Planner bot');
    await user.type(screen.getByRole('spinbutton', { name: /Throughput/ }), '12');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/resources/', {
        name: 'Planner bot',
        email: '',
        job_role: '',
        resource_kind: 'ai_agent',
        concurrency: 1,
        throughput: '12',
      }),
    );
  });

  describe('the Always on calendar (#5620)', () => {
    const calendar = (over: object) => ({
      id: 'cal-1',
      name: 'Always on',
      working_days: 127,
      hours_per_day: 8,
      exceptions: [],
      ...over,
    });
    const withCalendars = (rows: object[]) => {
      getMock.mockImplementation((url: string) =>
        Promise.resolve(paginated(url.startsWith('/calendars/') ? rows : [])),
      );
    };
    const picker = () => screen.getByRole('combobox', { name: 'Calendar' });
    const sent = (mock: typeof postMock, url: string) =>
      (mock.mock.calls as [string, Record<string, unknown>][]).find(([u]) => u === url)?.[1];

    it('creates a machine on the preset, naming no calendar id', async () => {
      const user = userEvent.setup();
      withCalendars([calendar({ id: 'std', name: 'Standard', working_days: 31 })]);
      postMock.mockImplementation((url: string) =>
        Promise.resolve({
          data:
            url === '/resources/preview/'
              ? { resource_kind: 'machine', review: UNKNOWN_REVIEW }
              : { id: 'res-press', max_units: '1.00', skills: [] },
        }),
      );
      renderCreate();
      await user.click(screen.getByRole('radio', { name: 'Machine' }));
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Press');
      await within(picker()).findByRole('option', { name: 'Standard' });
      await user.selectOptions(picker(), 'Always on');
      await user.click(screen.getByRole('button', { name: 'Create resource' }));
      await waitFor(() => expect(sent(postMock, '/resources/')).toBeDefined());
      expect(sent(postMock, '/resources/')).toMatchObject({ calendar_preset: 'always_on' });
      expect(sent(postMock, '/resources/')).not.toHaveProperty('calendar');
    });

    it('moves an existing machine onto it', async () => {
      const user = userEvent.setup();
      withCalendars([]);
      patchMock.mockResolvedValue({ data: RESOURCE_WIRE });
      renderPanel({ ...RESOURCE, kind: 'machine' });
      await user.selectOptions(picker(), 'Always on');
      await user.click(screen.getByRole('button', { name: /^Save/ }));
      await waitFor(() => expect(patchMock).toHaveBeenCalled());
      const body = (patchMock.mock.calls as [string, Record<string, unknown>][])[0][1];
      expect(body).toMatchObject({ calendar_preset: 'always_on' });
      expect(body).not.toHaveProperty('calendar');
    });

    it('is listed once when the workspace has it, and offered again when that one has a holiday', async () => {
      withCalendars([calendar({}), calendar({ id: 'b', name: 'Standard', working_days: 31 })]);
      const { unmount } = renderPanel({ ...RESOURCE, kind: 'machine', calendarId: 'cal-1' });
      await within(picker()).findByRole('option', { name: 'Standard' });
      expect(within(picker()).getAllByRole('option', { name: 'Always on' })).toHaveLength(1);
      expect(picker()).toHaveValue('cal-1');
      unmount();

      withCalendars([calendar({ exceptions: [{ id: 'x' }] })]);
      renderPanel({ ...RESOURCE, kind: 'machine', calendarId: 'cal-1' });
      expect(
        await within(picker()).findByRole('option', { name: 'Always on (no days off)' }),
      ).toHaveValue('always_on');
      expect(within(picker()).getByRole('option', { name: 'Always on' })).toHaveValue('cal-1');
    });

    it('keeps the picked preset when a refetch then lists an always-on calendar', async () => {
      withCalendars([calendar({})]);
      renderWithProviders(
        <ProfileFields
          kind="machine"
          values={EMPTY_PROFILE}
          onChange={vi.fn()}
          calendarId="always_on"
          onCalendarChange={vi.fn()}
          errors={{}}
        />,
      );
      await within(picker()).findByRole('option', { name: 'Always on (no days off)' });
      expect(picker()).toHaveValue('always_on');
    });

    it('never shows a stored calendar it cannot name as the workspace default', () => {
      withCalendars([]);
      renderPanel({ ...RESOURCE, kind: 'machine', calendarId: 'gone' });
      expect(picker()).toHaveDisplayValue('Current calendar');
    });
  });

  describe('the verdict before saving (#5623)', () => {
    const bound = (rate: string): ReviewLimit => ({
      ...UNKNOWN_REVIEW,
      status: 'review_bound',
      reason: null,
      review_rate: rate,
      effective_rate: rate,
    });
    const throughput = () => screen.getByRole('spinbutton', { name: /Throughput/ });

    async function openBot() {
      renderCreate();
      await userEvent.click(screen.getByRole('radio', { name: 'AI agent' }));
    }

    it('asks once the numbers settle, with the body the create would send', async () => {
      postMock.mockResolvedValue({ data: { resource_kind: 'ai_agent', review: bound('8.00') } });
      await openBot();
      fireEvent.change(throughput(), { target: { value: '1' } });
      fireEvent.change(throughput(), { target: { value: '12' } });
      const asked = () =>
        (postMock.mock.calls as [string, { throughput?: string }][])
          .filter(([url]) => url === '/resources/preview/')
          .map(([, body]) => body.throughput);
      await waitFor(() => expect(asked()).toContain('12'));
      expect(asked()).not.toContain('1');
      expect(await screen.findByText(/limits the effective rate to 8.00 units/)).toBeVisible();
    });

    it('marks the earlier verdict as earlier until the next one arrives', async () => {
      postMock.mockResolvedValue({ data: { resource_kind: 'ai_agent', review: bound('8.00') } });
      await openBot();
      await screen.findByText(/effective rate to 8.00/);
      expect(screen.queryByText(/From the earlier numbers/)).not.toBeInTheDocument();
      postMock.mockReturnValue(new Promise(() => {}));
      fireEvent.change(throughput(), { target: { value: '5' } });
      expect(screen.getByText('From the earlier numbers. Updating…')).toBeVisible();
      expect(screen.getByText(/effective rate to 8.00/)).toBeVisible();
    });

    it('drops the verdict on a failure, offers a retry, and still lets you create', async () => {
      const user = userEvent.setup();
      postMock.mockResolvedValue({ data: { resource_kind: 'ai_agent', review: bound('8.00') } });
      await openBot();
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Planner bot');
      await screen.findByText(/effective rate to 8.00/);
      postMock.mockRejectedValue(new Error('Network Error'));
      fireEvent.change(throughput(), { target: { value: '5' } });
      expect(await screen.findByText(/Couldn’t work out the review limit/)).toBeVisible();
      expect(screen.queryByText(/effective rate/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create resource' })).toBeEnabled();
      postMock.mockResolvedValue({ data: { resource_kind: 'ai_agent', review: bound('2.00') } });
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText(/effective rate to 2.00/)).toBeVisible();
    });

    it('gives the server’s reason for refusing the values, with no retry', async () => {
      postMock.mockRejectedValue(
        new AxiosError('Bad Request', '400', undefined, undefined, {
          status: 400,
          data: { concurrency: ['Concurrency must be between 1 and 99.'] },
        } as never),
      );
      await openBot();
      expect(
        await screen.findByText('No review limit yet: Concurrency must be between 1 and 99.'),
      ).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    });

    it('says it is offline and shows no rate', async () => {
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await openBot();
      expect(screen.getByText(/You’re offline/)).toBeVisible();
      expect(screen.queryByText(/effective rate/)).not.toBeInTheDocument();
      online.mockRestore();
    });

    it('says nothing about a review limit for a person', () => {
      renderCreate();
      expect(screen.queryByText(/review limit/i)).not.toBeInTheDocument();
    });
  });

  describe('throughput per kind of task (#5622)', () => {
    const verdict = (rate: string): ReviewLimit => ({
      ...UNKNOWN_REVIEW,
      status: 'not_review_bound',
      reason: null,
      effective_rate: rate,
    });
    const BOT: OrgResource = {
      ...RESOURCE,
      kind: 'ai_agent',
      review: verdict('20.00'),
      taskKinds: [
        {
          name: 'Review',
          throughput: '5.00',
          review_minutes_per_unit: null,
          review: verdict('5.00'),
        },
      ],
    };
    const row = (n: number) => within(screen.getByRole('group', { name: `Kind of task ${n}` }));
    const body = () => (patchMock.mock.calls as [string, Record<string, unknown>][]).at(-1)![1];

    it('shows each kind with the rate the server gave it', () => {
      renderPanel(BOT);
      expect(screen.getByText(/effective rate 20.00 units a day/)).toBeVisible();
      const item = screen.getByRole('listitem');
      expect(item).toHaveTextContent('Review');
      expect(item).toHaveTextContent('effective rate 5.00 units a day');
    });

    it('adds and removes rows, moving focus with them, and sends the whole list', async () => {
      const user = userEvent.setup();
      renderPanel(BOT);
      const add = screen.getByRole('button', { name: '+ Add a kind of task' });
      await user.click(add);
      expect(row(2).getByRole('textbox')).toHaveFocus();
      await user.keyboard('Draft');
      await user.type(row(2).getByRole('spinbutton', { name: 'Units per working day' }), '20');
      await user.click(screen.getByRole('button', { name: /^Save/ }));
      await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(1));
      expect(body().task_kinds).toEqual([
        { name: 'Review', throughput: '5.00', review_minutes_per_unit: null },
        { name: 'Draft', throughput: '20', review_minutes_per_unit: null },
      ]);

      await user.click(screen.getByRole('button', { name: 'Remove Draft' }));
      expect(screen.queryByRole('group', { name: 'Kind of task 2' })).not.toBeInTheDocument();
      expect(add).toHaveFocus();
    });

    it('puts the server’s refusal on the filled row it is about, until the list changes', async () => {
      const user = userEvent.setup();
      patchMock.mockRejectedValue(
        new AxiosError('bad', '400', undefined, undefined, {
          status: 400,
          data: { task_kinds: { '1': { name: ['Listed twice.'] } }, code: 'task_kind_duplicate' },
        } as never),
      );
      renderPanel(BOT);
      const add = screen.getByRole('button', { name: '+ Add a kind of task' });
      await user.click(add);
      await user.click(add);
      // Row 2 stays blank and is not sent, so the server's second row is the third here.
      await user.type(row(3).getByRole('textbox'), 'review');
      await user.click(screen.getByRole('button', { name: /^Save/ }));
      const name = row(3).getByRole('textbox');
      await waitFor(() => expect(name).toHaveAccessibleDescription('Listed twice.'));
      expect(name).toBeInvalid();
      expect(row(2).getByRole('textbox')).toBeValid();
      await user.type(name, ' 2');
      expect(name).toBeValid();
    });

    it('stops at the server’s limit and says so', () => {
      renderPanel({
        ...BOT,
        taskKinds: Array.from({ length: 20 }, (_, i) => ({
          ...BOT.taskKinds![0],
          name: `Kind ${i}`,
        })),
      });
      expect(screen.getByRole('button', { name: '+ Add a kind of task' })).toBeDisabled();
      expect(screen.getByText('20 kinds is the most.')).toBeVisible();
    });

    it('shows the rows with nothing to add or remove when the caller cannot edit', () => {
      userRef.role = 100;
      renderPanel(BOT);
      expect(row(1).getByRole('textbox')).toBeDisabled();
      expect(row(1).getByRole('textbox')).toHaveValue('Review');
      expect(screen.queryByRole('button', { name: /Remove Review|kind of task/ })).toBeNull();
    });

    it('is not offered for a person', () => {
      renderPanel();
      expect(
        screen.queryByRole('button', { name: '+ Add a kind of task' }),
      ).not.toBeInTheDocument();
    });

    it('shows the preview’s rate for each kind before the create', async () => {
      const user = userEvent.setup();
      postMock.mockResolvedValue({
        data: {
          resource_kind: 'ai_agent',
          review: verdict('20.00'),
          task_kinds: [{ name: 'Review', review: verdict('5.00') }],
        },
      });
      renderCreate();
      await user.click(screen.getByRole('radio', { name: 'AI agent' }));
      await user.click(screen.getByRole('button', { name: '+ Add a kind of task' }));
      await user.keyboard('Review');
      await user.type(row(1).getByRole('spinbutton', { name: 'Units per working day' }), '5');
      expect(await screen.findByText(/effective rate 5.00 units a day/)).toBeVisible();
      await waitFor(() =>
        expect(postMock).toHaveBeenLastCalledWith(
          '/resources/preview/',
          expect.objectContaining({
            task_kinds: [{ name: 'Review', throughput: '5', review_minutes_per_unit: null }],
          }),
          expect.anything(),
        ),
      );
    });

    it('keeps the resource’s verdict while a row has a name and no figure', async () => {
      const user = userEvent.setup();
      // As the server answers: a row with neither figure is a 400 for the whole body.
      postMock.mockImplementation((_url: string, sent: { task_kinds?: unknown[] }) =>
        sent.task_kinds
          ? Promise.reject(
              new AxiosError('bad', '400', undefined, undefined, {
                status: 400,
                data: {
                  task_kinds: { '0': { throughput: ['Give this kind of task a throughput.'] } },
                  code: 'task_kind_empty',
                },
              } as never),
            )
          : Promise.resolve({
              data: { resource_kind: 'ai_agent', review: verdict('20.00'), task_kinds: [] },
            }),
      );
      renderCreate();
      await user.click(screen.getByRole('radio', { name: 'AI agent' }));
      await user.click(screen.getByRole('button', { name: '+ Add a kind of task' }));
      await user.keyboard('Review');
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Bot');
      expect(await screen.findByText(/effective rate 20.00 units a day/)).toBeVisible();
      // Past the preview's debounce, so a request for the named row would have gone.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(screen.queryByText(/No review limit yet/)).not.toBeInTheDocument();
      for (const [, sent] of postMock.mock.calls) {
        expect(sent).not.toHaveProperty('task_kinds');
      }
    });
  });

  it('says a reviewer the caller was not sent is not shown, rather than none', () => {
    renderPanel({ ...RESOURCE, kind: 'crew', reviewerId: undefined });
    expect(screen.getByText('Not shown to you')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Reviewer' })).not.toBeInTheDocument();
    expect(screen.getByTestId('not-costed')).toBeInTheDocument();
  });

  it('draws the reviewer picker when the server says there is none', () => {
    renderPanel({ ...RESOURCE, kind: 'crew', reviewerId: null });
    expect(screen.getByRole('combobox', { name: 'Reviewer' })).toHaveValue('');
  });

  it('surfaces the server message when creation fails', async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValue(new Error('A resource with that email exists'));
    const { onCreated } = renderCreate();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Maria Chen');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('A resource with that email exists');
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('falls back to a generic message when the rejection carries no message', async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValue({ status: 500 });
    renderCreate();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Maria Chen');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to create resource.');
  });

  it('shows a pending label while the create is in flight', async () => {
    const user = userEvent.setup();
    postMock.mockReturnValue(new Promise(() => {}));
    renderCreate();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Maria Chen');
    await user.click(screen.getByRole('button', { name: 'Create resource' }));

    expect(await screen.findByRole('button', { name: 'Creating…' })).toBeDisabled();
  });

  it('cancels without creating anything', async () => {
    const user = userEvent.setup();
    const { onCancel } = renderCreate();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(postMock).not.toHaveBeenCalled();
  });

  it('does not render the view-mode chrome', () => {
    renderCreate();
    expect(screen.queryByRole('button', { name: 'Deactivate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\+ add skill/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — catalog-write gate (#3583)', () => {
  it('makes the row read-only for a non-admin: fields disabled, no save, no skill add', async () => {
    userRef.role = 100;
    renderWithProviders(
      <MemoryRouter>
        <ResourceDetailPanel
          mode="view"
          resource={RESOURCE}
          onDeactivated={vi.fn()}
          onRestored={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByDisplayValue('Alice Nguyen')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^save/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add skill/i })).not.toBeInTheDocument();
  });

  it('keeps the row editable for a workspace Admin', async () => {
    renderWithProviders(
      <MemoryRouter>
        <ResourceDetailPanel
          mode="view"
          resource={RESOURCE}
          onDeactivated={vi.fn()}
          onRestored={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByDisplayValue('Alice Nguyen')).toBeEnabled();
    expect(screen.getByRole('button', { name: /add skill/i })).toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — linked account (#5237)', () => {
  const MEMBERS = [
    {
      id: '7',
      name: 'Maria Chen',
      initials: 'MC',
      color: '#000',
      email: 'maria@example.com',
      role: 'Member',
      role_value: 100,
      groups: [],
      project_count: 0,
      last_active: null,
      status: 'active',
      sso: false,
      two_fa: false,
    },
    {
      id: '9',
      name: 'Gone Person',
      initials: 'GP',
      color: '#000',
      email: 'gone@example.com',
      role: 'Member',
      role_value: 100,
      groups: [],
      project_count: 0,
      last_active: null,
      status: 'deactivated',
      sso: false,
      two_fa: false,
    },
  ];

  beforeEach(() => {
    getMock.mockImplementation((url: string) => {
      if (url.startsWith('/workspace/members/')) return Promise.resolve(paginated(MEMBERS));
      return Promise.resolve(paginated([]));
    });
  });

  it('is hidden when the server withheld the link (caller is not a workspace Admin)', () => {
    renderPanel({ ...RESOURCE, linkedUserId: undefined });
    expect(screen.queryByText('Linked account')).not.toBeInTheDocument();
  });

  it('links an active member and offers no deactivated one', async () => {
    const user = userEvent.setup();
    postMock.mockResolvedValue({ data: { ...RESOURCE_WIRE, user: 7 } });
    renderPanel({ ...RESOURCE, linkedUserId: null });
    expect(screen.getByText(/Not linked/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Link account' }));
    const listbox = await screen.findByRole('listbox', { name: 'Select account' });
    expect(within(listbox).queryByRole('option', { name: /Gone Person/ })).not.toBeInTheDocument();
    await user.click(await within(listbox).findByRole('option', { name: /Maria Chen/ }));
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/resources/res-1/link-user/', { user: 7 }),
    );
  });

  it('shows the refusal the server sends for a person who already has a resource', async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 409'), {
        isAxiosError: true,
        response: {
          status: 409,
          data: {
            detail:
              'Maria Chen is already linked to the resource "Maria (old)". Unlink that resource first.',
            code: 'user_already_linked',
          },
        },
      }),
    );
    renderPanel({ ...RESOURCE, linkedUserId: null });
    await user.click(screen.getByRole('button', { name: 'Link account' }));
    await user.click(await screen.findByRole('option', { name: /Maria Chen/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'already linked to the resource "Maria (old)"',
    );
  });

  it('explains an inactive account the picker offered but the server refused', async () => {
    const user = userEvent.setup();
    postMock.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 400'), {
        isAxiosError: true,
        response: {
          status: 400,
          data: { detail: 'No active user with that id.', code: 'user_not_found' },
        },
      }),
    );
    renderPanel({ ...RESOURCE, linkedUserId: null });
    await user.click(screen.getByRole('button', { name: 'Link account' }));
    await user.click(await screen.findByRole('option', { name: /Maria Chen/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That account is inactive and cannot be linked',
    );
  });

  it('names the linked member and unlinks through DELETE', async () => {
    const user = userEvent.setup();
    deleteMock.mockResolvedValue({ data: { ...RESOURCE_WIRE, user: null } });
    renderPanel({ ...RESOURCE, linkedUserId: 7 });
    // Member ids arrive as strings, the link as a number — matched with isSameUser.
    await waitFor(() =>
      expect(screen.getByTestId('resource-linked-account')).toHaveTextContent('Maria Chen'),
    );
    await user.click(screen.getByRole('button', { name: 'Unlink Maria Chen from Alice Nguyen' }));
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('/resources/res-1/link-user/'));
  });

  it('offers no link picker on a deactivated, unlinked resource', () => {
    renderPanel({ ...DEACTIVATED, linkedUserId: null });
    expect(screen.getByText(/Not linked/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Link account' })).not.toBeInTheDocument();
  });

  it('is hidden for a non-admin even if a link value is present', () => {
    userRef.role = 100;
    renderPanel({ ...RESOURCE, linkedUserId: 7 });
    expect(screen.queryByText('Linked account')).not.toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — linked account member-list failure (#5237)', () => {
  it('says the member list failed instead of offering an empty picker', async () => {
    getMock.mockImplementation((url: string) =>
      url.startsWith('/workspace/members/')
        ? Promise.reject(new Error('boom'))
        : Promise.resolve(paginated([])),
    );
    renderPanel({ ...RESOURCE, linkedUserId: null });
    expect(await screen.findByText(/Could not load workspace members/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Link account' })).not.toBeInTheDocument();
  });
});

describe('ResourceDetailPanel — hourly rate (#5590)', () => {
  const panel = (costRate: string | null | undefined, extra: Partial<OrgResource> = {}) =>
    renderPanel({ ...RESOURCE, costRate, ...extra });

  beforeEach(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    const base = getMock.getMockImplementation()!;
    getMock.mockImplementation((url: string, config?: { params?: { search?: string } }) =>
      url === '/resources/rate-coverage/'
        ? Promise.resolve({ data: { currency: 'EUR' } })
        : (base(url, config) as Promise<unknown>),
    );
  });
  afterEach(() => localStorage.removeItem('trueppm.featureFlags'));

  it('shows the rate in the workspace currency with a link to Rates at the person', async () => {
    panel('85.00');
    expect(await screen.findByText('€85.00/h')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit in Rates' })).toHaveAttribute(
      'href',
      '/people?view=rates&person=res-1',
    );
    // Read-only: no input carries it.
    expect(screen.queryByDisplayValue(/85/)).toBeNull();
  });

  it('says "No rate" for an unrated person', () => {
    panel(null);
    expect(screen.getByText('No rate')).toBeInTheDocument();
  });

  it('draws no field, and asks for no currency, when the server withheld the rate', () => {
    panel(undefined);
    expect(screen.queryByText('Hourly rate')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Edit in Rates' })).toBeNull();
    expect(getMock).not.toHaveBeenCalledWith('/resources/rate-coverage/');
  });

  it('shows the rate with no link when Rates does not exist (shell v2 off)', async () => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: false }));
    panel('85.00');
    expect(await screen.findByText('€85.00/h')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit in Rates' })).toBeNull();
  });

  it('asks Rates to list deactivated people when the person is deactivated', () => {
    panel(null, { isDeleted: true });
    expect(screen.getByRole('link', { name: 'Edit in Rates' })).toHaveAttribute(
      'href',
      '/people?view=rates&person=res-1&deactivated=1',
    );
  });

  it('draws no amount when the currency cannot be read', async () => {
    getMock.mockRejectedValue(new Error('boom'));
    panel('85.00');
    expect(await screen.findByText(/load the rate’s currency/)).toBeInTheDocument();
    expect(screen.queryByText(/85/)).toBeNull();
  });
});

describe('ResourceDetailPanel — job role suggestions (#5591)', () => {
  const inUse = [
    { id: 'a', job_role: 'Senior Engineer' },
    { id: 'b', job_role: ' Senior Engineer ' },
    { id: 'c', job_role: '' },
    { id: 'd', job_role: 'Analyst' },
  ];

  beforeEach(() => {
    const base = getMock.getMockImplementation()!;
    getMock.mockImplementation((url: string, config?: { params?: { search?: string } }) =>
      url === '/resources/'
        ? Promise.resolve(paginated(inUse))
        : (base(url, config) as Promise<unknown>),
    );
  });

  const suggestions = (input: HTMLElement) =>
    [...(input as HTMLInputElement).list!.options].map((o) => o.value);

  it('reads the catalog only on focus, then suggests each role once', async () => {
    renderPanel();
    const input = screen.getByLabelText('Job role');
    expect(getMock).not.toHaveBeenCalledWith('/resources/', expect.anything());
    fireEvent.focus(input);
    await waitFor(() => expect(input).toHaveAttribute('list'));
    expect(suggestions(input)).toEqual(['Analyst', 'Senior Engineer']);
    // A role nobody has yet is still just text.
    fireEvent.change(input, { target: { value: 'Data Scientist' } });
    expect(input).toHaveValue('Data Scientist');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('suggests on the create form too', async () => {
    renderCreate();
    const input = screen.getByLabelText('Job role');
    fireEvent.focus(input);
    await waitFor(() => expect(input).toHaveAttribute('list'));
    expect(suggestions(input)).toEqual(['Analyst', 'Senior Engineer']);
  });
});
