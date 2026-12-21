importScripts('common.js');
let ws = null, devices = [];

async function connect() {
  const c = await PB.cfg();
  if (!c.server || !c.token) return;
  if (ws && ws.readyState <= 1) return;
  try {
    ws = new WebSocket(c.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(c.token));
  } catch { return; }
  ws.onopen = () => { chrome.action.setBadgeText({ text: '' }); PB.register().catch(() => {}); refreshDevices(); };
  ws.onclose = () => { chrome.action.setBadgeText({ text: '!' }); chrome.action.setBadgeBackgroundColor({ color: '#ef4444' }); };
  ws.onmessage = async ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.event === 'push') onPush(m.push, c);
    if (m.event === 'devices') { devices = m.devices; buildMenus(); }
  };
}

// ---------- incoming pushes: notification with Open / Copy buttons ----------
async function onPush(p, c) {
  if (p.source === c.device) return;
  if (p.target && p.target !== c.device) return;
  const title = (p.source ? p.source + ': ' : '') + (p.title || (p.file ? p.file.name : p.url ? 'Link' : 'Note'));
  const open = p.url || (p.file ? await PB.fileUrl(p.file) : '');
  const copy = p.body || p.url || '';
  const buttons = [];
  if (open) buttons.push({ title: p.file ? 'Open file' : 'Open' });
  if (copy) buttons.push({ title: 'Copy' });
  await chrome.storage.session.set({ ['n' + p.id]: { open, copy } });
  const opts = {
    type: 'basic', iconUrl: 'icons/128.png', title,
    message: p.body || p.url || (p.file ? p.file.name : '') || ' ', requireInteraction: false,
  };
  if (buttons.length) opts.buttons = buttons;
  chrome.notifications.create('pb-' + p.id, opts);
}
async function noteData(id) {
  const key = 'n' + id.replace('pb-', '');
  return (await chrome.storage.session.get(key))[key] || {};
}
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
async function copyText(text) {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['CLIPBOARD'], justification: 'Copy pushed text to the clipboard' });
  }
  await chrome.runtime.sendMessage({ type: 'pb-copy', text });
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
        chrome.contextMenus.create({ id: parent + '|' + t.id, parentId: parent, title: t.name, contexts: [ctx] });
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
chrome.commands.onCommand.addListener(async cmd => {
  if (cmd !== 'push-page') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try { await PB.push({ type: 'link', title: tab.title, url: tab.url }); flash('✓'); } catch { flash('!'); }
});
function flash(t) {
  chrome.action.setBadgeBackgroundColor({ color: t === '✓' ? '#22c55e' : '#ef4444' });
  chrome.action.setBadgeText({ text: t });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 2000);
}

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(() => { connect(); });
chrome.storage.onChanged.addListener((ch) => { if (ch.server || ch.token || ch.device) { try { ws && ws.close(); } catch {} ws = null; connect(); } });
connect();
