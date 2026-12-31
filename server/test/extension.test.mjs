// Runs extension/background.js in a vm with a mocked chrome.* API against a real server.
// Checks catch-up, unread badge, image previews, shortcuts and notification-data cleanup.
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXT = path.join(REPO, 'extension');
const TOKEN = 'testtoken12345';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const failures = [];
const ok = (c, n, x = '') => { c ? pass++ : (fail++, failures.push(n + ' ' + x)); };
test('extension background worker', async () => {
const port = await new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const BASE = `http://127.0.0.1:${port}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-ext-'));
const srv = spawn(process.execPath, ['server.js'], { cwd: path.join(REPO, 'server'), env: { ...process.env, PORT: String(port), AUTH_TOKEN: TOKEN, DATA_DIR: DATA } });
for (let i = 0; i < 100; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch {} await sleep(50); }
const api = (p, o = {}) => fetch(BASE + p, { ...o, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...(o.headers || {}) } });
const push = b => api('/api/pushes', { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());

// ---------- chrome mock ----------
const ev = () => { const l = []; return { addListener: f => l.push(f), fire: (...a) => l.map(f => f(...a)), l }; };
function area(name, onChanged) {
  const d = {};
  return {
    d,
    async get(k) {
      if (k == null) return { ...d };
      const ks = Array.isArray(k) ? k : [k];
      return Object.fromEntries(ks.filter(x => x in d).map(x => [x, structuredClone(d[x])]));
    },
    async set(o) { const ch = {}; for (const [k, v] of Object.entries(o)) { if (JSON.stringify(d[k]) !== JSON.stringify(v)) ch[k] = { oldValue: d[k], newValue: v }; d[k] = structuredClone(v); } if (Object.keys(ch).length) onChanged.fire(ch, name); },
    async remove(k) { const ch = {}; for (const x of [].concat(k)) if (x in d) { ch[x] = { oldValue: d[x] }; delete d[x]; } if (Object.keys(ch).length) onChanged.fire(ch, name); },
  };
}
const notes = [], badges = [], pushedByExt = [];
let failImageOnce = false;
const onChanged = ev();
const chrome = {
  storage: { onChanged },
  notifications: {
    create(id, opts, cb) {
      if (failImageOnce && opts.type === 'image') { failImageOnce = false; chrome.runtime.lastError = { message: 'Unable to download all specified images.' }; cb && cb(); chrome.runtime.lastError = undefined; return; }
      notes.push({ id, ...opts }); cb && cb();
    },
    clear() {}, onClicked: ev(), onButtonClicked: ev(), onClosed: ev(),
  },
  action: { setTitle() {}, setBadgeText: o => badges.push(o.text), setBadgeBackgroundColor() {} },
  alarms: { create() {}, onAlarm: ev() },
  runtime: { onStartup: ev(), onInstalled: ev(), onMessage: ev(), lastError: undefined, clip: '', async sendMessage(m) { return m.type === 'pb-paste' ? chrome.runtime.clip : undefined; } },
  contextMenus: { removeAll(cb) { cb && cb(); }, create() {}, onClicked: ev() },
  commands: { onCommand: ev() },
  tabs: { async query() { return [{ title: 'Tab', url: 'https://tab.test/', windowId: 1 }]; }, create() {} },
  offscreen: { async hasDocument() { return true; }, async createDocument() {} },
};
chrome.storage.local = area('local', onChanged);
chrome.storage.session = area('session', onChanged);
await chrome.storage.local.set({ server: BASE, token: TOKEN, device: 'Desk' });

// ---------- seed history, then boot the worker ----------
await push({ body: 'old 1', source: 'Phone' });
await push({ body: 'old 2', source: 'Phone' });
const ctx = vm.createContext({ chrome, fetch, WebSocket, console, setTimeout, clearTimeout, btoa, URL, structuredClone });
ctx.importScripts = f => vm.runInContext(fs.readFileSync(path.join(EXT, f), 'utf8'), ctx, { filename: f });
vm.runInContext(fs.readFileSync(path.join(EXT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
const L = chrome.storage.local.d;
const lastBadge = () => badges[badges.length - 1];
const waitFor = async (f, ms = 3000) => { for (let i = 0; i < ms / 25; i++) { if (await f()) return true; await sleep(25); } return false; };
try {
    await waitFor(() => L.lastId !== undefined);
  await sleep(200);
  ok(L.lastId === 2 && notes.length === 0, 'first run starts at latest id without replaying history', JSON.stringify({ lastId: L.lastId, notes }));

    await push({ body: 'hello from phone', source: 'Phone' });
  await waitFor(() => notes.length === 1);
  ok(notes[0]?.title === 'Phone: Note' && notes[0].message === 'hello from phone', 'live push notifies', JSON.stringify(notes));
  ok(L.unread === 1 && lastBadge() === '1', 'unread=1, badge "1"', JSON.stringify({ u: L.unread, b: lastBadge() }));
  await push({ body: 'mine', source: 'Desk' });
  await push({ body: 'for tablet', source: 'Phone', target: 'Tablet' });
  await push({ body: 'for me', source: 'Phone', target: 'Desk' });
  await waitFor(() => notes.length === 2);
  await sleep(200);
  ok(notes.length === 2 && notes[1].message === 'for me', 'own pushes and pushes for other devices are skipped', JSON.stringify(notes.map(n => n.message)));
  ok(L.lastId === 6 && L.unread === 2, 'lastId advances past skipped pushes', JSON.stringify({ lastId: L.lastId, unread: L.unread }));

    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const up = await (await fetch(BASE + '/api/upload?name=p.png', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'image/png' }, body: PNG })).json();
  await push({ type: 'file', file: up, source: 'Phone' });
  await waitFor(() => notes.length === 3);
  ok(notes[2]?.type === 'image' && notes[2].imageUrl === 'data:image/png;base64,' + PNG.toString('base64'), 'image push -> image notification with data URL', JSON.stringify(notes[2]).slice(0, 200));
  failImageOnce = true;
  await push({ type: 'file', file: up, source: 'Phone' });
  await waitFor(() => notes.length === 4);
  ok(notes[3]?.type === 'basic' && !notes[3].imageUrl, 'image notification failure falls back to basic', JSON.stringify(notes[3]));

    await chrome.storage.local.set({ unread: 0 });
  await sleep(50);
  ok(lastBadge() === '', 'badge cleared when unread reset', lastBadge());

  // muted: counted, but quiet, also when catching up; notifications return when the mute ends
  const quiet = notes.length;
  await chrome.storage.local.set({ muteUntil: Date.now() + 60000 });
  await push({ body: 'shh 1', source: 'Phone' });
  await waitFor(() => L.unread === 1);
  await chrome.storage.local.set({ muteUntil: -1 });
  vm.runInContext('ws.close()', ctx);
  await waitFor(() => lastBadge() === '!');
  await push({ body: 'shh 2', source: 'Phone' });
  vm.runInContext('connect()', ctx);
  await waitFor(() => L.unread === 2);
  await sleep(150);
  ok(notes.length === quiet && L.unread === 2, 'muted pushes count as unread without notifying', notes.length - quiet);
  await chrome.storage.local.set({ muteUntil: Date.now() - 1 });
  await push({ body: 'loud', source: 'Phone' });
  await waitFor(() => notes.length === quiet + 1);
  ok(notes[quiet]?.message === 'loud', 'notifications return once the mute has ended', JSON.stringify(notes.slice(quiet)));
  await chrome.storage.local.set({ unread: 0, muteUntil: 0 });

    vm.runInContext('ws.close()', ctx);
  await waitFor(() => lastBadge() === '!');
  ok(lastBadge() === '!', 'badge "!" when disconnected');
  await push({ body: 'missed A', source: 'Phone' });
  await push({ body: 'missed B', source: 'Phone' });
  const before = notes.length;
  vm.runInContext('connect()', ctx);
  await waitFor(() => notes.length === before + 2);
  await sleep(200);
  ok(notes.slice(before).map(n => n.message).join() === 'missed A,missed B', 'reconnect notifies the 2 missed pushes, once each', JSON.stringify(notes.slice(before).map(n => n.message)));
  ok(L.unread === 2 && lastBadge() === '2', 'unread counts missed pushes', JSON.stringify({ u: L.unread, b: lastBadge() }));
  vm.runInContext('ws.close()', ctx);
  await waitFor(() => lastBadge() === '!');
  for (let i = 0; i < 5; i++) await push({ body: 'burst ' + i, source: 'Phone' });
  const b2 = notes.length;
  vm.runInContext('connect()', ctx);
  await waitFor(() => notes.length > b2);
  await sleep(200);
  ok(notes.length === b2 + 1 && notes[b2].id === 'pb-summary' && /^5 new pushes/.test(notes[b2].title), 'more than 3 missed -> one summary notification', JSON.stringify(notes.slice(b2)));
  ok(L.unread === 7, 'unread 7', L.unread);

    const b3 = notes.length;
  vm.runInContext('ws.close(); ws = null; connect()', ctx);
  await sleep(500);
  ok(notes.length === b3, 'reconnect with nothing new -> no notifications', notes.length - b3);

    await chrome.storage.local.set({ defaultTarget: 'Phone' });
  chrome.runtime.clip = '  https://clip.test/x  ';
  await Promise.all(chrome.commands.onCommand.fire('push-clipboard'));
  chrome.runtime.clip = 'some copied text';
  await Promise.all(chrome.commands.onCommand.fire('push-clipboard'));
  await Promise.all(chrome.commands.onCommand.fire('push-page'));
  chrome.runtime.clip = '   ';
  await Promise.all(chrome.commands.onCommand.fire('push-clipboard'));
  const last = (await (await api('/api/pushes?limit=3')).json());
  ok(last[0].type === 'link' && last[0].url === 'https://clip.test/x' && last[0].target === 'Phone' && last[0].source === 'Desk', 'clipboard URL -> link to default device', JSON.stringify(last[0]));
  ok(last[1].type === 'note' && last[1].body === 'some copied text' && last[1].target === 'Phone', 'clipboard text -> note', JSON.stringify(last[1]));
  ok(last[2].type === 'link' && last[2].url === 'https://tab.test/' && last[2].target === 'Phone', 'Alt+Shift+U -> default device', JSON.stringify(last[2]));
  ok(badges.includes('!'), 'empty clipboard flashes "!"');

    for (let i = 0; i < 60; i++) await vm.runInContext(`rememberNote(${1000 + i}, { open: '', copy: '' })`, ctx);
  const keys = Object.keys(chrome.storage.session.d).filter(k => /^n\d+$/.test(k));
  ok(keys.length === 50 && keys.includes('n1059') && !keys.includes('n1000'), 'session storage keeps newest 50', keys.length);
} finally {
  srv.kill();
  try { vm.runInContext('ws && ws.close()', ctx); } catch {}
  await sleep(300);
  fs.rmSync(DATA, { recursive: true, force: true });
}
assert.deepEqual(failures, []);
});
