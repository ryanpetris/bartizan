import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurationDirectory } from '../src/main/config';

test('configuration arguments select one path relative to the launching directory', () => {
  const cwd = join(tmpdir(), 'config-arguments'), fallback = join(cwd, 'config');
  assert.equal(configurationDirectory(['--config', 'custom'], cwd, fallback), join(cwd, 'custom'));
  assert.equal(configurationDirectory([], cwd, fallback), fallback);
  assert.equal(configurationDirectory(['.', '--use-gl=angle', '--config=~/settings'], cwd, fallback), join(homedir(), 'settings'));
  assert.throws(() => configurationDirectory(['--config=a', '--config=b'], cwd, fallback), /only be specified once/);
  for (const args of [['--config'], ['--config='], ['--config', '--other']]) assert.throws(() => configurationDirectory(args, cwd, fallback), /requires a directory path/);
});
