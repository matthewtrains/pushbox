// Web Push: a local HTTPS server plays the browser's push service and decrypts what arrives.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const ece = createRequire(import.meta.url)('http_ece'); // comes with web-push

const SERVER = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-wp-'));
const data = path.join(dir, 'data'), cert = path.join(dir, 'c.pem'), key = path.join(dir, 'k.pem');
const got = [];
let service, base, proc, token, port = 20000 + Math.floor(Math.random() * 20000);

async function start(t = 'testtoken12345') {
  token = t; base = `http://127.0.0.1:${++port}`;
  proc = spawn(process.execPath, ['server.js'], { cwd: SERVER, stdio: 'ignore', env: { ...process.env, PORT: String(port), AUTH_TOKEN: t, DATA_DIR: data, NODE_EXTRA_CA_CERTS: cert } });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await sleep(50); }
  throw new Error('server did not start');
}
const stop = () => new Promise(r => { proc.once('exit', r); proc.kill(); });
const call = (method, p, body) => fetch(base + p, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
function browser(name) { // a fake browser subscription that can decrypt
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, sub: { endpoint: `https://localhost:${service.address().port}/${name}`, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } };
}
const open = (b, m) => JSON.parse(ece.decrypt(m.body, { version: 'aes128gcm', privateKey: b.ecdh, authSecret: b.auth.toString('base64url') }));
async function push(p, expected) {
  got.length = 0;
  assert.equal((await call('POST', '/api/pushes', p)).status, 200);
  for (let i = 0; i < 60 && got.length < expected; i++) await sleep(50);
  await sleep(150); // anything extra would show up now
  return got.map(m => m.url.slice(1)).sort();
}

before(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  service = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    const c = []; req.on('data', d => c.push(d)).on('end', () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(c) }); res.writeHead(req.url === '/gone' ? 410 : 201).end(); });
  });
  await new Promise(r => service.listen(0, r));
  await start();
});
after(async () => { await stop(); service.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('web push', async t => {
  const phone = browser('phone'), pc = browser('pc'), gone = browser('gone');
  const add = (b, device) => call('POST', '/api/webpush', { device, subscription: b.sub });

  await t.test('needs the token and a valid subscription', async () => {
    assert.equal((await fetch(base + '/api/webpush/key')).status, 401);
    assert.equal((await fetch(base + '/api/webpush', { method: 'POST' })).status, 401);
    for (const s of [undefined, {}, { ...phone.sub, endpoint: 'http://localhost/x' }, { ...phone.sub, keys: { p256dh: 'abc', auth: 'abc' } }])
      assert.equal((await call('POST', '/api/webpush', { device: 'Phone', subscription: s })).status, 400);
    assert.equal((await add(phone, 'Phone')).status, 200);
    assert.equal((await add(pc, 'PC')).status, 200);
  });
  await t.test('sends an encrypted, signed message to the other devices only', async () => {
    assert.deepEqual(await push({ body: 'hi ✓', title: 'T', url: 'https://a.test/', source: 'PC' }, 1), ['phone']);
    const m = open(phone, got[0]);
    assert.deepEqual({ ...m, id: 0 }, { id: 0, title: 'PC: T', body: 'hi ✓', url: 'https://a.test/' });
    assert.equal(got[0].headers.urgency, 'high');
    const { key: pub } = await (await call('GET', '/api/webpush/key')).json();
    assert.match(got[0].headers.authorization, new RegExp(`^vapid t=.+k=${pub}$`));
    assert.ok(!got[0].body.includes('hi'));
  });
  await t.test('respects the target device', async () => {
    assert.deepEqual(await push({ body: 'x', source: 'Tablet', target: 'PC' }, 1), ['pc']);
    assert.deepEqual(await push({ body: 'x', source: 'Tablet' }, 2), ['pc', 'phone']);
  });
  await t.test('oversized pushes still fit', async () => {
    await push({ title: '漢'.repeat(300), body: '\u0001'.repeat(20000), url: 'https://a.test/' + 'x'.repeat(3900), source: 'PC' }, 1);
    assert.ok(got[0].body.length < 4096);
    assert.equal(open(phone, got[0]).url, '');
  });
  await t.test('drops dead subscriptions, and follows a rename', async () => {
    await add(gone, 'Old');
    assert.deepEqual(await push({ body: 'x', source: 'PC' }, 2), ['gone', 'phone']);
    assert.deepEqual(await push({ body: 'x', source: 'PC' }, 1), ['phone']);
    await add(phone, 'Pixel');
    assert.deepEqual(await push({ body: 'x', source: 'PC', target: 'Pixel' }, 1), ['phone']);
  });
  await t.test('forgetting a device or turning it off stops its notifications', async () => {
    const d = await (await call('POST', '/api/devices', { name: 'PC' })).json();
    await call('DELETE', '/api/devices/' + d.id);
    assert.deepEqual(await push({ body: 'x', source: 'Tablet' }, 1), ['phone']);
    await call('DELETE', '/api/webpush', { endpoint: phone.sub.endpoint });
    assert.deepEqual(await push({ body: 'x', source: 'Tablet' }, 0), []);
  });
  await t.test('survives a restart, but not a changed token', async () => {
    await add(phone, 'Phone');
    const k = await (await call('GET', '/api/webpush/key')).json();
    await stop(); await start();
    assert.deepEqual(await (await call('GET', '/api/webpush/key')).json(), k);
    assert.deepEqual(await push({ body: 'x', source: 'PC' }, 1), ['phone']);
    await stop(); await start('anothertoken99');
    assert.deepEqual(await push({ body: 'x', source: 'PC' }, 0), []);
  });
});
