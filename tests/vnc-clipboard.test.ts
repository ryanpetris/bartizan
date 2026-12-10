import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitsVncClipboard, keptVncClipboard, vncClipboardLimit } from '../src/renderer/vnc-clipboard';

test('VNC clipboard text stops at its retention and send limit', () => {
  assert.equal(fitsVncClipboard('a'.repeat(vncClipboardLimit)), true);
  assert.equal(fitsVncClipboard('a'.repeat(vncClipboardLimit + 1)), false);
});

test('an oversized desktop clipboard update leaves no text behind', () => {
  const boundary = 'a'.repeat(vncClipboardLimit);
  assert.equal(keptVncClipboard('small'), 'small');
  assert.equal(keptVncClipboard(boundary), boundary);
  assert.equal(keptVncClipboard(`${boundary}a`), '');
});
