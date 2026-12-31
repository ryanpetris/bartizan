import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDestination } from '../src/shared';
import { startCore } from './config-fixture';

test('destinations share hostname and IP validation with profiles', async t => {
  const { core } = await startCore(t);
  const { token } = await core.request('profile-draft');
  for (const host of ['localhost', 'dev_box', 'dev.example.internal', 'host.example.', '192.0.2.1', '::1', '2001:db8::1', '::ffff:192.0.2.1', 'fe80::1%eth0', 'fe80::1%1']) {
    assert.deepEqual(parseDestination(host), { host });
    assert.deepEqual(parseDestination(` user@${host} `), { host, user: 'user' });
    await core.request('validate-profile', [{ token, values: { host }, reset: [] }]);
  }
  for (const input of ['', ' ', '@host', 'user@', '-host', '-user@host', 'a b', 'ssh://host', 'host/path', 'host?x', 'host#x', 'bad..host', 'bad.-host', 'host-.local', '[localhost]', '[192.0.2.1]', '[::1', '::1]', '[[::1]]', '999.1.1.1', '127.00.0.1', '1.2.3', '1:2:3', 'fe80::1%', 'fe80::1%bad%scope', 'fe80::1%bad/scope', '\nlocalhost', 'localhost\u0085', 'a'.repeat(64) + '.local']) {
    assert.equal(parseDestination(input), undefined, input);
  }
  assert.deepEqual(parseDestination('user@[fe80::1%eth0]'), { host: 'fe80::1%eth0', user: 'user' });
});

test('international destinations and usernames remain separate', () => {
  const destination = { host: 'bücher.invalid', user: 'team member@realm', port: 222 };
  assert.deepEqual(parseDestination('team member@realm@bücher.invalid:222'), destination);
});

test('destination ports require brackets for IPv6 and integers from 1 to 65535', () => {
  for (const [input, host] of [['192.0.2.1', '192.0.2.1'], ['example.com', 'example.com'], ['[2001:db8::1]', '2001:db8::1'], ['[fe80::1%eth0]', 'fe80::1%eth0']]) {
    for (const port of [1, 222, 65535]) {
      assert.deepEqual(parseDestination(`${input}:${port}`), { host, port });
      assert.deepEqual(parseDestination(` user@${input}:${port} `), { host, port, user: 'user' });
    }
  }
  assert.deepEqual(parseDestination('2001:db8::1:222'), { host: '2001:db8::1:222' });
  for (const suffix of ['', '0', '65536', '-1', '+22', '1.5', '1e2', 'abc', '22:33', ' 22']) {
    for (const host of ['example.com', '192.0.2.1', '[::1]']) {
      assert.equal(parseDestination(`${host}:${suffix}`), undefined, `${host}:${suffix}`);
    }
  }
  for (const input of ['[localhost]:22', '[192.0.2.1]:22', '[::1:22', '::1]:22']) {
    assert.equal(parseDestination(input), undefined, input);
  }
});
