import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distinctLabels } from '../src/renderer/ui';

test('repeated labels take numbers in order that repeat no other label', () => {
  assert.deepEqual(distinctLabels(['Work', 'Home']), ['Work', 'Home']);
  assert.deepEqual(distinctLabels(['Browser', 'Browser']), ['Browser 1', 'Browser 2']);
  assert.deepEqual(distinctLabels(['Work', 'Work 2', 'Work']), ['Work 1', 'Work 2', 'Work 3']);
  assert.deepEqual(distinctLabels(['Work 1', 'Work', 'Work', 'Work 1']), ['Work 1 1', 'Work 2', 'Work 3', 'Work 1 2']);
});
