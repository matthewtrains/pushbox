const $ = s => document.querySelector(s);
(async () => {
  const c = await PB.cfg();
  $('#server').value = c.server || ''; $('#token').value = c.token || '';
  $('#device').value = c.device || ('Desktop-' + (navigator.userAgent.includes('Edg') ? 'Edge' : 'Chrome'));
})();
$('#save').onclick = async () => {
  const server = $('#server').value.trim().replace(/\/+$/, '');
  const token = $('#token').value.trim(), device = $('#device').value.trim();
  $('#st').textContent = 'Testing…';
  try {
    const r = await fetch(server + '/api/ping', { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error(r.status === 401 ? 'Wrong token' : 'HTTP ' + r.status);
    await chrome.storage.local.set({ server, token, device });
    await PB.register();
    $('#st').textContent = '✓ Connected and saved.';
  } catch (e) { $('#st').textContent = '✗ ' + e.message; }
};
