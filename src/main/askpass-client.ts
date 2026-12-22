import { connect } from 'node:net';

export async function askpass(prompt: string, hint: string, hostKey?: string) {
  const socket = connect(process.env.BARTIZAN_SOCKET!);
  socket.setEncoding('utf8');
  socket.write(JSON.stringify({ token: process.env.BARTIZAN_TOKEN, prompt, hint, hostKey }) + '\n');
  let data = '';
  for await (const chunk of socket) data += chunk;
  const { value } = JSON.parse(data);
  if (typeof value !== 'string') throw new Error('Cancelled');
  return value;
}
