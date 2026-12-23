// Tiny torrent-only Stremio engine for Render free tier (512MB RAM).
// The main Stremio server (settings, transcoding, cache, public link)
// lives on Vic's machine; this only fetches torrent streams, because
// Vic's network blocks peer connections and Render's doesn't.
//
// - Downloads the official Stremio server.js at build time (see package.json)
// - Runs it on 127.0.0.1:11470 with a small memory cap, no transcoding
// - Exposes ONLY torrent paths on $PORT behind a secret path:
//     /<TORRENT_SECRET>/<infoHash>/...   and   /<TORRENT_SECRET>/create
// - /healthz for Render health checks / wake-up pings
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = process.env.PORT || 10000;
const SECRET = process.env.TORRENT_SECRET || '';
if (!SECRET) { console.error('TORRENT_SECRET not set'); process.exit(1); }
fs.mkdirSync('/tmp/stremio-data', { recursive: true });

const engine = spawn(process.execPath, ['--max-old-space-size=256', 'server.js'], {
  env: {
    ...process.env,
    APP_PATH: '/tmp/stremio-data',
    NO_CORS: '1',
    CASTING_DISABLED: '1',
    FFMPEG_BIN: '/bin/false',   // no transcoding here, that's Vic's job
    FFPROBE_BIN: '/bin/false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
engine.stdout.on('data', d => process.stdout.write('[engine] ' + d));
engine.stderr.on('data', d => process.stderr.write('[engine] ' + d));
engine.on('exit', (code) => { console.error('engine exited', code); process.exit(code || 1); });

// Apply torrent settings tuned for 512MB RAM once the engine is up.
async function tune(attempt = 0) {
  try {
    const r = await fetch('http://127.0.0.1:11470/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cacheSize: 2147483648,          // 2GB ephemeral cache
        btMaxConnections: 100,          // fewer peers = less RAM
        btHandshakeTimeout: 15000,
        btRequestTimeout: 3000,
        btDownloadSpeedSoftLimit: 52428800,
        btDownloadSpeedHardLimit: 104857600,
        transcodeConcurrency: 1,
      }),
    });
    if (r.ok) return console.log('engine tuned');
    throw new Error('settings ' + r.status);
  } catch (e) {
    if (attempt < 30) setTimeout(() => tune(attempt + 1), 1000);
    else console.error('tune failed', e.message);
  }
}
tune();

const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const TORRENT_PATH = /^\/[a-fA-F0-9]{40}(\/|$)/;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  const prefix = '/' + SECRET;
  if (!url.pathname.startsWith(prefix + '/')) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  const path = url.pathname.slice(prefix.length) + url.search;
  const bare = url.pathname.slice(prefix.length);
  if (!TORRENT_PATH.test(bare) && bare !== '/create' && bare !== '/stats.json') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  const upReq = http.request({
    hostname: '127.0.0.1', port: 11470, path,
    method: req.method,
    headers: { ...req.headers, host: '127.0.0.1:11470' },
    agent,
  }, (upRes) => {
    res.writeHead(upRes.statusCode, {
      ...upRes.headers,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': '*',
    });
    upRes.pipe(res);
  });
  upReq.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('engine unavailable');
  });
  req.pipe(upReq);
});
server.headersTimeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 75000;
server.listen(PORT, () => console.log(`torrent engine proxy on :${PORT}`));
