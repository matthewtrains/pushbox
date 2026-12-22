// End-to-end tests: start server.js against a temp DATA_DIR and drive it over HTTP/WS.
// Run with: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SERVER = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'testtoken12345';
const H = { Authorization: `Bearer ${TOKEN}` };
const DAY = 864e5, NOW = Date.now();
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const IMG_ID = '11111111-2222-3333-4444-555555555555';
const OLD_ID = '66666666-7777-8888-9999-000000000000';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startServer(data, env = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: SERVER, env: { ...process.env, PORT: String(port), AUTH_TOKEN: TOKEN, DATA_DIR: data, ...env },
  });
  let out = '';
  proc.stdout.on('data', d => (out += d)); proc.stderr.on('data', d => (out += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch {}
    if (proc.exitCode !== null) throw new Error('server exited:\n' + out);
    await sleep(50);
  }
  const call = async (p, opt = {}) => {
    const r = await fetch(base + p, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
    const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
    return { r, b };
  };
  return {
    port, base, call, get out() { return out; },
    post: (p, body) => call(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    upload: (name, body, type) => call('/api/upload?name=' + encodeURIComponent(name), { method: 'POST', headers: { 'Content-Type': type }, body }),
    stop: () => new Promise(r => { if (proc.exitCode !== null) return r(); proc.once('exit', r); proc.kill(); }),
  };
}

function seedLegacy(data) {
  const files = path.join(data, 'files');
  fs.mkdirSync(files, { recursive: true });
  fs.writeFileSync(path.join(files, IMG_ID), PNG);
  fs.writeFileSync(path.join(files, OLD_ID), 'old file');
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify({
    seq: 9,
    devices: [
      { id: 'dev-a', name: 'Laptop', type: 'chrome', created: NOW - 50 * DAY, lastSeen: NOW - DAY },
      { id: 'dev-b', name: 'Phone', type: 'android', created: NOW - 40 * DAY },
    ],
    pushes: [
      { id: 2, type: 'file', title: '', body: 'ancient note 100%', url: '', file: { id: OLD_ID, name: 'old.txt', size: 8, mime: 'text/plain' }, source: 'Laptop', target: null, created: NOW - 45 * DAY },
      { id: 5, type: 'link', title: 'Docs', body: '', url: 'https://example.com/a_b', file: null, source: 'Phone', target: 'Laptop', created: NOW - 2 * DAY },
      { id: 7, type: 'file', title: '', body: '', url: '', file: { id: IMG_ID, name: 'Pic.PNG', size: PNG.length, mime: 'image/png' }, source: 'Laptop', target: 'Phone', created: NOW - DAY },
    ],
  }));
  return files;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-test-'));
const ids = list => list.map(p => p.id);

describe('migrated server', () => {
  let data, files, s;
  before(async () => { data = tmp(); files = seedLegacy(data); s = await startServer(data); });
  after(async () => { await s.stop(); fs.rmSync(data, { recursive: true, force: true }); });

  test('imports db.json once, preserving IDs, devices and files', async () => {
    assert.match(s.out, /Imported 3 pushes/);
    assert.ok(!fs.existsSync(path.join(data, 'db.json')));
    assert.ok(fs.existsSync(path.join(data, 'db.json.migrated')));
    const { b } = await s.call('/api/pushes');
    assert.deepEqual(ids(b), [2, 5, 7]);
    assert.deepEqual(b[2].file, { id: IMG_ID, name: 'Pic.PNG', size: PNG.length, mime: 'image/png' });
    const devs = (await s.call('/api/devices')).b;
    assert.equal(devs.length, 2);
    assert.equal(devs.find(d => d.name === 'Phone').lastSeen, null);
    const r = await fetch(`${s.base}/files/${IMG_ID}?token=${TOKEN}`);
    assert.equal(r.status, 200);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(PNG));
  });

  test('auth', async () => {
    assert.equal((await fetch(s.base + '/api/ping')).status, 401);
    assert.equal((await fetch(s.base + '/api/ping?token=wrongtoken12')).status, 401);
    assert.equal((await fetch(`${s.base}/files/${IMG_ID}`)).status, 401);
    assert.equal((await fetch(s.base + '/healthz')).status, 200);
    assert.match(await (await fetch(s.base + '/healthz')).text(), /^ok v\d+\.\d+\.\d+$/);
    assert.match((await s.call('/api/ping')).b.version, /^v\d/);
    const res = await new Promise(r => { const w = new WebSocket(`ws://127.0.0.1:${s.port}/ws?token=nope`); w.on('error', () => r('rejected')); w.on('open', () => r('opened')); });
    assert.equal(res, 'rejected');
  });

  test('pushes, after and limit', async () => {
    const n = (await s.post('/api/pushes', { body: 'hello world', source: 'Laptop' })).b;
    assert.equal(n.id, 8);
    assert.equal(n.type, 'note');
    const l = (await s.post('/api/pushes', { url: 'https://foo.test/x', title: 'Foo', source: 'Phone', target: 'Laptop' })).b;
    assert.equal(l.type, 'link');
    assert.equal(l.target, 'Laptop');
    assert.equal((await s.post('/api/pushes', { title: 'only title' })).r.status, 400);
    assert.deepEqual(ids((await s.call('/api/pushes?after=5')).b), [7, 8, 9]);
    assert.deepEqual(ids((await s.call('/api/pushes?limit=2')).b), [8, 9]);
  });

  test('upload, file push and serving headers', async () => {
    const up = (await s.upload('../evil photo.png', PNG, 'image/png')).b;
    assert.equal(up.name, 'evil photo.png');
    assert.equal(up.size, PNG.length);
    assert.equal(up.mime, 'image/png');
    assert.equal((await fetch(`${s.base}/files/${up.id}?token=${TOKEN}`)).status, 404, 'not served before a push references it');
    await s.post('/api/pushes', { type: 'file', file: up, source: 'Laptop' });
    let r = await fetch(`${s.base}/files/${up.id}?token=${TOKEN}`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /^inline; filename\*=UTF-8''evil%20photo\.png$/);
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    r = await fetch(`${s.base}/files/${up.id}?token=${TOKEN}&dl=1`);
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
    const txt = (await s.upload('notes.txt', '<script>alert(1)</script>', 'text/html')).b;
    await s.post('/api/pushes', { type: 'file', file: txt, source: 'Phone' });
    r = await fetch(`${s.base}/files/${txt.id}?token=${TOKEN}`);
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${s.base}/files/not-a-uuid?token=${TOKEN}`)).status, 404);
  });

  test('search filters', async () => {
    const q = async qs => (await s.call('/api/search?' + qs)).b;
    assert.deepEqual(ids((await q('q=hello')).results), [8]);
    assert.equal((await q('q=HELLO%20world')).total, 1);
    assert.deepEqual(ids((await q('q=100%25')).results), [2]);
    assert.deepEqual(ids((await q('q=a_b')).results), [5]);
    assert.deepEqual(ids((await q('q=pic.png')).results), [7]);
    assert.equal((await q('type=image')).total, 2);
    assert.equal((await q('type=file')).total, 4);
    assert.equal((await q('type=link')).total, 2);
    assert.equal((await q('ext=png')).total, 2);
    assert.equal((await q('ext=.png,txt')).total, 4);
    assert.equal((await q('source=Phone')).total, 3);
    const me = await q('me=Tablet');
    assert.equal(me.total, 4);
    assert.ok(me.results.every(p => p.target === null));
    assert.equal((await q(`from=${NOW - 3 * DAY}&to=${NOW - DAY / 2}`)).total, 2);
    const asc = await q('sort=asc&limit=2');
    assert.deepEqual(ids(asc.results), [2, 5]);
    assert.equal(asc.total, 7);
    const desc = (await q('')).results;
    assert.ok(desc[0].id > desc[1].id);
  });

  test('facets', async () => {
    const f = (await s.call('/api/facets')).b;
    assert.deepEqual(f.counts, { note: 1, link: 2, file: 4 });
    assert.equal(f.exts.find(e => e.ext === 'png').n, 2);
    assert.equal(f.exts.find(e => e.ext === 'txt').n, 2);
    assert.deepEqual(f.sources.sort(), ['Laptop', 'Phone']);
  });

  test('rejects pushes whose file id is not a UUID', async () => {
    const p = (await s.post('/api/pushes', { type: 'file', body: 'x', file: { id: '../../etc/passwd', name: 'p' } })).b;
    assert.equal(p.file, null);
    await s.call('/api/pushes/' + p.id, { method: 'DELETE' });
  });

  test('a file shared by two pushes survives deleting one of them', async () => {
    const up = (await s.upload('shared.bin', 'abc', 'application/octet-stream')).b;
    const a = (await s.post('/api/pushes', { type: 'file', file: up })).b;
    const b = (await s.post('/api/pushes', { type: 'file', file: up })).b;
    await s.call('/api/pushes/' + a.id, { method: 'DELETE' });
    await sleep(100);
    assert.ok(fs.existsSync(path.join(files, up.id)));
    await s.call('/api/pushes/' + b.id, { method: 'DELETE' });
    await sleep(100);
    assert.ok(!fs.existsSync(path.join(files, up.id)));
  });

  test('websocket events, delete and clear', async () => {
    const events = [];
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws?token=${TOKEN}`);
    ws.on('message', m => events.push(JSON.parse(m)));
    await new Promise((r, e) => { ws.once('open', r); ws.once('error', e); });
    const up = (await s.upload('x.png', PNG, 'image/png')).b;
    const p = (await s.post('/api/pushes', { type: 'file', file: up })).b;
    await s.call('/api/pushes/' + p.id, { method: 'DELETE' });
    await sleep(100);
    assert.ok(!fs.existsSync(path.join(files, up.id)), 'delete removes file');
    await s.call('/api/pushes', { method: 'DELETE' });
    await sleep(150);
    assert.equal((await s.call('/api/pushes')).b.length, 0);
    assert.deepEqual(fs.readdirSync(files), []);
    ws.close();
    assert.deepEqual(events.map(e => e.event), ['hello', 'push', 'delete', 'clear']);
    assert.equal(events[1].push.id, p.id);
    assert.equal(events[2].id, p.id);
  });

  test('devices', async () => {
    const d = (await s.post('/api/devices', { name: 'Desktop', type: 'edge' })).b;
    assert.equal(d.type, 'edge');
    assert.equal((await s.post('/api/devices', { name: 'desktop' })).b.id, d.id, 'case-insensitive re-register');
    await s.call('/api/devices/' + d.id, { method: 'DELETE' });
    assert.ok(!(await s.call('/api/devices')).b.find(x => x.id === d.id));
  });
});

describe('housekeeping', () => {
  test('no re-import on restart; retention purges old pushes and only their files', async () => {
    const data = tmp(); seedLegacy(data);
    let s = await startServer(data);
    await s.stop();
    s = await startServer(data);
    assert.doesNotMatch(s.out, /Imported/);
    await s.stop();
    // fresh import with retention on
    const data2 = tmp(), files2 = seedLegacy(data2);
    s = await startServer(data2, { RETENTION_DAYS: '30' });
    assert.deepEqual(ids((await s.call('/api/pushes')).b), [5, 7]);
    await sleep(100);
    assert.ok(!fs.existsSync(path.join(files2, OLD_ID)));
    assert.ok(fs.existsSync(path.join(files2, IMG_ID)));
    await s.stop();
    for (const d of [data, data2]) fs.rmSync(d, { recursive: true, force: true });
  });

  test('unreferenced uploads are swept after 24h, recent ones kept', async () => {
    const data = tmp(), files = seedLegacy(data);
    const stale = 'aaaaaaaa-0000-0000-0000-000000000001', fresh = 'aaaaaaaa-0000-0000-0000-000000000002';
    fs.writeFileSync(path.join(files, stale), 'x');
    fs.writeFileSync(path.join(files, fresh), 'x');
    const old = new Date(NOW - 2 * DAY);
    fs.utimesSync(path.join(files, stale), old, old);
    fs.utimesSync(path.join(files, IMG_ID), old, old); // referenced: must survive
    const s = await startServer(data);
    assert.ok(!fs.existsSync(path.join(files, stale)));
    assert.ok(fs.existsSync(path.join(files, fresh)));
    assert.ok(fs.existsSync(path.join(files, IMG_ID)));
    await s.stop();
    fs.rmSync(data, { recursive: true, force: true });
  });
});

describe('upload limits', () => {
  let data, files, s;
  before(async () => { data = tmp(); files = path.join(data, 'files'); s = await startServer(data, { MAX_FILE_MB: '1' }); });
  after(async () => { await s.stop(); fs.rmSync(data, { recursive: true, force: true }); });

  test('Content-Length over the limit -> 413 and nothing written', async () => {
    const r = await fetch(s.base + '/api/upload?name=big.bin', { method: 'POST', headers: { ...H, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(2 * 1024 * 1024) });
    assert.equal(r.status, 413);
    await sleep(200);
    assert.deepEqual(fs.readdirSync(files), []);
  });

  test('chunked upload over the limit -> 413 and partial file removed', async () => {
    const big = new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(512 * 1024)); c.close(); } });
    const r = await fetch(s.base + '/api/upload?name=big.bin', { method: 'POST', duplex: 'half', headers: { ...H, 'Content-Type': 'application/octet-stream' }, body: big }).catch(e => e);
    if (!(r instanceof Error)) assert.equal(r.status, 413);
    await sleep(300);
    assert.deepEqual(fs.readdirSync(files), []);
  });

  test('client aborting mid-upload leaves no partial file', async () => {
    await new Promise(resolve => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        sock.write(`POST /api/upload?name=part.bin HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/octet-stream\r\nContent-Length: 500000\r\n\r\n`);
        sock.write(Buffer.alloc(100000));
        setTimeout(() => { sock.destroy(); resolve(); }, 200);
      });
    });
    await sleep(300);
    assert.deepEqual(fs.readdirSync(files), []);
  });
});
