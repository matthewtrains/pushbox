// Runs .github/scripts/publish-extension.mjs against a fake Google login and Chrome Web Store.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.github/scripts/publish-extension.mjs');
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-store-'));
const zip = path.join(dir, 'x.zip');
const rev = (crxVersion, state) => ({ state, distributionChannels: [{ crxVersion, deployPercentage: 100 }] });
let srv, base, calls, store;

before(async () => {
  fs.writeFileSync(zip, 'zip bytes');
  // a repo where v1.0.0 -> v1.1.0 changed only the server and the version number, and v1.2.0 the extension
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'ignore' });
  const write = (version, code) => {
    fs.mkdirSync(path.join(dir, 'extension'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'extension/manifest.json'), JSON.stringify({ name: 'x', version }));
    fs.writeFileSync(path.join(dir, 'extension/a.js'), code);
    fs.writeFileSync(path.join(dir, 'server.js'), version);
    git('add', 'extension', 'server.js'); git('commit', '-m', version); git('tag', 'v' + version);
  };
  git('init'); write('1.0.0', 'old'); write('1.1.0', 'old'); write('1.2.0', 'new');
  srv = http.createServer((req, res) => {
    const c = []; req.on('data', d => c.push(d)).on('end', () => {
      const body = Buffer.concat(c).toString(), send = (o, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      if (req.url === '/token') {
        const [h, p, s] = new URLSearchParams(body).get('assertion').split('.');
        const good = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p), publicKey, Buffer.from(s, 'base64url'));
        const claims = JSON.parse(Buffer.from(p, 'base64url'));
        return good && claims.iss === 'bot@example.com' && claims.scope.endsWith('/auth/chromewebstore') ? send({ access_token: 'tok' }) : send({ error: 'invalid_grant' }, 400);
      }
      assert.equal(req.headers.authorization, 'Bearer tok');
      const what = req.url.split(':').pop();
      calls.push(what);
      if (what === 'fetchStatus') { assert.equal(req.method, 'GET'); return send(calls.includes('upload') ? { ...store.status, lastAsyncUploadState: store.polls.shift() } : store.status); }
      assert.equal(req.method, 'POST');
      if (what === 'upload') { assert.equal(req.url, '/upload/v2/publishers/pub/items/item:upload'); assert.equal(body, 'zip bytes'); return store.uploadError ? send({ error: { message: store.uploadError } }, 400) : send({ uploadState: store.upload }); }
      if (what === 'publish') return send({ state: 'PENDING_REVIEW' });
      send({});
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { calls = []; store = { status: { publishedItemRevisionStatus: rev('1.1.0', 'PUBLISHED') }, upload: 'SUCCEEDED', polls: [] }; });

function run(args = [zip, '1.2.0'], env = {}) {
  const key = JSON.stringify({ client_email: 'bot@example.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: base + '/token' });
  const p = spawn(process.execPath, [SCRIPT, ...args], { cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: '', CWS_API: base, CWS_POLL_MS: '5', CWS_SERVICE_ACCOUNT: key, CWS_PUBLISHER_ID: 'pub', CWS_ITEM_ID: 'item', ...env } });
  let out = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (out += d));
  return new Promise(r => p.on('close', code => r({ code, out })));
}

test('uploads and submits a new version', async () => {
  const r = await run();
  assert.equal(r.code, 0, r.out); assert.match(r.out, /Sent 1\.2\.0/);
  assert.deepEqual(calls, ['fetchStatus', 'upload', 'publish']);
});
test('waits for a slow upload', async () => {
  Object.assign(store, { upload: 'IN_PROGRESS', polls: ['IN_PROGRESS', 'SUCCEEDED'] });
  assert.equal((await run()).code, 0);
  assert.deepEqual(calls, ['fetchStatus', 'upload', 'fetchStatus', 'fetchStatus', 'publish']);
});
test('a failed upload is never submitted', async () => {
  Object.assign(store, { upload: 'IN_PROGRESS', polls: ['FAILED'] });
  assert.equal((await run()).code, 1);
  store.uploadError = 'bad manifest'; calls.length = 0;
  const r = await run();
  assert.equal(r.code, 1); assert.match(r.out, /bad manifest/);
  assert.ok(!calls.includes('publish'));
});
test('replaces an older version that is still in review', async () => {
  store.status.submittedItemRevisionStatus = rev('1.1.5', 'PENDING_REVIEW');
  assert.equal((await run()).code, 0);
  assert.deepEqual(calls, ['fetchStatus', 'cancelSubmission', 'upload', 'publish']);
});
test('running it again does nothing once the version is submitted or live', async () => {
  store.status.submittedItemRevisionStatus = rev('1.2.0', 'PENDING_REVIEW');
  assert.equal((await run()).code, 0);
  store.status = { publishedItemRevisionStatus: rev('1.10.0', 'PUBLISHED') };
  assert.equal((await run()).code, 0);
  assert.deepEqual(calls, ['fetchStatus', 'fetchStatus']);
});
test('a rejected version can be followed by a new one', async () => {
  store.status.submittedItemRevisionStatus = rev('1.1.5', 'REJECTED');
  assert.equal((await run()).code, 0);
  assert.deepEqual(calls, ['fetchStatus', 'upload', 'publish']);
});
test('skips a release that did not change the extension', async () => {
  execFileSync('git', ['checkout', '-q', 'v1.1.0'], { cwd: dir, stdio: 'ignore' });
  try {
    store.status.publishedItemRevisionStatus = rev('1.0.0', 'PUBLISHED');
    const r = await run([zip, '1.1.0']);
    assert.equal(r.code, 0); assert.match(r.out, /the same as 1\.0\.0/);
    assert.deepEqual(calls, ['fetchStatus']);
  } finally { execFileSync('git', ['checkout', '-q', 'v1.2.0'], { cwd: dir, stdio: 'ignore' }); }
});
test('--status only reads', async () => {
  const r = await run(['--status']);
  assert.equal(r.code, 0); assert.match(r.out, /In the store: 1\.1\.0 \(PUBLISHED\)/);
  assert.deepEqual(calls, ['fetchStatus']);
});
test('missing or broken credentials', async () => {
  let r = await run(undefined, { CWS_SERVICE_ACCOUNT: '', CWS_PUBLISHER_ID: '' });
  assert.equal(r.code, 0); assert.match(r.out, /^::warning::Not sent/);
  assert.equal((await run(undefined, { CWS_PUBLISHER_ID: '' })).code, 1);
  r = await run(undefined, { CWS_SERVICE_ACCOUNT: 'topsecret{' });
  assert.equal(r.code, 1); assert.ok(!r.out.includes('topsecret'));
  assert.deepEqual(calls, []);
});
