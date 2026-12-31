importScripts('common.js');
let ws = null, devices = [], offline = false;

// Incoming pushes are handled one batch at a time so a live push and a catch-up
// fetch can't both notify for the same id.
let queue = Promise.resolve();
const serial = fn => (queue = queue.then(fn).catch(e => console.warn('PushBox:', e)));

async function connect() {
  const c = await PB.cfg();
  if (!c.server || !c.token) return;
  if (ws && ws.readyState <= 1) return;
  try {
    ws = new WebSocket(c.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(c.token));
  } catch { return; }
  ws.onopen = () => { offline = false; updateBadge(); PB.register().catch(() => {}); refreshDevices(); serial(() => catchUp(c)); };
  ws.onclose = () => { offline = true; updateBadge(); };
  ws.onmessage = async ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.event === 'push') serial(() => receive([m.push], c, false));
    if (m.event === 'clear') chrome.storage.local.set({ unread: 0 });
    if (m.event === 'devices') { devices = m.devices; buildMenus(); }
  };
}

// ---------- catch-up + unread count ----------
// lastId = newest push id this browser has seen; stored so it survives worker restarts.
async function catchUp(c) {
  const { lastId } = await chrome.storage.local.get('lastId');
  if (lastId === undefined) { // first run: start from now instead of replaying history
    const latest = await (await PB.api('/api/pushes?limit=1')).json();
    await chrome.storage.local.set({ lastId: latest.length ? latest[latest.length - 1].id : 0 });
    return;
  }
  const r = await PB.api('/api/pushes?after=' + lastId);
  if (r.ok) await receive(await r.json(), c, true);
}
const forMe = (p, c) => p.source !== c.device && (!p.target || p.target === c.device);
async function receive(list, c, catchingUp) {
  const { lastId = 0, unread = 0 } = await chrome.storage.local.get(['lastId', 'unread']);
  const fresh = list.filter(p => p.id > lastId);
  if (!fresh.length) return;
  const mine = fresh.filter(p => forMe(p, c));
  await chrome.storage.local.set({ lastId: Math.max(...fresh.map(p => p.id)), unread: unread + mine.length });
  const { muteUntil = 0 } = await chrome.storage.local.get('muteUntil');
  if (PB.isMuted(muteUntil)) return; // still counted as unread, just quiet
  if (catchingUp && mine.length > 3) return notifySummary(mine, c);
  for (const p of mine) await notify(p, c);
}
async function updateBadge() {
  const { unread = 0, muteUntil = 0 } = await chrome.storage.local.get(['unread', 'muteUntil']);
  const muted = PB.isMuted(muteUntil);
  chrome.action.setTitle({ title: muted ? 'PushBox (muted)' : 'PushBox' });
  if (offline) {
    chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    return chrome.action.setBadgeText({ text: '!' });
  }
  chrome.action.setBadgeBackgroundColor({ color: muted ? '#6b7280' : '#4f46e5' });
  chrome.action.setBadgeText({ text: unread ? (unread > 99 ? '99+' : String(unread)) : '' });
}

// ---------- notifications with Open / Copy buttons ----------
const PREVIEW_MIME = /^image\/(png|jpeg|gif|webp)$/;
const PREVIEW_MAX = 5 * 1024 * 1024;
async function notify(p, c) {
  const title = (p.source ? p.source + ': ' : '') + (p.title || (p.file ? p.file.name : p.url ? 'Link' : 'Note'));
  const open = p.url || (p.file ? await PB.fileUrl(p.file) : '');
  const copy = p.body || p.url || '';
  const buttons = [];
  if (open) buttons.push({ title: p.file ? 'Open file' : 'Open' });
  if (copy) buttons.push({ title: 'Copy' });
  await rememberNote(p.id, { open, copy });
  const opts = {
    type: 'basic', iconUrl: 'icons/128.png', title,
    message: p.body || p.url || (p.file ? p.file.name : '') || ' ', requireInteraction: false,
  };
  if (buttons.length) opts.buttons = buttons;
  if (p.file && PREVIEW_MIME.test(p.file.mime || '') && p.file.size <= PREVIEW_MAX) {
    const img = await toDataUrl(await PB.fileUrl(p.file)).catch(() => null);
    if (img) { opts.type = 'image'; opts.imageUrl = img; }
  }
  await createNote('pb-' + p.id, opts);
}
function createNote(id, opts) {
  return new Promise(resolve => chrome.notifications.create(id, opts, () => {
    // an image Chrome can't decode makes the whole notification fail: retry without it
    if (chrome.runtime.lastError && opts.type === 'image') {
      const { imageUrl, ...basic } = opts;
      return chrome.notifications.create(id, { ...basic, type: 'basic' }, () => resolve());
    }
    resolve();
  }));
}
async function notifySummary(list, c) {
  await rememberNote('summary', { open: c.server, copy: '' });
  const lines = list.slice(-5).map(p => (p.source || '?') + ': ' + (p.title || p.body || p.url || (p.file && p.file.name) || '').slice(0, 60));
  await createNote('pb-summary', {
    type: 'basic', iconUrl: 'icons/128.png', title: `${list.length} new pushes while you were away`,
    message: lines.join('\n'), buttons: [{ title: 'Open' }],
  });
}
// Notification data lives in session storage; keep only the newest 50 entries.
async function rememberNote(id, v) {
  const keys = Object.keys(await chrome.storage.session.get(null)).filter(k => /^n\d+$/.test(k)).sort((a, b) => a.slice(1) - b.slice(1));
  if (keys.length >= 50) await chrome.storage.session.remove(keys.slice(0, keys.length - 49));
  await chrome.storage.session.set({ ['n' + id]: v });
}
async function toDataUrl(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const u8 = new Uint8Array(await r.arrayBuffer());
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return `data:${r.headers.get('content-type') || 'image/png'};base64,${btoa(s)}`;
}
async function noteData(id) {
  const key = 'n' + id.replace('pb-', '');
  return (await chrome.storage.session.get(key))[key] || {};
}
chrome.notifications.onClosed.addListener((id, byUser) => {
  if (byUser) chrome.storage.session.remove('n' + id.replace('pb-', ''));
});
chrome.notifications.onClicked.addListener(async id => {
  const v = await noteData(id);
  const c = await PB.cfg();
  chrome.tabs.create({ url: v.open || c.server });
  chrome.notifications.clear(id);
});
chrome.notifications.onButtonClicked.addListener(async (id, idx) => {
  const v = await noteData(id);
  const action = [v.open ? 'open' : null, v.copy ? 'copy' : null].filter(Boolean)[idx];
  if (action === 'open') chrome.tabs.create({ url: v.open });
  if (action === 'copy') await copyText(v.copy);
  chrome.notifications.clear(id);
});
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  try {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['CLIPBOARD'], justification: 'Copy pushed text to, and push text from, the clipboard' });
  } catch (e) { if (!/single offscreen/i.test(e.message)) throw e; } // created concurrently
}
async function copyText(text) {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ type: 'pb-copy', text });
}
async function readClipboard() {
  await ensureOffscreen();
  return (await chrome.runtime.sendMessage({ type: 'pb-paste' })) || '';
}

async function refreshDevices() {
  try { devices = await (await PB.api('/api/devices')).json(); buildMenus(); } catch {}
}

// ---------- right-click actions ----------
const ITEMS = [
  ['page', 'Push this page', 'page'],
  ['shot', 'Push screenshot of tab', 'page'],
  ['tabs', 'Push all tabs in window', 'page'],
  ['link', 'Push this link', 'link'],
  ['image', 'Push this image', 'image'],
  ['imagelink', 'Push image link only', 'image'],
  ['selection', 'Push selected text', 'selection'],
];
function buildMenus() {
  chrome.contextMenus.removeAll(async () => {
    const c = await PB.cfg();
    const targets = [{ id: '', name: 'All devices' }, ...devices.filter(d => d.name !== c.device).map(d => ({ id: d.name, name: d.name }))];
    for (const [kind, label, ctx] of ITEMS) {
      const parent = 'pb-' + kind;
      chrome.contextMenus.create({ id: parent, title: label + (targets.length > 1 ? '' : ' (PushBox)'), contexts: [ctx] });
      if (targets.length > 1) for (const t of targets)
        chrome.contextMenus.create({ id: parent + '|' + t.id, parentId: parent, title: t.name + (t.id === (c.defaultTarget || '') ? '  (default)' : ''), contexts: [ctx] });
    }
  });
}
function stamp() { return new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19); }
function imageName(url, mime) {
  if (!url.startsWith('data:')) {
    try {
      const n = decodeURIComponent(new URL(url).pathname.split('/').pop());
      if (n && n.includes('.')) return n.slice(0, 100);
    } catch {}
  }
  const ext = (mime || 'image/png').split('/')[1].split('+')[0];
  return 'image-' + stamp() + '.' + ext;
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const [kind, target] = String(info.menuItemId).replace(/^pb-/, '').split('|');
  const base = { target: target || null };
  try {
    if (kind === 'page') await PB.push({ ...base, type: 'link', title: tab.title, url: tab.url });
    else if (kind === 'link') await PB.push({ ...base, type: 'link', url: info.linkUrl, title: info.selectionText || '' });
    else if (kind === 'imagelink') await PB.push({ ...base, type: 'link', url: info.srcUrl, title: 'Image' });
    else if (kind === 'selection') await PB.push({ ...base, type: 'note', body: info.selectionText, title: tab.title, url: tab.url });
    else if (kind === 'image') {
      let blob = null;
      try {
        const r = await fetch(info.srcUrl, { credentials: 'include' });
        if (r.ok) blob = await r.blob();
      } catch {}
      if (blob && (blob.type || '').startsWith('image/')) {
        const file = await PB.upload(blob, imageName(info.srcUrl, blob.type));
        await PB.push({ ...base, type: 'file', title: tab.title, file });
      } else {
        await PB.push({ ...base, type: 'link', url: info.srcUrl, title: 'Image' });
      }
    } else if (kind === 'shot') {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      const blob = await (await fetch(dataUrl)).blob();
      const file = await PB.upload(blob, 'screenshot-' + stamp() + '.png');
      await PB.push({ ...base, type: 'file', title: tab.title, url: tab.url, file });
    } else if (kind === 'tabs') {
      const tabs = (await chrome.tabs.query({ currentWindow: true })).filter(t => /^https?:/.test(t.url || ''));
      if (!tabs.length) throw new Error('No tabs');
      await PB.push({ ...base, type: 'note', title: tabs.length + ' tabs', body: tabs.map(t => (t.title || '') + '\n' + t.url).join('\n\n') });
    }
    flash('✓');
  } catch (e) { flash('!'); }
});
// Keyboard shortcuts send to the default device chosen in Options (or all devices).
chrome.commands.onCommand.addListener(async cmd => {
  const c = await PB.cfg();
  const target = c.defaultTarget || null;
  try {
    if (cmd === 'push-page') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await PB.push({ type: 'link', title: tab.title, url: tab.url, target });
    } else if (cmd === 'push-clipboard') {
      const text = (await readClipboard()).trim();
      if (!text) throw new Error('Clipboard has no text');
      await PB.push(/^https?:\/\/\S+$/.test(text) ? { type: 'link', url: text, target } : { type: 'note', body: text, target });
    } else return;
    flash('✓');
  } catch { flash('!'); }
});
function flash(t) {
  chrome.action.setBadgeBackgroundColor({ color: t === '✓' ? '#22c55e' : '#ef4444' });
  chrome.action.setBadgeText({ text: t });
  setTimeout(updateBadge, 2000);
}

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { connect(); updateBadge(); }); // the badge also shows when a mute ends
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => { connect(); });
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch.unread || ch.muteUntil) updateBadge();
  if (ch.defaultTarget) buildMenus();
  if (ch.server || ch.token) chrome.storage.local.remove('lastId'); // new server: start fresh
  if (ch.server || ch.token || ch.device) { try { ws && ws.close(); } catch {} ws = null; connect(); }
});
updateBadge();
connect();
