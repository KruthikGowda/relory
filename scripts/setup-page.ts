export function acceptsSetupHtml(accept: string | undefined): boolean {
  const preferences = new Map<string, number>();
  for (const value of accept?.split(',') ?? []) {
    const [mediaType, ...parameters] = value.toLowerCase().split(';');
    const weight = parameters.find((parameter) => /^\s*q\s*=/.test(parameter));
    const quality = weight === undefined ? 1 : Number(weight.split('=')[1]);
    if (quality >= 0 && quality <= 1) preferences.set(mediaType!.trim(), quality);
  }
  const html = preferences.get('text/html') ?? 0;
  return html > 0 && html >= (preferences.get('text/plain') ?? 0);
}

export function setupPage(command: string, origin: string): string {
  const ngrok = /\.(?:ngrok-free\.dev|ngrok-free\.app|ngrok\.app|ngrok\.io)$/.test(
    new URL(origin).hostname,
  );
  const text = command.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Relory teammate setup</title>
<style>
:root { color-scheme: light dark; font: 1rem/1.55 system-ui, sans-serif; }
body { margin: 0; }
main { max-width: 44rem; margin: 3rem auto; padding: 0 1.25rem 3rem; }
h1, h2 { line-height: 1.2; }
h1 { font-size: clamp(1.9rem, 6vw, 2.6rem); margin-bottom: .5rem; }
h2 { font-size: 1.2rem; margin-top: 2rem; }
li { margin-block: .45rem; }
label { display: block; font-weight: 600; }
textarea { color: inherit; background: Canvas; box-sizing: border-box; width: 100%; margin-top: .5rem; padding: .8rem; border: 1px solid GrayText; border-radius: .5rem; font: .9rem/1.45 ui-monospace, monospace; overflow-wrap: anywhere; resize: vertical; }
</style>
</head>
<body>
<main>
<h1>Relory teammate setup</h1>
<p>Relory is an internal engineering pilot for shared project memory and teammate handoffs.</p>
<p>Initial enrollment approves your credential. Joining a project is a separate choice. Operators can read eligible project memory, and authorized teammates can read and contribute within their permissions. Project-linked deliveries can give recipients temporary read access immediately, before operator project review.</p>
${
  ngrok
    ? `<h2>Why this link uses ngrok</h2>
<p>ngrok gives teammates an HTTPS route to the operator-hosted pilot without opening an inbound port on the host. The URL is publicly reachable and ngrok terminates HTTPS. Use only data approved for this pilot. <a href="https://ngrok.com/docs/gateway/security-dev-productivity/what-data-ngrok-can-see">What ngrok can see</a></p>`
    : ''
}
<h2>Request access</h2>
<ol>
<li>Review the installer. If an agent is helping, ask it to explain the local changes and get your approval before running setup.</li>
<li>Run the command in Terminal on your Mac and share the verification code with the pilot operator over a trusted channel.</li>
<li>Wait for approval. The installer stores your credential in macOS Keychain. Relory checks your approved project permissions on each request. Follow the client’s normal prompts for hook approval.</li>
</ol>
<p>The command downloads the installer over HTTPS and checks its SHA-256 before running it. <a href="/relory-setup.mjs">Inspect the installer</a></p>
<label for="command">Setup command</label>
<textarea id="command" rows="7" spellcheck="false" readonly>${text}</textarea>
<h2>Managed renewal</h2>
<p>On eligible Macs, managed setup checks daily for credentials within 7 days of expiry. Renewal requires operator approval and can extend access for up to 90 days. If a request has expired, use your existing username and a new pairing code.</p>
<h2>Standalone Claude plugin</h2>
<p>A standalone Claude plugin with only marketplace updates enabled uses its own credential. If you see only a marketplace update, ask the operator for help switching to managed setup.</p>
</main>
</body>
</html>`;
}
