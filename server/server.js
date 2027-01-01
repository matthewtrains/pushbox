// PushBox - self-hosted Pushbullet-style server (SQLite storage)
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer } = require('ws');
const webpush = require('web-push');

// Set by the Docker build to the release tag or commit, e.g. v1.3.0 or sha-1f081c4
const VERSION = process.env.APP_VERSION || 'v' + require('./package.json').version;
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

// ---------- SQLite store ----------
const db = new DatabaseSync(path.join(DATA, 'pushbox.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS pushes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  file_id TEXT, file_name TEXT, file_size INTEGER, file_mime TEXT,
  ext TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  target TEXT,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pushes_created ON pushes(created);
CREATE INDEX IF NOT EXISTS pushes_file ON pushes(file_id);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  type TEXT NOT NULL DEFAULT 'other',
  created INTEGER NOT NULL,
  lastSeen INTEGER
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created INTEGER NOT NULL
);
`);

const COLS = 'id,type,title,body,url,file_id,file_name,file_size,file_mime,source,target,created';
const toPush = r => ({
  id: r.id, type: r.type, title: r.title, body: r.body, url: r.url,
  file: r.file_id ? { id: r.file_id, name: r.file_name, size: r.file_size, mime: r.file_mime } : null,
  source: r.source, target: r.target, created: r.created,
});
const extOfName = n => (n && n.includes('.')) ? n.split('.').pop().toLowerCase() : '';
const insertPush = db.prepare(`INSERT INTO pushes (id,type,title,body,url,file_id,file_name,file_size,file_mime,ext,source,target,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
function addPush(p) {
  const f = p.file;
  const r = insertPush.run(p.id ?? null, p.type, p.title || '', p.body || '', p.url || '',
    f ? f.id : null, f ? f.name : null, f ? (f.size ?? null) : null, f ? (f.mime ?? null) : null,
    f ? extOfName(f.name) : '', p.source || '', p.target || null, p.created || Date.now());
  return Number(r.lastInsertRowid);
}
const getPush = id => { const r = db.prepare(`SELECT ${COLS} FROM pushes WHERE id = ?`).get(id); return r ? toPush(r) : null; };
const allDevices = () => db.prepare('SELECT id,name,type,created,lastSeen FROM devices ORDER BY created').all().map(d => ({ ...d }));

// one-time import of the old db.json
const OLD = path.join(DATA, 'db.json');
if (fs.existsSync(OLD) && db.prepare('SELECT COUNT(*) c FROM pushes').get().c === 0) {
  try {
    const old = JSON.parse(fs.readFileSync(OLD, 'utf8'));
    db.exec('BEGIN');
    for (const p of old.pushes || []) addPush(p);
    const insDev = db.prepare('INSERT OR IGNORE INTO devices (id,name,type,created,lastSeen) VALUES (?,?,?,?,?)');
    for (const d of old.devices || []) insDev.run(d.id, d.name, d.type || 'other', d.created || Date.now(), d.lastSeen ?? null);
    db.exec('COMMIT');
    fs.renameSync(OLD, OLD + '.migrated');
    console.log(`Imported ${(old.pushes || []).length} pushes from db.json`);
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} console.error('db.json import failed:', e.message); }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORPHAN_GRACE_MS = 24 * 3600e3; // uploads never attached to a push are deleted after this
// Delete a stored file once no push references it (several pushes may share one file).
function releaseFile(fileId) {
  if (!fileId || !UUID_RE.test(fileId)) return;
  if (db.prepare('SELECT 1 FROM pushes WHERE file_id = ? LIMIT 1').get(fileId)) return;
  fs.unlink(path.join(FILES, fileId), () => {});
}
function deleteWhere(where, ...args) {
  const ids = db.prepare(`SELECT DISTINCT file_id FROM pushes WHERE file_id IS NOT NULL AND ${where}`).all(...args).map(r => r.file_id);
  db.prepare(`DELETE FROM pushes WHERE ${where}`).run(...args);
  for (const id of ids) releaseFile(id);
}
function purge() {
  if (RETENTION_DAYS) deleteWhere('created < ?', Date.now() - RETENTION_DAYS * 864e5);
}
function sweepOrphans() {
  const known = new Set(db.prepare('SELECT DISTINCT file_id FROM pushes WHERE file_id IS NOT NULL').all().map(r => r.file_id));
  const cutoff = Date.now() - ORPHAN_GRACE_MS;
  for (const f of fs.readdirSync(FILES)) {
    if (known.has(f)) continue;
    try { if (fs.statSync(path.join(FILES, f)).mtimeMs < cutoff) fs.unlinkSync(path.join(FILES, f)); } catch {}
  }
}
function housekeeping() { try { purge(); sweepOrphans(); } catch (e) { console.error('housekeeping failed:', e.message); } }
setInterval(housekeeping, 3600e3).unref(); housekeeping();

// ---------- Web Push: notifications while the web app is closed ----------
// The VAPID key pair identifies this server to the browsers' push services. Subscriptions
// are tied to it, so it is generated once and kept with the data.
const VAPID_FILE = path.join(DATA, 'vapid.json');
function loadVapid() {
  try {
    const k = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
    if (k.publicKey && k.privateKey) return k;
  } catch (e) { if (e.code !== 'ENOENT') console.error('vapid.json unreadable, creating new keys:', e.message); }
  const k = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(k), { mode: 0o600 });
  db.exec('DELETE FROM push_subs'); // made for the old key, can never work again
  return k;
}
const vapid = { subject: process.env.VAPID_SUBJECT || 'mailto:pushbox@example.com', ...loadVapid() };
// Changing AUTH_TOKEN must also cut off a lost phone, so drop subscriptions made with another token.
const TOKEN_HASH = crypto.createHash('sha256').update(TOKEN).digest('hex');
db.prepare('DELETE FROM push_subs WHERE token_hash != ?').run(TOKEN_HASH);

// Push services accept about 4 KB, so long text is cut; the app shows the full push.
function pushPayload(p) {
  const title = p.title || (p.file ? p.file.name : p.url || p.body.slice(0, 60)) || 'PushBox';
  const make = (t, b, url) => JSON.stringify({ id: p.id, title: (p.source ? p.source + ': ' : '') + title.slice(0, t), body: (p.body || p.url).slice(0, b), url });
  const full = make(300, 500, p.url);
  return Buffer.byteLength(full) <= 3000 ? full : make(100, 200, '');
}
async function sendWebPush(p) {
  const subs = db.prepare('SELECT endpoint,p256dh,auth FROM push_subs WHERE device != ? AND (? IS NULL OR device = ?)').all(p.source, p.target, p.target);
  if (!subs.length) return;
  const payload = pushPayload(p);
  await Promise.all(subs.map(async s => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload,
        { vapidDetails: vapid, TTL: 3 * 86400, urgency: 'high', timeout: 10000 });
    } catch (e) {
      // 404/410: the browser dropped this subscription
      if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(s.endpoint);
      else console.error(`web push via ${new URL(s.endpoint).host} failed:`, e.statusCode || e.message);
    }
  }));
}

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

app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.type('text').send('ok ' + VERSION); });
app.get('/api/ping', auth, (req, res) => res.json({ ok: true, maxFileMB: MAX_FILE_MB, version: VERSION }));

// Android app: the Docker build puts the APK that belongs to this version in app/. The app asks
// here for updates, so updating the server is what updates the phones.
const APP_DIR = process.env.APP_DIR || path.join(__dirname, 'app');
const APK = path.join(APP_DIR, 'pushbox.apk');
let androidApp = null;
try {
  const apk = fs.readFileSync(APK);
  const { versionCode, versionName } = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'pushbox.json'), 'utf8'));
  androidApp = { available: true, versionCode, versionName, size: apk.length, sha256: crypto.createHash('sha256').update(apk).digest('hex') };
} catch (e) { if (e.code !== 'ENOENT') console.error('Android app not available:', e.message); }
app.get('/api/app', auth, (req, res) => res.json(androidApp || { available: false }));
app.get('/api/app/apk', auth, (req, res) => {
  if (!androidApp) return res.status(404).json({ error: 'This server has no Android app' });
  res.set('Cache-Control', 'no-store');
  res.type('application/vnd.android.package-archive').attachment(`pushbox-${androidApp.versionName}.apk`);
  res.sendFile(APK, { cacheControl: false });
});

// devices
app.get('/api/devices', auth, (req, res) => res.json(allDevices()));
app.post('/api/devices', auth, express.json(), (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'name required' });
  const now = Date.now();
  const d = db.prepare('SELECT id FROM devices WHERE name = ?').get(name);
  if (d) db.prepare('UPDATE devices SET lastSeen = ? WHERE id = ?').run(now, d.id);
  else db.prepare('INSERT INTO devices (id,name,type,created,lastSeen) VALUES (?,?,?,?,?)')
    .run(crypto.randomUUID(), name, String(req.body.type || 'other').slice(0, 20), now, now);
  const row = { ...db.prepare('SELECT id,name,type,created,lastSeen FROM devices WHERE name = ?').get(name) };
  broadcast({ event: 'devices', devices: allDevices() });
  res.json(row);
});
app.delete('/api/devices/:id', auth, (req, res) => {
  db.prepare('DELETE FROM push_subs WHERE device = (SELECT name FROM devices WHERE id = ?)').run(req.params.id);
  db.prepare('DELETE FROM devices WHERE id = ?').run(req.params.id);
  broadcast({ event: 'devices', devices: allDevices() });
  res.json({ ok: true });
});

// web push subscriptions
app.get('/api/webpush/key', auth, (req, res) => res.json({ key: vapid.publicKey }));
app.post('/api/webpush', auth, express.json(), (req, res) => {
  const { device, subscription: s } = req.body || {};
  const name = String(device || '').trim().slice(0, 40);
  const bytes = v => typeof v === 'string' && /^[\w-]+$/.test(v) ? Buffer.from(v, 'base64url').length : 0;
  let https = false;
  try { https = s.endpoint.length <= 2000 && new URL(s.endpoint).protocol === 'https:'; } catch {}
  if (!name || !https || !s.keys || bytes(s.keys.p256dh) !== 65 || bytes(s.keys.auth) < 16) return res.status(400).json({ error: 'invalid subscription' });
  db.prepare(`INSERT INTO push_subs (endpoint,p256dh,auth,device,token_hash,created) VALUES (?,?,?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device`)
    .run(s.endpoint, s.keys.p256dh, s.keys.auth, name, TOKEN_HASH, Date.now());
  res.json({ ok: true });
});
app.delete('/api/webpush', auth, express.json(), (req, res) => {
  db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(String((req.body || {}).endpoint || ''));
  res.json({ ok: true });
});

// search/filter: q, type(note|link|file|image), ext, source, me, from, to (ms), sort(asc|desc), limit
app.get('/api/search', auth, (req, res) => {
  const { q = '', type = '', ext = '', source = '', me = '', sort = 'desc' } = req.query;
  const from = parseInt(req.query.from || '0', 10), to = parseInt(req.query.to || '0', 10);
  const limit = Math.min(parseInt(req.query.limit || '500', 10), 2000);
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const exts = String(ext).toLowerCase().split(',').map(x => x.replace(/^\./, '').trim()).filter(Boolean);
  const w = [], a = [];
  if (me) { w.push('(target IS NULL OR target = ? OR source = ?)'); a.push(String(me), String(me)); }
  if (type === 'image') w.push(`file_mime LIKE 'image/%'`);
  else if (type) { w.push('type = ?'); a.push(String(type)); }
  if (source) { w.push('source = ?'); a.push(String(source)); }
  if (exts.length) { w.push(`ext IN (${exts.map(() => '?').join(',')})`); a.push(...exts); }
  if (from) { w.push('created >= ?'); a.push(from); }
  if (to) { w.push('created <= ?'); a.push(to); }
  for (const t of terms) {
    w.push(`(title||' '||body||' '||url||' '||coalesce(file_name,'')||' '||source||' '||coalesce(target,'')) LIKE ? ESCAPE '\\'`);
    a.push('%' + t.replace(/[\\%_]/g, '\\$&') + '%');
  }
  const where = w.length ? 'WHERE ' + w.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM pushes ${where}`).get(...a).c;
  const rows = db.prepare(`SELECT ${COLS} FROM pushes ${where} ORDER BY id ${sort === 'asc' ? 'ASC' : 'DESC'} LIMIT ?`).all(...a, limit);
  res.json({ total, results: rows.map(toPush) });
});
app.get('/api/facets', auth, (req, res) => {
  const exts = db.prepare(`SELECT ext, COUNT(*) n FROM pushes WHERE ext != '' GROUP BY ext ORDER BY n DESC`).all().map(r => ({ ext: r.ext, n: r.n }));
  const sources = db.prepare(`SELECT DISTINCT source FROM pushes WHERE source != ''`).all().map(r => r.source);
  const counts = { note: 0, link: 0, file: 0 };
  for (const r of db.prepare('SELECT type, COUNT(*) n FROM pushes GROUP BY type').all()) counts[r.type] = r.n;
  res.json({ exts, sources, counts });
});
app.get('/api/pushes', auth, (req, res) => {
  const after = parseInt(req.query.after || '0', 10);
  const limit = Math.min(parseInt(req.query.limit || '200', 10), 1000);
  const rows = after
    ? db.prepare(`SELECT ${COLS} FROM pushes WHERE id > ? ORDER BY id ASC`).all(after)
    : db.prepare(`SELECT * FROM (SELECT ${COLS} FROM pushes ORDER BY id DESC LIMIT ?) ORDER BY id ASC`).all(limit);
  res.json(rows.map(toPush));
});
app.post('/api/pushes', auth, express.json({ limit: '1mb' }), (req, res) => {
  const b = req.body || {};
  const type = ['note', 'link', 'file'].includes(b.type) ? b.type : (b.url ? 'link' : 'note');
  const push = {
    type,
    title: String(b.title || '').slice(0, 300),
    body: String(b.body || '').slice(0, 20000),
    url: String(b.url || '').slice(0, 4000),
    file: b.file && UUID_RE.test(String(b.file.id || '')) ? { id: String(b.file.id), name: String(b.file.name || 'file').slice(0, 200), size: Number(b.file.size) || 0, mime: String(b.file.mime || '') } : null,
    source: String(b.source || '').slice(0, 40),
    target: b.target ? String(b.target).slice(0, 40) : null, // device name, null = all
    created: Date.now(),
  };
  if (!push.body && !push.url && !push.file) return res.status(400).json({ error: 'empty push' });
  const saved = getPush(addPush(push));
  broadcast({ event: 'push', push: saved });
  sendWebPush(saved).catch(e => console.error('web push failed:', e.message));
  res.json(saved);
});
app.delete('/api/pushes/:id', auth, (req, res) => {
  const id = parseInt(req.params.id, 10);
  deleteWhere('id = ?', id);
  broadcast({ event: 'delete', id });
  res.json({ ok: true });
});
app.delete('/api/pushes', auth, (req, res) => {
  deleteWhere('1');
  broadcast({ event: 'clear' });
  res.json({ ok: true });
});

// files: raw body upload
app.post('/api/upload', auth, (req, res) => {
  const name = path.basename(String(req.query.name || 'file')).slice(0, 200) || 'file';
  const max = MAX_FILE_MB * 1024 * 1024;
  const tooBig = () => {
    res.status(413).set('Connection', 'close').json({ error: `File too large. Limit is ${MAX_FILE_MB} MB.` });
    res.on('finish', () => req.destroy());
  };
  // Reject on Content-Length before touching the disk.
  if (parseInt(req.headers['content-length'] || '0', 10) > max) return tooBig();
  const id = crypto.randomUUID();
  const dest = path.join(FILES, id);
  const out = fs.createWriteStream(dest);
  let size = 0, failed = false;
  // Unlink only after the stream has closed: unlinking earlier can run before the
  // file is even opened (leaving an orphan) and fails on Windows while it is open.
  out.on('close', () => { if (failed) fs.unlink(dest, () => {}); });
  const discard = () => { if (failed) return false; failed = true; req.unpipe(out); out.destroy(); return true; };
  req.on('data', c => { size += c.length; if (size > max && discard()) tooBig(); });
  req.on('close', () => { if (!req.readableEnded) discard(); }); // client went away mid-upload
  req.pipe(out);
  out.on('finish', () => {
    if (failed) return;
    res.json({ id, name, size, mime: req.headers['content-type'] || 'application/octet-stream' });
  });
  out.on('error', () => { discard(); if (!res.headersSent) res.status(500).json({ error: 'write failed' }); });
});
app.get('/files/:id', auth, (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.sendStatus(404);
  const r = db.prepare('SELECT file_name, file_mime FROM pushes WHERE file_id = ? LIMIT 1').get(req.params.id);
  if (!r) return res.sendStatus(404);
  const mime = r.file_mime || 'application/octet-stream';
  res.set('Content-Type', mime);
  const inline = /^(image|video|audio)\//.test(mime) && !req.query.dl;
  res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(r.file_name || 'file')}`);
  res.set('X-Content-Type-Options', 'nosniff');
  // Files are untrusted (e.g. an SVG pushed from a web page). Opened directly they would run
  // scripts on this origin and could read the token from localStorage; sandbox them.
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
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

function shutdown() { try { db.close(); } catch {} process.exit(0); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

server.listen(PORT, () => console.log(`PushBox ${VERSION} listening on :${PORT}`));
