import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<title>Remote container</title><h1>Remote container</h1><script>document.cookie="container=remote; SameSite=Lax"</script>');
});
new WebSocketServer({ server }).on('connection', socket => {
  socket.on('error', () => {});
  socket.send('remote-websocket');
});
server.listen(8080, '127.0.0.1');
