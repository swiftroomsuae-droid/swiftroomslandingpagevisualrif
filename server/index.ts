/**
 * Self-hosted server for the landing page (VPS / any Node 22.18+ host).
 *
 * On Vercel the platform does four jobs that this file takes over:
 *   1. Serves the built SPA from `dist/`.
 *   2. Applies the `headers` and `rewrites` from vercel.json — read from that
 *      file at startup, so vercel.json stays the single source of truth.
 *   3. Runs middleware.ts in front of every non-asset request.
 *   4. Runs the edge functions in api/ — they already use web-standard
 *      Request/Response, so they're called unchanged.
 *
 * Run with `npm start` after `npm run build`. Node strips the TypeScript types
 * natively, so there's no separate compile step. Listens on 127.0.0.1 only;
 * put Apache/Nginx in front for TLS.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import middleware, { config as middlewareConfig } from '../middleware.ts';
import lead from '../api/lead.ts';
import reviews from '../api/reviews.ts';
import cspReport from '../api/csp-report.ts';
import leadSource from '../api/lead-source.ts';
import whatsappClick from '../api/whatsapp-click.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';

const API: Record<string, (request: Request) => Promise<Response>> = {
  '/api/lead': lead,
  '/api/reviews': reviews,
  '/api/csp-report': cspReport,
  '/api/lead-source': leadSource,
  '/api/whatsapp-click': whatsappClick,
};

type HeaderRule = { source: string; headers: { key: string; value: string }[] };
type RewriteRule = { source: string; destination: string };

// vercel.json `source` patterns here are plain regex groups ("/(.*)",
// "/assets/(.*)", "/(.*)\\.(js|css|…)"), so they compile directly.
const toRegExp = (source: string) => new RegExp(`^${source}$`);

const vercel = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8')) as {
  headers?: HeaderRule[];
  rewrites?: RewriteRule[];
};
const headerRules = (vercel.headers ?? []).map((r) => ({ re: toRegExp(r.source), headers: r.headers }));
const rewriteRules = (vercel.rewrites ?? []).map((r) => ({ re: toRegExp(r.source), destination: r.destination }));
const middlewareMatcher = new RegExp(`^${middlewareConfig.matcher}$`);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.webmanifest': 'application/manifest+json',
};

/** vercel.json header rules for a path — every matching rule applies, later ones win. */
function configuredHeaders(pathname: string): Headers {
  const headers = new Headers();
  for (const rule of headerRules) {
    if (rule.re.test(pathname)) for (const h of rule.headers) headers.set(h.key, h.value);
  }
  return headers;
}

/** Resolve a URL path to a file inside dist/, or null. Blocks path traversal. */
async function resolveFile(pathname: string): Promise<string | null> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const candidates = decoded.endsWith('/') ? [join(decoded, 'index.html')] : [decoded, join(decoded, 'index.html')];
  for (const candidate of candidates) {
    const file = normalize(join(DIST, candidate));
    if (file !== DIST && !file.startsWith(DIST + sep)) return null;
    try {
      if ((await stat(file)).isFile()) return file;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

async function serveStatic(request: Request, pathname: string): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }

  const rewrite = rewriteRules.find((r) => r.re.test(pathname));
  const file = await resolveFile(rewrite ? rewrite.destination : pathname);
  const headers = configuredHeaders(pathname);

  if (!file) {
    const notFound = await resolveFile('/404.html');
    headers.set('content-type', notFound ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
    headers.set('cache-control', 'no-store');
    const body = notFound && request.method === 'GET' ? (Readable.toWeb(createReadStream(notFound)) as ReadableStream) : null;
    return new Response(body ?? (request.method === 'GET' ? 'Not Found' : null), { status: 404, headers });
  }

  const info = await stat(file);
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  headers.set('content-type', MIME[extname(file).toLowerCase()] ?? 'application/octet-stream');
  headers.set('etag', etag);
  headers.set('last-modified', info.mtime.toUTCString());
  if (!headers.has('cache-control')) headers.set('cache-control', 'public, max-age=0, must-revalidate');

  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set('content-length', String(info.size));
  const body = request.method === 'HEAD' ? null : (Readable.toWeb(createReadStream(file)) as ReadableStream);
  return new Response(body, { status: 200, headers });
}

async function route(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);

  // Middleware first, exactly where Vercel runs it. `next()` from
  // @vercel/edge returns a marker response carrying the headers to add.
  let extraHeaders: Headers | null = null;
  if (middlewareMatcher.test(pathname)) {
    const result = middleware(request);
    if (!result.headers.has('x-middleware-next')) return result;
    extraHeaders = result.headers;
  }

  const handler = API[pathname];
  const response = handler ? await handler(request) : await serveStatic(request, pathname);

  // vercel.json headers cover API routes too; a function's own headers win.
  if (handler) {
    for (const [key, value] of configuredHeaders(pathname)) {
      if (!response.headers.has(key)) response.headers.set(key, value);
    }
  }

  if (extraHeaders) {
    for (const [key, value] of extraHeaders) {
      if (key !== 'x-middleware-next') response.headers.set(key, value);
    }
  }
  return response;
}

/** Node request → web Request, trusting the proxy's forwarded proto/host. */
function toRequest(req: IncomingMessage): Request {
  const proto = String(req.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim();
  const host = req.headers.host ?? `${HOST}:${PORT}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else if (value !== undefined) headers.set(key, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`${proto}://${host}${req.url ?? '/'}`, {
    method: req.method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    // Required by Node's fetch when streaming a request body.
    ...(hasBody ? { duplex: 'half' } : {}),
  } as RequestInit);
}

async function send(response: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

createServer(async (req, res) => {
  try {
    await send(await route(toRequest(req)), res);
  } catch (err) {
    console.error('[server] unhandled error:', err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Internal Server Error');
  }
}).listen(PORT, HOST, () => {
  console.log(`[server] landing page on http://${HOST}:${PORT}`);
});
