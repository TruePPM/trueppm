import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { MyGeneralPreferencesPage } from './MyGeneralPreferencesPage';
import { pinShellV1 } from '@/test/pinShellV1';

interface MutateOpts {
  onSuccess?: () => void;
  onError?: () => void;
}

const useCurrentUser = vi.fn();
const mutate = vi.fn<(value: unknown, opts?: MutateOpts) => void>();
let mutationState = { isPending: false, isError: false };

vi.mock('@/hooks/useCurrentUser', async () => {
  const actual =
    await vi.importActual<typeof import('@/hooks/useCurrentUser')>('@/hooks/useCurrentUser');
  return { ...actual, useCurrentUser: () => useCurrentUser() as unknown };
});

vi.mock('@/hooks/useDefaultLanding', () => ({
  useUpdateDefaultLanding: () => ({ mutate, ...mutationState }),
}));

let mockEdition: 'community' | 'enterprise' = 'community';
vi.mock('@/hooks/useEdition', () => ({
  useEdition: () => ({ edition: mockEdition, isLoading: false }),
}));

function userWith(defaultLanding: string, intent = 'project_overview') {
  return {
    user: {
      id: 'u1',
      default_landing: defaultLanding,
      landing: { intent, path: '/me/work', resolved_by: 'role_policy' },
    },
    isLoading: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  mutate.mockReset();
  mutationState = { isPending: false, isError: false };
  useCurrentUser.mockReset();
  useCurrentUser.mockReturnValue(userWith('auto'));
  mockEdition = 'community';
});

describe('MyGeneralPreferencesPage (ADR-0129, #1181)', () => {
  it('renders the Preferences heading and the default-landing section', () => {
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByRole('heading', { name: 'Preferences', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Default landing screen' })).toBeInTheDocument();
  });

  it('pre-selects Auto when it is the stored default', () => {
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByRole('radio', { name: /Auto \(recommended\)/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('selecting an option PATCHes immediately (auto-save) and announces Saved.', () => {
    // onSuccess runs synchronously, so the PATCH and the "Saved." line are
    // observable right after the click.
    mutate.mockImplementation((_value: unknown, opts?: MutateOpts) => opts?.onSuccess?.());
    renderWithRouter(<MyGeneralPreferencesPage />);
    fireEvent.click(screen.getByRole('radio', { name: /My Work/i }));
    expect(mutate).toHaveBeenCalledWith('my_work', expect.any(Object));
    expect(screen.getByText('Saved.', { selector: '[aria-live]' })).toBeInTheDocument();
  });

  it('reverts the optimistic selection and shows an error on failure', () => {
    mutationState = { isPending: false, isError: true };
    mutate.mockImplementation((_value: unknown, opts?: MutateOpts) => opts?.onError?.());
    renderWithRouter(<MyGeneralPreferencesPage />);
    fireEvent.click(screen.getByRole('radio', { name: /My Work/i }));
    // Reverted back to Auto.
    expect(screen.getByRole('radio', { name: /Auto \(recommended\)/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByText(/Couldn't save preference/i)).toBeInTheDocument();
  });

  it('blocks the PATCH while offline and shows the offline note', () => {
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderWithRouter(<MyGeneralPreferencesPage />);
    // One note per control: the landing choice and the Resource Manager home.
    expect(screen.getAllByText(/reconnect to change your home screen/i)).toHaveLength(2);
    fireEvent.click(screen.getByRole('radio', { name: /My Work/i }));
    expect(mutate).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('omits the Portfolio option entirely in the community edition — no disabled radio, no EnterpriseBadge (rule 231(c), #4477)', () => {
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.queryByRole('radio', { name: /Portfolio/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Enterprise')).not.toBeInTheDocument();
  });

  it('renders Portfolio enabled with no badge in the enterprise edition', () => {
    mockEdition = 'enterprise';
    renderWithRouter(<MyGeneralPreferencesPage />);
    const portfolio = screen.getByRole('radio', { name: /Portfolio/i });
    expect(portfolio).not.toBeDisabled();
    expect(screen.queryByText('Enterprise')).not.toBeInTheDocument();
  });

  it('a community user whose stored preference is "portfolio" sees Auto checked, not a disabled checked radio (defensive fallback, #4477)', () => {
    useCurrentUser.mockReturnValue(userWith('portfolio'));
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByRole('radio', { name: /Auto \(recommended\)/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // The stored preference behaves exactly like Auto in community (the server
    // falls through to the role policy), so the Auto card echoes what Home shows.
    expect(screen.getByText(/Right now Home shows your tasks/i)).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Portfolio/i })).not.toBeInTheDocument();
  });
});

describe('MyGeneralPreferencesPage Auto helper in the previous layout', () => {
  pinShellV1();

  it("Auto's helper echoes the live resolved intent while default is auto", () => {
    useCurrentUser.mockReturnValue(userWith('auto', 'project_overview'));
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByText(/Right now this opens a project's Dashboard/i)).toBeInTheDocument();
  });

  it("Auto's helper changes when a concrete preference is set", () => {
    useCurrentUser.mockReturnValue(userWith('my_work'));
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByText(/Picks the best screen based on your role/i)).toBeInTheDocument();
  });
});

describe('MyGeneralPreferencesPage under shell v2 (ADR-1774 §4)', () => {
  function userWithHome(home: string, defaultLanding = 'auto') {
    const base = userWith(defaultLanding);
    return { ...base, user: { ...base.user, landing: { ...base.user.landing, home } } };
  }

  it('says what Home shows, including for a viewer-only account', () => {
    useCurrentUser.mockReturnValue(userWithHome('exec'));
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByText(/Right now Home shows one program at a time/)).toBeInTheDocument();
    expect(screen.getByText(/TruePPM opens Home when you sign in/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Program forecast/ })).toBeInTheDocument();
    expect(
      screen.queryByText(/project's Dashboard|click the logo|Right now this opens/),
    ).toBeNull();
  });

  it('says the Resource Manager home is on, and that changing the choice turns it off', () => {
    useCurrentUser.mockReturnValue(userWithHome('rm'));
    renderWithRouter(<MyGeneralPreferencesPage />);
    expect(screen.getByText(/The Resource Manager home is on/)).toBeInTheDocument();
    expect(screen.getByText('Picks the home that fits your role.')).toBeInTheDocument();
  });
});
