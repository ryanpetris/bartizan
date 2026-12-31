import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Core } from '../src/main/core';

export function writeProfiles(root: string, profiles: Record<string, string>) {
  mkdirSync(join(root, 'profiles'), { recursive: true });
  for (const [id, source] of Object.entries(profiles)) writeFileSync(join(root, 'profiles', id + '.yaml'), source);
}

export async function startCore(t: TestContext, desktop = true) {
  const root = mkdtempSync(join(tmpdir(), 'bartizan-core-'));
  let core: Core | undefined;
  t.after(async () => {
    await core?.close();
    rmSync(root, { recursive: true, force: true });
  });
  core = await Core.start(root, { embeddedBrowser: desktop, localFiles: desktop, externalBrowser: desktop, vnc: desktop }, () => {});
  return { root, core };
}

export async function state(core: Core) {
  const event = (await core.snapshot()).find(event => event.type === 'state');
  assert.ok(event);
  return event.state;
}
