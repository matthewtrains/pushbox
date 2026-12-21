// Offscreen document: the service worker has no DOM, so clipboard access happens here.
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.type === 'pb-copy') {
    const t = document.createElement('textarea');
    t.value = m.text;
    document.body.appendChild(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  } else if (m.type === 'pb-paste') {
    const t = document.createElement('textarea');
    document.body.appendChild(t);
    t.focus();
    document.execCommand('paste'); // needs the clipboardRead permission
    reply(t.value);
    t.remove();
  }
});
