// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import { FloatHelp } from './FloatHelp';
import { ForecastBasisHelp } from './ForecastBasisHelp';
import { BaselineVarianceHelp } from './BaselineVarianceHelp';
import { GuardrailBreachHelp } from './sections/GuardrailBreachHelp';
import { UtilizationHelp } from '../resource/UtilizationHelp';
import { VelocityHelp } from '../sprints/VelocityHelp';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

/**
 * #3714 — contextual help on the read surfaces. Each trigger must expose its
 * subject as an accessible name, open a named dialog on activation, and link
 * into a docs page that exists.
 */
const CASES = [
  {
    name: 'FloatHelp',
    node: <FloatHelp />,
    label: 'Total float and free float',
    text: /working days/i,
    doc: 'features/schedule/',
  },
  {
    name: 'BaselineVarianceHelp',
    node: <BaselineVarianceHelp />,
    label: 'Baseline variance',
    text: /active baseline/i,
    doc: 'features/baselines/',
  },
  {
    name: 'UtilizationHelp',
    node: <UtilizationHelp />,
    label: 'Utilization',
    text: /resource assignments/i,
    doc: 'features/resources/',
  },
  {
    name: 'VelocityHelp',
    node: <VelocityHelp />,
    label: 'Velocity',
    text: /closed sprints only/i,
    doc: 'features/velocity/',
  },
  {
    name: 'GuardrailBreachHelp',
    node: <GuardrailBreachHelp />,
    label: 'Sprint guardrails',
    text: /sprint-composition rule/i,
    doc: 'administration/project-settings/',
  },
];

/**
 * JSX drops the whitespace at a line break, so "The" + newline + {interpolation}
 * renders "Thesprint". These pin each interpolated sentence as the user reads it.
 */
describe('interpolated copy keeps its word spacing', () => {
  it.each([
    ['VelocityHelp', <VelocityHelp key="v" />, 'The sprint in progress'],
    [
      'GuardrailBreachHelp',
      <GuardrailBreachHelp key="g" />,
      'A guardrail is a sprint-composition rule',
    ],
  ])('%s renders spaced sentences', async (_n, node, sentence) => {
    const user = userEvent.setup();
    renderWithProviders(node);
    await user.click(screen.getByRole('button'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(sentence);
  });
});

describe('UtilizationHelp assignee-estimate bullet (#3882)', () => {
  it('says an assignee without an assignment is a full-time estimate', async () => {
    const user = userEvent.setup();
    renderWithProviders(<UtilizationHelp />);
    await user.click(screen.getByRole('button'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('An assignee without an assignment is an estimate');
    expect(dialog).toHaveTextContent('counts as full time on the resource linked to that person');
    expect(dialog).toHaveTextContent('If no resource is linked to them, the task adds nothing.');
  });
});

describe('ForecastBasisHelp risk-register sentence (#3882)', () => {
  it('says how to reflect a risk so that it changes the forecast', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ForecastBasisHelp />);
    await user.click(screen.getByRole('button'));
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'To reflect a risk, give the affected task all three estimates (optimistic, most likely, pessimistic) and widen the pessimistic one.',
    );
  });
});

describe.each(CASES)('$name', ({ node, label, text, doc }) => {
  it('opens a labelled dialog from a named trigger and deep-links to docs', async () => {
    const user = userEvent.setup();
    renderWithProviders(node);
    const trigger = screen.getByRole('button', { name: `About the ${label} options` });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: label });
    expect(dialog).toHaveTextContent(text);
    expect(screen.getByRole('link', { name: /opens in a new tab/i })).toHaveAttribute(
      'href',
      expect.stringContaining(doc),
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
