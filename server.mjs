// Production server for SRVMANU03: serves the built app (dist/) and /api/fund.
// No dependencies. Node 24+ loads api/fund.ts directly (type stripping), the same handler Vite uses in dev.
//
// /api/fund responses are cached in memory for the time handle() sets in Vercel-CDN-Cache-Control
// (s-maxage + stale-while-revalidate), so FT.com is queried as little as on Vercel's edge.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from './api/fund.ts';

const PORT = Number(process.env.PORT) || 80;
const DIST = fileURLToPath(new URL('./dist/', import.meta.url));
const MAX_ENTRIES = 2000;
// Each uncached lookup costs several FT.com requests: cap new lookups per visitor so nobody can get the home IP blocked.
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 30; // new upstream lookups per visitor per minute (cache hits are free)
const RATE_WINDOW = 60_000;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

// ---- /api/fund with in-memory cache ------------------------------------------------------------
/** key → { status, body, fresh, stale } (timestamps in ms). Map order = LRU order. */
const cache = new Map();
/** key → Promise of the entry being fetched (concurrent misses share one upstream request). */
const inflight = new Map();

async function fetchEntry(url) {
  const res = await handle(url);
  const rule = res.headers.get('Vercel-CDN-Cache-Control') ?? '';
  const maxAge = Number(/s-maxage=(\d+)/.exec(rule)?.[1] ?? 0);
  const swr = Number(/stale-while-revalidate=(\d+)/.exec(rule)?.[1] ?? 0);
  const now = Date.now();
  return { status: res.status, body: await res.text(), fresh: now + maxAge * 1000, stale: now + (maxAge + swr) * 1000, cacheable: maxAge > 0 };
}

function refresh(key, url) {
  let p = inflight.get(key);
  if (!p) {
    p = fetchEntry(url)
      .then((e) => {
        if (e.cacheable) {
          cache.delete(key);
          cache.set(key, e);
          while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
        }
        return e;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

/** visitor → { count, reset } for the current window. */
const visitors = new Map();
/** Counts one new upstream lookup for this visitor; false when over the limit. */
function allow(visitor, now) {
  let v = visitors.get(visitor);
  if (!v || now >= v.reset) {
    if (visitors.size > 10_000) for (const [k, x] of visitors) if (now >= x.reset) visitors.delete(k);
    v = { count: 0, reset: now + RATE_WINDOW };
    visitors.set(visitor, v);
  }
  return ++v.count <= RATE_LIMIT;
}

async function api(url, req, res) {
  const key = url.pathname + url.search;
  const now = Date.now();
  let entry = cache.get(key);
  let state = 'HIT';
  if (entry && now < entry.fresh) {
    cache.delete(key); cache.set(key, entry); // LRU touch
  } else if (entry && now < entry.stale) {
    state = 'STALE';
    refresh(key, url).catch(() => {}); // serve stale now, revalidate in background
  } else {
    // Only Cloudflare reaches the container (no published ports), so CF-Connecting-IP is the real visitor.
    const visitor = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
    if (!inflight.has(key) && !allow(visitor, now)) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': String(Math.ceil((visitors.get(visitor).reset - now) / 1000)), ...SECURITY });
      return res.end(JSON.stringify({ error: 'Demasiadas consultas; prueba en un minuto' }));
    }
    state = 'MISS';
    entry = await refresh(key, url);
  }
  // The browser must not cache (the app throttles its own requests).
  res.writeHead(entry.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Cache': state, ...SECURITY });
  res.end(entry.body);
}

// ---- static files ------------------------------------------------------------------------------
async function file(path) {
  const full = normalize(join(DIST, path));
  if (!full.startsWith(DIST)) return null; // path traversal
  try {
    const s = await stat(full);
    return s.isFile() ? { full, body: await readFile(full) } : null;
  } catch {
    return null;
  }
}

async function serveStatic(url, res, head) {
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { path = '/'; }
  if (path.endsWith('/')) path += 'index.html';
  let f = await file(path);
  // SPA fallback: unknown routes without an extension get index.html; missing assets are a 404.
  if (!f && !extname(path)) f = await file('index.html');
  if (!f) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY });
    return res.end('No encontrado');
  }
  const type = TYPES[extname(f.full)] ?? 'application/octet-stream';
  // Hashed bundles never change; everything else (index.html, icons, manifest) is revalidated.
  const cacheControl = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': f.body.length, 'Cache-Control': cacheControl, ...SECURITY });
  res.end(head ? undefined : f.body);
}

// ---- server ------------------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', ...SECURITY });
      return res.end();
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/api/fund') return await api(url, req, res);
    return await serveStatic(url, res, req.method === 'HEAD');
  } catch (err) {
    console.error(req.url, err);
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY });
    res.end(JSON.stringify({ error: 'Error del servidor' }));
  }
});

server.listen(PORT, () => console.log(`Invertario escuchando en :${PORT}`));
// closeAllConnections: don't wait for idle keep-alive connections, so `docker stop` is instant.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
