// After one keep-alive request, can shutdown close the socket under Node and Bun?
// node experiments/issue-216/bun-http-keepalive-close.mjs [all|track]; bun ... [all|track]
import { createServer } from 'node:http';
import { connect } from 'node:net';

const how = process.argv[2] ?? 'track';
const server = createServer((_, res) => res.end('ok'));
const sockets = new Set();
server.on('connection', (s) => sockets.add(s));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const idle = connect(server.address().port, '127.0.0.1');
await new Promise((r) => idle.on('connect', r));
idle.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
await new Promise((r) => idle.once('data', r));
console.log(how, 'tracked sockets', sockets.size);
const closed = new Promise((r) => idle.on('close', () => r('closed')));
server.close();
if (how === 'all') server.closeAllConnections();
else for (const s of sockets) s.destroy();
console.log(
  await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 1000))]),
);
idle.destroy();
