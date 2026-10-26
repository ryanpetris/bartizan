import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import type { BrowserTab } from '../src/shared';
import { Certificates } from '../src/main/certificates';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('TLS decisions bind endpoint, leaf, error and session, with single-use pending answers', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-certificates-'));
  const certificate = (name: string) => {
    const path = join(directory, name);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-keyout', path + '.key', '-out', path, '-days', '1', '-subj', '/CN=example.invalid'], { stdio: 'ignore' });
    return { data: readFileSync(path, 'utf8') };
  };
  const muted = new Set<string>();
  const policy = new Certificates(() => {}, muted);
  t.after(() => { policy.close(); rmSync(directory, { recursive: true, force: true }); });
  const a = certificate('a'), b = certificate('b');
  const tab: BrowserTab = { id: 'tab', title: '', url: '', loading: true, canBack: false, canForward: false, audible: false, muted: false, zoom: 100, devtools: false };
  const contents = new EventEmitter();
  policy.attach(tab, contents as WebContents, () => {});
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://example.invalid/#fragment' });
  const error = 'net::ERR_CERT_AUTHORITY_INVALID';
  const request = (url = 'https://example.invalid/', cert = a, failure = error, main = true) => {
    const results: boolean[] = []; let prevented = false;
    contents.emit('certificate-error', { preventDefault() { prevented = true; } }, url, failure, cert, (allow: boolean) => results.push(allow), main);
    assert.equal(prevented, true); return results;
  };
  const resource = request(undefined, undefined, undefined, false);
  assert.deepEqual(resource, []);
  await tick();
  assert.deepEqual(resource, [false]);
  const pending = request();
  assert.deepEqual(pending, []);
  const id = tab.certificate!.id;
  assert.equal(policy.answer(id, true), true);
  assert.deepEqual(pending, [true]);
  assert.equal(policy.answer(id, true), false);
  const approved = request('https://example.invalid:443/other', a, error, false);
  const socket = request('wss://example.invalid/socket', a, error, false);
  const refused = [
    request('https://example.invalid:444/', a, error, false),
    request('https://other.invalid/', a, error, false),
    request(undefined, b, error, false),
    request(undefined, a, 'net::ERR_CERT_DATE_INVALID', false),
    request(undefined, a, 'net::ERR_CERT_REVOKED', false),
    request(undefined, { data: 'invalid' }, error, false),
  ];
  assert.deepEqual([approved, socket, ...refused], [[], [], [], [], [], [], [], []]);
  await tick();
  assert.deepEqual(approved, [true]);
  assert.deepEqual(socket, [true]);
  assert.deepEqual(refused, [[false], [false], [false], [false], [false], [false]]);
  assert.deepEqual(request(undefined, a, 'net::ERR_CERT_REVOKED'), [false]);
  assert.deepEqual(request(undefined, { data: 'invalid' }), [false]);
  const replaced = request(undefined, b);
  const canceled = tab.certificate!.id;
  policy.answer(canceled, false);
  assert.deepEqual(replaced, [false]);
  assert.deepEqual(request(undefined, b), [false]);
  muted.delete(tab.id);
  const navigating = request(undefined, b);
  const stale = tab.certificate!.id;
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://new.invalid/' });
  assert.deepEqual(navigating, [false]);
  assert.equal(policy.answer(stale, true), false);
  assert.deepEqual(request(undefined, b), [false]);
  muted.delete(tab.id);
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://example.invalid/' });
  const stopped = request(undefined, b);
  contents.emit('did-fail-provisional-load', {}, -3, '', 'https://example.invalid/', true);
  assert.deepEqual(stopped, [false]);
  muted.delete(tab.id);
  const closing = request(undefined, b);
  policy.close();
  assert.deepEqual(closing, [false]);
  assert.deepEqual(request(), [false]);
  const fresh = new Certificates(() => {}, new Set()), other = new EventEmitter();
  const otherTab = { ...tab, id: 'other' };
  fresh.attach(otherTab, other as WebContents, () => {});
  const unapproved: boolean[] = [];
  other.emit('certificate-error', { preventDefault() {} }, 'https://example.invalid/', error, a, (allow: boolean) => unapproved.push(allow), false);
  assert.deepEqual(unapproved, []);
  await tick();
  assert.deepEqual(unapproved, [false]); fresh.close();
});

test('A refused resource certificate waits on its tab until answered, and Proceed approves it and reloads the page', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bartizan-certificates-'));
  const path = join(directory, 'resource');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519', '-nodes', '-keyout', path + '.key', '-out', path, '-days', '1', '-subj', '/CN=example.invalid'], { stdio: 'ignore' });
  const cert = { data: readFileSync(path, 'utf8') };
  const muted = new Set<string>(), routed = new Set<string>();
  const policy = new Certificates(() => {}, muted, (id, pending) => { if (pending) routed.add(id); else routed.delete(id); });
  t.after(() => { policy.close(); rmSync(directory, { recursive: true, force: true }); });
  const tab: BrowserTab = { id: 'tab', title: '', url: '', loading: false, canBack: false, canForward: false, audible: false, muted: false, zoom: 100, devtools: false };
  const shown = () => tab.blockedCertificate;
  let reloads = 0;
  const contents = new EventEmitter();
  policy.attach(tab, contents as WebContents, () => { reloads++; });
  const error = 'net::ERR_CERT_AUTHORITY_INVALID';
  const request = async (url: string, main = false) => {
    const results: boolean[] = [];
    contents.emit('certificate-error', { preventDefault() {} }, url, error, cert, (allow: boolean) => results.push(allow), main);
    await tick();
    return results;
  };
  assert.deepEqual(await request('https://api.invalid:8443/data'), [false]);
  const blocked = shown()!;
  assert.equal(blocked.origin, 'https://api.invalid:8443');
  assert.equal(tab.certificate, undefined);
  assert.deepEqual(await request('https://other.invalid/data'), [false]);
  assert.equal(shown(), blocked);
  assert.deepEqual([...routed], [blocked.id]);

  assert.equal(policy.answer(blocked.id, false), true);
  assert.equal(shown(), undefined);
  assert.equal(tab.error, undefined);
  assert.equal(muted.has(tab.id), true);
  assert.deepEqual(await request('https://other.invalid/data'), [false]);
  assert.equal(shown(), undefined);
  muted.delete(tab.id);
  assert.deepEqual(await request('wss://api.invalid:8443/socket'), [false]);
  assert.equal(shown(), undefined);
  assert.deepEqual(await request('https://other.invalid/data'), [false]);
  assert.equal(shown()?.origin, 'https://other.invalid');
  contents.emit('did-fail-load', {}, -3, '', 'https://example.invalid/', true);
  assert.equal(shown()?.origin, 'https://other.invalid');
  contents.emit('did-fail-load', {}, -105, '', 'https://example.invalid/', true);
  assert.equal(shown(), undefined);
  assert.equal(routed.size, 0);
  assert.deepEqual(await request('https://other.invalid/data'), [false]);
  contents.emit('did-navigate');
  assert.equal(shown(), undefined);
  assert.equal(routed.size, 0);

  assert.deepEqual(await request('https://api.invalid:8443/data'), [false]);
  const again = shown()!;
  contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://page.invalid/' });
  const navigating = await request('https://page.invalid/', true);
  assert.ok(tab.certificate);
  assert.equal(policy.answer(again.id, true), true);
  assert.equal(reloads, 0);
  assert.deepEqual(navigating, []);
  assert.equal(muted.has(tab.id), false);
  assert.equal(shown(), undefined);
  assert.equal(policy.answer(again.id, true), false);
  const page = (): BrowserTab['certificate'] => tab.certificate;
  assert.equal(policy.answer(page()!.id, true), true);
  assert.deepEqual(navigating, [true]);
  contents.emit('did-navigate');
  assert.deepEqual(await request('https://api.invalid:8443/again'), [true]);
  assert.deepEqual(await request('https://api.invalid:8444/data'), [false]);
  assert.equal(policy.answer(shown()!.id, true), true);
  assert.equal(reloads, 1);
  assert.deepEqual(await request('https://api.invalid:8445/data'), [false]);
  assert.ok(shown());
  contents.emit('destroyed');
  assert.equal(shown(), undefined);
  assert.equal(routed.size, 0);
});
