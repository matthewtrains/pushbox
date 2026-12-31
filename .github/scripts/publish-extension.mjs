// Uploads the extension to the Chrome Web Store (API v2) and submits it for review.
//   node publish-extension.mjs <zip> <version>
//   node publish-extension.mjs --status        only shows what the store has
// Needs CWS_SERVICE_ACCOUNT (the service account's JSON key), CWS_PUBLISHER_ID and CWS_ITEM_ID.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const API = process.env.CWS_API || 'https://chromewebstore.googleapis.com';
const POLL_MS = Number(process.env.CWS_POLL_MS || 5000);
const { CWS_SERVICE_ACCOUNT: KEY, CWS_PUBLISHER_ID: PUBLISHER, CWS_ITEM_ID: ITEM } = process.env;
const [zip, version] = process.argv.slice(2);
const statusOnly = zip === '--status';
const say = (msg, level) => {
  console.log(level ? `::${level}::${msg}` : msg);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, msg + '\n\n');
};

async function getToken() {
  let key;
  try { key = JSON.parse(KEY); } catch {} // the parser's message could quote the key, so drop it
  if (!key?.client_email || !key.private_key) throw new Error('CWS_SERVICE_ACCOUNT is not a service account JSON key. Paste the whole file.');
  const aud = key.token_uri || 'https://oauth2.googleapis.com/token', now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/chromewebstore', aud, iat: now, exp: now + 3600 });
  const assertion = body + '.' + crypto.sign('RSA-SHA256', Buffer.from(body), key.private_key).toString('base64url');
  const r = await fetch(aud, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google rejected the service account key (${r.status}): ${j.error_description || j.error || 'no details'}`);
  return j.access_token;
}

const shown = rev => rev ? `${versionOf(rev) || '?'} (${rev.state})` : 'none';
const versionOf = rev => rev?.distributionChannels?.[0]?.crxVersion;
function compare(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}
// A release that only changes the server needs no store review. The version number doesn't count.
function unchangedSince(v) {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const manifest = ref => { const m = JSON.parse(git('show', `${ref}:extension/manifest.json`)); delete m.version; return JSON.stringify(m); };
  try {
    const tag = `refs/tags/v${v}`;
    return !git('diff', '--name-only', tag, 'HEAD', '--', ':/extension', ':(top,exclude)extension/manifest.json').trim() && manifest(tag) === manifest('HEAD');
  } catch { return false; } // no such tag: can't tell, so publish
}

async function main() {
  if (!KEY && !PUBLISHER) return say('Not sent to the Chrome Web Store: CWS_SERVICE_ACCOUNT and CWS_PUBLISHER_ID are not set. See "Releasing" in the README.', 'warning');
  if (!KEY || !PUBLISHER || !ITEM) throw new Error('Set the secret CWS_SERVICE_ACCOUNT and the variable CWS_PUBLISHER_ID; one of them is missing.');
  if (!statusOnly && !/^\d+(\.\d+){1,3}$/.test(version || '')) throw new Error(`"${version}" is not a version Chrome accepts. Use a tag like v1.2.3.`);

  const token = await getToken();
  const item = `/v2/publishers/${PUBLISHER.trim()}/items/${ITEM}`;
  const call = async (what, method, path, body, type = 'application/json') => {
    const r = await fetch(API + path, { method, body, headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': type }) } });
    const text = await r.text();
    let j = {}; try { j = JSON.parse(text); } catch {}
    if (!r.ok) throw new Error(`${what} failed (${r.status}): ${j.error?.message || text.slice(0, 300)}${j.error?.details ? ' ' + JSON.stringify(j.error.details) : ''}`);
    return j;
  };
  const status = () => call('Reading the store status', 'GET', item + ':fetchStatus');

  const now = await status();
  const live = now.publishedItemRevisionStatus, sent = now.submittedItemRevisionStatus;
  say(`In the store: ${shown(live)}. Submitted: ${shown(sent)}.`);
  if (now.takenDown) throw new Error('The store has taken this extension down. See the developer dashboard.');
  if (now.warned) say('The store has a policy warning for this extension. See the developer dashboard.', 'warning');
  if (statusOnly) return;

  const waiting = ['PENDING_REVIEW', 'STAGED'].includes(sent?.state) ? versionOf(sent) : null;
  if (waiting && compare(waiting, version) >= 0) return say(`Nothing to do: ${waiting} is already submitted.`);
  if (versionOf(live) && compare(versionOf(live), version) >= 0) return say(`Nothing to do: ${versionOf(live)} is already in the store.`);
  const newest = waiting || versionOf(live);
  if (newest && unchangedSince(newest)) return say(`Not sent: the extension is the same as ${newest}, so there is nothing for Google to review.`);

  const data = fs.readFileSync(zip);
  if (sent && ['PENDING_REVIEW', 'STAGED'].includes(sent.state)) {
    await call('Withdrawing the older submission', 'POST', item + ':cancelSubmission');
    say(`Withdrew ${waiting || 'the older version'}, which was still waiting; ${version} replaces it.`);
  }
  const up = await call('Upload', 'POST', '/upload' + item + ':upload', data, 'application/zip');
  let state = up.uploadState;
  for (let i = 0; state === 'IN_PROGRESS' && i < 60; i++) {
    await new Promise(r => setTimeout(r, POLL_MS));
    state = (await status()).lastAsyncUploadState;
  }
  if (state !== 'SUCCEEDED') throw new Error(`The store did not accept the upload (${state}). See the developer dashboard.`);
  const done = await call('Submitting for review', 'POST', item + ':publish', JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }));
  for (const w of done.warningInfo?.warnings || []) say(`Store warning: ${w.reason}: ${w.description}`, 'warning');
  say(`Sent ${version} to the Chrome Web Store (${done.state}). It goes live by itself once Google approves it.`);
}
main().catch(e => { say(e.message, 'error'); process.exitCode = 1; });
