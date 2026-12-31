import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Errors, errorMessageLimit, newestErrorFirst } from '../src/renderer/error-log';

const transport = { source: 'transport', message: 'Connection lost' };

test('current errors survive history clearing and resolve on recovery', async () => {
  let time = 10, updates = 0;
  const errors = new Errors(() => updates++, () => time);
  errors.setCurrent('transport', transport);
  await new Promise<void>(resolve => setImmediate(resolve));
  const before = errors.snapshot();
  assert.deepEqual(before.current.map(e => e.message), [transport.message]);
  errors.setCurrent('transport', transport);
  assert.equal(updates, 1);
  errors.clear();
  assert.equal(errors.snapshot().history.length, 0);
  assert.equal(errors.snapshot().current.length, 1);
  time++;
  errors.setCurrent('transport');
  assert.equal(errors.snapshot().current.length, 0);
  assert.equal(before.current[0].resolvedAt, undefined, 'snapshots cannot change underneath consumers');
});

test('each condition episode has its own times and ID; events merge only when consecutive and scoped alike', () => {
  let time = 0;
  const errors = new Errors(() => {}, () => ++time);
  errors.setCurrent('transport', transport);
  const first = errors.snapshot().current[0].id;
  errors.setCurrent('transport');
  errors.setCurrent('transport', transport);
  assert.notEqual(errors.snapshot().current[0].id, first);
  assert.ok(errors.snapshot().history[0].resolvedAt);
  errors.setCurrent('transport', { ...transport, message: 'Disconnected' });
  assert.equal(errors.snapshot().history.length, 3);
  assert.ok(errors.snapshot().history[1].resolvedAt);
  const event = { source: 'clipboard', message: 'copy failed', connectionId: 'a', label: 'Alpha' };
  errors.report(event);
  errors.report(event);
  assert.equal(errors.snapshot().history.at(-1)?.count, 2);
  assert.ok(errors.snapshot().history.at(-1)!.lastTime > errors.snapshot().history.at(-1)!.time);
  errors.report({ ...event, connectionId: 'b' });
  errors.report(event);
  assert.equal(errors.snapshot().history.at(-1)?.count, 1);
  assert.equal(errors.snapshot().current.length, 1, 'events never become persistent problems');
});

test('history is bounded without losing active conditions or their eventual recovery', () => {
  const errors = new Errors(() => {});
  errors.setCurrent('transport', transport);
  for (let i = 0; i < 205; i++) errors.report({ source: 'test', message: `failure ${i}` });
  assert.equal(errors.snapshot().history.length, 200);
  assert.equal(errors.snapshot().current.length, 1);
  errors.setCurrent('transport');
  assert.equal(errors.snapshot().current.length, 0);
});

test('a burst emits one bounded snapshot per turn', async () => {
  const updates: ReturnType<Errors['snapshot']>[] = [];
  const errors = new Errors(log => updates.push(log));
  for (let i = 0; i < 1000; i++) errors.report({ source: 'test', message: `${i}:` + 'x'.repeat(16384) });
  assert.equal(updates.length, 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].history.length, 200);
  assert.equal(updates[0].history.at(-1)?.id, 1000);
  errors.clear();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(updates.length, 2);
  assert.equal(updates[1].history.length, 0);
});


test('long diagnostics keep whole characters and group by the text shown', () => {
  const errors = new Errors(() => {});
  const prefix = 'x'.repeat(errorMessageLimit - 1);
  for (const suffix of ['a', 'b']) errors.report({ source: 'test', message: prefix + '\u{10400}' + suffix });
  for (const suffix of ['a', 'b']) errors.setCurrent('transport', { ...transport, message: prefix + '\u{10400}' + suffix });
  const { history, current } = errors.snapshot();
  assert.deepEqual(history.map(entry => [entry.message, entry.count]), [[prefix, 2], [prefix, 1]]);
  assert.equal(current[0].message, prefix);
});

test('independent current problems resolve separately and survive transport recovery', () => {
  const errors = new Errors(() => {});
  const problem = { source: 'webgl', message: 'WebGL rendering is disabled.', connectionId: 'connection', terminalId: 'first' };
  errors.setCurrent('first', problem);
  errors.setCurrent('second', { ...problem, terminalId: 'second' });
  errors.setCurrent('transport', transport);
  errors.setCurrent('transport');
  errors.setCurrent('first', problem);
  assert.equal(errors.snapshot().current.length, 2);
  assert.equal(errors.snapshot().history.filter(entry => entry.terminalId === 'first').length, 1);
  errors.clear();
  assert.equal(errors.snapshot().current.length, 2);
  errors.setCurrent('first');
  assert.deepEqual(errors.snapshot().current.map(entry => entry.terminalId), ['second']);
  errors.setCurrent('second');
  errors.setCurrent('webgl', { source: 'webgl', message: problem.message });
  assert.equal(errors.snapshot().current.length, 1);
  assert.equal(errors.snapshot().current[0].connectionId, undefined);
});


test('page-local timestamp ties keep the latest notifications and history first', () => {
  const errors = new Errors(() => {}, () => 10);
  for (let i = 0; i < 4; i++) errors.report({ source: 'transport', message: `failure ${i}` });
  const local = errors.snapshot().history.map(entry => ({ ...entry, id: -entry.id }));
  assert.deepEqual([...local].sort(newestErrorFirst).map(entry => entry.id), [-4, -3, -2, -1]);
  assert.deepEqual([...local].sort((a, b) => newestErrorFirst(b, a)).slice(-3).map(entry => entry.id), [-2, -3, -4]);
});
