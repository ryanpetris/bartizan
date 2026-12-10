import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve, sep, extname } from 'node:path';
import { homedir } from 'node:os';
import { isIP } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { createBackend } from '../backend/app';
import { dispatch, maxRequestBytes } from '../transport';
import { bindAddress, confirmRemote, serverOptions, isLoopback } from './options';

export async function serve(args: string[], dataDirectory?: string) {
  const options = serverOptions(args);
  if (options.help) { console.log('Usage: bartizan serve [--host ADDRESS] [--port PORT] [--config FILE] [--allow-remote]'); return; }
  const address = await bindAddress(options.host);
  await confirmRemote(options.host, address, options.allowRemote);
  const directory = dataDirectory ?? process.env.BARTIZAN_DATA_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'bartizan');
  const clients = new WebSocketServer({ noServer: true, maxPayload: maxRequestBytes, perMessageDeflate: false });
  const owners = new WeakMap<WebSocket, string>();
  const limit = 8 * 1024 * 1024;
  // A client far behind, on output still to be sent or output it has yet to process, reconnects to the live output.
  const send = (socket: WebSocket, message: unknown) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > limit || backend.behind(owners.get(socket)!, limit)) { socket.close(1013, 'Client is too slow'); return; }
    socket.send(JSON.stringify(message));
  };
  const backend = await createBackend({
    file: resolve(options.config ?? join(directory, 'config.yaml')), directory, helper: join(__dirname, 'askpass.cjs'),
    capabilities: { embeddedBrowser: false, nativeFilePicker: false, externalBrowser: false, vnc: false },
    send: event => { for (const socket of clients.clients) send(socket, { event }); },
  });
  const allowedHost = (host: string | undefined) => {
    if (!isLoopback(address)) return true;
    try { const name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, ''); return name === 'localhost' || isLoopback(name); }
    catch { return false; }
  };
  const renderer = resolve(__dirname, '../renderer');
  const mime: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain' };
  const server = createServer(async (request, response) => {
    try {
      if (!allowedHost(request.headers.host)) { response.writeHead(403).end(); return; }
      if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405).end(); return; }
      const path = decodeURIComponent(new URL(request.url!, 'http://localhost').pathname);
      const file = resolve(renderer, '.' + (path === '/' ? '/index.html' : path));
      if (!file.startsWith(renderer + sep) || !mime[extname(file)]) { response.writeHead(404).end(); return; }
      let body = await readFile(file);
      if (extname(file) === '.html') body = Buffer.from(body.toString().replace("connect-src 'none'", "connect-src 'self' ws: wss:"));
      response.writeHead(200, { 'Content-Type': mime[extname(file)], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch { response.writeHead(404).end(); }
  });
  server.on('upgrade', (request, socket, head) => {
    // Same-origin checks prevent other websites from driving a local server; they are not authentication.
    let origin: URL;
    try { origin = new URL(request.headers.origin ?? ''); } catch { socket.destroy(); return; }
    // A page names itself, so its profile draft survives a reconnect.
    const id = /^\/socket\?client=([0-9a-f]{32})$/.exec(request.url ?? '')?.[1];
    if (!id || !allowedHost(request.headers.host) || !['http:', 'https:'].includes(origin.protocol) || origin.host !== request.headers.host) { socket.destroy(); return; }
    clients.handleUpgrade(request, socket, head, client => clients.emit('connection', client, id));
  });
  // A client that stops answering pings has gone without closing its socket; dropping it lets terminals it held back run.
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const socket of clients.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, 30000).unref();
  /** Open sockets of each page. A page whose last socket closes keeps its profile draft for a while, in case it reconnects. */
  const sockets = new Map<string, number>();
  const releases = new Map<string, NodeJS.Timeout>();
  clients.on('connection', (socket: WebSocket, id: string) => {
    owners.set(socket, id);
    sockets.set(id, (sockets.get(id) ?? 0) + 1);
    clearTimeout(releases.get(id)); releases.delete(id);
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
    backend.attach(id);
    for (const event of backend.snapshot()) send(socket, { event });
    socket.on('message', (data, binary) => {
      if (binary) { socket.close(1003, 'Expected JSON'); return; }
      void (async () => {
        try {
          const response = await dispatch(JSON.parse(data.toString()), (method, args) => method === 'graphics' ? undefined : backend.request(method, args, id));
          send(socket, response);
        } catch { socket.close(1008, 'Invalid request'); }
      })();
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      const open = sockets.get(id)! - 1;
      if (open) sockets.set(id, open);
      else {
        sockets.delete(id); backend.detach(id);
        releases.set(id, setTimeout(() => { releases.delete(id); backend.release(id); }, 10 * 60 * 1000).unref());
      }
    });
  });
  let stopped = false;
  let finished!: () => void;
  const done = new Promise<void>(resolve => { finished = resolve; });
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    for (const socket of clients.clients) socket.terminate();
    clients.close(); server.close();
    try { await backend.close(); } finally { finished(); }
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port, address, resolve); });
    const bound = server.address() as import('node:net').AddressInfo;
    console.log(`Bartizan listening on http://${address.includes(':') ? `[${address}]` : address}:${bound.port}`);
  } catch (error) { await stop(); throw error; }
  await done;
}
