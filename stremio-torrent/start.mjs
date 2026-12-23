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
import https from 'node:https';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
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
    const r = await postJson('http://127.0.0.1:11470/settings', {
        cacheSize: 2147483648,          // 2GB ephemeral cache
        btMaxConnections: 100,          // fewer peers = less RAM
        btHandshakeTimeout: 15000,
        btRequestTimeout: 3000,
        btDownloadSpeedSoftLimit: 52428800,
        btDownloadSpeedHardLimit: 104857600,
        transcodeConcurrency: 1,
    });
    if (r >= 200 && r < 300) return console.log('engine tuned');
    throw new Error('settings ' + r);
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
  if (bare === '/diag') return diag(res);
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
function postJson(url, obj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(obj);
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(body);
  });
}
function httpsGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => { let n = 0; res.on('data', c => n += c.length); res.on('end', () => resolve({ status: res.statusCode, bytes: n })); })
      .on('error', reject);
  });
}
// Fixed-target network diagnostics (secret-gated): can this host do
// UDP tracker announces, TCP peer connects, HTTPS tracker announces?
async function diag(res) {
  const out = {};
  const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r('timeout'), ms))]);
  try { out.dns = await withTimeout(dns.lookup('tracker.opentrackr.org'), 5000); } catch (e) { out.dns = 'err ' + e.code; }
  out.udpTracker = await withTimeout(new Promise(resolve => {
    const sock = dgram.createSocket('udp4');
    const buf = Buffer.alloc(16);
    buf.writeUInt32BE(0x417, 0); buf.writeUInt32BE(0x27101980, 4);
    buf.writeUInt32BE(0, 8); buf.writeUInt32BE(0x12345678, 12);
    sock.on('message', m => { resolve('reply ' + m.length + ' bytes action=' + m.readUInt32BE(0)); sock.close(); });
    sock.on('error', e => { resolve('err ' + e.code); sock.close(); });
    sock.send(buf, 1337, 'tracker.opentrackr.org', e => { if (e) resolve('send err ' + e.code); });
  }), 6000);
  out.tcp = await withTimeout(new Promise(resolve => {
    const s = net.connect(80, 'example.com', () => { resolve('connected'); s.destroy(); });
    s.on('error', e => resolve('err ' + e.code));
  }), 6000);
  try {
    const ih = Buffer.from('08ada5a7a618a8f761ddb92c825b48f58773f804', 'hex');
    const q = new URLSearchParams({ peer_id: '-VIC0001-12345678901', port: '6881', uploaded: '0', downloaded: '0', left: '1000000', compact: '1', event: 'started' });
    const u = 'https://tracker.tamersunion.org:443/announce?info_hash=' +
      [...ih].map(b => '%' + b.toString(16).padStart(2, '0')).join('') + '&' + q;
    const r = await withTimeout(httpsGet(u), 8000);
    out.httpsTracker = typeof r === 'string' ? r : ('http ' + r.status + ' ' + r.bytes + ' bytes');
  } catch (e) { out.httpsTracker = 'err ' + e.message; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(out));
}
server.headersTimeout = 0;
server.requestTimeout = 0;
server.keepAliveTimeout = 75000;
server.listen(PORT, () => console.log(`torrent engine proxy on :${PORT}`));
