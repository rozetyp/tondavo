'use strict';
// The start screen: the QR with text beside it, and the pairing page's lock-down and states.
const assert = require('assert');
const http = require('http');
const { besideQr } = require('../lib/qr');
const { startPairPage } = require('../lib/pairpage');

const get = (url, opts = {}) => new Promise((resolve, reject) => {
  const req = http.request(url, opts, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  req.on('error', reject); req.end();
});

(async () => {
  // Wide: text to the right of the QR, vertically centred. Narrow: below it. Printed once, no cursor movement.
  assert.strictEqual(besideQr('QQQQ\nQQQQ\nQQQQ\nQQQQ', ['a', 'b'], 80), 'QQQQ\nQQQQ   a\nQQQQ   b\nQQQQ');
  assert.strictEqual(besideQr('QQQQ\nQQQQ\nQQQQ\nQQQQ', ['a', 'b'], 6), '  a\n  b\n\nQQQQ\nQQQQ\nQQQQ\nQQQQ', 'stacked: text first, the QR last so a short terminal still shows it');

  // The pairing page: only with its token, only for a local Host header; reopen resets the window.
  let reopened = 0;
  let phones = [{ id: 'p1', device: 'iPhone 18.7 (Safari)' }];
  const page = await startPairPage({ openUrl: 'https://dev.tondavo.com/__tondavo/open#a:b', target: 'localhost:5173', pairSeconds: 600, devices: () => phones, reopen: () => reopened++ });
  const base = new URL(page.url);
  const ok = await get(page.url);
  assert.strictEqual(ok.status, 200);
  assert.ok(ok.body.includes('<svg') && ok.body.includes('localhost:5173'));
  assert.strictEqual((await get(`${base.origin}/`)).status, 404, 'no token, no page');
  assert.strictEqual((await get(`${base.origin}/${'0'.repeat(32)}`)).status, 404, 'wrong token, no page');
  assert.strictEqual((await get(page.url, { headers: { Host: 'evil.example' } })).status, 404, 'DNS rebinding: a foreign Host is refused');
  const st = JSON.parse((await get(page.url + '/status')).body);
  assert.deepStrictEqual(st.devices, ['iPhone 18.7 (Safari)']);
  assert.ok(st.closesIn > 590 && st.closesIn <= 600);
  assert.strictEqual((await get(page.url + '/reopen', { method: 'POST' })).status, 204);
  assert.strictEqual(reopened, 1);
  const after = JSON.parse((await get(page.url + '/status')).body);
  assert.deepStrictEqual(after.devices, [], 'after "pair another", the already connected phone is not news');
  assert.strictEqual(after.epoch, st.epoch + 1, 'a reopen tells open pages to go back to waiting');
  assert.ok(!page.isNew('p1'));
  phones = [{ id: 'p1', device: 'iPhone 18.7 (Safari)' }, { id: 'p1', device: 'iPhone 18.7 (Safari)' }]; // a reload: old and new socket
  assert.deepStrictEqual(JSON.parse((await get(page.url + '/status')).body).devices, [], 'a reloading phone is not a new one');
  page.saw('p3'); phones = []; // p3 paired earlier, then locked; "pair another" must not report it when it comes back
  await get(page.url + '/reopen', { method: 'POST' });
  phones = [{ id: 'p3', device: 'iPhone 17.4 (Safari)' }];
  assert.deepStrictEqual(JSON.parse((await get(page.url + '/status')).body).devices, [], 'a phone back from the lock screen is not a new one');
  phones = [{ id: 'p2', device: 'Android 15 (Chrome)' }]; // the first phone dropped, a second one paired
  assert.deepStrictEqual(JSON.parse((await get(page.url + '/status')).body).devices, ['Android 15 (Chrome)']);
  // A malformed request line must not take the CLI down.
  await new Promise((resolve) => {
    const sock = require('net').connect(Number(base.port), '127.0.0.1', () => sock.end('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    sock.on('data', () => {}); sock.on('close', resolve); sock.on('error', resolve);
  });
  assert.strictEqual((await get(page.url)).status, 200, 'still serving after a malformed request');
  page.stop();
  console.log('PAIRING PAGE TESTS PASSED ✓');
})().catch((e) => { console.error(e); process.exit(1); });
