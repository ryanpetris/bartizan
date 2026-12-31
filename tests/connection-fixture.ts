import { Configuration } from '../src/core/configuration';
import { ConnectionController } from '../src/main/connection';
import type { Challenges } from '../src/main/challenges';
import { defaultSettings } from '../src/shared';

export function connectionFixture() {
  const configuration = new Configuration({ root: '', settings: { ...defaultSettings, remote_sessions: false }, defaults: {}, profiles: [] });
  const connection = new ConnectionController('c', { host: 'example.invalid' }, undefined, configuration, {} as Challenges, () => {}, () => {}, () => {}, () => {}, new Map());
  return { connection, configuration };
}
