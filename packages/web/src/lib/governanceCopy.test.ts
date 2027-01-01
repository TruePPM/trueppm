/**
 * The governance label blocks nothing, so no surface that shows it may say it acts (#5688).
 *
 * Reads the surfaces' own strings and JSX with comments removed, so a comment that
 * explains this rule cannot trip it.
 */
import { describe, expect, it } from 'vitest';
import {
  GOVERNANCE_HELP,
  HYBRID_NOT_OFFERED,
  governanceChoices,
  governanceCountsText,
} from './taskClassification';

const sources = import.meta.glob<string>(
  [
    './taskClassification.ts',
    '../features/schedule/classification/ClassificationPopover.tsx',
    '../features/schedule/sections/ClassificationFields.tsx',
    '../features/schedule/buildMode/bulkEdit/BulkEditSheet.tsx',
    '../features/schedule/buildMode/bulkEdit/bulkEditSpec.ts',
    '../features/board/TaskFormModal/index.tsx',
    '../components/filters/shared/FilterPanel.tsx',
  ],
  { query: '?raw', import: 'default', eager: true },
);

const FORBIDDEN = /\b(governs|governed by|enforces?|requires?)\b|LockIcon/i;

describe('governance copy', () => {
  it.each(Object.entries(sources))('%s never says the label acts', (_path, source) => {
    const code = source.replace(/\/\*[\s\S]*?\*\/|(?<![:\w])\/\/.*$/gm, '');
    expect(code.split('\n').filter((line) => FORBIDDEN.test(line))).toEqual([]);
  });

  it('says what the label is and is not', () => {
    expect(GOVERNANCE_HELP).toBe(
      'Governance is a label that says which way of working this follows. It blocks nothing and changes no dates.',
    );
    expect(HYBRID_NOT_OFFERED).toBe('Hybrid is no longer offered. Pick another to replace it.');
  });

  it('names Hybrid in counts, and lists a stored one first', () => {
    expect(governanceCountsText({ flow: 4, gated: 0, hybrid: 2 })).toBe('4 Flow · 2 Hybrid');
    expect(governanceChoices('hybrid')).toEqual(['hybrid', 'flow', 'gated']);
    expect(governanceChoices('flow')).toEqual(['flow', 'gated']);
  });
});
