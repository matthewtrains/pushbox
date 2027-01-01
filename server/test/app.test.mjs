// The Android app's update endpoint: GET /api/app and /api/app/apk.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = 'testtoken12345';
const H = { Authorization: `Bearer ${TOKEN}` };
const APK = Buffer.from('not really an apk');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const dirs = [], procs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-app-')); dirs.push(d); return d; };

async function start(appDir) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  procs.push(spawn(process.execPath, ['server.js'], { cwd: SERVER, stdio: 'ignore', env: { ...process.env, PORT: String(port), AUTH_TOKEN: TOKEN, DATA_DIR: tmp(), APP_DIR: appDir } }));
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return base; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('server did not start');
}

let withApp, without;
before(async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'pushbox.apk'), APK);
  fs.writeFileSync(path.join(dir, 'pushbox.json'), '{"versionCode":42,"versionName":"v1.4.0"}');
  [withApp, without] = await Promise.all([start(dir), start(tmp())]);
});
after(async () => {
  await Promise.all(procs.map(p => new Promise(r => { if (p.exitCode !== null) return r(); p.once('exit', r); p.kill(); })));
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test('describes and serves the bundled app', async () => {
  const j = await (await fetch(withApp + '/api/app', { headers: H })).json();
  assert.deepEqual(j, { available: true, versionCode: 42, versionName: 'v1.4.0', size: APK.length, sha256: crypto.createHash('sha256').update(APK).digest('hex') });
  const r = await fetch(`${withApp}/api/app/apk?token=${TOKEN}`);
  assert.equal(r.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.match(r.headers.get('content-disposition'), /pushbox-v1\.4\.0\.apk/);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(APK));
});
test('needs the token', async () => {
  for (const p of ['/api/app', '/api/app/apk']) assert.equal((await fetch(withApp + p)).status, 401);
});
test('says so when no app is bundled', async () => {
  assert.deepEqual(await (await fetch(without + '/api/app', { headers: H })).json(), { available: false });
  assert.equal((await fetch(without + '/api/app/apk', { headers: H })).status, 404);
});
