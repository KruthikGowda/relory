export const directComposeHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Compose a Relory handoff</title>
<style>
:root { color-scheme: light dark; font: 1rem system-ui, sans-serif; }
main { max-width: 42rem; margin: 3rem auto; padding: 0 1rem; }
textarea, input, button { box-sizing: border-box; font: inherit; padding: .65rem; }
label, textarea { display: block; margin-block: .5rem; }
textarea { width: 100%; min-height: 15rem; resize: vertical; }
p { line-height: 1.5; }
</style>
<script src="/admin/direct-compose.js" defer></script></head>
<body><main><h1>Compose a handoff</h1>
<p id="status" role="status" aria-live="polite">Checking the Relory link…</p>
<form id="login" hidden><label for="access">Relory console access key</label>
<input id="access" type="password" autocomplete="current-password" required>
<button>Sign in</button></form>
<form id="compose" hidden><p id="route"></p>
<p>Enter wording you are authorized to share. Use an authorized source link for restricted code, logs, or records.</p>
<label for="note">Message</label><textarea id="note" maxlength="8000" required></textarea>
<p id="limit">0 of 8,000 UTF-8 bytes</p><button id="send">Send</button></form>
</main></body></html>`;

export const directComposeScript = `
'use strict';
const link = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const status = document.getElementById('status');
const login = document.getElementById('login');
const access = document.getElementById('access');
const compose = document.getElementById('compose');
const note = document.getElementById('note');
const send = document.getElementById('send');
const limits = document.getElementById('limit');
async function post(path, data) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    credentials: 'same-origin',
  });
  return { code: response.status, data: await response.json() };
}
function delivered(data) {
  note.value = '';
  compose.hidden = true;
  status.textContent = 'Sent to the Relory inbox.' + (data.sharing_guidance ? ' ' + data.sharing_guidance : '');
}
async function load() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(link)) {
    status.textContent = 'Open a new compose link from Claude or Codex.';
    return;
  }
  const result = await post('/admin/direct-compose/info', { link });
  if (result.code === 401) {
    login.hidden = false;
    status.textContent = 'Sign in to the Relory console to continue.';
  } else if (result.data.stage === 'sent') {
    delivered(result.data);
  } else if (result.code !== 200) {
    status.textContent = 'This compose link is unavailable. Open a new link from Claude or Codex.';
  } else {
    login.hidden = true;
    status.textContent = result.data.verified_reference === true
      ? 'The selected source is already shared with both people. It will be attached if access is still current.'
      : result.data.verified_reference === false
        ? 'The selected source is unavailable to one participant and will appear as [redacted].'
        : '';
    document.getElementById('route').textContent = 'From ' + result.data.sender + ' to ' + result.data.recipient;
    compose.hidden = false;
    note.focus();
  }
}
function unavailable() { status.textContent = 'Relory is temporarily unavailable. Try again.'; }
function count() {
  const bytes = new TextEncoder().encode(note.value).length;
  limits.textContent = bytes.toLocaleString() + ' of 8,000 UTF-8 bytes';
  send.disabled = bytes > 8000;
}
login.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const attempt = await post('/admin/login', { token: access.value });
    access.value = '';
    if (attempt.code === 200) await load();
    else status.textContent = 'Sign-in was unsuccessful.';
  } catch { unavailable(); }
});
note.addEventListener('input', count);
compose.addEventListener('submit', async (event) => {
  event.preventDefault();
  send.disabled = true;
  try {
    const result = await post('/admin/direct-compose/send', { link, note: note.value });
    if (result.code === 200) delivered(result.data);
    else if (result.code === 401) {
      compose.hidden = true;
      login.hidden = false;
      status.textContent = 'Your console session expired. Sign in to continue.';
    } else if (result.code === 404) status.textContent = 'This compose link expired. Keep a copy of your message and open a new link.';
    else unavailable();
  } catch { unavailable(); }
  finally { count(); }
});
load().catch(unavailable);
`;
