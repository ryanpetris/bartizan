import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Challenges } from '../src/main/challenges';

test('only explicit credential requests read configured secrets', async () => {
  const prompts = new Challenges(() => {}, () => {}, assert.fail, async () => {});
  const spec = { auth: { password: { literal: 'configured' } } };
  const answer = prompts.ask('connection', spec, undefined, { kind: 'secret', prompt: 'Password' });
  prompts.answer(prompts.challenges[0].id, 'typed');
  assert.equal(await answer, 'typed');
  assert.equal(await prompts.ask('connection', spec, undefined, { kind: 'password', prompt: 'Password' }), 'configured');
});

test('profile trust waits for the save and disconnect withdraws pending questions', async () => {
  const saved: string[] = [];
  const prompts = new Challenges(() => {}, () => {}, assert.fail, async (_, __, key) => { saved.push(key); });
  const request = { kind: 'host', prompt: 'key' } as const;
  const spec = { host: 'example.invalid', trust: { on_unknown: 'accept-new' as const } };
  assert.equal(await prompts.ask('connection', spec, 'profile', request), 'yes');
  assert.deepEqual(saved, ['key']);
  const once = prompts.ask('connection', spec, undefined, request);
  prompts.unregister('connection');
  assert.equal(await once, null);
  assert.deepEqual(prompts.challenges, []);
});
