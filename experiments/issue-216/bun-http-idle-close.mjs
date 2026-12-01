// Does an idle keep-alive socket of node:http close on shutdown, under Node and Bun?
// node experiments/issue-216/bun-http-idle-close.mjs; bun experiments/issue-216/bun-http-idle-close.mjs
import { createServer } from 'node:http';
import { connect } from 'node:net';

const server = createServer((_, res) => res.end('ok'));
let connections = 0;
server.on('connection', () => (connections += 1));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const idle = connect(server.address().port, '127.0.0.1');
await new Promise((r) => idle.on('connect', r));
await new Promise((r) => setTimeout(r, 20));
console.log(
  'connection events',
  connections,
  'closeAllConnections',
  typeof server.closeAllConnections,
);
const closed = new Promise((r) => idle.on('close', () => r('closed')));
server.close();
server.closeAllConnections?.();
console.log(
  await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 1000))]),
);
idle.destroy();
