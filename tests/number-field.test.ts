import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wholeNumber, stepNumber } from '../src/renderer/ui';

test('number fields accept decimal digits and surrounding spaces', () => {
  assert.equal(wholeNumber(' 013 '), 13);
  assert.equal(wholeNumber('0'), 0);
  for (const text of ['', ' ', '1.5', '1e3', '-1', '0x10', '1 2']) assert.ok(Number.isNaN(wholeNumber(text)), text);
});

test('number fields step whole numbers within their range as spin buttons do', () => {
  assert.equal(stepNumber('13', 1, 8, 32), 14);
  assert.equal(stepNumber('13', -1, 8, 32), 12);
  assert.equal(stepNumber('12.5', 1, 8, 32), 13);
  assert.equal(stepNumber('12.5', -1, 8, 32), 12);
  assert.equal(stepNumber('32', 1, 8, 32), undefined);
  assert.equal(stepNumber('8', -1, 8, 32), undefined);
  // A value beyond the range steps to its nearer end.
  assert.equal(stepNumber('7', 1, 8, 32), 8);
  assert.equal(stepNumber('7', -1, 8, 32), undefined);
  assert.equal(stepNumber('40', -1, 8, 32), 32);
  assert.equal(stepNumber('40', 1, 8, 32), undefined);
  // Text that is no number steps from zero, into the range.
  for (const text of ['', 'abc', '0x10', '0b11', '0o10', '1e2']) {
    assert.equal(stepNumber(text, 1, 8, 32), 8);
    assert.equal(stepNumber(text, -1, 8, 32), 8);
    assert.equal(stepNumber(text, 1, 0, 100000), 1);
    assert.equal(stepNumber(text, -1, 0, 100000), 0);
    assert.equal(stepNumber(text, 1, 1, 65535), 1);
  }
});
