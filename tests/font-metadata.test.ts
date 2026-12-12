import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isMonospace } from '../src/renderer/font-metadata';

test('the font picker reads fixed pitch from installed font data', () => {
  for (const [file, fixed] of [['jetbrains-mono.ttf', true], ['inter.woff2', false]] as const) {
    const bytes = readFileSync(`assets/fonts/${file}`);
    assert.equal(isMonospace(new Uint8Array(bytes).buffer, 'Regular'), fixed);
  }
  assert.equal(isMonospace(new ArrayBuffer(0), ''), false);
});

test('selects the named face in a collection with different spacing', () => {
  const bytes = new ArrayBuffer(256), data = new DataView(bytes);
  data.setUint32(0, 0x74746366);
  data.setUint32(4, 0x00010000);
  data.setUint32(8, 2);
  for (const [i, name] of ['Wide', 'Mono'].entries()) {
    const face = 20 + i * 112, post = face + 44, names = post + 32;
    data.setUint32(12 + i * 4, face);
    data.setUint32(face, 0x00010000);
    data.setUint16(face + 4, 2);
    data.setUint32(face + 12, 0x706f7374);
    data.setUint32(face + 20, post);
    data.setUint32(face + 24, 32);
    data.setUint32(face + 28, 0x6e616d65);
    data.setUint32(face + 36, names);
    data.setUint32(face + 40, 26);
    data.setUint32(post, 0x00030000);
    data.setUint32(post + 12, i);
    data.setUint16(names + 2, 1);
    data.setUint16(names + 4, 18);
    data.setUint16(names + 6, 3);
    data.setUint16(names + 8, 1);
    data.setUint16(names + 10, 0x409);
    data.setUint16(names + 12, 6);
    data.setUint16(names + 14, 8);
    for (let j = 0; j < name.length; j++) data.setUint16(names + 18 + j * 2, name.charCodeAt(j));
  }
  assert.equal(isMonospace(bytes, 'Wide'), false);
  assert.equal(isMonospace(bytes, 'Mono'), true);
  assert.equal(isMonospace(bytes, 'Absent'), false);
});
