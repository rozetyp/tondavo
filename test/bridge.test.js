'use strict';
process.env.TONDAVO_NO_BROWSER = '1'; // spawned CLIs must not open pairing pages in this computer's browser

// Two ways a real dev server broke behind tondavo (found 2026-12-02 with Vite 8.4 and Next.js 16.5):
// Vite listens on ::1 only, and Next 16.2+ blocks dev files whose Origin isn't localhost.
//   node test/bridge.test.js

const assert = require('assert');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { localOrigin, createBridgeServer } = require('../lib/server');

(async () => {
  const L = 'http://localhost:3000';
  assert.deepStrictEqual(localOrigin({ origin: 'https://dev.tondavo.com', referer: 'https://dev.tondavo.com/a?b=1' }, 'dev.tondavo.com', L), { origin: L, referer: L + '/a?b=1' });
  assert.deepStrictEqual(localOrigin({ origin: 'https://evil.example' }, 'dev.tondavo.com', L), { origin: 'https://evil.example' }, 'other sites keep their Origin (CSRF checks still work)');

  // An app on IPv6 loopback only, as Vite 8 binds on macOS.
  let seen = null;
  const app = http.createServer((req, res) => { seen = req.headers; res.end('<html><head></head><body>v6 app</body></html>'); });
  await new Promise((r) => app.listen(0, '::1', r));
  const bridge = createBridgeServer({ targetPort: app.address().port, listenPort: 0, listenHost: '127.0.0.1', stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tondavo-bridge-')), roomSecret: 'BridgeTestSecret', requireRoomAuth: false });
  const meta = await bridge.start();
  const body = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: meta.bridgePort, path: '/', headers: { host: `127.0.0.1:${meta.bridgePort}`, origin: `http://127.0.0.1:${meta.bridgePort}` } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b));
    }).on('error', reject);
  });
  assert(body.includes('v6 app'), `bridge reaches an IPv6-only app (got ${body.slice(0, 80)})`);
  assert.strictEqual(seen.origin, `http://localhost:${app.address().port}`, 'same-origin request presented as localhost');
  assert(!('x-forwarded-host' in seen) && !('x-forwarded-proto' in seen), 'the app sees itself at localhost (framework CSRF checks)');

  // Reload-on-save stays out of the way while the page has its own hot reload socket open.
  const crypto = require('crypto');
  app.on('upgrade', (req, sock) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n`);
    sock.on('data', () => sock.end()); // any frame from the client here is its close: end, as a real server would
    sock.on('error', () => {});
  });
  const phone = new WebSocket(`ws://127.0.0.1:${meta.bridgePort}/__tondavo/ws`);
  await new Promise((r, j) => { phone.onopen = r; phone.onerror = j; });
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(bridge.broadcastReload('src/a.js'), 1, 'a save reloads the phone');
  const hmr = new WebSocket(`ws://127.0.0.1:${meta.bridgePort}/`, ['vite-hmr']);
  await new Promise((r, j) => { hmr.onopen = r; hmr.onerror = j; });
  assert.strictEqual(bridge.broadcastReload('src/a.js'), 0, 'no reload on save while the page has its own hot reload');
  assert.strictEqual(bridge.broadcastReload('manual'), 1, 'a manual reload still goes through');
  assert.strictEqual(bridge.broadcastReload('keypress'), 1, 'the r key still reloads');
  hmr.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(bridge.broadcastReload('src/a.js'), 1, 'reload on save is back once the hot reload socket closes');
  phone.close();

  // A tondavo that was replaced in the same folder must not delete the newer one's session file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tondavo-two-'));
  const mk = () => createBridgeServer({ targetPort: app.address().port, listenPort: 0, listenHost: '127.0.0.1', stateDir: dir, roomSecret: 'BridgeTestSecret', requireRoomAuth: false });
  const a = mk(); await a.start();
  const b = mk(); const bMeta = await b.start();
  await a.stop();
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).controlToken, bMeta.controlToken, "the replaced instance leaves the live session file alone");
  await b.stop();
  assert(!fs.existsSync(path.join(dir, 'session.json')), 'the owner removes its own session file');
  console.log('BRIDGE TESTS PASSED ✓');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
