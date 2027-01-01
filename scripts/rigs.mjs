// Runs application rigs: `node scripts/rigs.mjs [--docker] [--no-build] [name...]`.
// Without names every rig runs. `--docker` runs the rigs inside the rig
// image, which has every command the rigs use apart from docker.
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/** Each rig and the commands it needs besides node and xvfb-run. */
const rigs = {
  'ssh-backend': ['sshd', 'ssh', 'ssh-keygen', 'ssh-agent', 'ssh-add'],
  files: ['sshd'],
  applications: ['sshd', 'python3', 'tmux'],
  sessions: ['sshd', 'tmux', 'screen', 'python3'],
  dev: ['sshd', 'flock'],
  smoke: [],
  web: ['sshd', 'chromium'],
  vnc: ['sshd', 'python3', 'Xtigervnc', 'tigervncpasswd', 'xclip', 'unshare', 'mount', 'ip', 'chromium'],
  sandbox: [],
  integration: ['sshd', 'vim', 'python3'],
  appearance: ['xdotool'],
  themes: ['sshd', 'openbox', 'xdotool', 'xprop'],
  navigation: ['sshd', 'openbox', 'xprop', 'chromium'],
  config: ['xdotool'],
  connect: ['sshd'],
  'saved-tabs': ['sshd'],
  details: ['sshd'],
  monitor: ['sshd', 'python3'],
  popouts: ['sshd', 'python3'],
  errors: ['xdotool'],
  fonts: ['sshd'],
  graphics: ['sshd'],
  ligatures: ['sshd'],
  links: ['sshd'],
  browsing: ['sshd', 'openbox', 'xdotool', 'xprop'],
  capture: ['sshd', 'openbox', 'xdotool', 'xprop'],
  order: ['sshd'],
  keyboard: ['sshd', 'chromium', 'Xtigervnc', 'openbox', 'xprop'],
  reconnect: ['sshd'],
  flow: ['sshd'],
  profiles: ['sshd'],
  tls: ['sshd', 'openssl'],
  downloads: ['sshd'],
  titlebar: ['sshd', 'openbox', 'xdotool', 'xprop'],
  quit: ['sshd'],
  dismiss: ['sshd'],
  network: ['docker'],
};
const flags = new Set(process.argv.slice(2).filter(arg => arg.startsWith('--')));
const names = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
for (const name of names) if (!(name in rigs)) throw new Error(`Unknown rig: ${name}`);
const selected = names.length ? names : Object.keys(rigs);
const image = 'bartizan-rig';
// Xvfb has no GPU, so the rigs draw WebGL with SwiftShader.
process.env.BARTIZAN_RIG_SOFTWARE_GL ??= '1';

const available = command => spawnSync('sh', ['-c', `command -v "$1" || test -x "/usr/sbin/$1"`, 'sh', command], { stdio: 'ignore' }).status === 0;

if (!flags.has('--docker') && !flags.has('--no-build') && !process.env.BARTIZAN_EXECUTABLE) execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
if (flags.has('--docker') || selected.includes('network') && available('docker')) {
  execFileSync('docker', ['build', '-f', 'packaging/rig.Dockerfile', '-t', image, '.'], { stdio: 'inherit' });
}
if (flags.has('--docker')) {
  const inside = selected.filter(name => !rigs[name].includes('docker'));
  if (inside.length) {
    const apparmor = inside.includes('vnc') ? ['--security-opt', 'apparmor=unconfined'] : [];
    const environment = ['BARTIZAN_VERSION', 'BARTIZAN_RIG_SOFTWARE_GL', 'APPIMAGE_EXTRACT_AND_RUN'].filter(key => process.env[key]).flatMap(key => ['-e', key]);
    const packaged = [];
    if (process.env.BARTIZAN_EXECUTABLE) {
      const executable = realpathSync(process.env.BARTIZAN_EXECUTABLE);
      packaged.push('-v', `${dirname(executable)}:/package:ro`, '-e', `BARTIZAN_EXECUTABLE=/package/${basename(executable)}`);
    }
    const network = [], setup = [];
    if (inside.includes('connect')) {
      network.push('--cap-add', 'NET_ADMIN');
      setup.push('sh', '-ec', 'address=fe80::2; ip -6 addr add "$address/64" dev lo nodad; export BARTIZAN_RIG_SCOPED_IPV6="$address%lo"; exec "$@"', 'sh');
    }
    const result = spawnSync('docker', ['run', '--rm', '--shm-size=512m', '--security-opt', 'seccomp=unconfined', '--cap-add', 'SYS_ADMIN', ...apparmor, ...network, ...environment, ...packaged, image, ...setup,
      'runuser', '-u', 'node', '--', 'node', 'scripts/rigs.mjs', '--no-build', ...inside], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(1);
  }
  selected.splice(0, selected.length, ...selected.filter(name => rigs[name].includes('docker')));
}

const failed = [];
for (const name of selected) {
  const missing = ['xvfb-run', ...rigs[name]].filter(command => !available(command));
  if (missing.length) {
    console.error(`- ${name}: needs ${missing.join(', ')}`);
    failed.push(name);
    continue;
  }
  console.log(`- ${name}`);
  const result = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', 'node', `scripts/rigs/${name}.mjs`], { stdio: 'inherit' });
  if (result.status !== 0) failed.push(name);
}
if (failed.length) {
  console.error(`Failed rigs: ${failed.join(', ')}`);
  process.exit(1);
}
