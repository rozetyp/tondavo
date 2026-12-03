#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');

const { createBridgeServer } = require('../lib/server');
const { watchDirectory } = require('../lib/watch');
const { renderQrTerminal, besideQr } = require('../lib/qr');
const { startPairPage } = require('../lib/pairpage');
const { spawn } = require('child_process');
const { connectEdgeTunnel } = require('../lib/tunnel-client');

const COMMON_PORTS = [5173, 3000, 5174, 4321, 8080, 8000, 8888, 4000]; // Vite and Next first; not 5000 (AirPlay on macOS)
const DEFAULT_EDGE = 'https://dev.tondavo.com';
const KEY_FILE = path.join(os.homedir(), '.tondavo', 'key');

// Optional: the owner's key lifts the free tier's limits (REPO-MEMORY.md). Nobody else needs one.
function loadEdgeKey() {
  if (process.env.TONDAVO_KEY) return process.env.TONDAVO_KEY.trim();
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim(); } catch (_) { return ''; }
}

function getLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        // Prefer en0 / Wi-Fi / Ethernet over virtual bridge interfaces
        const prio = /^(en|eth|wlan|wi-fi)/i.test(name) ? 0 : 1;
        candidates.push({ ip: iface.address, prio });
      }
    }
  }
  candidates.sort((a, b) => a.prio - b.prio);
  return candidates[0]?.ip || '127.0.0.1';
}

const ROOM_TTL_MS = 8 * 3600 * 1000; // the phone's room cookie lives 8 h

// Same room across restarts, so a paired phone reconnects on its own instead of re-scanning.
function loadOrCreateRoom(stateDir) {
  const file = path.join(stateDir, 'room.json');
  try {
    const room = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() - room.createdAt < ROOM_TTL_MS && /^[\w-]{8}$/.test(room.tunnelId) && /^[\w-]{16}$/.test(room.roomSecret)) return room;
  } catch (_) {}
  const room = {
    tunnelId: crypto.randomBytes(6).toString('base64url'), // 8 chars
    roomSecret: crypto.randomBytes(12).toString('base64url'), // 16 chars
    createdAt: Date.now()
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(room), { mode: 0o600 });
  return room;
}

// 'localhost', not 127.0.0.1: Node tries IPv4 and IPv6, and Vite 8 on macOS listens on ::1 only.
function probePort(port, host = 'localhost', timeoutMs = 90) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// Every common dev port that answers; the first one is used, the rest are named so the user can pick.
async function detectTargetPorts() {
  const up = [];
  for (const p of COMMON_PORTS) if (await probePort(p)) up.push(p);
  return up;
}

function loadActiveSession(cwd = process.cwd()) {
  const sessionPath = path.join(cwd, '.tondavo', 'session.json');
  if (!fs.existsSync(sessionPath)) {
    throw new Error(`No active tondavo session in ${cwd} (run \`npx tondavo\` first)`);
  }
  return JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
}

function callControlApi(session, method, route, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: session.bridgePort,
        method,
        path: route,
        headers: {
          'x-tondavo-control': session.controlToken,
          ...(bodyStr ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bodyStr) } : {})
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, data: JSON.parse(text) });
          } catch (_) {
            resolve({ status: res.statusCode, data: { raw: text } });
          }
        });
      }
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

const BOOLEAN_FLAGS = new Set(['lan', 'no-watch', 'json', 'help', 'capture', 'new', 'version', 'no-open']);

// Runs on the phone (sent via eval): what is visible right now, top to bottom, as text an agent can read.
// Safari can't screenshot its own page, so this is the agent's view of the screen. Never password values.
function screenSnapshot() {
  const vv = window.visualViewport;
  // The visible area: with the keyboard open or the page zoomed this is smaller than innerWidth x innerHeight.
  const left = vv ? vv.offsetLeft : 0, top = vv ? vv.offsetTop : 0, vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight;
  const lines = [], listed = [], MAX = 200;
  let skipped = 0;
  const desc = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '');
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true });
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.opacity !== '0';
  };
  const secret = (el) => el.type === 'password' || /password|cc-|one-time-code/.test(el.autocomplete || '');
  for (const el of document.querySelectorAll('body *')) {
    if (el.closest('[data-tondavo-ui]')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom <= top || r.top >= top + vh || r.right <= left || r.left >= left + vw) continue;
    if (!visible(el)) continue;
    const tag = el.tagName;
    const interactive = /^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(tag) || el.getAttribute('role') === 'button';
    if (!interactive && listed.some((p) => p.contains(el))) continue;
    const ownText = clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
    const whole = clean(el.innerText || el.textContent);
    let text = '';
    if (interactive) {
      if (tag === 'SELECT') text = `selected="${el.selectedOptions[0] ? clean(el.selectedOptions[0].text) : ''}"`;
      else if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) text = `${el.type} ${el.checked ? 'checked' : 'unchecked'}`;
      else if (tag === 'INPUT' || tag === 'TEXTAREA') text = secret(el) ? '[hidden value]' : el.value ? `value="${el.value.slice(0, 40)}"` : `placeholder="${el.placeholder || ''}"`;
      else text = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || el.title);
    } else if (ownText) {
      // A short sentence is listed once, whole, the way the user reads it (its highlighted or animated words are
      // not listed again). A big container keeps only its own text, so its children still show up.
      if (whole.length <= 200) { text = whole; listed.push(el); } else text = ownText;
    } else if (el.shadowRoot) text = '[component: content in shadow DOM, not listed]';
    else if (tag === 'IFRAME') text = `[iframe ${el.src || ''}]`;
    else if (!/^(IMG|svg|CANVAS|VIDEO)$/.test(tag)) continue;
    if (lines.length >= MAX) { skipped++; continue; }
    const cx = Math.min(left + vw - 1, Math.max(left, r.left + r.width / 2)), cy = Math.min(top + vh - 1, Math.max(top, r.top + r.height / 2));
    const onTop = document.elementFromPoint(cx, cy);
    const note = onTop && onTop !== el && !el.contains(onTop) && !onTop.contains(el) ? ` (not on top at its centre: ${desc(onTop)})` : '';
    lines.push(`${String(Math.round(r.top - top)).padStart(4)} ${String(Math.round(r.left - left)).padStart(4)} ${Math.round(r.width)}x${Math.round(r.height)}  ${interactive ? '[' + desc(el) + ']' : desc(el)}  ${text.slice(0, 160)}${note}`);
  }
  const ae = document.activeElement && document.activeElement !== document.body ? desc(document.activeElement) : 'none';
  return [
    `${location.href}  visible ${Math.round(vw)}x${Math.round(vh)} (page viewport ${innerWidth}x${innerHeight})  scroll ${Math.round(scrollY)}/${Math.round(document.documentElement.scrollHeight - innerHeight)}  zoom ${vv ? vv.scale.toFixed(2) : 1}  focus ${ae}`,
    '   y    x  size  element  text   ([brackets] = tappable; y/x are from the top-left of the visible area)',
    ...lines,
    ...(skipped ? [`(+${skipped} more not shown)`] : [])
  ].join('\n');
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a.startsWith('-') && a.length === 2) {
      flags[a.slice(1)] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function printHelp() {
  console.log(`
\x1b[1mtondavo\x1b[0m — test and debug your localhost web app on your real phone, with your AI agent (https://tondavo.com)

\x1b[1mUsage:\x1b[0m
  tondavo [port]                 Start live mobile sandbox (auto-detects local port if omitted)
  tondavo status                 Show connected phone count and session info
  tondavo pair                   Print your phone's pairing link (when nobody can see the QR, e.g. a cloud agent)
  tondavo --version              Print the version
  tondavo logs [--type X] [--limit N] [--json]  Recent phone events (js_error, net_error, dead_tap…)
  tondavo eval "<js>" [--timeout ms]  Evaluate JS live inside the connected phone's browser (default 5 s)
  tondavo dom "[selector]"       Inspect live mobile bounding rect & computed CSS on the phone
  tondavo screen                 What is on the phone's screen now, as text with positions
  tondavo shot                   Screenshot of the phone into .tondavo/shots/ (real frame with --capture, else page snapshot)
  tondavo tap <sel|x,y>          Tap like a finger (hits whatever is on top there)
  tondavo longpress <sel|x,y>    Press and hold (--ms 700)
  tondavo swipe <from> <to>      Swipe between two points or elements
  tondavo type <sel> "<text>"    Put text in a field (input + change events)
  tondavo keys <sel> "<text>"    Type key by key (keydown/input/keyup); \\n presses Enter
  tondavo paste <sel> "<text>"   Paste text (a paste event with clipboard data)
  tondavo drop <sel> <file>      Drag a file from this computer onto an element
  tondavo attach <sel> <file>    Put a file from this computer into an <input type=file>
  tondavo pinch <sel> [--scale 2]  Two-finger pinch (touch + Safari gesture events)
  tondavo sim <what> [arg]       Simulate: offline, online, slow <ms>, hidden, visible,
                                  location <lat,lon>, deny [camera|mic], camera ['{"text":"…"}'],
                                  mic ['{"hz":1000}'], reset
  tondavo wait <type|any> [--text X] [--timeout ms]  Wait for the next phone event (js_error, tap, hello…)
  tondavo mcp                    Run as an MCP server (stdio) so agents get these as tools
  tondavo reload                 Reload all connected phones immediately

\x1b[1mOptions:\x1b[0m
  --edge <url>     HTTPS edge (default ${DEFAULT_EDGE})
  --new            Start a fresh session (a new link; pair a different phone)
  --lan            Skip the edge: plain http on your Wi-Fi (no mic / WebCrypto on phones)
  --bridge <port>  Fixed local bridge port (default: 8788, falls back to free port)
  --no-watch       Disable automatic phone reload on file save
  --no-open        Don't open the pairing page in your browser (also TONDAVO_NO_BROWSER=1)
  --capture        Real screenshots: the phone's first tap after each load starts iOS/Android screen sharing
`);
}

async function runSubcommand(cmd, positional, flags) {
  if (cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  const session = loadActiveSession();

  // Your own phone's pairing link as text, for an agent to show you in chat when nobody sees the terminal QR.
  // One phone per session; sending your app to other people's phones is Pro (share links), not this.
  if (cmd === 'pair') {
    console.log(session.openUrl);
    console.error(`Open this on your own phone to pair it (the same link as the QR code).${session.openUrl.startsWith('https:') ? ' One phone per session.' : ''}`);
    return;
  }

  if (cmd === 'status') {
    const { data } = await callControlApi(session, 'GET', '/__tondavo/api/status');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'logs') {
    const q = new URLSearchParams();
    if (flags.limit) q.set('limit', String(flags.limit));
    if (flags.type) q.set('type', String(flags.type));
    const { data } = await callControlApi(session, 'GET', `/__tondavo/api/logs?${q.toString()}`);
    if (flags.json) {
      console.log(JSON.stringify(data.events || [], null, 2));
    } else {
      for (const e of data.events || []) console.log(JSON.stringify(e));
    }
    return;
  }

  if (cmd === 'reload') {
    const { data } = await callControlApi(session, 'POST', '/__tondavo/api/reload');
    console.log(`Reloaded ${data.reloaded || 0} connected device(s).`);
    return;
  }

  if (cmd === 'eval') {
    const expr = positional.slice(1).join(' ').trim();
    if (!expr) throw new Error('Usage: tondavo eval "<javascript expression>"');
    // --timeout <ms>: recording audio or waiting for the app takes longer than the default 5 s
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', { code: expr, timeoutMs: flags.timeout ? Number(flags.timeout) : undefined });
    if (status !== 200 || !data.ok) {
      console.error(data.error || 'Eval failed');
      process.exit(1);
    }
    console.log(typeof data.value === 'string' ? data.value : JSON.stringify(data.value, null, 2));
    return;
  }

  if (cmd === 'wait') {
    // Waits for the next phone event of a type (or "any"), optionally containing some text. Prints it as JSON.
    const type = positional[1] || 'any';
    const text = flags.text ? String(flags.text) : '';
    const timeoutMs = flags.timeout ? Number(flags.timeout) : 15000;
    let offset = fs.existsSync(session.liveLogPath) ? fs.statSync(session.liveLogPath).size : 0;
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 200));
      const size = fs.existsSync(session.liveLogPath) ? fs.statSync(session.liveLogPath).size : 0;
      if (size < offset) offset = 0; // the log was trimmed and rewritten
      if (size === offset) continue;
      const fd = fs.openSync(session.liveLogPath, 'r');
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      const chunk = buf.toString('utf8');
      offset += Buffer.byteLength(chunk.slice(0, chunk.lastIndexOf('\n') + 1));
      for (const line of chunk.split('\n').slice(0, -1)) {
        let evt;
        try { evt = JSON.parse(line); } catch (_) { continue; }
        if ((type === 'any' || evt.type === type) && (!text || line.includes(text))) {
          console.log(JSON.stringify(evt));
          return;
        }
      }
    }
    console.error(`No ${type === 'any' ? '' : type + ' '}event${text ? ` containing "${text}"` : ''} from the phone within ${Math.round(timeoutMs / 1000)}s`);
    process.exit(1);
  }

  if (cmd === 'sim') {
    const [what, ...rest] = positional.slice(1);
    if (!what) throw new Error('Usage: tondavo sim offline|online|slow <ms>|hidden|visible|location <lat,lon>|deny [camera|mic]|camera [json]|mic [json]|reset');
    const arg = rest.join(' ') || null;
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', {
      code: `window.__tondavoSim ? window.__tondavoSim(${JSON.stringify(what)}, ${JSON.stringify(arg)}) : Promise.reject(new Error('The phone runs an older tondavo script: reload it'))`
    });
    if (status !== 200 || !data.ok) {
      console.error(data.error || 'sim failed');
      process.exit(1);
    }
    console.log(data.value);
    return;
  }

  if (['tap', 'longpress', 'type', 'swipe', 'keys', 'paste', 'drop', 'attach', 'pinch'].includes(cmd)) {
    // Targets: a CSS selector, or "x,y" in CSS pixels from the top-left of the page viewport.
    const target = (t) => (/^\d+(\.\d+)?,\d+(\.\d+)?$/.test(t || '') ? t.split(',').map(Number) : t);
    const args = positional.slice(1);
    const second = { type: ' "<text>"', keys: ' "<text>" (\\n = Enter)', paste: ' "<text>"', swipe: ' <selector|x,y>', drop: ' <file>', attach: ' <file>' }[cmd] || '';
    if (!args[0] || (second && args.length < 2)) throw new Error(`Usage: tondavo ${cmd} <selector|x,y>${second}`);
    const action = { type: cmd, target: target(args[0]) };
    if (cmd === 'type' || cmd === 'paste') action.text = args.slice(1).join(' ');
    if (cmd === 'keys') action.text = args.slice(1).join(' ').replace(/\\n/g, '\n');
    if (cmd === 'drop' || cmd === 'attach') {
      const file = path.resolve(args[1]);
      const ext = path.extname(file).toLowerCase();
      const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.pdf': 'application/pdf', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv' };
      action.file = { name: path.basename(file), type: types[ext] || 'application/octet-stream', b64: fs.readFileSync(file).toString('base64') };
    }
    if (cmd === 'pinch' && flags.scale) action.scale = Number(flags.scale);
    if (cmd === 'swipe') action.to = target(args[1]);
    if (cmd === 'longpress' && flags.ms) action.ms = Number(flags.ms);
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', {
      code: `window.__tondavoAct ? window.__tondavoAct(${JSON.stringify(action)}) : Promise.reject(new Error('The phone runs an older tondavo script: reload it'))`,
      timeoutMs: 10000
    });
    if (status !== 200 || !data.ok) {
      console.error(data.error || `${cmd} failed`);
      process.exit(1);
    }
    console.log(data.value);
    return;
  }

  if (cmd === 'shot') {
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', {
      code: "window.__tondavoShot ? window.__tondavoShot() : Promise.reject(new Error('The phone runs an older tondavo script: reload it'))",
      timeoutMs: 20000
    });
    if (status !== 200 || !data.ok) {
      console.error(data.error || 'Screenshot failed');
      process.exit(1);
    }
    const shot = JSON.parse(data.value);
    const dir = path.join(process.cwd(), '.tondavo', 'shots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${shot.kind}.jpg`);
    fs.writeFileSync(file, Buffer.from(shot.data.split(',')[1], 'base64'));
    const hint = shot.kind === 'live' ? '' : shot.capture
      ? '\n(page only: tap the phone once to start real screen capture)'
      : '\n(page only: no keyboard or browser bars; start tondavo with --capture for real frames)';
    console.log(`${file}\n${shot.kind} ${shot.width}x${shot.height} ${shot.url}${hint}`);
    return;
  }

  if (cmd === 'screen') {
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', { code: `(${screenSnapshot})()` });
    if (status !== 200 || !data.ok) {
      console.error(data.error || 'Screen read failed');
      process.exit(1);
    }
    console.log(data.value);
    return;
  }

  if (cmd === 'dom') {
    const sel = JSON.stringify(positional.slice(1).join(' ').trim() || 'body');
    const code = `(() => { const l = document.querySelectorAll(${sel}); return { selector: ${sel}, count: l.length, first: l[0] ? window.__tondavoInspect(l[0]) : null }; })()`;
    const { status, data } = await callControlApi(session, 'POST', '/__tondavo/api/eval', { code });
    if (status !== 200 || !data.ok) {
      console.error(data.error || 'DOM query failed');
      process.exit(1);
    }
    console.log(JSON.stringify(data.value, null, 2));
    return;
  }
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const first = positional[0];

  if (flags.version || flags.v || first === 'version') {
    console.log(require('../package.json').version);
    return;
  }
  if (first === 'mcp') {
    require('../lib/mcp').run(); // stdio MCP server; reads the session per call, so it can start before tondavo
    return;
  }
  if (first && ['status', 'pair', 'logs', 'reload', 'eval', 'dom', 'screen', 'shot', 'tap', 'longpress', 'type', 'swipe', 'keys', 'paste', 'drop', 'attach', 'pinch', 'sim', 'wait', 'help'].includes(first)) {
    await runSubcommand(first, positional, flags);
    return;
  }
  if (flags.help || flags.h) {
    printHelp();
    return;
  }
  if (first && !/^\d+$/.test(first)) {
    console.error(`Unknown command "${first}". Run tondavo --help for the list.`);
    process.exit(1);
  }

  const found = first && /^\d+$/.test(first) ? [] : await detectTargetPorts();
  const targetPort = first && /^\d+$/.test(first) ? Number(first) : found[0] || 5173;
  if (found.length > 1) console.log(`  \x1b[33mAlso running: ${found.slice(1).join(', ')}. To use one of those, run tondavo <port>.\x1b[0m`);
  const targetUp = await probePort(targetPort);
  const cwd = process.cwd();
  const stateDir = path.join(cwd, '.tondavo');
  if (flags.new) fs.rmSync(path.join(stateDir, 'room.json'), { force: true });
  const { tunnelId, roomSecret } = loadOrCreateRoom(stateDir);
  const edgeKey = loadEdgeKey();
  const edgeOrigin = flags.lan ? '' : String(flags.edge || process.env.TONDAVO_EDGE || DEFAULT_EDGE).trim();
  const pairSeconds = Math.max(1, Math.min(600, Number(process.env.TONDAVO_PAIR_SECONDS) || 600));

  let requestedBridgePort = flags.bridge ? Number(flags.bridge) : 8788;
  if (requestedBridgePort === targetPort || (await probePort(requestedBridgePort))) {
    requestedBridgePort = 0; // auto-pick free OS port
  }

  // Edge mode listens only on this machine, LAN mode on Wi-Fi. The cookie gate stays on in both:
  // any web page open on this laptop can reach 127.0.0.1 (WebSockets have no CORS).
  // Declared up front: a takeover can call shutdown() while start-up is still running.
  let pairPage = null;
  let stopWatch = () => {};
  let autoOpen = null;
  let shuttingDown = false;
  const pairFile = path.join(stateDir, 'pair.html');
  const bridge = createBridgeServer({
    targetPort,
    listenPort: requestedBridgePort,
    listenHost: edgeOrigin ? '127.0.0.1' : '0.0.0.0',
    stateDir,
    roomSecret,
    requireRoomAuth: true,
    capture: Boolean(flags.capture),
    onHello: (device, id) => { if (pairPage) pairPage.saw(id); }
  });

  const meta = await bridge.start();
  const lanIp = getLanIp();

  let openUrl;
  let displayUrl;
  let edgeTunnel = null;

  if (edgeOrigin) {
    const cleanEdge = edgeOrigin.replace(/\/+$/, '');
    openUrl = `${cleanEdge}/__tondavo/open#${tunnelId}:${roomSecret}`;
    displayUrl = cleanEdge;
    let connectedOnce = false;
    let lostAt = 0;
    edgeTunnel = connectEdgeTunnel({
      edgeOrigin: cleanEdge,
      tunnelId,
      roomSecret,
      edgeKey,
      pairSeconds,
      localBridgePort: meta.bridgePort,
      localCookie: bridge.expectedCookie,
      onStateChange(st) {
        if (st === 'connected') {
          if (!connectedOnce) process.stdout.write(`\x1b[32m✓ HTTPS edge live:\x1b[0m ${displayUrl} \x1b[90m(only your paired phone can open it)\x1b[0m\n`);
          else if (lostAt) process.stdout.write(`\x1b[32m✓ Edge connection back after ${Math.round((Date.now() - lostAt) / 1000)}s.\x1b[0m\n`);
          connectedOnce = true;
          lostAt = 0;
        } else if (st === 'replaced') {
          process.stdout.write(`\x1b[33m! Another tondavo in this folder took over this session; this one stopped.\x1b[0m\n`);
          setImmediate(() => shutdown()); // and really stop: no second pairing page, browser tab or reconnect messages
        } else if (st === 'expired') {
          process.stdout.write(`\x1b[33m! This session is over (free sessions last 8 hours). Restart tondavo for a new one.\x1b[0m\n`);
        } else if (connectedOnce && !lostAt) {
          lostAt = Date.now(); // say it once per outage: requests and agent commands fail until it's back
          process.stdout.write(`\x1b[33m… Lost the connection to the edge; reconnecting. The phone and agent commands wait until it's back.\x1b[0m\n`);
        } else if (!connectedOnce) {
          process.stdout.write(`\x1b[33m… can't reach ${displayUrl}, retrying. (Offline? A wrong TONDAVO_KEY? Or more than 20 new sessions from this network in the last hour.)\x1b[0m\n`);
        }
      }
    });
  } else {
    displayUrl = `http://${lanIp}:${meta.bridgePort}`;
    openUrl = `${displayUrl}/__tondavo/open?k=${roomSecret}`;
  }
  fs.writeFileSync(bridge.sessionPath, JSON.stringify({ ...meta, tunnelId, openUrl }, null, 2), { mode: 0o600 });

  const header = `\x1b[1;36mtondavo\x1b[0m \x1b[90m→\x1b[0m localhost:${targetPort} ${targetUp ? '\x1b[32m● online\x1b[0m' : '\x1b[33m○ waiting for the server\x1b[0m'}`;
  const phones = () => [...bridge.peers].filter((p) => p.readyState === 1 && p.device).map((p) => ({ id: p.deviceId, device: p.device }));
  pairPage = await startPairPage({
    openUrl, target: `localhost:${targetPort}`, lan: !edgeOrigin, pairSeconds: edgeOrigin ? pairSeconds : null, devices: phones,
    onePhone: Boolean(edgeOrigin && !edgeKey),
    reopen: () => { // "Open pairing again" on the page does what [c] does
      if (edgeTunnel) edgeTunnel.openPairing();
      console.log(`\x1b[36mPairing open again${edgeOrigin ? ` for ${mins(pairSeconds)}` : ''} (from the pairing page).\x1b[0m`);
    }
  });
  // No browser to open: asked not to, CI, over SSH (it would open on the remote machine), or Linux without a display.
  const set = (v) => Boolean(v) && !/^(0|false|no|off)$/i.test(String(v));
  const noBrowser = flags['no-open'] === true || set(flags['no-open']) || set(process.env.TONDAVO_NO_BROWSER) || set(process.env.CI) ||
    Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) ||
    (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  // Opened through a private file that redirects, so the page's token never shows in a process list (ps).
  const openPairPage = () => {
    try {
      // Created fresh and exclusively ('wx', 0600): a planted symlink or a wider-mode file is refused, never followed.
      fs.rmSync(pairFile, { force: true, recursive: true });
      fs.writeFileSync(pairFile, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>tondavo</title><script>location.replace(${JSON.stringify(pairPage.url)})</script>`, { mode: 0o600, flag: 'wx' });
      openBrowser(pairFile);
    } catch (_) {
      console.log(`Pairing page (this computer only): ${pairPage.url}`);
    }
  };
  // The page is for when nobody sees this terminal (an agent runs tondavo) or a big code is easier to scan.
  // Skipped when a paired phone reconnects by itself within a few seconds.
  autoOpen = noBrowser ? null : setTimeout(() => { if (!phones().length) openPairPage(); }, 4000);
  if (autoOpen) autoOpen.unref();

  const mins = (sec) => (sec < 60 ? `${sec} s` : `${Math.round(sec / 60)} min`);
  const printQr = (again = false) => {
    // Plain prints, never redrawn: the QR with its text beside it. The live parts (waiting, countdown, connected) are on the pairing page.
    console.log('');
    console.log(besideQr(renderQrTerminal(openUrl, '  '), [
      header,
      `\x1b[90m${displayUrl}\x1b[0m`,
      '',
      "Point your phone's camera here.",
      `\x1b[90m${edgeOrigin ? 'Your app opens over HTTPS, only on that phone.' : 'The phone must be on the same Wi-Fi.'}\x1b[0m`,
      `\x1b[90m${noBrowser || again ? 'A bigger code: press [o] for the pairing page.' : 'A bigger code opens in your browser in a few seconds.'}\x1b[0m`,
      '',
      `\x1b[90m${edgeOrigin ? `Pairing closes in ${mins(pairSeconds)}. ${edgeKey ? 'Owner key: no limits.' : 'Free: one phone per session.'}` : 'Agent log: .tondavo/live.jsonl'}\x1b[0m`,
      `\x1b[90m[o] pairing page  [c] pair again  [r] reload  [q] quit\x1b[0m`
    ], process.stdout.columns || 80));
    console.log('');
  };
  if (process.stdout.isTTY) {
    printQr();
  } else {
    console.log('');
    console.log(`  ${header}`);
    console.log(`  \x1b[90mPhone URL:\x1b[0m   \x1b[1m${displayUrl}\x1b[0m \x1b[90m(private to your paired phone)\x1b[0m`);
    console.log(`  \x1b[90mAgent log:\x1b[0m   .tondavo/live.jsonl`);
    console.log(`  \x1b[90mPairing page:\x1b[0m ${pairPage.url} \x1b[90m(this computer only)\x1b[0m`);
    console.log('');
    // No QR here: this output often ends up in a log or an agent's transcript, and the QR holds the pairing secret.
    console.log(noBrowser
      ? "  No terminal here (an agent or a log): open the pairing page above in a browser on this computer, or get your phone's pairing link with `npx tondavo pair`."
      : "  No terminal here (an agent or a log): the pairing page opens in this computer's browser in a few seconds, or get your phone's pairing link with `npx tondavo pair`.");
    console.log(`  \x1b[90m${edgeOrigin ? `Pairing is open for ${Math.round(pairSeconds / 60)} min (${edgeKey ? 'owner key: no limits' : 'free: one phone per session; --new for another'}).` : 'The phone must be on the same Wi-Fi.'}\x1b[0m\n`);
  }

  stopWatch = flags['no-watch']
    ? () => {}
    : watchDirectory(cwd, (changedFile) => {
        const n = bridge.broadcastReload(changedFile);
        if (n > 0) {
          const ts = new Date().toISOString().slice(11, 19);
          console.log(`\x1b[90m${ts}\x1b[0m \x1b[36m↻ Auto-reloaded ${n} phone(s)\x1b[0m \x1b[90m(${changedFile})\x1b[0m`);
        }
      });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (buf) => {
      const ch = buf.toString('utf8');
      if (ch === '\u0003' || ch === 'q' || ch === 'Q') {
        shutdown();
      } else if (ch === 'c' || ch === 'C') {
        if (edgeTunnel) edgeTunnel.openPairing();
        pairPage.reopened();
        if (process.stdout.isTTY) printQr(true); // printed again at today's width: a resize may have broken the first one
        console.log(`\x1b[36mPairing open again${edgeOrigin ? ` for ${mins(pairSeconds)}` : ''}: scan the QR.\x1b[0m`);
      } else if (ch === 'o' || ch === 'O') {
        if (noBrowser) console.log(`Pairing page (this computer only): ${pairPage.url}`); // e.g. over SSH: open it where the browser is
        else openPairPage();
      } else if (ch === 'r' || ch === 'R') {
        const n = bridge.broadcastReload('keypress');
        console.log(`\x1b[36m↻ Reloaded ${n} connected device(s)\x1b[0m`);
      }
    });
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    stopWatch();
    if (autoOpen) clearTimeout(autoOpen);
    if (pairPage) pairPage.stop();
    try { fs.rmSync(pairFile, { force: true, recursive: true }); } catch (_) {}
    if (edgeTunnel) edgeTunnel.stop();
    bridge.stop(); // not awaited: server.close() waits forever on open app WebSockets
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Opens a URL in this computer's default browser; silently does nothing where there is none (a cloud sandbox).
function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['explorer.exe', [url]] : ['xdg-open', [url]]; // explorer: no cmd.exe parsing of & in paths
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch (_) {}
}

main().catch((err) => {
  console.error(`\x1b[31mtondavo error:\x1b[0m ${err.message}`);
  process.exit(1);
});
