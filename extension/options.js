const $ = s => document.querySelector(s);
// Fill the default-device list from the server (only possible once configured).
async function loadDevices(selected) {
  const c = await PB.cfg();
  const sel = $('#target');
  sel.length = 1; // keep "All devices"
  try {
    const devs = await (await PB.api('/api/devices')).json();
    for (const d of devs) if (d.name !== c.device) sel.add(new Option(d.name, d.name));
  } catch {}
  // keep a saved default even if that device isn't registered right now
  if (selected && ![...sel.options].some(o => o.value === selected)) sel.add(new Option(selected, selected));
  sel.value = selected || '';
}
(async () => {
  const c = await PB.cfg();
  $('#server').value = c.server || ''; $('#token').value = c.token || '';
  $('#device').value = c.device || ('Desktop-' + (navigator.userAgent.includes('Edg') ? 'Edge' : 'Chrome'));
  if (c.server && c.token) await loadDevices(c.defaultTarget);
})();
$('#save').onclick = async () => {
  const server = $('#server').value.trim().replace(/\/+$/, '');
  const token = $('#token').value.trim(), device = $('#device').value.trim();
  $('#st').textContent = 'Testing…';
  try {
    const r = await fetch(server + '/api/ping', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error(r.status === 401 ? 'Wrong token' : 'HTTP ' + r.status);
    const defaultTarget = $('#target').value;
    await chrome.storage.local.set({ server, token, device, defaultTarget });
    await PB.register();
    await loadDevices(defaultTarget);
    $('#st').textContent = '✓ Connected and saved.';
  } catch (e) { $('#st').textContent = '✗ ' + e.message; }
};
