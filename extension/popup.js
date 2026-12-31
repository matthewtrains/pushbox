const $ = s => document.querySelector(s);
let cfg, pushes = [], devices = [], ws;
// The toolbar popup closes on any click outside it. ⧉ opens this same page in a window that stays.
const WINDOW = location.search === '?window';
document.body.classList.toggle('window', WINDOW);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function init() {
  cfg = await PB.cfg();
  if (!cfg.server || !cfg.token || !cfg.device) { $('#list').innerHTML = '<div id="msgbox">Not configured.<br><br><button id="cfgbtn">Open settings</button></div>'; $('#cfgbtn').onclick = () => chrome.runtime.openOptionsPage(); return; }
  try {
    await PB.register();
    devices = await (await PB.api('/api/devices')).json();
    pushes = await (await PB.api('/api/pushes?limit=100')).json();
  } catch (e) { $('#list').innerHTML = '<div id="msgbox">Cannot reach server.<br>' + esc(e.message) + '</div>'; return; }
  chrome.storage.local.set({ unread: 0 }); // opening the popup marks everything read
  fillTargets(cfg.defaultTarget || ''); await render(); live(); loadFacets();
  PB.api('/api/ping').then(r => r.json()).then(j => { if (j.maxFileMB) maxMB = j.maxFileMB; }).catch(() => {});
}
function fillTargets(want = $('#target').value) {
  const sel = $('#target');
  sel.innerHTML = '<option value="">All devices</option>' + devices.filter(d => d.name !== cfg.device).map(d => `<option>${esc(d.name)}</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === want) ? want : '';
}
// Pushes that arrive while the popup is showing are already seen.
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.unread && ch.unread.newValue && document.visibilityState === 'visible') chrome.storage.local.set({ unread: 0 });
  if (area === 'local' && WINDOW && (ch.server || ch.token || ch.device)) location.reload();
});
document.addEventListener('visibilitychange', () => { if (cfg && !document.hidden) chrome.storage.local.set({ unread: 0 }); });

// ---------- mute ----------
let choosing = false;
async function showMute() {
  const { muteUntil = 0 } = await chrome.storage.local.get('muteUntil');
  const muted = PB.isMuted(muteUntil), bar = $('#mutebar');
  $('#mute').textContent = muted ? '🔕' : '🔔';
  $('#mute').title = muted ? 'Turn notifications back on' : 'Mute notifications';
  bar.hidden = !muted && !choosing;
  if (muted) bar.textContent = muteUntil === -1 ? 'Notifications are muted.' : `Notifications are muted until ${new Date(muteUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
  else if (choosing) {
    bar.textContent = 'Mute notifications:';
    for (const [text, until] of [['For 1 hour', () => Date.now() + 3600e3], ['Until I turn them on', () => -1]]) {
      const b = document.createElement('button'); b.textContent = text; b.onclick = () => setMute(until()); bar.append(b);
    }
  }
}
async function setMute(until) { choosing = false; await chrome.storage.local.set({ muteUntil: until }); await showMute(); }
$('#mute').onclick = async () => {
  const { muteUntil = 0 } = await chrome.storage.local.get('muteUntil');
  if (PB.isMuted(muteUntil)) return setMute(0);
  choosing = !choosing; showMute();
};
showMute(); setInterval(showMute, 15000); // notices when a timed mute ends
const visible = p => !p.target || p.target === cfg.device || p.source === cfg.device;
let results = [], ftimer;
const filtering = () => $('#fq').value.trim() || $('#ftype').value || $('#fext').value;
async function runSearch() {
  if (!filtering()) return render();
  const u = new URLSearchParams({ q: $('#fq').value.trim(), type: $('#ftype').value, ext: $('#fext').value, sort: 'asc', me: cfg.device, limit: 300 });
  const r = await PB.api('/api/search?' + u); if (!r.ok) return;
  results = (await r.json()).results; render();
}
async function loadFacets() {
  try { const f = await (await PB.api('/api/facets')).json(); $('#fext').innerHTML = '<option value="">.ext</option>' + f.exts.map(e => `<option value="${esc(e.ext)}">.${esc(e.ext)} (${e.n})</option>`).join(''); } catch {}
}
['#fq', '#ftype', '#fext'].forEach(i => $(i).addEventListener('input', () => { clearTimeout(ftimer); ftimer = setTimeout(runSearch, 250); }));
let renders = 0;
async function render() {
  // Built aside and swapped in at once: pushes can arrive faster than one render finishes.
  const mine = ++renders, list = document.createDocumentFragment();
  const vis = filtering() ? results : pushes.filter(visible);
  if (!vis.length) { const e = document.createElement('div'); e.id = 'msgbox'; e.textContent = 'No pushes yet'; list.append(e); }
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
  if (mine !== renders) return;
  $('#list').replaceChildren(list);
  toBottom();
}
// Images load after render and make the list taller, so go back to the newest push
// each time one loads, unless the user has scrolled up in the meantime.
let pinned = 0;
function toBottom() { const l = $('#list'); l.scrollTop = l.scrollHeight; pinned = l.scrollTop; }
$('#list').addEventListener('load', () => { if ($('#list').scrollTop >= pinned - 1) toBottom(); }, true);
$('#list').onclick = async e => {
  const a = e.target.closest('a[data-u]'); if (a) return chrome.tabs.create({ url: a.dataset.u });
  const x = e.target.closest('.x'); if (!x) return;
  // two-step delete: first click arms the button, a second click within 3 s deletes
  if (!x.classList.contains('armed')) {
    x.classList.add('armed'); x.textContent = 'Delete?';
    return setTimeout(() => { x.classList.remove('armed'); x.textContent = '✕'; }, 3000);
  }
  await PB.api('/api/pushes/' + x.dataset.id, { method: 'DELETE' });
};
function live(again) {
  ws = new WebSocket(cfg.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(cfg.token));
  ws.onopen = async () => {
    $('#dot').classList.add('on');
    if (!again) return;
    try { pushes = await (await PB.api('/api/pushes?limit=100')).json(); filtering() ? runSearch() : render(); } catch {} // missed meanwhile
  };
  ws.onclose = () => { $('#dot').classList.remove('on'); if (WINDOW) setTimeout(live, 5000, true); };
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.event === 'push' && !pushes.find(p => p.id === m.push.id)) { pushes.push(m.push); filtering() ? runSearch() : render(); }
    else if (m.event === 'delete') { pushes = pushes.filter(p => p.id !== m.id); filtering() ? runSearch() : render(); }
    else if (m.event === 'clear') { pushes = []; render(); }
    else if (m.event === 'devices') { devices = m.devices; fillTargets(); }
  };
}
const tgt = () => $('#target').value || null;
async function sendText() {
  const t = $('#text').value.trim(); if (!t) return; $('#text').value = '';
  await PB.push(/^https?:\/\/\S+$/.test(t) ? { type: 'link', url: t, target: tgt() } : { type: 'note', body: t, target: tgt() });
}
let maxMB = 100;
function showErr(m) { const e = $('#err'); e.textContent = m; e.style.display = 'block'; setTimeout(() => e.style.display = 'none', 6000); }
const fmt = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
async function upload(f) {
  const name = f.name || 'pasted-' + Date.now() + '.png';
  if (f.size > maxMB * 1048576) return showErr(`"${name}" is ${fmt(f.size)}. Server limit is ${maxMB} MB.`);
  const row = document.createElement('div'); row.className = 'up';
  row.innerHTML = '<button title="Cancel">✕</button><span></span><div class="bar"><i></i></div>';
  $('#ups').appendChild(row);
  const label = row.querySelector('span'), bar = row.querySelector('i'); label.textContent = name + ' – 0%';
  const res = await new Promise(resolve => {
    const x = new XMLHttpRequest();
    x.open('POST', cfg.server + '/api/upload?name=' + encodeURIComponent(name));
    x.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
    x.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
    x.upload.onprogress = e => { if (e.lengthComputable) { const pc = Math.round(e.loaded / e.total * 100); bar.style.width = pc + '%'; label.textContent = `${name} – ${pc}% (${fmt(e.loaded)} / ${fmt(e.total)})`; } };
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} resolve({ ok: x.status === 200, status: x.status, j }); };
    x.onerror = () => resolve({ ok: false, status: 0, j: {} });
    x.onabort = () => resolve({ cancelled: true, j: {} });
    row.querySelector('button').onclick = () => x.abort();
    x.send(f);
  });
  row.remove();
  if (res.cancelled) return;
  if (!res.ok) return showErr(res.status === 413 ? (res.j.error || 'File too large') : res.status === 0 ? 'Upload failed: connection error (check proxy upload limit)' : 'Upload failed (' + res.status + ')');
  await PB.push({ type: 'file', file: res.j, target: tgt() });
}
$('#go').onclick = sendText;
$('#text').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } };
$('#text').onpaste = async e => { for (const it of e.clipboardData.items) if (it.kind === 'file') { e.preventDefault(); await upload(it.getAsFile()); } };
$('#attach').onclick = () => $('#file').click();
$('#file').onchange = async e => { for (const f of e.target.files) await upload(f); e.target.value = ''; };

// ---------- drag and drop: files and images are uploaded, links pushed, text goes in the box ----------
let ownDrag = false, dragEnd;
const overlay = on => { $('#drop').classList.toggle('on', on); if (on) $('#drop span').textContent = 'Drop to push to ' + (tgt() || 'all devices'); };
addEventListener('dragstart', () => { ownDrag = true; });
addEventListener('dragend', () => { ownDrag = false; });
addEventListener('pointerdown', () => { ownDrag = false; }, true); // no dragend if the dragged push was redrawn
addEventListener('dragover', e => {
  if (ownDrag) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; overlay(true);
  clearTimeout(dragEnd); dragEnd = setTimeout(overlay, 300, false); // dragover repeats while something is held here
});
addEventListener('drop', async e => {
  if (ownDrag) return;
  e.preventDefault(); clearTimeout(dragEnd); overlay(false);
  if (!cfg || !cfg.server || !cfg.token || !cfg.device) return showErr('Set up PushBox in Settings first.');
  // everything must be read before the first await: the browser empties dataTransfer afterwards
  const d = e.dataTransfer, files = [], uri = d.getData('text/uri-list').split(/\r?\n/).find(l => l && !l.startsWith('#')), text = d.getData('text/plain');
  let folder = false;
  for (const it of d.items) {
    if (it.kind !== 'file') continue;
    if (it.webkitGetAsEntry()?.isDirectory) folder = true; else { const f = it.getAsFile(); if (f) files.push(f); }
  }
  try {
    for (const f of files) await upload(f);
    if (folder) showErr("Folders can't be pushed. Zip the folder and drop the zip.");
    else if (!files.length && /^https?:/i.test(uri || '')) await PB.push({ type: 'link', url: uri, target: tgt() });
    else if (!files.length && text) { const t = $('#text'); t.value += (t.value ? '\n' : '') + text; t.focus(); }
  } catch (err) { showErr(err.message); }
});
$('#popout').onclick = async () => {
  const [open] = (await chrome.runtime.getContexts({ contextTypes: ['TAB'] })).filter(c => c.documentUrl.endsWith('popup.html?window'));
  if (open) await chrome.windows.update(open.windowId, { focused: true });
  else await chrome.windows.create({ url: 'popup.html?window', type: 'popup', width: 420, height: 640 });
  window.close();
};
async function currentTab() {
  if (!WINDOW) return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  return (await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal'] })).tabs.find(t => t.active);
}
$('#page').onclick = async () => { const t = await currentTab(); await PB.push({ type: 'link', title: t.title, url: t.url, target: tgt() }); };
$('#open').onclick = () => chrome.tabs.create({ url: cfg.server });
$('#opt').onclick = () => chrome.runtime.openOptionsPage();
init();
