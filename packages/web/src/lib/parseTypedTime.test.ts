import { describe, expect, it } from 'vitest';
import { parseTypedTime } from './parseHours';

const minutes = (value: number) => ({ kind: 'minutes', minutes: value });

describe('parseTypedTime', () => {
  it.each([
    ['2', 120],
    ['1.5', 90],
    ['1:30', 90],
    ['90m', 90],
    ['1h 30m', 90],
  ])('reads %s as %i minutes', (raw, expected) => {
    expect(parseTypedTime(raw)).toEqual(minutes(expected));
  });

  it.each([
    ['1h30m', 90],
    ['1H 30M', 90],
    ['90 m', 90],
    ['2h', 120],
    ['1.5h', 90],
    ['.5', 30],
    ['5.', 300],
    ['1:5', 65],
    ['0:15', 15],
    ['1,5', 90],
    ['1,5h', 90],
    [',5', 30],
    [' 2 ', 120],
  ])('reads the variant %s as %i minutes', (raw, expected) => {
    expect(parseTypedTime(raw)).toEqual(minutes(expected));
  });

  it.each([
    ['1', 60],
    ['10', 600],
  ])('takes the whole number %s as hours without asking', (raw, expected) => {
    expect(parseTypedTime(raw)).toEqual(minutes(expected));
  });

  it('takes a decimal over 10 as hours without asking', () => {
    expect(parseTypedTime('12.5')).toEqual(minutes(750));
    expect(parseTypedTime('15.0')).toEqual(minutes(900));
  });

  it('never questions a number that carries a unit or a colon', () => {
    expect(parseTypedTime('15m')).toEqual(minutes(15));
    expect(parseTypedTime('15h')).toEqual(minutes(900));
    expect(parseTypedTime('15:00')).toEqual(minutes(900));
  });

  it.each([
    [11, true],
    [15, true],
    [24, true],
    [25, false],
    [90, false],
    [1440, false],
  ])('asks what the bare number %i means (hours fit: %s)', (amount, hoursFit) => {
    expect(parseTypedTime(String(amount))).toEqual({ kind: 'question', amount, hoursFit });
  });

  it.each(['0', '0.0', '0:00', '0m', '0h'])('parses %s as zero', (raw) => {
    expect(parseTypedTime(raw)).toEqual(minutes(0));
  });

  it.each(['', '   '])('reports blank as empty, not zero (%j)', (raw) => {
    expect(parseTypedTime(raw)).toEqual({ kind: 'empty' });
  });

  it('accepts exactly 24:00 in every form', () => {
    for (const raw of ['24:00', '24.0', '24h', '1440m']) {
      expect(parseTypedTime(raw)).toEqual(minutes(1440));
    }
  });

  it.each(['1441', '24:01', '25:00', '24.5', '25h', '24h 1m', '1441m'])(
    'refuses %s as more than a day',
    (raw) => {
      expect(parseTypedTime(raw)).toEqual({ kind: 'refused', reason: 'over_a_day' });
    },
  );

  it.each(['abc', '-1', '1:75', '1:', ':30', '1,2,3', '1.2.3', '.', ',', '1h 90m', '1h30', '0.001'])(
    'cannot read %s',
    (raw) => {
      expect(parseTypedTime(raw)).toEqual({ kind: 'refused', reason: 'unreadable' });
    },
  );
});
