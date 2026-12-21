chrome.runtime.onMessage.addListener(m => {
  if (m.type !== 'pb-copy') return;
  const t = document.createElement('textarea');
  t.value = m.text;
  document.body.appendChild(t);
  t.select();
  document.execCommand('copy');
  t.remove();
});
