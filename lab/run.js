#!/usr/bin/env node
'use strict';

// Runs every tondavo capability against the phone that has the lab open, and reports what happened.
//   node lab/server.js            # the lab app on :8123
//   tondavo 8123                 # in another terminal; open the phone on it
//   node lab/run.js               # from the folder tondavo runs in (it reads .tondavo/)
// Results: PASS (works), FAIL (broken), HUMAN (iOS keeps it for a real finger), INFO (state, not pass/fail).

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'tondavo.js');
const LOG = path.join(process.cwd(), '.tondavo', 'live.jsonl');
const results = [];

const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const evalJson = (code) => JSON.parse(cli('eval', `JSON.stringify(${code})`));
const lab = () => evalJson('window.__lab');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const record = (area, name, status, detail) => {
  results.push({ area, name, status, detail });
  console.log(`${status.padEnd(5)} ${area.padEnd(7)} ${name.padEnd(28)} ${detail}`);
};

async function check(area, name, fn) {
  try {
    const [status, detail] = await fn();
    record(area, name, status, detail);
  } catch (err) {
    record(area, name, 'FAIL', String(err.stderr || err.message).split('\n')[0]);
  }
}

// Waits for an event in the phone log written after `since` that matches `pred`.
async function waitForLog(since, pred, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = logLines().slice(since).find(pred);
    if (hit) return hit;
    await sleep(250);
  }
  return null;
}

async function main() {
  const page = evalJson('{ title: document.title, path: location.pathname }');
  if (page.title !== 'tondavo lab') {
    console.error(`The phone shows "${page.title}" (${page.path}), not the lab. Run node lab/server.js, then tondavo 8123, and open the phone on it.`);
    process.exit(1);
  }
  const counts = () => lab().counts;
  cli('eval', 'scrollTo(0, 0)'); // reloads keep the scroll position; the screen checks expect the top
  await sleep(300);

  // SEE
  await check('see', 'screen readout', async () => {
    const s = cli('screen');
    return s.includes('[button#btn') ? ['PASS', `${s.split('\n').length - 2} visible elements listed`] : ['FAIL', 'button#btn not listed'];
  });
  await check('see', 'screenshot', async () => {
    const [file, info] = cli('shot').split('\n');
    return fs.existsSync(file) ? ['PASS', `${info.split(' ').slice(0, 2).join(' ')} → ${path.relative(process.cwd(), file)}`] : ['FAIL', 'no file'];
  });

  // ACT
  const tapCheck = async (sel, id) => {
    const before = counts()[id] || 0;
    const r = JSON.parse(cli('tap', sel));
    await sleep(200);
    const after = counts()[id] || 0;
    return after > before ? ['PASS', `hit ${r.hit}`] : ['FAIL', `hit ${r.hit}, the element did not react`];
  };
  await check('act', 'tap: click handler', () => tapCheck('#btn', 'btn'));
  await check('act', 'tap: touch-only handler', () => tapCheck('#touchOnly', 'touchOnly'));
  await check('act', 'tap: pointer-only handler', () => tapCheck('#pointerOnly', 'pointerOnly'));
  await check('act', 'long-press', async () => {
    const before = counts().longpress || 0;
    cli('longpress', '#longpress', '--ms', '800');
    await sleep(200);
    return (counts().longpress || 0) > before ? ['PASS', 'held 800 ms'] : ['FAIL', 'no long-press detected'];
  });
  await check('act', 'swipe', async () => {
    const r = evalJson('(() => { const b = document.getElementById("swipe"); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return [Math.round(r.left + 30), Math.round(r.top + r.height / 2), Math.round(r.right - 30)]; })()');
    const before = counts().swipe || 0;
    cli('swipe', `${r[0]},${r[1]}`, `${r[2]},${r[1]}`);
    await sleep(300);
    const ev = lab().events.filter((e) => e.id === 'swipe').pop();
    return (counts().swipe || 0) > before ? ['PASS', ev.type] : ['FAIL', 'no swipe detected'];
  });
  await check('act', 'type into a field', async () => {
    const r = JSON.parse(cli('type', '#name', 'hello from the agent'));
    const ev = lab().events.filter((e) => e.id === 'name').pop();
    return r.value === 'hello from the agent' && ev ? ['PASS', 'value set, input event fired'] : ['FAIL', JSON.stringify(r)];
  });
  await check('act', 'checkbox by tap', async () => {
    // Safari restores form state on reload, so compare with whatever it was before the tap.
    const before = evalJson('document.getElementById("agree").checked');
    cli('tap', '#agree');
    await sleep(200);
    const after = evalJson('document.getElementById("agree").checked');
    return after !== before ? ['PASS', `${before ? 'checked' : 'unchecked'} → ${after ? 'checked' : 'unchecked'}`] : ['FAIL', 'not toggled'];
  });
  await check('act', 'select by script', async () => {
    cli('eval', '(() => { const s = document.getElementById("pick"); s.value = "Cherry"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    const ev = lab().events.filter((e) => e.id === 'pick').pop();
    return ev && ev.type === 'change:Cherry' ? ['PASS', 'Cherry (a tap cannot open the native picker)'] : ['FAIL', 'no change'];
  });
  await check('act', 'scroll a list', async () => {
    cli('eval', 'document.getElementById("list").scrollTop = 240');
    await sleep(200);
    return lab().listScroll === 240 ? ['PASS', 'scrolled to 240'] : ['FAIL', `at ${lab().listScroll}`];
  });

  // INPUT METHODS
  const last = (id) => lab().events.filter((e) => e.id === id).pop();
  const scratch = path.join(process.cwd(), '.tondavo', 'lab-upload.txt');
  fs.writeFileSync(scratch, 'twelve bytes');
  await check('act', 'keys: Enter sends', async () => {
    cli('keys', '#chat', 'hi\\n');
    const ev = last('chat');
    return ev && ev.type === 'sent:hi' ? ['PASS', 'keydown handler got "hi" then Enter'] : ['FAIL', JSON.stringify(ev)];
  });
  await check('act', 'paste text', async () => {
    cli('paste', '#pasteBox', 'pasted words');
    const ev = last('pasteBox');
    return ev && ev.type === 'text:pasted words' ? ['PASS', 'paste handler read clipboardData'] : ['FAIL', JSON.stringify(ev)];
  });
  await check('act', 'drop a file', async () => {
    cli('drop', '#dropZone', scratch);
    const ev = last('dropZone');
    return ev && ev.type === 'file:lab-upload.txt:12' ? ['PASS', ev.type] : ['FAIL', JSON.stringify(ev)];
  });
  await check('act', 'attach to file input', async () => {
    cli('attach', '#upload', scratch);
    const ev = last('upload');
    return ev && ev.type === 'file:lab-upload.txt:12' ? ['PASS', ev.type] : ['FAIL', JSON.stringify(ev)];
  });
  await check('act', 'attach a 900 KB file', async () => {
    const big = path.join(process.cwd(), '.tondavo', 'lab-big.bin');
    fs.writeFileSync(big, Buffer.alloc(900 * 1024, 7));
    cli('attach', '#upload', big);
    const ev = last('upload');
    return ev && ev.type === `file:lab-big.bin:${900 * 1024}` ? ['PASS', ev.type] : ['FAIL', JSON.stringify(ev)];
  });
  await check('act', 'pinch', async () => {
    cli('pinch', '#pinchBox', '--scale', '2');
    const ev = last('pinchBox');
    return ev && ev.type === 'scale:2.0' ? ['PASS', 'two-finger spread, scale 2.0'] : ['FAIL', JSON.stringify(ev)];
  });

  // SIMULATE THE PHONE'S SITUATION
  const pageEv = () => lab().events.filter((e) => e.id === 'page').pop();
  await check('sim', 'offline / online', async () => {
    cli('sim', 'offline');
    const since = logLines().length;
    const off = evalJson('navigator.onLine') === false && pageEv().type === 'offline';
    const failed = cli('eval', 'fetch("/api/ok").then(() => "ok", (e) => e.name)');
    const reported = await waitForLog(since, (e) => e.type === 'net_error' && e.status === 0, 3000);
    cli('sim', 'online');
    const back = cli('eval', 'fetch("/api/ok").then((r) => r.status)');
    return off && failed === 'TypeError' && reported && back === '200' && pageEv().type === 'online' ? ['PASS', 'offline event, fetch fails and is reported, then recovers'] : ['FAIL', `${off} ${failed} ${!!reported} ${back}`];
  });
  await check('sim', 'slow network', async () => {
    cli('sim', 'slow', '1500');
    const ms = Number(cli('eval', '(() => { const t = performance.now(); return fetch("/api/ok").then(() => Math.round(performance.now() - t)); })()'));
    cli('sim', 'reset');
    return ms >= 1400 ? ['PASS', `request took ${ms} ms`] : ['FAIL', `request took ${ms} ms`];
  });
  await check('sim', 'app switched away', async () => {
    cli('sim', 'hidden');
    const hidden = pageEv().type === 'hidden' && evalJson('document.hidden') === true;
    cli('sim', 'visible');
    const shown = pageEv().type === 'visible';
    cli('sim', 'reset');
    return hidden && shown ? ['PASS', 'visibilitychange hidden, then visible'] : ['FAIL', `${hidden} ${shown}`];
  });
  await check('sim', 'location', async () => {
    cli('sim', 'location', '48.8566,2.3522');
    cli('tap', '#geo');
    await sleep(300);
    const ev = last('geo');
    cli('sim', 'reset');
    return ev && ev.type === 'granted:48.8566,2.3522' ? ['PASS', 'page got the simulated position'] : ['FAIL', JSON.stringify(ev)];
  });
  await check('sim', 'mic denied', async () => {
    cli('sim', 'deny', 'mic');
    cli('tap', '#mic');
    await sleep(300);
    const ev = last('mic');
    cli('sim', 'reset');
    return ev && ev.type === 'refused:NotAllowedError' ? ['PASS', 'NotAllowedError, as after "Don\'t Allow"'] : ['FAIL', JSON.stringify(ev)];
  });
  await check('sim', 'fake camera', async () => {
    cli('sim', 'camera');
    cli('tap', '#cam');
    await sleep(300);
    const ev = last('cam');
    cli('sim', 'reset');
    return ev && ev.type === 'granted' ? ['PASS', 'page got a generated video stream'] : ['FAIL', JSON.stringify(ev)];
  });

  // SEE PROBLEMS
  await check('see', 'invisible overlay eats taps', async () => {
    const before = counts().covered || 0;
    const r = JSON.parse(cli('tap', '#covered'));
    await sleep(200);
    return (counts().covered || 0) === before && /ghost/.test(r.hit) ? ['PASS', `tap landed on ${r.hit}, as a finger's would`] : ['FAIL', `hit ${r.hit}`];
  });
  const problem = async (sel, pred, label, ms) => {
    const since = logLines().length;
    cli('tap', sel);
    const hit = await waitForLog(since, pred, ms);
    return hit ? ['PASS', label(hit)] : ['FAIL', 'nothing reported'];
  };
  await check('see', 'JS error', () => problem('#err', (e) => e.type === 'js_error', (e) => e.message));
  await check('see', 'unhandled rejection', () => problem('#reject', (e) => e.type === 'promise_error', (e) => e.message));
  await check('see', 'failed request', () => problem('#fail', (e) => e.type === 'net_error' && e.status === 500, (e) => `${e.method} ${e.url} → ${e.status}`));
  await check('see', 'stalled request', () => problem('#slow', (e) => e.type === 'net_stall', (e) => `${e.url} stalled > ${e.elapsedMs} ms`, 8000));
  await check('see', 'page too wide', async () => {
    const r = await problem('#wide', (e) => e.type === 'layout_bleed', (e) => `+${e.overflowPx}px by ${e.culprit}`);
    cli('eval', 'document.getElementById("wideBox") && document.getElementById("wideBox").remove()');
    return r;
  });

  // LIMITS AND DEVICE
  await check('limit', 'keyboard opens on tap', async () => {
    cli('tap', '#notes');
    await sleep(900);
    const v = evalJson('{ h: Math.round(visualViewport.height), full: innerHeight, focused: document.activeElement.id }');
    return v.h < v.full ? ['PASS', `keyboard open, ${v.full - v.h}px`] : ['HUMAN', `field focused (${v.focused}) but iOS shows the keyboard only for a real tap`];
  });
  const device = async (sel, id, waiting) => {
    cli('tap', sel);
    await sleep(3000);
    const ev = lab().events.filter((e) => e.id === id && e.type !== 'click').pop();
    if (!ev) return ['HUMAN', waiting];
    return [/granted|running/.test(ev.type) ? 'PASS' : 'INFO', ev.type];
  };
  await check('device', 'microphone', () => device('#mic', 'mic', 'waiting on the permission prompt on the phone'));
  await check('device', 'sound out (beep)', () => device('#beep', 'beep', 'the browser starts audio only from a real tap'));

  const n = (s) => results.filter((r) => r.status === s).length;
  console.log(`\n${n('PASS')} pass, ${n('FAIL')} fail, ${n('HUMAN')} need a real finger, ${n('INFO')} info`);
  fs.writeFileSync(path.join(process.cwd(), '.tondavo', 'lab-report.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  process.exit(n('FAIL') ? 1 : 0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
