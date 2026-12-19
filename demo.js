// Three backends (one unreliable), the gateway, and some traffic to watch.
import http from 'node:http';
import { createGateway } from './src/gateway.js';

const backend = (port, broken = () => false) => http.createServer((req, res) => {
  setTimeout(() => {
    if (broken()) return res.writeHead(503).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ port, path: req.url }));
  }, 5 + Math.random() * 30);
}).listen(port, '127.0.0.1');

backend(5001);
backend(5002);
backend(5003, () => Math.floor(Date.now() / 15_000) % 2 === 0); // down every other 15 seconds

const { server, admin } = createGateway({
  breaker: { threshold: 3, cooldownMs: 5000 },
  routes: [
    { prefix: '/users', upstreams: ['http://127.0.0.1:5001', 'http://127.0.0.1:5002', 'http://127.0.0.1:5003'] },
    { prefix: '/catalog', upstreams: ['http://127.0.0.1:5002'], cacheTtlMs: 3000 },
    { prefix: '/search', upstreams: ['http://127.0.0.1:5001'], rateLimit: { capacity: 10, refillPerSec: 5 } },
  ],
});
server.listen(8080, '127.0.0.1', () => console.log('gateway:   http://localhost:8080'));
const port = Number(process.env.PORT ?? 3000);
admin.listen(port, '127.0.0.1', () => console.log(`dashboard: http://localhost:${port}`));

const paths = ['/users/1', '/users/2', '/catalog', '/search?q=a', '/search?q=b'];
setInterval(() => {
  const path = paths[Math.floor(Math.random() * paths.length)];
  fetch(`http://127.0.0.1:8080${path}`).then(r => r.arrayBuffer()).catch(() => {});
}, 30);
