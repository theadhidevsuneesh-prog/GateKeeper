// A small API gateway: routing, rate limits, caching, failover and metrics.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { TokenBucket, Cache, Breaker } from './policies.js';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];
const MAX_CACHED_BYTES = 1_000_000;

function cleanHeaders(headers) {
  const listed = String(headers.connection ?? '').split(',').map(h => h.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP_BY_HOP.includes(k) && !listed.includes(k)));
}

export function createGateway({ routes, timeoutMs = 5000, breaker } = {}, now = Date.now) {
  const cache = new Cache(500, now);
  const metrics = { requests: 0, cacheHits: 0, limited: 0, retries: 0, errors: 0, latencies: [] };
  const table = routes.map(r => ({
    ...r,
    limiter: r.rateLimit && new TokenBucket(r.rateLimit, now),
    targets: r.upstreams.map(url => ({ url: new URL(url), breaker: new Breaker(breaker, now), served: 0 })),
    next: 0,
  })).sort((a, b) => b.prefix.length - a.prefix.length);

  const history = new Map(); // second -> requests, for the dashboard chart
  function countRequest() {
    metrics.requests++;
    const second = Math.floor(now() / 1000);
    history.set(second, (history.get(second) ?? 0) + 1);
    history.delete(second - 61);
  }

  function pick(route, tried) {
    for (let i = 0; i < route.targets.length; i++) {
      const target = route.targets[route.next++ % route.targets.length];
      if (!tried.has(target) && target.breaker.acquire()) return target;
    }
    return null;
  }

  function send(target, req, res) {
    return new Promise((resolve, reject) => {
      const headers = cleanHeaders(req.headers);
      headers['x-forwarded-for'] = req.socket.remoteAddress; // never trust the client's value
      headers.host = target.url.host;
      const upstream = http.request({ host: target.url.hostname, port: target.url.port, path: req.url,
        method: req.method, headers, timeout: timeoutMs }, resolve);
      upstream.on('timeout', () => upstream.destroy(Object.assign(new Error('timeout'), { status: 504 })));
      upstream.on('error', reject);
      res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
      if (req.method === 'GET' || req.method === 'HEAD') upstream.end();
      else req.pipe(upstream);
    });
  }

  function reply(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  }

  async function handle(req, res) {
    const path = req.url.split('?')[0];
    const route = table.find(r => path === r.prefix || path.startsWith(r.prefix.replace(/\/?$/, '/')));
    if (!route) return reply(res, 404, { error: 'no route' });

    const wait = route.limiter?.take(req.socket.remoteAddress);
    if (wait) {
      metrics.limited++;
      return reply(res, 429, { error: 'rate limit exceeded' }, { 'retry-after': wait });
    }

    // Only anonymous GETs are shared between clients.
    const cacheable = route.cacheTtlMs && req.method === 'GET' &&
      !req.headers.authorization && !req.headers.cookie && !req.headers.range;
    const key = `${req.headers.host} ${req.url} ${req.headers['accept-encoding'] ?? ''} ${req.headers.accept ?? ''}`;
    const hit = cacheable && cache.get(key);
    if (hit) {
      metrics.cacheHits++;
      return res.writeHead(200, { ...hit.headers, 'x-cache': 'HIT' }).end(hit.body);
    }

    const retryable = req.method === 'GET' || req.method === 'HEAD';
    const tried = new Set();
    let failure = 503;
    for (let target; (target = pick(route, tried));) {
      tried.add(target);
      if (tried.size > 1) metrics.retries++;
      let response;
      try {
        response = await send(target, req, res);
      } catch (err) {
        if (res.destroyed) return target.breaker.release();
        target.breaker.failure();
        failure = err.status ?? 502;
        if (retryable) continue;
        break;
      }
      if ([502, 503, 504].includes(response.statusCode)) {
        target.breaker.failure();
        if (retryable && route.targets.some(t => !tried.has(t) && t.breaker.state !== 'open')) {
          response.resume();
          continue;
        }
      } else {
        target.breaker.success();
      }
      target.served++;
      return relay(response, res, cacheable && key, route.cacheTtlMs);
    }
    metrics.errors++;
    reply(res, failure, { error: 'upstream unavailable' });
  }

  function relay(response, res, key, ttl) {
    const headers = cleanHeaders(response.headers);
    const store = key && response.statusCode === 200 && !headers['set-cookie'] &&
      !/no-store|no-cache|private/.test(headers['cache-control'] ?? '') &&
      // the cache key covers only these request headers
      String(headers.vary ?? '').split(',').every(v => ['', 'accept', 'accept-encoding'].includes(v.trim().toLowerCase()));
    if (response.statusCode >= 500) metrics.errors++;
    res.writeHead(response.statusCode, store ? { ...headers, 'x-cache': 'MISS' } : headers);
    if (store) {
      const chunks = [];
      let size = 0;
      response.on('data', c => { size += c.length; if (size <= MAX_CACHED_BYTES) chunks.push(c); });
      response.on('end', () => {
        if (size <= MAX_CACHED_BYTES) cache.set(key, { headers, body: Buffer.concat(chunks) }, ttl);
      });
    }
    response.on('error', () => res.destroy());
    response.pipe(res);
  }

  const server = http.createServer((req, res) => {
    countRequest();
    const start = performance.now();
    res.on('finish', () => {
      metrics.latencies.push(performance.now() - start);
      if (metrics.latencies.length > 500) metrics.latencies.shift();
    });
    handle(req, res).catch(() => {
      metrics.errors++;
      if (res.headersSent) res.destroy();
      else reply(res, 500, { error: 'gateway error' });
    });
  });

  function stats() {
    const sorted = [...metrics.latencies].sort((a, b) => a - b);
    const percentile = p => Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0) * 10) / 10;
    const { latencies, ...counters } = metrics;
    const current = Math.floor(now() / 1000);
    return {
      rates: Array.from({ length: 60 }, (_, i) => history.get(current - 60 + i) ?? 0),
      ...counters, p50: percentile(0.5), p95: percentile(0.95),
      upstreams: table.flatMap(r => r.targets.map(t =>
        ({ route: r.prefix, url: t.url.origin, state: t.breaker.state, served: t.served }))),
    };
  }

  const page = readFileSync(new URL('./dashboard.html', import.meta.url));
  // Metrics live on their own port so they are never exposed through the gateway.
  const admin = http.createServer((req, res) => {
    if (req.url === '/stats') return reply(res, 200, stats());
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  });

  return { server, admin, stats };
}
