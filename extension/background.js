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

async function onPush(p, c) {
  if (p.source === c.device) return;
  if (p.target && p.target !== c.device) return;
  const title = (p.source ? p.source + ': ' : '') + (p.title || (p.file ? p.file.name : p.url ? 'Link' : 'Note'));
  chrome.notifications.create('pb-' + p.id, {
    type: 'basic', iconUrl: 'icons/128.png', title,
    message: p.body || p.url || (p.file ? p.file.name : ''), requireInteraction: false,
  });
  chrome.storage.session.set({ ['n' + p.id]: p.url || (p.file ? await PB.fileUrl(p.file) : '') });
}
chrome.notifications.onClicked.addListener(async id => {
  const key = 'n' + id.replace('pb-', '');
  const v = (await chrome.storage.session.get(key))[key];
  const c = await PB.cfg();
  chrome.tabs.create({ url: v || c.server });
  chrome.notifications.clear(id);
});

async function refreshDevices() {
  try { devices = await (await PB.api('/api/devices')).json(); buildMenus(); } catch {}
}
function buildMenus() {
  chrome.contextMenus.removeAll(async () => {
    const c = await PB.cfg();
    const targets = [{ id: '', name: 'All devices' }, ...devices.filter(d => d.name !== c.device).map(d => ({ id: d.name, name: d.name }))];
    for (const ctx of [['page', 'Push this page'], ['link', 'Push this link'], ['image', 'Push this image'], ['selection', 'Push selected text']]) {
      const parent = 'pb-' + ctx[0];
      chrome.contextMenus.create({ id: parent, title: ctx[1] + (targets.length > 1 ? '' : ' (PushBox)'), contexts: [ctx[0]] });
      if (targets.length > 1) for (const t of targets)
        chrome.contextMenus.create({ id: parent + '|' + t.id, parentId: parent, title: t.name, contexts: [ctx[0]] });
    }
  });
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const [kind, target] = String(info.menuItemId).replace(/^pb-/, '').split('|');
  const base = { target: target || null };
  try {
    if (kind === 'page') await PB.push({ ...base, type: 'link', title: tab.title, url: tab.url });
    else if (kind === 'link') await PB.push({ ...base, type: 'link', url: info.linkUrl, title: info.selectionText || '' });
    else if (kind === 'image') await PB.push({ ...base, type: 'link', url: info.srcUrl, title: 'Image' });
    else if (kind === 'selection') await PB.push({ ...base, type: 'note', body: info.selectionText, title: tab.title, url: tab.url });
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
