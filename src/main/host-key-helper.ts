import { pinnedHostKey } from '../core/host-keys';

try {
  const { pins, types } = JSON.parse(process.env.BARTIZAN_HOST_KEY_PINS!);
  process.stdout.write(pinnedHostKey(pins, process.argv.slice(2), types));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Host key verification failed'}\n`);
  process.exitCode = 1;
}
