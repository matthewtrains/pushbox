// Drives the app on an emulator against a real PushBox server: sign in, send, share, update itself.
// Usage: node e2e.mjs older.apk app-dir screenshot-dir   (app-dir holds pushbox.apk and pushbox.json)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [older, appDir, shots] = process.argv.slice(2).map(p => path.resolve(p));
const SERVER = path.resolve(import.meta.dirname, '../../server');
const PKG = 'io.github.matthewtrains.pushbox', TOKEN = 'testtoken12345', PORT = 8080;
const newest = JSON.parse(fs.readFileSync(path.join(appDir, 'pushbox.json')));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pushbox-e2e-'));
fs.mkdirSync(shots, { recursive: true });

const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8', maxBuffer: 1e8, timeout: 60000 });
const sh = cmd => adb('shell', cmd);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shot = name => fs.writeFileSync(path.join(shots, name + '.png'), execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 1e8 }));
async function until(what, f, ms = 60000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(700)) { const v = await f(); if (v) return v; }
  throw new Error('Timed out waiting for ' + what);
}
const api = async (p, o = {}) => (await fetch(`http://127.0.0.1:${PORT}${p}`, { ...o, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' } })).json();

let server;
async function startServer(env) {
  server = spawn(process.execPath, ['server.js'], { cwd: SERVER, stdio: 'inherit', env: { ...process.env, PORT, AUTH_TOKEN: TOKEN, DATA_DIR: data, ...env } });
  await until('the server', () => fetch(`http://127.0.0.1:${PORT}/healthz`).then(r => r.ok, () => false));
}
const stopServer = () => new Promise(r => { server.once('exit', r); server.kill(); });

function nodes() {
  let xml; // the dump fails now and then while the screen is changing
  try { xml = sh('rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml >/dev/null && cat /sdcard/ui.xml'); } catch { return []; }
  return [...xml.matchAll(/<node [^>]*>/g)].map(([n]) => {
    const at = k => (n.match(new RegExp(` ${k}="([^"]*)"`)) || [])[1] || '';
    const [x1, y1, x2, y2] = at('bounds').match(/\d+/g).map(Number);
    return { text: at('text'), desc: at('content-desc'), id: at('resource-id').split('/').pop(), pkg: at('package'), focused: at('focused') === 'true', x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
  });
}
const find = (what, test, ms) => until(what, () => nodes().find(test), ms);
const says = t => n => n.text.toLowerCase().includes(t.toLowerCase());
const is = t => n => n.text.toLowerCase() === t.toLowerCase();
const tap = n => sh(`input tap ${n.x} ${n.y}`);
// The keyboard moves the form when it opens, so a tap can miss: only go on once the right field has it.
async function fill(id, text) {
  await until(`"${text}" in ${id}`, async () => {
    const field = nodes().find(n => n.id === id);
    if (!field) return false;
    if (!field.focused) { tap(field); await sleep(700); return false; }
    sh('input keyevent KEYCODE_MOVE_END');
    sh(`input keyevent ${Array(45).fill('KEYCODE_DEL').join(' ')}`);
    sh(`input text '${text}'`);
    const now = nodes().find(n => n.id === id)?.text || '';
    return now === text || /^\u2022+.$/.test(now) && now.length === text.length; // the token field shows dots, and for a moment the last letter
  });
}
const version = () => Number(sh(`dumpsys package ${PKG}`).match(/versionCode=(\d+)/)?.[1]);

try {
  // Right after booting, Android is so busy that any app may be reported as not responding.
  await until('the emulator to settle', () => Number(sh('cat /proc/loadavg').split(' ')[0]) < 3, 240000).catch(e => console.log(e.message));
  await startServer({ APP_DIR: path.join(data, 'none') });
  adb('install', older);
  assert.equal(version(), newest.versionCode - 1);

  console.log('# sign in');
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  await fill('server', '10.0.2.2:8080');
  await fill('token', 'wrong');
  await fill('device', 'Emulator');
  shot('1-setup');
  tap(await find('Connect', n => n.id === 'connect'));
  await find('the wrong-token message', says('rejected the token'));
  await fill('token', TOKEN);
  tap(await find('Connect', n => n.id === 'connect'));
  await until('the device to register', async () => (await api('/api/devices')).some(d => d.name === 'Emulator' && d.type === 'phone'));

  console.log('# the web page is signed in and live');
  await api('/api/pushes', { method: 'POST', body: JSON.stringify({ body: 'Hello from the PC', source: 'PC' }) });
  await find('the push on screen', n => (n.text + n.desc).includes('Hello from the PC'));
  shot('2-main');

  console.log('# share text');
  sh(`am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT 'https://example.com/a' -n ${PKG}/.ShareActivity`);
  tap(await find('the device list', is('All devices')));
  await until('the shared link', async () => (await api('/api/pushes')).some(p => p.type === 'link' && p.url === 'https://example.com/a' && p.source === 'Emulator'));

  console.log('# share a file');
  sh('mkdir -p /sdcard/Download; echo shared-file-content > /sdcard/Download/e2e.txt');
  sh('content insert --uri content://media/external/file --bind _data:s:/sdcard/Download/e2e.txt --bind mime_type:s:text/plain 2>/dev/null || true');
  const row = sh('content query --uri content://media/external/file --projection _id:_display_name').split('\n').find(l => l.includes('e2e.txt'));
  const media = 'content://media/external/file/' + row.match(/_id=(\d+)/)[1];
  sh(`am start -W --grant-read-uri-permission -a android.intent.action.SEND -t text/plain --eu android.intent.extra.STREAM ${media} -d ${media} -n ${PKG}/.ShareActivity`);
  tap(await find('the device list', is('All devices')));
  const file = await until('the shared file', async () => (await api('/api/pushes')).find(p => p.file)?.file);
  assert.equal(file.name, 'e2e.txt');
  assert.equal(file.size, 20);

  console.log('# menu: up to date');
  sh(`am force-stop ${PKG}`);
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  tap(await find('the ⋮ button', n => n.pkg === PKG && (n.text.includes('⋮') || n.text === 'Settings' || n.desc === 'Settings')));
  const check = await find('the menu', is('Check for updates'));
  shot('3-menu');
  tap(check);
  await find('up to date', says('is up to date'));
  tap(await find('Close', is('Close')));

  console.log('# the server is updated and brings a new app');
  await stopServer();
  await startServer({ APP_DIR: appDir });
  sh('input keyevent KEYCODE_HOME');
  await sleep(1000);
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  await find('the update offer', says('Update available'));
  shot('4-update');
  tap(await find('Update', is('Update')));
  await find('the permission step', says('One-time permission'));
  shot('5-permission');
  tap(await find('Open settings', is('Open settings')));
  tap(await find('the Android switch', n => /allow from this source/i.test(n.text)));
  await sleep(1500);
  sh('input keyevent KEYCODE_BACK');
  let asked = false;
  await until('the new version', () => {
    if (version() === newest.versionCode) return true;
    const ui = nodes();
    const failed = ui.find(says('Update failed'));
    assert.ok(!failed, 'update failed: ' + ui.map(n => n.text).filter(Boolean).join(' | '));
    const later = ui.find(n => n.pkg === PKG && is('Update')(n)); // Android closes the app when the permission changes
    const confirm = ui.find(n => n.pkg !== PKG && is('Update')(n));
    if (confirm) { asked = true; shot('6-android-asks'); }
    if (confirm || later) tap(confirm || later);
    else if (!ui.some(n => n.pkg === PKG)) sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
    return false;
  }, 120000);
  console.log(asked ? 'Android asked for confirmation' : 'installed without a confirmation');

  console.log('# still signed in after the update');
  await sleep(3000);
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  await find('the earlier push', n => (n.text + n.desc).includes('Hello from the PC'));
  shot('7-after-update');
  console.log('OK');
} catch (e) {
  try { shot('failure'); fs.writeFileSync(path.join(shots, 'logcat.txt'), adb('logcat', '-d')); console.error(nodes().map(n => `${n.pkg} ${n.id} "${n.text}" ${n.desc}`).join('\n')); } catch {}
  try { console.error(adb('logcat', '-d', '-s', 'AndroidRuntime:E').slice(-4000)); } catch {}
  try { // if Android says the app isn't responding: why, and what its main thread was doing
    console.error(sh("logcat -d -s ActivityManager:E | tail -60"));
    adb('root'); adb('wait-for-device');
    console.error(sh(`for f in /data/anr/*; do grep -A45 '^"main"' $f | head -50; done`));
  } catch {}
  console.error(e);
  process.exitCode = 1;
} finally { server?.kill(); }
