# GateKeeper

An API gateway built on Node's `http` module: routing, rate limiting, caching, failover with circuit breakers, and a live dashboard. No dependencies.

![GateKeeper dashboard](docs/screenshot.png)

## Run it

Needs Node 22 or newer.

```sh
npm run demo   # gateway :8080, dashboard :3000, three demo backends on :5001-5003
npm test
```

In the demo one backend fails every other 15 seconds, so you can watch its circuit open and recover.

## Configure it

```js
import { createGateway } from './src/gateway.js';

const { server, admin } = createGateway({
  timeoutMs: 5000,
  breaker: { threshold: 3, cooldownMs: 5000 },
  routes: [{
    prefix: '/catalog',
    upstreams: ['http://127.0.0.1:5001', 'http://127.0.0.1:5002'],
    cacheTtlMs: 3000,
    rateLimit: { capacity: 20, refillPerSec: 10 },
  }],
});
server.listen(8080);
admin.listen(3000, '127.0.0.1');
```

## Behaviour worth knowing

- Only `GET` and `HEAD` are retried on another upstream, so writes are never sent twice.
- Requests with cookies or `Authorization` are never served from the shared cache, and neither are responses marked `private`, `no-store`, `no-cache` or carrying cookies.
- The circuit opens after repeated failures, then lets one trial request through after the cooldown.
- The dashboard runs on a separate port with no authentication. Keep it private.

## Limits

HTTP upstreams only (no TLS or WebSockets). Rate limits are per client IP and held in memory, so they are per gateway instance. The gateway replaces `X-Forwarded-For`, so it assumes it is the first proxy. This is a learning project; use a hardened gateway in production.
