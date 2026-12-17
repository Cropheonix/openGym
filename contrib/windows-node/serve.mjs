/* openGym without Docker: one Node process that serves the web app and runs the API.
 *
 * Does what the two containers of docker-compose.yml do — nginx (web) and api — on a machine
 * that has Node but no Docker:
 *   1. serves the static build in frontend/dist (the app routes behind the hash)
 *   2. maps /exercise-media/ onto catalogue/media (the exercise stills and clips, not copied)
 *   3. proxies /api to the API on 127.0.0.1:<PORT>, streaming, so an upload never touches the disk
 *   4. starts that API as a child process with the settings from .env, and stops it on the way out
 *
 * Usage: node serve.mjs [repo-dir] [env-file]
 *   Without arguments the checkout is found by walking up from this file, so the script runs
 *   from contrib/windows-node/ inside it and from a folder that holds one. The settings are
 *   read from <repo>/.env (copy .env.example there first); see README.md next to this file.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── where the checkout is ──────────────────────────────────────────────────
const isRepo = dir => !!dir && fs.existsSync(path.join(dir, 'api', 'server.js')) && fs.existsSync(path.join(dir, 'frontend', 'package.json'));
function findRepo() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  for (let dir = HERE, up = 0; dir && up < 4; dir = path.dirname(dir), up++) if (isRepo(dir)) return dir;
  // A checkout that sits next to this script, whatever else is in that folder.
  const beside = path.join(HERE, 'openGym');
  return isRepo(beside) ? beside : null;
}
const ROOT = findRepo();
if (!ROOT) {
  console.error('serve.mjs: could not find the openGym checkout. Pass its directory: node serve.mjs <repo-dir>');
  process.exit(2);
}
const ENV_FILE = process.argv[3] ? path.resolve(process.argv[3]) : path.join(ROOT, '.env');
const DIST = path.join(ROOT, 'frontend', 'dist');
const MEDIA = path.join(ROOT, 'catalogue', 'media');
const API_DIR = path.join(ROOT, 'api');

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error(`serve.mjs: ${DIST} has no build. Run this first:\n  cd frontend && npm ci --ignore-scripts && npm run build`);
  process.exit(2);
}

// ── settings from the env file ─────────────────────────────────────────────
// KEY=value per line, # comments, optional quotes around the value (the way .env.example
// writes CF_CONNECTING_IP). Nothing is read from the process environment: the file is the
// whole configuration, as it is under docker compose.
function loadEnv(file) {
  const env = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no file: the API's own defaults apply */ }
  return env;
}
const env = loadEnv(ENV_FILE);
const WEB_PORT = parseInt(env.WEB_PORT || '8080', 10);
const API_PORT = parseInt(env.PORT || '3000', 10);
// A relative DATA_DIR is taken from the checkout's root (compose mounts ./data at /data).
const DATA_DIR = path.isAbsolute(env.DATA_DIR || '')
  ? env.DATA_DIR : path.join(ROOT, env.DATA_DIR || 'data');

// ── the API as a child process ─────────────────────────────────────────────
const apiEnv = {
  ...process.env,
  ...env,
  PORT: String(API_PORT),
  DATA_DIR,                       // absolute, whatever the file says
  TRUST_PROXY: env.TRUST_PROXY || '1',
};
// api/server.js calls listen(PORT) with no host and so binds every interface. In the compose
// stack that port is never published; api-loopback.mjs keeps it to 127.0.0.1 here, so the API is
// reached through the proxy below and nowhere else — which is what TRUST_PROXY assumes.
const api = spawn(process.execPath, ['--import', pathToFileURL(path.join(HERE, 'api-loopback.mjs')).href, 'server.js'], {
  cwd: API_DIR, env: apiEnv, stdio: ['ignore', 'inherit', 'inherit'],
});
api.on('exit', code => {
  console.log(`[api] exited (code ${code})`);
  if (code !== 0 && code !== null) process.exit(code);
});
// However this process ends, the API does not outlive it holding the port and the data folder.
process.on('exit', () => { if (api.exitCode === null) api.kill(); });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { api.kill(); process.exit(0); });
}

// ── static files ───────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json', '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8', '.wasm': 'application/wasm',
};

// The same caching as web/nginx.conf.template: a hashed build asset never changes, an image or
// font neither, and the shell is revalidated every time so an update shows up at once.
function cacheHeader(p) {
  if (/[/\\]assets[/\\][^/\\]+-[A-Za-z0-9_-]+\.(js|css)$/.test(p)) return 'public, max-age=31536000, immutable';
  if (/\.(png|jpg|jpeg|gif|ico|svg|woff|woff2|webp|avif|mp4)$/.test(p)) return 'public, max-age=2592000, immutable';
  return 'no-cache, must-revalidate';
}

function serveFile(res, filePath, status = 200) {
  const stream = fs.createReadStream(filePath);
  stream.on('open', () => {
    const headers = {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': cacheHeader(filePath),
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    };
    // The exercise media is licensed for openGym: another site may not show it.
    if (filePath.startsWith(MEDIA)) headers['Cross-Origin-Resource-Policy'] = 'same-origin';
    res.writeHead(status, headers);
    stream.pipe(res);
  });
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });
}

// ── /api → the API, request and answer streamed unchanged ──────────────────
function proxyApi(req, res) {
  const upstream = http.request({
    host: '127.0.0.1', port: API_PORT,
    path: req.url, method: req.method,
    headers: {
      ...req.headers,
      host: `127.0.0.1:${API_PORT}`,
      // Overwritten, not appended to, so a client cannot choose the address the API's
      // throttles and activity log see (nginx's $remote_addr in the template).
      'x-forwarded-for': req.socket.remoteAddress || '',
      'x-forwarded-proto': 'http',
      'x-real-ip': req.socket.remoteAddress || '',
    },
  }, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', e => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'API unreachable, is it running?', detail: String(e) }));
    } else { res.destroy(); }
  });
  req.pipe(upstream);
}

// ── routing ────────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

  if (urlPath === '/api' || urlPath.startsWith('/api/')) return proxyApi(req, res);

  if (urlPath === '/exercise-media' || urlPath.startsWith('/exercise-media/')) {
    const file = path.normalize(path.join(MEDIA, urlPath.slice('/exercise-media/'.length)));
    if (!file.startsWith(MEDIA) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not Found');
    }
    return serveFile(res, file);
  }

  // The app routes behind the hash, so a path is never a screen: anything that is not a file
  // sends the browser to the root (nginx's @root).
  const candidate = path.normalize(path.join(DIST, urlPath === '/' ? 'index.html' : urlPath));
  if (candidate.startsWith(DIST) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return serveFile(res, candidate);
  }
  if (urlPath !== '/') {
    res.writeHead(302, { Location: '/' }); return res.end();
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not Found');
});

server.listen(WEB_PORT, () => {
  console.log('--------------------------------------------------------');
  console.log(`[web]  http://localhost:${WEB_PORT}`);
  if (/^https?:\/\//i.test(env.ORIGIN || '')) console.log(`[web]  ${env.ORIGIN}   (ORIGIN: phones and other devices)`);
  console.log(`[api]  127.0.0.1:${API_PORT}  (through the /api proxy above, nowhere else)`);
  console.log(`[data] ${DATA_DIR}`);
  console.log('--------------------------------------------------------');
});
