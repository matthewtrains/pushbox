const PB = {
  // muteUntil in local storage: 0 = not muted, -1 = until turned back on, else a time in ms
  isMuted: until => until === -1 || until > Date.now(),
  async cfg() {
    const c = await chrome.storage.local.get(['server', 'token', 'device', 'defaultTarget']);
    if (c.server) c.server = c.server.replace(/\/+$/, '');
    return c;
  },
  async api(path, opts = {}) {
    const c = await PB.cfg();
    if (!c.server || !c.token) throw new Error('Not configured');
    return fetch(c.server + path, { ...opts, headers: { Authorization: 'Bearer ' + c.token, ...(opts.headers || {}) } });
  },
  async push(p) {
    const c = await PB.cfg();
    p.source = c.device;
    const r = await PB.api('/api/pushes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    if (!r.ok) throw new Error('Push failed (' + r.status + ')');
    return r.json();
  },
  async upload(blob, name) {
    const r = await PB.api('/api/upload?name=' + encodeURIComponent(name), { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
    if (!r.ok) throw new Error('Upload failed (' + r.status + ')');
    return r.json();
  },
  async register() {
    const c = await PB.cfg();
    if (!c.device) return;
    await PB.api('/api/devices', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: c.device, type: 'browser' }) });
  },
  async fileUrl(f, dl) {
    const c = await PB.cfg();
    return `${c.server}/files/${f.id}?token=${encodeURIComponent(c.token)}${dl ? '&dl=1' : ''}`;
  },
};
