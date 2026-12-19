// PushBox - self-hosted Pushbullet-style server
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const TOKEN = process.env.AUTH_TOKEN || '';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_FILE_MB = parseInt(process.env.MAX_FILE_MB || '100', 10);
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || '0', 10); // 0 = keep forever
const FILES = path.join(DATA, 'files');
fs.mkdirSync(FILES, { recursive: true });

if (!TOKEN || TOKEN.length < 8) {
  console.error('AUTH_TOKEN env var is required (min 8 chars).');
  process.exit(1);
}

// ---------- tiny JSON store ----------
const DB = path.join(DATA, 'db.json');
let db = { seq: 0, pushes: [], devices: [] };
try { db = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB);
  }, 200);
}
function purge() {
  if (!RETENTION_DAYS) return;
  const cutoff = Date.now() - RETENTION_DAYS * 864e5;
  const keep = [];
  for (const p of db.pushes) {
    if (p.created < cutoff) removeFile(p); else keep.push(p);
  }
  db.pushes = keep; save();
}
function removeFile(p) {
  if (p.file && p.file.id) fs.unlink(path.join(FILES, p.file.id), () => {});
}
setInterval(purge, 3600e3); purge();

// ---------- app ----------
const app = express();
app.disable('x-powered-by');

function safeEq(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function authed(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : (req.query.token || '');
  return !!t && safeEq(String(t), TOKEN);
}
function auth(req, res, next) {
  if (authed(req)) return next();
  res.status(401).json({ error: 'unauthorized' });
}
// CORS so the browser extension can call from any origin (token-protected)
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const clients = new Set();
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(s);
}

app.get('/api/ping', auth, (req, res) => res.json({ ok: true, maxFileMB: MAX_FILE_MB }));

// devices
app.get('/api/devices', auth, (req, res) => res.json(db.devices));
app.post('/api/devices', auth, express.json(), (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'name required' });
  let d = db.devices.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!d) {
    d = { id: crypto.randomUUID(), name, type: String(req.body.type || 'other').slice(0, 20), created: Date.now() };
    db.devices.push(d);
  }
  d.lastSeen = Date.now();
  save(); broadcast({ event: 'devices', devices: db.devices });
  res.json(d);
});
app.delete('/api/devices/:id', auth, (req, res) => {
  db.devices = db.devices.filter(d => d.id !== req.params.id);
  save(); broadcast({ event: 'devices', devices: db.devices });
  res.json({ ok: true });
});

// pushes
const extOf = p => (p.file && p.file.name && p.file.name.includes('.')) ? p.file.name.split('.').pop().toLowerCase() : '';
function visibleTo(p, me) { return !me || !p.target || p.target === me || p.source === me; }
// search/filter: q, type(note|link|file|image), ext, source, me, from, to (ms), sort(asc|desc), limit
app.get('/api/search', auth, (req, res) => {
  const { q = '', type = '', ext = '', source = '', me = '', sort = 'desc' } = req.query;
  const from = parseInt(req.query.from || '0', 10), to = parseInt(req.query.to || '0', 10);
  const limit = Math.min(parseInt(req.query.limit || '500', 10), 2000);
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const exts = String(ext).toLowerCase().split(',').map(x => x.replace(/^\./, '').trim()).filter(Boolean);
  let out = db.pushes.filter(p => {
    if (!visibleTo(p, me)) return false;
    if (type === 'image' ? !(p.file && /^image\//.test(p.file.mime || '')) : type && p.type !== type) return false;
    if (source && p.source !== source) return false;
    if (exts.length && !exts.includes(extOf(p))) return false;
    if (from && p.created < from) return false;
    if (to && p.created > to) return false;
    if (terms.length) {
      const hay = [p.title, p.body, p.url, p.file && p.file.name, p.source, p.target].join(' ').toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });
  const total = out.length;
  out = sort === 'asc' ? out.slice(0, limit) : out.slice(-limit).reverse();
  res.json({ total, results: out });
});
app.get('/api/facets', auth, (req, res) => {
  const exts = {}, sources = {};
  for (const p of db.pushes) {
    const e = extOf(p); if (e) exts[e] = (exts[e] || 0) + 1;
    if (p.source) sources[p.source] = (sources[p.source] || 0) + 1;
  }
  res.json({
    exts: Object.entries(exts).sort((a, b) => b[1] - a[1]).map(([ext, n]) => ({ ext, n })),
    sources: Object.keys(sources),
    counts: { note: db.pushes.filter(p => p.type === 'note').length, link: db.pushes.filter(p => p.type === 'link').length, file: db.pushes.filter(p => p.type === 'file').length },
  });
});
app.get('/api/pushes', auth, (req, res) => {
  const after = parseInt(req.query.after || '0', 10);
  const limit = Math.min(parseInt(req.query.limit || '200', 10), 1000);
  let list = db.pushes.filter(p => p.id > after);
  if (!after) list = list.slice(-limit);
  res.json(list);
});
app.post('/api/pushes', auth, express.json({ limit: '1mb' }), (req, res) => {
  const b = req.body || {};
  const type = ['note', 'link', 'file'].includes(b.type) ? b.type : (b.url ? 'link' : 'note');
  const push = {
    id: ++db.seq,
    type,
    title: String(b.title || '').slice(0, 300),
    body: String(b.body || '').slice(0, 20000),
    url: String(b.url || '').slice(0, 4000),
    file: b.file && b.file.id ? b.file : null,
    source: String(b.source || '').slice(0, 40),
    target: b.target ? String(b.target).slice(0, 40) : null, // device name, null = all
    created: Date.now(),
  };
  if (!push.body && !push.url && !push.file) return res.status(400).json({ error: 'empty push' });
  db.pushes.push(push); save();
  broadcast({ event: 'push', push });
  res.json(push);
});
app.delete('/api/pushes/:id', auth, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = db.pushes.find(x => x.id === id);
  if (p) removeFile(p);
  db.pushes = db.pushes.filter(x => x.id !== id);
  save(); broadcast({ event: 'delete', id });
  res.json({ ok: true });
});
app.delete('/api/pushes', auth, (req, res) => {
  db.pushes.forEach(removeFile); db.pushes = [];
  save(); broadcast({ event: 'clear' });
  res.json({ ok: true });
});

// files: raw body upload
app.post('/api/upload', auth, (req, res) => {
  const name = path.basename(String(req.query.name || 'file')).slice(0, 200) || 'file';
  const id = crypto.randomUUID();
  const dest = path.join(FILES, id);
  const out = fs.createWriteStream(dest);
  const max = MAX_FILE_MB * 1024 * 1024;
  let size = 0, aborted = false;
  const tooBig = () => res.status(413).set('Connection', 'close').json({ error: `File too large. Limit is ${MAX_FILE_MB} MB.` });
  if (parseInt(req.headers['content-length'] || '0', 10) > max) { out.destroy(); fs.unlink(dest, () => {}); tooBig(); return res.on('finish', () => req.destroy()); }
  req.on('data', c => {
    size += c.length;
    if (size > max && !aborted) { aborted = true; out.destroy(); fs.unlink(dest, () => {}); tooBig(); res.on('finish', () => req.destroy()); }
  });
  req.pipe(out);
  out.on('finish', () => {
    if (aborted) return;
    res.json({ id, name, size, mime: req.headers['content-type'] || 'application/octet-stream' });
  });
  out.on('error', () => { if (!res.headersSent) res.status(500).json({ error: 'write failed' }); });
});
app.get('/files/:id', auth, (req, res) => {
  const p = db.pushes.find(x => x.file && x.file.id === req.params.id);
  if (!p || !/^[0-9a-f-]{36}$/.test(req.params.id)) return res.sendStatus(404);
  res.set('Content-Type', p.file.mime || 'application/octet-stream');
  const inline = /^(image|video|audio)\//.test(p.file.mime || '') && !req.query.dl;
  res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(p.file.name)}`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(FILES, req.params.id));
});

app.use(express.static(path.join(__dirname, 'public')));

// ---------- websocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/ws' || !safeEq(u.searchParams.get('token') || '', TOKEN)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
});
wss.on('connection', ws => {
  clients.add(ws);
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
  ws.send(JSON.stringify({ event: 'hello' }));
});
setInterval(() => {
  for (const ws of clients) {
    if (!ws.alive) { ws.terminate(); clients.delete(ws); continue; }
    ws.alive = false; ws.ping(); ws.send('{"event":"ping"}'); // app-level msg keeps MV3 worker alive
  }
}, 20000);

server.listen(PORT, () => console.log(`PushBox listening on :${PORT}`));
