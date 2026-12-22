import { askpass } from './askpass-client';

askpass(process.argv[2] ?? '', process.env.SSH_ASKPASS_PROMPT ?? '').then(
  value => process.stdout.write(value + '\n'),
  () => { process.exitCode = 1; },
);
