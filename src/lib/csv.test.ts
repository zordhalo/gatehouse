import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvCell, parseCsv } from './csv.ts';

test('parseCsv: BOM, CRLF, quotes, escapes, embedded newline, blank lines', () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\n\n"multi\nline",z\n'),
    [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
  assert.deepEqual(parseCsv('a,b'), [['a', 'b']]);
  assert.deepEqual(parseCsv('a,,\n'), [['a', '', '']]);
  assert.deepEqual(parseCsv(''), []);
});

test('csvCell: formula neutralisation and minimal quoting', () => {
  for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx', ' =x']) assert.ok(csvCell(v).replace(/^"/, '').startsWith("'"), v);
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell(' pad'), '" pad"');
  assert.equal(csvCell(null), '');
  assert.equal(parseCsv(csvCell('=HYPERLINK("x")') + ',' + csvCell('a\nb'))[0]![1], 'a\nb');
});
