import assert from 'node:assert/strict';

export async function checkWebAssets(url) {
  const fetchFile = async (path, type) => {
    const response = await fetch(url + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type, path);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(response.headers.get('cache-control'), 'no-cache', path);
    const bytes = Buffer.from(await response.arrayBuffer());
    const head = await fetch(url + path, { method: 'HEAD' });
    assert.equal(head.status, 200, path);
    assert.equal(head.headers.get('content-type'), response.headers.get('content-type'), path);
    assert.equal(head.headers.get('content-length'), String(bytes.length), path);
    assert.equal(await head.text(), '', path);
    return bytes;
  };
  const html = (await fetchFile('/', 'text/html')).toString();
  assert.match(html, /script-src 'self';/);
  assert.match(html, /connect-src 'self' ws: wss:/);
  for (const path of ['/index.html', '/Index.html', '/%69ndex.html', '/assets%2F..%2Findex.html']) {
    assert.equal((await fetchFile(path, 'text/html')).toString(), html);
  }
  const assets = [...html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)].map(match => match[1]);
  assert.ok(assets.some(asset => asset.endsWith('.js')) && assets.some(asset => asset.endsWith('.css')));
  for (const asset of assets) {
    const response = await fetch(`${url}/${asset}`);
    await response.arrayBuffer();
    assert.equal(response.status, 200, asset);
  }
  assert.equal((await fetchFile('/fonts/inter.woff2', 'font/woff2')).subarray(0, 4).toString(), 'wOF2');
  assert.equal((await fetchFile('/fonts/jetbrains-mono.ttf', 'font/ttf')).readUInt32BE(), 0x00010000);
  assert.match((await fetchFile('/licenses/novnc/SOURCE', 'text/plain')).toString(), /^noVNC \d/);
  for (const path of ['/licenses/novnc/AUTHORS', '/licenses/novnc/vendor/pako/LICENSE']) {
    assert.match((await fetchFile(path, 'text/plain')).toString(), /\S/, path);
  }
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
}
