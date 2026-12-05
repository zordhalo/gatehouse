import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToUtc, validTimeZone } from './time.ts';

const conv = (l: unknown, tz: string) => { const r = localToUtc(l, tz); return r.ok ? new Date(r.utcMs).toISOString() : r.code; };

test('T03-01 conversion vectors (gap, overlap, half-hour zones)', () => {
  const rows: [string, string, string][] = [
    ['2027-03-14T10:00', 'America/Toronto', '2027-03-14T14:00:00.000Z'],
    ['2027-03-14T02:30', 'America/Toronto', 'invalid_local_time'],
    ['2027-03-14T02:00', 'America/Toronto', 'invalid_local_time'],
    ['2027-03-14T03:00', 'America/Toronto', '2027-03-14T07:00:00.000Z'],
    ['2027-11-07T01:30', 'America/Toronto', '2027-11-07T05:30:00.000Z'],
    ['2027-11-07T02:00', 'America/Toronto', '2027-11-07T07:00:00.000Z'],
    ['2027-06-01T12:00', 'UTC', '2027-06-01T12:00:00.000Z'],
    ['2027-06-01T12:00:30', 'Asia/Kolkata', '2027-06-01T06:30:30.000Z'],
    ['2027-04-04T01:45', 'Australia/Lord_Howe', '2027-04-03T14:45:00.000Z'],
    ['2028-02-29T00:00', 'Europe/London', '2028-02-29T00:00:00.000Z'],
  ];
  for (const [l, tz, want] of rows) assert.equal(conv(l, tz), want, `${l} ${tz}`);
});

test('T03-02 local format table', () => {
  for (const l of ['2027-02-30T10:00', '2027-02-29T10:00', '2027-13-01T10:00', '2027-01-01T24:00', '2027-01-01T10:60', '2027-01-01T10:00:60',
    '2027-01-01 10:00', '2027-01-01T10:00Z', '2027-01-01T10:00+01:00', '2027-01-01', '1969-12-31T23:59', '20270-01-01T10:00', '', 5, null])
    assert.equal(conv(l, 'UTC'), 'validation_error', String(l));
});

test('T03-03 zone table', () => {
  for (const z of ['America/Toronto', 'UTC', 'Europe/Kyiv', 'US/Eastern', 'Etc/GMT+5']) assert.equal(validTimeZone(z), z);
  for (const z of ['Mars/Olympus', '+05:00', '../etc/passwd', 'America/Toronto ', '', 'a'.repeat(65), 5, null, 'America/Toronto\u0000'])
    assert.equal(validTimeZone(z), null, String(z));
});
