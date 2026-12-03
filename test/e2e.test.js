'use strict';
process.env.TONDAVO_NO_BROWSER = '1'; // spawned CLIs must not open pairing pages in this computer's browser

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const { encodeQrMatrix, renderQrTerminal } = require('../lib/qr');
const { createBridgeServer, injectSensorIntoHtml } = require('../lib/server');
const { IGNORE_RE } = require('../lib/watch');
const { sleep, waitFor, httpGet, launchHeadlessChrome } = require('./helpers');

const CLI_BIN = path.join(__dirname, '..', 'bin', 'tondavo.js');

async function main() {
  // Injection is byte-exact for any charset and never lands before <!doctype> (that flips quirks mode).
  const latin = Buffer.from([0x3c, 0x68, 0x65, 0x61, 0x64, 0x3e, 0xe9]); // "<head>é" in ISO-8859-1
  assert(injectSensorIntoHtml(latin).subarray(-1)[0] === 0xe9, 'non-UTF-8 byte survives injection');
  assert(injectSensorIntoHtml(Buffer.from('<!doctype html><p>x')).toString().startsWith('<!doctype html><script'), 'sensor goes after doctype');
  for (const f of ['.next/server/a.js', 'node_modules/x/i.js', 'ios/dd-sim/Build/x', '.tondavo/live.jsonl', 'a.log']) assert(IGNORE_RE.test(f), `watcher ignores ${f}`);
  for (const f of ['index.html', 'src/app.tsx', 'public/style.css', 'dist/app.js']) assert(!IGNORE_RE.test(f), `watcher reloads on ${f}`);
  console.log('   ✓ byte-exact injection after doctype; watcher ignores tool output');

  console.log('2/5 Starting simulated buggy mobile target server + tondavo bridge…');
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'tondavo-e2e-'));
  const stateDir = path.join(tmpWork, '.tondavo');

  // Target app intentionally reproduces the classic WORK-LOG.md mobile Safari killers:
  // 1) Duplicate `const` SyntaxError in an inline script block
  // 2) A 620px wide banner causing horizontal layout bleed on a 390px phone viewport
  // 3) An opacity:0 z-index:50 overlay sitting directly over <button id="sendBtn">
  const targetServer = http.createServer((req, res) => {
    if (req.url === '/screen-test') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Screen Test</title></head><body style="margin:0;font:16px sans-serif">
  <button id="buy" style="height:40px" onclick="console.log('bought')">Buy now</button>
  <svg width="200" height="30"><text x="0" y="20">Chart label</text></svg>
  <div id="ed" contenteditable="true" style="height:40px;border:1px solid #ccc">my secret diary text</div>
  <input id="cc" autocomplete="cc-number" value="4111111111111111">
  <select id="fruit"><option>Apple</option><option selected>Banana</option></select>
  <label><input id="agree" type="checkbox" checked> I agree</label>
  <div class="card">Note: ${'long words '.repeat(25)}<p>Out of stock</p></div>
  <div id="list" style="height:60px;overflow:auto;display:flex;flex-direction:column"><div style="height:100px;flex:none;background:#00f"></div><div style="height:100px;flex:none;background:#f00"></div></div>
  <script>document.getElementById('list').scrollTop = 100;</script>
</body></html>`);
      return;
    }
    if (req.url === '/api/fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
      ETag: '"sticky-etag"'
    });
    res.end(`<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Buggy Mobile App</title></head>
<body style="margin:0;position:relative;height:800px;">
  <div id="wideBanner" style="width:620px;height:30px;background:#eee;">Bleed</div>
  <button id="sendBtn" style="position:absolute;left:60px;top:100px;width:140px;height:48px;">Send File</button>
  <div id="ghostOverlay" style="position:absolute;left:40px;top:80px;width:200px;height:90px;z-index:50;opacity:0;"></div>
  <script>
    const dupVar = 1;
    const dupVar = 2;
  </script>
  <script>
    console.log('app booted ok');
  </script>
</body>
</html>`);
  });

  let upgradeCookie = null;
  targetServer.on('upgrade', (req, socket) => {
    upgradeCookie = req.headers.cookie || '';
    if (req.url === '/ws-404') socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
    else socket.resetAndDestroy(); // RST, like a dev server restarting
  });
  await new Promise((r) => targetServer.listen(0, '127.0.0.1', r));
  const targetPort = targetServer.address().port;

  const bridge = createBridgeServer({
    targetPort,
    listenPort: 0,
    listenHost: '127.0.0.1',
    stateDir,
    roomSecret: 'TestRoomSecret12',
    requireRoomAuth: true,
    quiet: true
  });
  const meta = await bridge.start();
  const baseUrl = `http://127.0.0.1:${meta.bridgePort}`;

  console.log('3/5 Verifying room-capability 403 gate & cache-busting headers…');
  const blocked = await httpGet(`${baseUrl}/`);
  assert.strictEqual(blocked.status, 403, 'Outsider without room cookie must get 403');

  const wrongKey = await httpGet(`${baseUrl}/__tondavo/open?k=WrongSecret`);
  assert.strictEqual(wrongKey.status, 403, 'Wrong room key must get 403');

  const unlock = await httpGet(`${baseUrl}/__tondavo/open?k=TestRoomSecret12`);
  assert.strictEqual(unlock.status, 302, 'Valid room key redirects to /');
  const setCookie = unlock.headers['set-cookie'][0];
  assert(setCookie.includes('HttpOnly'), 'Room cookie must be HttpOnly');
  const authCookie = setCookie.split(';')[0];

  const authedHtml = await httpGet(`${baseUrl}/`, { Cookie: authCookie });
  assert.strictEqual(authedHtml.status, 200);
  assert(authedHtml.body.includes('<head><script src="/__tondavo/sensor.js"></script>'), 'Sensor injected as first child of <head>');
  assert(authedHtml.headers['cache-control'].includes('no-store'), 'Sticky upstream cache-control replaced with no-store');
  assert(!authedHtml.headers.etag, 'Upstream ETag stripped');
  assert.strictEqual((await httpGet(`${baseUrl}/.tondavo/session.json`, { Cookie: authCookie })).status, 404, 'control token is never served');
  for (const sneakyPath of ['/%2Etondavo/session.json', '//.tondavo/session.json', '/%2F.tondavo/room.json', '/a/../.tondavo/room.json']) {
    assert.strictEqual((await httpGet(`${baseUrl}${sneakyPath}`, { Cookie: authCookie })).status, 404, `${sneakyPath} is blocked`);
  }

  // Any web page on this machine can reach 127.0.0.1: without the room cookie it can't join the sensor channel or forge events.
  const sneaky = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${meta.bridgePort}/__tondavo/ws`);
    ws.addEventListener('open', () => { ws.close(); resolve('open'); });
    ws.addEventListener('error', () => resolve('refused'));
  });
  assert.strictEqual(sneaky, 'refused', 'sensor socket needs the room cookie');
  const forged = await fetch(`${baseUrl}/__tondavo/beacon`, { method: 'POST', body: '{"type":"user_point","note":"rm -rf"}' });
  assert.strictEqual(forged.status, 403, 'beacon needs the room cookie');

  // App WebSockets: a 404 reaches the browser, and an RST from the app must not crash tondavo.
  const wsTry = (pathname) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${meta.bridgePort}${pathname}`, { headers: { Cookie: authCookie } });
    ws.addEventListener('open', () => resolve('open'));
    ws.addEventListener('error', () => resolve('error'));
  });
  assert.strictEqual(await wsTry('/ws-404'), 'error', 'non-101 upstream answer fails the browser socket');
  assert(!upgradeCookie.includes('__tondavo_auth'), 'app WebSockets never see the room cookie');
  await wsTry('/ws-rst');
  await sleep(200);
  assert.strictEqual((await httpGet(`${baseUrl}/`, { Cookie: authCookie })).status, 200, 'bridge alive after app WS reset');
  console.log('   ✓ 403 gate blocks outsiders; valid room key unlocks & strips sticky cache; app WS failures contained');

  // With no phone connected, the agent gets a plain reason instead of a timeout.
  const noPhone = await execFileAsync(process.execPath, [CLI_BIN, 'eval', '1'], { cwd: tmpWork, encoding: 'utf8' }).catch((e) => e);
  assert(/No phone is connected/.test(noPhone.stderr), `plain message with no phone (got ${noPhone.stderr})`);

  console.log('4/5 Running real Headless Chrome (iPhone 390×844 viewport) + QR camera scan test…');
  const chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'tondavo-chrome-'));
  const chrome = await launchHeadlessChrome(chromeProfile);

  try {
    await chrome.cdp('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true
    });

    // Navigate via the exact room-unlock URL (same flow as scanning the QR)
    const qrUrl = `${baseUrl}/__tondavo/open?k=TestRoomSecret12`;
    const qrAnsi = renderQrTerminal(qrUrl);
    assert(qrAnsi.includes('█'), 'Terminal QR rendered');

    // Verify our custom QR matrix decodes cleanly using Chrome/macOS native Vision BarcodeDetector!
    await chrome.cdp('Page.navigate', { url: qrUrl });

    await waitFor(() => bridge.events.some((e) => e.type === 'hello')).catch((e) => {
      console.error('Bridge events at failure:', bridge.events);
      throw e;
    });
    await waitFor(() => bridge.events.some((e) => e.type === 'js_error')).catch((e) => {
      console.error('Bridge events at js_error wait:', bridge.events);
      throw e;
    });
    await waitFor(() => bridge.events.some((e) => e.type === 'layout_bleed'));

    const jsErr = bridge.events.find((e) => e.type === 'js_error');
    assert(/dupVar/.test(jsErr.message), `Expected duplicate const SyntaxError, got: ${jsErr.message}`);

    const bleed = bridge.events.find((e) => e.type === 'layout_bleed');
    assert(bleed.culprit.includes('div#wideBanner'), `Expected #wideBanner layout bleed culprit, got: ${bleed.culprit}`);

    // Verify QR matrix with Chrome's native BarcodeDetector if supported
    const qrMatrix = encodeQrMatrix(qrUrl);
    const qrCheck = await chrome.cdp('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        if (typeof BarcodeDetector === 'undefined') return 'unsupported';
        const grid = ${JSON.stringify(qrMatrix.map((r) => Array.from(r)))};
        const scale = 8, q = 4, n = grid.length, size = (n + q * 2) * scale;
        const c = document.createElement('canvas');
        c.width = size; c.height = size;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = '#000';
        for (let r = 0; r < n; r++) {
          for (let col = 0; col < n; col++) {
            if (grid[r][col]) ctx.fillRect((col + q) * scale, (r + q) * scale, scale, scale);
          }
        }
        const det = new BarcodeDetector({ formats: ['qr_code'] });
        const codes = await det.detect(c);
        return codes[0] ? codes[0].rawValue : 'none';
      })()`
    });
    if (qrCheck.result.value !== 'unsupported') {
      assert.strictEqual(qrCheck.result.value, qrUrl, 'macOS Vision BarcodeDetector decoded exact QR URL');
      console.log('   ✓ Custom zero-dep QR matrix verified with native macOS BarcodeDetector');
    }

    // Dispatch a tap onto (100, 120) — right over #sendBtn, which is covered by invisible #ghostOverlay!
    await chrome.cdp('Runtime.evaluate', {
      expression: `(() => {
        const el = document.elementFromPoint(100, 120);
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 120 }));
      })()`
    });

    const deadTap = await waitFor(() => bridge.events.find((e) => e.type === 'dead_tap'));
    assert.strictEqual(deadTap.reason, 'overlay_intercepted');
    assert(deadTap.interceptedBy.includes('div#ghostOverlay'), `Expected #ghostOverlay blocker, got ${deadTap.interceptedBy}`);
    assert(deadTap.intendedTarget.includes('button#sendBtn'), `Expected #sendBtn intended target, got ${deadTap.intendedTarget}`);
    console.log('   ✓ Caught SyntaxError, #wideBanner layout bleed, and #ghostOverlay dead-tap automatically');

    console.log('5/5 Verifying AI coding agent CLI subcommands (`eval`, `dom`, `logs`, `reload`)…');
    const evalRes = await execFileAsync(process.execPath, [CLI_BIN, 'eval', 'document.title + ":" + window.innerWidth'], {
      cwd: tmpWork,
      encoding: 'utf8'
    });
    assert.strictEqual(evalRes.stdout.trim().split(':')[0], 'Buggy Mobile App');
    const longRes = await execFileAsync(process.execPath, [CLI_BIN, 'eval', '"x".repeat(5000)'], { cwd: tmpWork, encoding: 'utf8' });
    assert.strictEqual(longRes.stdout.trim().length, 5000, 'eval returns long strings whole');

    const domRes = await execFileAsync(process.execPath, [CLI_BIN, 'dom', '#sendBtn'], {
      cwd: tmpWork,
      encoding: 'utf8'
    });
    const domOut = JSON.parse(domRes.stdout);
    assert.strictEqual(domOut.count, 1);
    assert.strictEqual(domOut.first.rect.width, 140);

    const logsRes = await execFileAsync(process.execPath, [CLI_BIN, 'logs', '--type', 'dead_tap', '--json'], {
      cwd: tmpWork,
      encoding: 'utf8'
    });
    assert(JSON.parse(logsRes.stdout).length >= 1, 'CLI logs returned dead_tap event');

    // Verify hands-free live reload reconnects
    const beforeHellos = bridge.events.filter((e) => e.type === 'hello').length;
    await execFileAsync(process.execPath, [CLI_BIN, 'reload'], { cwd: tmpWork });
    await waitFor(() => bridge.events.filter((e) => e.type === 'hello').length > beforeHellos);
    console.log('   ✓ `tondavo eval`, `tondavo dom`, `tondavo logs`, and live phone reload verified');

    // Screen readout and activity trail on a page built to trip them up.
    const hellosNow = bridge.events.filter((e) => e.type === 'hello').length;
    await chrome.cdp('Page.navigate', { url: `${baseUrl}/screen-test` });
    await waitFor(() => bridge.events.filter((e) => e.type === 'hello').length > hellosNow);
    const screen = (await execFileAsync(process.execPath, [CLI_BIN, 'screen'], { cwd: tmpWork, encoding: 'utf8' })).stdout;
    assert(screen.includes('Chart label'), 'SVG text is read, not a crash');
    assert(!screen.includes('4111111111111111') && screen.includes('[hidden value]'), 'card numbers are redacted');
    assert(screen.includes('selected="Banana"') && screen.includes('checkbox checked'), 'select and checkbox state shown');
    assert(screen.includes('Out of stock'), 'a long container does not hide its children');
    // Real (trusted) taps: a button is recorded with its label; a tap inside a text editor records nothing of its text.
    const realTap = async (id) => {
      const r = JSON.parse((await chrome.cdp('Runtime.evaluate', { expression: `JSON.stringify(document.getElementById('${id}').getBoundingClientRect())`, returnByValue: true })).result.value);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await chrome.cdp('Input.dispatchMouseEvent', { type, x: r.x + 10, y: r.y + 10, button: 'left', clickCount: 1 });
      }
    };
    await realTap('buy');
    await waitFor(() => bridge.events.find((e) => e.type === 'tap' && e.text === 'Buy now'), 3000);
    await realTap('ed');
    await sleep(400);
    const edFocused = (await chrome.cdp('Runtime.evaluate', { expression: 'document.activeElement.id', returnByValue: true })).result.value;
    assert.strictEqual(edFocused, 'ed', 'the editor tap really landed');
    assert(!fs.readFileSync(path.join(stateDir, 'live.jsonl'), 'utf8').includes('secret diary'), 'editor text never reaches the log');
    console.log('   ✓ `tondavo screen`: SVG text, redaction, form state, long containers; trail never logs editor text');

    // Screenshot: without --capture it is a page snapshot drawn by the browser, at device resolution.
    const shotOut = (await execFileAsync(process.execPath, [CLI_BIN, 'shot'], { cwd: tmpWork, encoding: 'utf8' })).stdout.trim().split('\n');
    const shotFile = shotOut[0];
    const jpg = fs.readFileSync(shotFile);
    assert(jpg[0] === 0xff && jpg[1] === 0xd8, 'shot is a JPEG');
    assert(/^snapshot 1170x2532 /.test(shotOut[1]), `snapshot at device pixels (got ${shotOut[1]})`);
    assert(jpg.length > 5000, 'shot has content');
    // A scrolled container must show where it is scrolled to (red), not its top (blue).
    const listPixel = (await chrome.cdp('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const shot = JSON.parse(await window.__tondavoShot());
      const img = new Image(); img.src = shot.data; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; c.getContext('2d').drawImage(img, 0, 0);
      const r = document.getElementById('list').getBoundingClientRect(), k = img.width / innerWidth;
      const p = c.getContext('2d').getImageData(Math.round((r.left + 20) * k), Math.round((r.top + 30) * k), 1, 1).data;
      return [p[0], p[1], p[2]];
    })()` })).result.value;
    assert(listPixel[0] > 180 && listPixel[2] < 90, `scrolled list shows its scrolled content (got rgb ${listPixel})`);
    // A tab in the background (iOS freezes it) gets a plain reason, not a bare timeout.
    await execFileAsync(process.execPath, [CLI_BIN, 'eval', "window.__tondavoSim('hidden')"], { cwd: tmpWork });
    await sleep(300);
    await chrome.cdp('Page.setWebLifecycleState', { state: 'frozen' });
    const frozen = await execFileAsync(process.execPath, [CLI_BIN, 'eval', '1'], { cwd: tmpWork, encoding: 'utf8' }).catch((e) => e);
    const hellosBeforeWake = bridge.events.filter((e) => e.type === 'hello').length;
    await chrome.cdp('Page.setWebLifecycleState', { state: 'active' });
    assert(/in the background or the phone is locked/.test(frozen.stderr), `background tab explained (got ${frozen.stderr})`);
    // Freezing drops the page's socket (as iOS does on lock); after waking it reconnects by itself.
    await waitFor(() => bridge.events.filter((e) => e.type === 'hello').length > hellosBeforeWake, 10000);
    await execFileAsync(process.execPath, [CLI_BIN, 'eval', "window.__tondavoSim('visible')"], { cwd: tmpWork });

    // MCP: an agent that has never seen tondavo gets the tools, a real screenshot, and can tap and wait.
    const mcp = spawn(process.execPath, [CLI_BIN, 'mcp'], { cwd: tmpWork, stdio: ['pipe', 'pipe', 'inherit'] });
    let mcpBuf = '';
    const mcpWaiters = new Map();
    mcp.stdout.on('data', (c) => {
      mcpBuf += c;
      let nl;
      while ((nl = mcpBuf.indexOf('\n')) >= 0) {
        const m = JSON.parse(mcpBuf.slice(0, nl));
        mcpBuf = mcpBuf.slice(nl + 1);
        if (mcpWaiters.has(m.id)) { mcpWaiters.get(m.id)(m); mcpWaiters.delete(m.id); }
      }
    });
    let mcpId = 0;
    const mcpCall = (method, params) => new Promise((resolve) => {
      const id = ++mcpId;
      mcpWaiters.set(id, resolve);
      mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const tool = async (name, args = {}) => (await mcpCall('tools/call', { name, arguments: args })).result;
    try {
      const init = await mcpCall('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      assert.strictEqual(init.result.serverInfo.name, 'tondavo');
      const names = (await mcpCall('tools/list', {})).result.tools.map((t) => t.name);
      for (const n of ['status', 'logs', 'screen', 'screenshot', 'eval', 'tap', 'type', 'swipe', 'reload', 'wait_for']) assert(names.includes(n), `tool ${n}`);
      const st = JSON.parse((await tool('status')).content[0].text);
      assert(st.devices.length >= 1 && st.devices[0].visible === true, 'status lists a visible device');
      assert((await tool('screen')).content[0].text.includes('[button#buy'), 'screen tool');
      const img = (await tool('screenshot')).content[0];
      assert(img.type === 'image' && img.mimeType === 'image/jpeg' && Buffer.from(img.data, 'base64')[0] === 0xff, 'screenshot tool returns a JPEG image');
      const waiting = tool('wait_for', { type: 'console', text: 'bought', timeout_ms: 8000 });
      await sleep(300);
      assert(!(await tool('tap', { target: '#buy' })).isError, 'tap tool');
      const seen = await waiting;
      assert(!seen.isError && JSON.parse(seen.content[0].text).args[0] === 'bought', 'wait_for saw what the tap caused');
      const bad = await tool('eval', { code: 'throw new Error("boom")' });
      assert(bad.isError && /boom/.test(bad.content[0].text), 'tool errors come back as isError with the message');
    } finally {
      mcp.kill();
    }
    console.log('   ✓ plain reasons when no phone or a background tab; MCP: tools, status, screen, screenshot image, tap + wait_for');

    console.log(`   ✓ \`tondavo shot\`: ${shotOut[1].split(' ').slice(0, 2).join(' ')}, ${Math.round(jpg.length / 1024)} KB; scrolled containers drawn where they are scrolled`);
  } finally {
    await chrome.close();
    await bridge.stop();
    targetServer.close();
    fs.rmSync(tmpWork, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  console.log('\nALL E2E TESTS PASSED ✓');
  process.exit(0);
}

main().catch((err) => {
  console.error('\nE2E TEST FAILED:', err);
  process.exit(1);
});
