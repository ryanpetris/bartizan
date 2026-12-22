import { hostKeyEntry } from '../core/host-keys';
import { askpass } from './askpass-client';

async function verify() {
  const { pins, types } = JSON.parse(process.env.BARTIZAN_HOST_KEY_PINS!);
  const args = process.argv.slice(2);
  const entry = hostKeyEntry(pins, args, types);
  if (args[0] !== 'ORDER' && !pins.length) {
    const answer = await askpass('', 'confirm', `${args[1]} ${args[2]}`);
    if (answer !== 'yes') throw new Error('Host key verification failed');
  }
  process.stdout.write(entry);
}

verify().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Host key verification failed'}\n`);
  process.exitCode = 1;
});
