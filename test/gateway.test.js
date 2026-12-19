import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { TokenBucket, Cache, Breaker } from '../src/policies.js';
import { createGateway } from '../src/gateway.js';

const clock = (t = 0) => Object.assign(() => t, { add: ms => { t += ms; } });

test('token bucket refills over time', () => {
  const now = clock(), b = new TokenBucket({ capacity: 2, refillPerSec: 1 }, now);
  assert.deepEqual([b.take('a'), b.take('a'), b.take('a'), b.take('b')], [0, 0, 1, 0]);
  now.add(1000);
  assert.equal(b.take('a'), 0);
});

test('cache expires and evicts the least recently used', () => {
  const now = clock(), c = new Cache(2, now);
  c.set('a', 1, 100); c.set('b', 2, 100);
  c.get('a');
  c.set('c', 3, 100);
  assert.deepEqual([c.get('a'), c.get('b'), c.get('c')], [1, null, 3]);
  now.add(100);
  assert.equal(c.get('a'), null);
});

test('breaker opens, allows one trial, then closes', () => {
  const now = clock(), b = new Breaker({ threshold: 2, cooldownMs: 100 }, now);
  b.failure(); b.failure();
  assert.equal(b.state, 'open');
  assert.equal(b.acquire(), false);
  now.add(100);
  assert.equal(b.acquire(), true);
  assert.equal(b.acquire(), false);
  b.success();
  assert.equal(b.state, 'closed');
});

const listen = async server => {
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return `http://127.0.0.1:${server.address().port}`;
};

async function setup(t, route, options = {}) {
  const hits = { good: 0, bad: 0 };
  const good = http.createServer(async (req, res) => {
    hits.good++;
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/api/private') res.setHeader('cache-control', 'private');
    if (req.url === '/api/lang') res.setHeader('vary', 'accept-language');
    if (req.url === '/api/slow') return;
    res.end(`${req.method} ${req.url} ${body}`);
  });
  const bad = http.createServer((req, res) => { hits.bad++; res.writeHead(503).end(); });
  const urls = { good: await listen(good), bad: await listen(bad) };
  const gateway = createGateway({ ...options, routes: [{ prefix: '/api', ...route(urls) }] });
  const base = await listen(gateway.server);
  t.after(() => [good, bad, gateway.server].forEach(s => { s.closeAllConnections(); s.close(); }));
  return { base, hits, gateway };
}

test('fails over to a healthy upstream and stops calling the broken one', async t => {
  const { base, hits, gateway } = await setup(t, u => ({ upstreams: [u.bad, u.good] }));
  for (let i = 0; i < 10; i++) assert.equal((await fetch(`${base}/api/x`)).status, 200);
  assert.equal(hits.bad, 3);
  assert.equal(gateway.stats().upstreams[0].state, 'open');
});

test('does not replay a POST', async t => {
  const { base, hits } = await setup(t, u => ({ upstreams: [u.bad, u.good] }));
  assert.equal((await fetch(`${base}/api/x`, { method: 'POST', body: 'a' })).status, 503);
  assert.equal(hits.good, 0);
  assert.equal(await (await fetch(`${base}/api/x`, { method: 'POST', body: 'b' })).text(), 'POST /api/x b');
});

test('caches anonymous GETs only', async t => {
  const { base, hits } = await setup(t, u => ({ upstreams: [u.good], cacheTtlMs: 10_000 }));
  const get = async (path, headers) => {
    const res = await fetch(base + path, { headers });
    await res.text();
    return res.headers.get('x-cache');
  };
  assert.equal(await get('/api/a'), 'MISS');
  assert.equal(await get('/api/a'), 'HIT');
  assert.equal(await get('/api/a', { authorization: 'Bearer x' }), null);
  await get('/api/private');
  await get('/api/private');
  assert.equal(await get('/api/lang'), null);
  assert.equal(await get('/api/lang'), null);
  assert.equal(hits.good, 6);
});

test('limits, routes by whole segments and times out', async t => {
  const { base } = await setup(t, u => ({ upstreams: [u.good], rateLimit: { capacity: 2, refillPerSec: 0.01 } }),
    { timeoutMs: 100 });
  assert.equal((await fetch(`${base}/apix`)).status, 404);
  assert.equal((await fetch(`${base}/api/slow`)).status, 504);
  assert.equal((await fetch(`${base}/api/ok`)).status, 200);
  const limited = await fetch(`${base}/api/ok`);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});
