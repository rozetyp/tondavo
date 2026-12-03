'use strict';
// The pairing page on your computer: a big QR, live status, and "connected" when a phone pairs.
// It holds the pairing secret, so it gets its own server on 127.0.0.1 with a random token in the path:
// the edge and the --lan bridge can't reach it, and other sites can't guess its address.
const http = require('http');
const crypto = require('crypto');
const { encodeQrMatrix } = require('./qr');

function qrSvg(text) {
  const m = encodeQrMatrix(text);
  const n = m.length;
  const finder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  let dots = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (m[r][c] && !finder(r, c)) dots += `<rect x="${c + 0.06}" y="${r + 0.06}" width="0.88" height="0.88" rx="0.28"/>`;
  }
  // Finder patterns drawn as rounded squares; their 1:1:3:1:1 proportions are what scanners look for, so they stay exact.
  const eye = (x, y) => `<path fill-rule="evenodd" d="M${x + 1.6} ${y}h3.8a1.6 1.6 0 0 1 1.6 1.6v3.8a1.6 1.6 0 0 1-1.6 1.6h-3.8a1.6 1.6 0 0 1-1.6-1.6v-3.8a1.6 1.6 0 0 1 1.6-1.6zM${x + 1.7} ${y + 1}h3.6a.7.7 0 0 1 .7.7v3.6a.7.7 0 0 1-.7.7h-3.6a.7.7 0 0 1-.7-.7v-3.6a.7.7 0 0 1 .7-.7z"/><rect x="${x + 2}" y="${y + 2}" width="3" height="3" rx="0.8"/>`;
  return `<svg viewBox="-3 -3 ${n + 6} ${n + 6}" role="img" aria-label="QR code to pair your phone"><rect x="-3" y="-3" width="${n + 6}" height="${n + 6}" fill="#fff"/><g fill="#1b2333">${dots}${eye(0, 0)}${eye(n - 7, 0)}${eye(0, n - 7)}</g></svg>`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function html({ openUrl, target, lan }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair your phone · tondavo</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1b2333"/><g fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12.6 5.5h-1.3A2.3 2.3 0 0 0 9 7.8v16.4a2.3 2.3 0 0 0 2.3 2.3h1.3"/><path d="M19.4 5.5h1.3A2.3 2.3 0 0 1 23 7.8v16.4a2.3 2.3 0 0 1-2.3 2.3h-1.3"/></g></svg>')}">
<style>
  :root { --ink: #1b2333; --muted: #667085; --line: #e4e7ec; --green: #14804a; --bg: #f5f6f8; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, sans-serif; }
  main { display: grid; grid-template-columns: auto minmax(0, 340px); gap: 56px; align-items: center; padding: 40px 24px; }
  .phone { position: relative; width: 340px; padding: 34px 30px; }
  .phone::before, .phone::after { content: ""; position: absolute; top: 0; bottom: 0; width: 46px; border: 9px solid var(--ink); border-radius: 30px; }
  .phone::before { left: 0; border-right: 0; border-top-right-radius: 0; border-bottom-right-radius: 0; }
  .phone::after { right: 0; border-left: 0; border-top-left-radius: 0; border-bottom-left-radius: 0; }
  .qr { position: relative; border-radius: 14px; overflow: hidden; }
  .qr svg { display: block; width: 100%; height: auto; transition: filter 0.4s ease, opacity 0.4s ease; }
  .done .qr svg, .closed .qr svg { filter: blur(9px); opacity: 0.35; }
  .badge { position: absolute; inset: 0; display: none; place-items: center; text-align: center; font-weight: 600; padding: 20px; }
  .done .badge.ok, .closed .badge.shut { display: grid; }
  .badge.ok b { display: block; width: 64px; height: 64px; margin: 0 auto 10px; border-radius: 50%; background: var(--green); color: #fff; font-size: 34px; line-height: 64px; }
  h1 { font-size: 26px; line-height: 1.25; margin: 0 0 10px; letter-spacing: -0.01em; }
  p { margin: 0 0 14px; color: var(--muted); }
  code { font: 14px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink); }
  .status { display: flex; gap: 12px; align-items: flex-start; border-top: 1px solid var(--line); padding-top: 18px; margin-top: 22px; min-height: 64px; }
  .spin { flex: none; width: 18px; height: 18px; margin-top: 3px; border-radius: 50%; border: 2.5px solid var(--line); border-top-color: var(--ink); animation: spin 0.9s linear infinite; }
  .done .spin, .closed .spin { display: none; }
  .status strong { display: block; font-weight: 600; }
  .status span { color: var(--muted); font-size: 14px; }
  #verb { transition: opacity 0.3s ease; }
  button { font: inherit; font-size: 14px; margin-top: 10px; padding: 7px 14px; border-radius: 8px; border: 1px solid var(--line); background: #fff; color: var(--ink); cursor: pointer; }
  button:hover { border-color: var(--ink); }
  button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
  [hidden] { display: none !important; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 760px) { main { grid-template-columns: 1fr; gap: 28px; justify-items: center; } }
  @media (prefers-reduced-motion: reduce) { .spin { animation: none; } .qr svg, #verb { transition: none; } }
</style></head>
<body><main id="page">
  <div class="phone"><div class="qr">${qrSvg(openUrl)}
    <div class="badge ok" role="status"><div><b>✓</b><span id="who">Phone connected</span></div></div>
    <div class="badge shut"><div>Pairing closed</div></div>
  </div></div>
  <div>
    <h1 id="title">Point your phone's camera at the code</h1>
    <p>It opens <code>${esc(target)}</code> on that phone ${lan ? 'over your Wi-Fi. The phone must be on the same network.' : 'over HTTPS, and only on that phone.'}</p>
    <div class="status" aria-live="polite">
      <div class="spin" aria-hidden="true"></div>
      <div>
        <strong id="line">Waiting for your phone…</strong>
        <span id="verb">polishing the lens</span><span id="left"></span>
        <div><button id="again" type="button" hidden>Show the code again</button></div>
      </div>
    </div>
  </div>
</main>
<script>
  const VERBS = ${JSON.stringify(require('./panel').VERBS)};
  const page = document.getElementById('page');
  const $ = (id) => document.getElementById(id);
  let closesAt = null, state = 'waiting', v = 0, epoch = null;
  const base = location.pathname;
  setInterval(() => { if (state !== 'waiting') return; $('verb').style.opacity = 0; setTimeout(() => { if (state === 'waiting') $('verb').textContent = VERBS[++v % VERBS.length]; $('verb').style.opacity = 1; }, 300); }, 3000);
  function set(next, device) {
    state = next;
    page.className = next;
    $('again').hidden = next === 'waiting';
    if (next === 'done') { $('title').textContent = 'Your phone is connected'; $('line').textContent = device + ' connected.'; $('who').textContent = device; $('verb').textContent = 'You can close this tab: your agent takes it from here.'; $('left').textContent = ''; $('again').textContent = 'Pair another phone'; }
    if (next === 'closed') { $('title').textContent = 'Pairing is closed'; $('line').textContent = 'The code stopped working.'; $('verb').textContent = 'A phone you already paired still connects.'; $('left').textContent = ''; $('again').textContent = 'Open pairing again'; }
    if (next === 'waiting') { $('title').textContent = "Point your phone's camera at the code"; $('line').textContent = 'Waiting for your phone…'; $('verb').textContent = VERBS[v % VERBS.length]; }
  }
  async function poll() {
    try {
      const s = await (await fetch(base + '/status', { cache: 'no-store' })).json();
      if (s.closesIn != null) closesAt = Date.now() + s.closesIn * 1000;
      if (epoch !== null && s.epoch !== epoch && state !== 'waiting') set('waiting'); // reopened from the terminal
      epoch = s.epoch;
      if (s.devices.length && state === 'waiting') set('done', s.devices[0]);
    } catch (_) { $('line').textContent = 'tondavo stopped. Start it again to pair.'; }
  }
  setInterval(() => {
    if (state !== 'waiting' || closesAt == null) return;
    const left = Math.max(0, Math.round((closesAt - Date.now()) / 1000));
    if (!left) return set('closed');
    $('left').textContent = ' · closes in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
  }, 250);
  $('again').addEventListener('click', async () => {
    await fetch(base + '/reopen', { method: 'POST' }).catch(() => {});
    epoch = null; set('waiting'); poll();
  });
  poll(); setInterval(poll, 1500);
</script></body></html>`;
}

// devices() returns the connected phones as [{ id, device }]; reopen() opens the pairing window again (edge only).
function startPairPage({ openUrl, target, lan = false, pairSeconds = null, devices, reopen }) {
  const token = crypto.randomBytes(16).toString('hex');
  let closesAt = pairSeconds == null ? null : Date.now() + pairSeconds * 1000;
  let seen = new Set(); // phones connected when pairing was last opened again: "pair another" waits for a new one
  let epoch = 0; // bumps on every reopen, so an open page knows to go back to waiting
  const again = () => {
    seen = new Set(devices().map((d) => d.id));
    epoch++;
    if (pairSeconds != null) closesAt = Date.now() + pairSeconds * 1000;
  };
  const page = html({ openUrl, target, lan });
  const server = http.createServer((req, res) => {
    const { port } = server.address();
    const okHost = req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`; // no DNS rebinding
    const p = String(req.url || '').split('?')[0]; // no URL parsing: a malformed request line must not throw
    const send = (status, type, body) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'" });
      res.end(body);
    };
    if (!okHost || !p.startsWith(`/${token}`)) return send(404, 'text/plain', 'Not found');
    if (p === `/${token}` && req.method === 'GET') return send(200, 'text/html; charset=utf-8', page);
    if (p === `/${token}/status` && req.method === 'GET') {
      return send(200, 'application/json', JSON.stringify({
        devices: devices().filter((d) => !seen.has(d.id)).map((d) => d.device),
        closesIn: closesAt == null ? null : Math.max(0, Math.round((closesAt - Date.now()) / 1000)),
        epoch
      }));
    }
    if (p === `/${token}/reopen` && req.method === 'POST') {
      again();
      if (pairSeconds != null && reopen) reopen();
      return send(204, 'text/plain', '');
    }
    send(404, 'text/plain', 'Not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      server.on('error', () => {});
      resolve({
        url: `http://127.0.0.1:${server.address().port}/${token}`,
        reopened: again, // [c] in the terminal
        isNew: (id) => !seen.has(id),
        stop() { server.close(); }
      });
    });
  });
}

module.exports = { startPairPage, qrSvg };
