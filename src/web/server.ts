import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, posix, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import serveStatic from 'serve-static';
import { WebSocketServer, WebSocket } from 'ws';
import { createBackend } from '../backend/app';
import { dispatch, type Message } from '../transport';
import { bindAddress, confirmRemote, serverOptions, isLoopback } from './options';

export async function serve(args: string[], dataDirectory?: string) {
  const options = serverOptions(args);
  if (options.help) { console.log('Usage: bartizan serve [--host ADDRESS] [--port PORT] [--config DIR] [--allow-remote]'); return; }
  const address = await bindAddress(options.host);
  await confirmRemote(options.host, address, options.allowRemote);
  const directory = dataDirectory ?? process.env.BARTIZAN_DATA_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'bartizan');
  const renderer = resolve(__dirname, '../renderer');
  const index = Buffer.from((await readFile(join(renderer, 'index.html'), 'utf8')).replace("connect-src 'none'", "connect-src 'self' ws: wss:"));
  const notices = join(renderer, 'licenses') + sep;
  const assets = serveStatic(renderer, {
    index: false, redirect: false, cacheControl: false,
    // ASAR stats provide file sizes but not reliable modification times.
    etag: false, lastModified: false,
    setHeaders(response, file) {
      if (file.startsWith(notices)) response.setHeader('Content-Type', 'text/plain; charset=UTF-8');
    },
  });
  const clients = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const owners = new WeakMap<WebSocket, string>();
  const limit = 8 * 1024 * 1024;
  // A client far behind, on output still to be sent or output it has yet to process, reconnects to the live output.
  const send = (socket: WebSocket, message: Message) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const event = 'event' in message ? message.event : undefined;
    if (socket.bufferedAmount > limit || (event?.type === 'data' && backend.behind(owners.get(socket)!, event.id, limit))) { socket.close(1013, 'Client is too slow'); return; }
    socket.send(JSON.stringify(message));
  };
  const backend = await createBackend({
    config: options.config ?? resolve(directory),
    capabilities: { embeddedBrowser: false, localFiles: false, externalBrowser: false, vnc: false },
    send: event => { for (const socket of clients.clients) send(socket, { event }); },
  });
  const allowedHost = (host: string | undefined) => {
    if (!isLoopback(address)) return true;
    try { const name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, ''); return name === 'localhost' || isLoopback(name); }
    catch { return false; }
  };
  const server = createServer((request, response) => {
    if (!allowedHost(request.headers.host)) { response.writeHead(403).end(); return; }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-cache');
    let path: string;
    try {
      path = posix.resolve('/', decodeURIComponent(new URL(request.url!, 'http://localhost').pathname));
    } catch { response.writeHead(404).end(); return; }
    if (path === '/' || path.toLowerCase() === '/index.html') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8', 'Content-Length': index.length });
      response.end(request.method === 'HEAD' ? undefined : index);
      return;
    }
    assets(request, response, error => {
      if (response.headersSent) response.destroy(error);
      else response.writeHead(error?.statusCode ?? 404, { 'Content-Length': 0 }).end();
    });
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
    let upload: import('../transport').Request | undefined;
    socket.on('message', (data, binary) => {
      if (binary !== !!upload) { socket.close(1003, 'Unexpected frame'); return; }
      void (async () => {
        try {
          const request = upload ?? JSON.parse(data.toString());
          if (upload) {
            upload = undefined;
            request.args[1].data = data;
          } else if (request?.method === 'file' && request.args?.[1]?.action === 'write') {
            upload = request;
            return;
          }
          const response = await dispatch(request, (method, args) => method === 'graphics' ? undefined : backend.request(method, args, id));
          if (response.result instanceof Uint8Array) {
            if (socket.readyState !== WebSocket.OPEN) return;
            socket.send(JSON.stringify({ id: response.id, binary: true }));
            socket.send(response.result);
          } else send(socket, response);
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
