const $ = s => document.querySelector(s);
let cfg, pushes = [], devices = [], ws;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function init() {
  cfg = await PB.cfg();
  if (!cfg.server || !cfg.token || !cfg.device) { $('#list').innerHTML = '<div id="msgbox">Not configured.<br><br><button id="cfgbtn">Open settings</button></div>'; $('#cfgbtn').onclick = () => chrome.runtime.openOptionsPage(); return; }
  try {
    await PB.register();
    devices = await (await PB.api('/api/devices')).json();
    pushes = await (await PB.api('/api/pushes?limit=100')).json();
  } catch (e) { $('#list').innerHTML = '<div id="msgbox">Cannot reach server.<br>' + esc(e.message) + '</div>'; return; }
  fillTargets(); await render(); live();
}
function fillTargets() {
  $('#target').innerHTML = '<option value="">All devices</option>' + devices.filter(d => d.name !== cfg.device).map(d => `<option>${esc(d.name)}</option>`).join('');
}
const visible = p => !p.target || p.target === cfg.device || p.source === cfg.device;
async function render() {
  const list = $('#list'); list.innerHTML = '';
  const vis = pushes.filter(visible);
  if (!vis.length) list.innerHTML = '<div id="msgbox">No pushes yet</div>';
  for (const p of vis) {
    const el = document.createElement('div'); el.className = 'msg' + (p.source === cfg.device ? ' mine' : '');
    let h = '';
    if (p.title) h += `<div class="t">${esc(p.title)}</div>`;
    if (p.body) h += `<div class="b">${esc(p.body).replace(/(https?:\/\/[^\s<]+)/g, '<a data-u="$1">$1</a>')}</div>`;
    if (p.url) h += `<div><a data-u="${esc(p.url)}">${esc(p.url)}</a></div>`;
    if (p.file) {
      const u = await PB.fileUrl(p.file);
      if (/^image\//.test(p.file.mime)) h += `<img src="${esc(u)}">`;
      h += `<div>📎 <a data-u="${esc(await PB.fileUrl(p.file, 1))}">${esc(p.file.name)}</a></div>`;
    }
    h += `<div class="m"><span>${esc(p.source || '?')}${p.target ? ' → ' + esc(p.target) : ''}</span><span>${new Date(p.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><button class="x" data-id="${p.id}">✕</button></div>`;
    el.innerHTML = h; list.appendChild(el);
  }
  list.scrollTop = list.scrollHeight;
}
$('#list').onclick = async e => {
  const a = e.target.closest('a[data-u]'); if (a) return chrome.tabs.create({ url: a.dataset.u });
  const x = e.target.closest('.x'); if (x) await PB.api('/api/pushes/' + x.dataset.id, { method: 'DELETE' });
};
function live() {
  ws = new WebSocket(cfg.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(cfg.token));
  ws.onopen = () => $('#dot').classList.add('on');
  ws.onclose = () => $('#dot').classList.remove('on');
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.event === 'push' && !pushes.find(p => p.id === m.push.id)) { pushes.push(m.push); render(); }
    else if (m.event === 'delete') { pushes = pushes.filter(p => p.id !== m.id); render(); }
    else if (m.event === 'clear') { pushes = []; render(); }
    else if (m.event === 'devices') { devices = m.devices; fillTargets(); }
  };
}
const tgt = () => $('#target').value || null;
async function sendText() {
  const t = $('#text').value.trim(); if (!t) return; $('#text').value = '';
  await PB.push(/^https?:\/\/\S+$/.test(t) ? { type: 'link', url: t, target: tgt() } : { type: 'note', body: t, target: tgt() });
}
async function upload(f) {
  const r = await PB.api('/api/upload?name=' + encodeURIComponent(f.name || 'pasted-' + Date.now() + '.png'), { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f });
  if (!r.ok) return alert('Upload failed'); await PB.push({ type: 'file', file: await r.json(), target: tgt() });
}
$('#go').onclick = sendText;
$('#text').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } };
$('#text').onpaste = async e => { for (const it of e.clipboardData.items) if (it.kind === 'file') { e.preventDefault(); await upload(it.getAsFile()); } };
$('#attach').onclick = () => $('#file').click();
$('#file').onchange = async e => { for (const f of e.target.files) await upload(f); e.target.value = ''; };
$('#page').onclick = async () => { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); await PB.push({ type: 'link', title: t.title, url: t.url, target: tgt() }); };
$('#open').onclick = () => chrome.tabs.create({ url: cfg.server });
$('#opt').onclick = () => chrome.runtime.openOptionsPage();
init();
