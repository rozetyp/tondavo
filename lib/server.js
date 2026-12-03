'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { acceptWebSocket } = require('./ws');
const { buildSensorScript } = require('./sensor');

const SENSOR_TAG = '<script src="/__tondavo/sensor.js"></script>';

function injectSensorIntoHtml(htmlBuf) {
  const html = htmlBuf.toString('latin1'); // 1 byte = 1 char, so any charset survives the splice
  if (html.includes('/__tondavo/sensor.js')) return htmlBuf;
  const m = html.match(/<head(?:\s[^>]*)?>/i) || html.match(/<!doctype[^>]*>/i);
  const idx = m ? m.index + m[0].length : 0;
  return Buffer.from(html.slice(0, idx) + SENSOR_TAG + html.slice(idx), 'latin1');
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

// The app (HTTP and WebSockets alike) sees its own cookies, never the room credential.
function stripOwnCookie(headers) {
  const rest = (headers.cookie || '').split(';').map((s) => s.trim()).filter((s) => s && !s.startsWith('__tondavo_auth=')).join('; ');
  if (rest) headers.cookie = rest;
  else delete headers.cookie;
  return headers;
}

function formatTerminalEvent(evt) {
  const time = (evt.ts || '').slice(11, 19);
  const tag = `\x1b[90m${time}\x1b[0m`;
  switch (evt.type) {
    case 'hello':
      return `${tag} \x1b[32m● Phone connected\x1b[0m (${evt.vw}×${evt.vh}, secure=${evt.secureContext}, standalone=${evt.standalone})`;
    case 'js_error':
      return `${tag} \x1b[31m✖ [JS_ERROR]\x1b[0m ${evt.message} (${evt.source}:${evt.line}:${evt.col})`;
    case 'promise_error':
      return `${tag} \x1b[31m✖ [PROMISE_ERROR]\x1b[0m ${evt.message}`;
    case 'asset_error':
      return `${tag} \x1b[31m✖ [ASSET_404/CORS]\x1b[0m <${evt.tag}> failed: ${evt.url}`;
    case 'dead_tap':
      if (evt.reason === 'overlay_intercepted') {
        return `${tag} \x1b[33m⚠ [DEAD_TAP]\x1b[0m Tap at (${evt.x},${evt.y}) eaten by <${evt.interceptedBy}> (z:${evt.overlayStyles?.zIndex}, opacity:${evt.overlayStyles?.opacity}) covering <${evt.intendedTarget}>`;
      }
      return `${tag} \x1b[33m⚠ [DEAD_TAP]\x1b[0m touchstart.preventDefault() blocked click on <${evt.intendedTarget}>`;
    case 'net_stall':
      return `${tag} \x1b[33m⚠ [NET_STALL]\x1b[0m ${evt.method} ${evt.url} stalled >${evt.elapsedMs}ms (body=${evt.bodyKind})`;
    case 'net_error':
      return `${tag} \x1b[31m✖ [NET_ERROR]\x1b[0m ${evt.method} ${evt.url} → ${evt.status || evt.error}`;
    case 'layout_bleed':
      return `${tag} \x1b[35m⚠ [LAYOUT_BLEED]\x1b[0m Horizontal overflow +${evt.overflowPx}px caused by <${evt.culprit}>`;
    case 'audio_ctx':
      if (evt.rateMismatch) {
        return `${tag} \x1b[33m⚠ [WEBAUDIO]\x1b[0m Requested ${evt.requestedSampleRate}Hz but Safari gave ${evt.sampleRate}Hz (state=${evt.state})`;
      }
      return `${tag} \x1b[36m♪ [WEBAUDIO]\x1b[0m state=${evt.state} (${evt.sampleRate}Hz)`;
    case 'media_denied':
      return `${tag} \x1b[31m✖ [MIC/CAM DENIED]\x1b[0m ${evt.name}: ${evt.message}`;
    case 'user_point':
      return `${tag} \x1b[44;97m ★ POINTED ON PHONE \x1b[0m <${evt.element?.selector}> "${evt.note}"`;
    case 'tap':
      return `${tag} \x1b[36m👆 tap\x1b[0m <${evt.target}> ${evt.text ? `"${evt.text}"` : ''}`;
    case 'focus':
      return `${tag} \x1b[36m⌨ focus\x1b[0m <${evt.target}> (${evt.inputType})`;
    case 'nav':
      return `${tag} \x1b[36m→ page\x1b[0m ${evt.to}`;
    case 'scroll':
      return `${tag} \x1b[90m↕ scroll ${evt.y}/${evt.max}\x1b[0m`;
    case 'visibility':
      return `${tag} \x1b[90m${evt.hidden ? '◌ left the tab' : '● back on the tab'}\x1b[0m`;
    case 'capture':
      return `${tag} \x1b[35m◉ screen capture ${evt.state}\x1b[0m${evt.error ? ' ' + evt.error : ''}`;
    case 'console': {
      const color = evt.level === 'error' ? '\x1b[31m' : evt.level === 'warn' ? '\x1b[33m' : '\x1b[37m';
      const text = (evt.args || []).map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      return `${tag} ${color}[console.${evt.level}]\x1b[0m ${text}`;
    }
    default:
      return `${tag} [${evt.type}] ${JSON.stringify(evt)}`;
  }
}

// The phone's requests to its own page carry Origin/Referer of the public address (dev.tondavo.com or the
// Wi-Fi IP), so the app sees them as cross-origin; Next.js 16.2+ then blocks its dev files (fonts, HMR).
// Same-origin ones are presented as coming from the app's own localhost address, as a reverse proxy would.
function localOrigin(headers, publicHost, local) {
  for (const k of ['origin', 'referer']) {
    try {
      const u = headers[k] && new URL(headers[k]);
      if (u && u.host === publicHost) headers[k] = k === 'origin' ? local : local + u.pathname + u.search;
    } catch (_) {}
  }
  return headers;
}

function createBridgeServer(opts) {
  const {
    targetPort,
    targetHost = 'localhost', // resolves to ::1 and 127.0.0.1; Node tries both (dev servers bind either)
    listenPort = 0,
    listenHost = '0.0.0.0',
    stateDir,
    roomSecret = crypto.randomBytes(12).toString('base64url'),
    requireRoomAuth = false,
    quiet = false
  } = opts;
  const asLocalOrigin = (h, publicHost = h.host) => localOrigin(h, publicHost, `http://${targetHost}:${targetPort}`);

  fs.mkdirSync(stateDir, { recursive: true });
  const liveLogPath = path.join(stateDir, 'live.jsonl');
  const sessionPath = path.join(stateDir, 'session.json');
  const controlToken = crypto.randomBytes(16).toString('hex');
  const expectedCookie = crypto.createHmac('sha256', roomSecret).update('tondavo-room-v1').digest('base64url');
  const sensorJs = buildSensorScript({ capture: opts.capture });

  const events = [];
  const MAX_MEM_EVENTS = 5000;
  let appended = 0;
  const peers = new Set();
  const pendingRpc = new Map();
  let rpcSeq = 1;

  // Reset live.jsonl on fresh session start
  fs.writeFileSync(liveLogPath, '');

  function recordEvent(evt) {
    events.push(evt);
    if (events.length > MAX_MEM_EVENTS) events.shift();
    try {
      fs.appendFileSync(liveLogPath, JSON.stringify(evt) + '\n');
      if (++appended >= MAX_MEM_EVENTS) {
        // Trim the file to the in-memory ring; rename so a reader never sees a half-written file.
        appended = 0;
        fs.writeFileSync(liveLogPath + '.tmp', events.map((e) => JSON.stringify(e)).join('\n') + '\n');
        fs.renameSync(liveLogPath + '.tmp', liveLogPath);
      }
    } catch (_) {}

    if (!quiet) {
      // Phone text is page-controlled: escape codes and \r could rewrite this terminal, newlines and bidi overrides could
      // fake lines that look like tondavo's own. One event, one line; the raw text stays in live.jsonl.
      const safe = JSON.parse(JSON.stringify(evt), (k, v) => (typeof v === 'string' ? v.replace(/[\n\t]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?') : v));
      process.stdout.write(formatTerminalEvent(safe) + '\n');
    }
  }

  function isAuthorizedRequest(req) {
    if (!requireRoomAuth) return true;
    const cookies = parseCookies(req.headers.cookie);
    return cookies.__tondavo_auth === expectedCookie;
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > 32 * 1024 * 1024) { // drop/attach send files base64 in the body
          reject(new Error('Body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          reject(e);
        }
      });
      req.on('error', reject);
    });
  }

  function dispatchRpc(type, payload, timeoutMs = 4000) {
    // Newest visible tab: a phone often has an older tab in the background, which iOS freezes, so it never answers.
    const open = Array.from(peers).reverse().filter((p) => p.readyState === 1);
    const activePeer = open.find((p) => !p.hidden) || open[0];
    if (!activePeer) {
      return Promise.reject(new Error('No phone is connected. Open the pairing link on the phone (scan the QR code tondavo printed) and keep the page open.'));
    }
    const id = `rpc_${rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(whyNoAnswer(activePeer, timeoutMs)));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      const deadline = Date.now() + (activePeer.clockOffset || 0) + timeoutMs; // in the phone's clock
      activePeer.send(JSON.stringify({ ...payload, type, id, deadline }));
    });
  }

  // A plain reason for a phone that stopped answering, from what it last told us about itself.
  function whyNoAnswer(peer, timeoutMs) {
    const ago = peer.lastSeen ? Math.round((Date.now() - peer.lastSeen) / 1000) : null;
    const who = peer.device || 'The phone';
    if (peer.hidden) return `${who} didn't answer: the tondavo tab is in the background or the phone is locked (since ${ago}s ago). Unlock it and bring the tab to the front.`;
    return `${who} didn't answer within ${Math.round(timeoutMs / 1000)}s (last heard ${ago === null ? 'never' : ago + 's ago'}). It may have just locked or switched apps; if it's on screen, reload the page.`;
  }

  function deviceList() {
    return Array.from(peers).filter((p) => p.readyState === 1).map((p) => ({
      device: p.device || 'unknown',
      id: p.deviceId || null,
      visible: !p.hidden,
      lastSeenSecondsAgo: p.lastSeen ? Math.round((Date.now() - p.lastSeen) / 1000) : null,
      page: p.page || null
    }));
  }

  // Framework dev servers (Vite, Next, SvelteKit, Astro...) update the page themselves over their own socket;
  // reloading on top of that throws away the state their hot reload kept. Skip saves while one is open.
  let hmrSockets = 0;
  const isHmr = (req) => /vite-hmr/.test(req.headers['sec-websocket-protocol'] || '') || /hmr|livereload|sockjs-node|webpack-hmr/i.test(new URL(req.url || '/', 'http://x').pathname);

  function broadcastReload(changedFile = '') {
    if (hmrSockets > 0 && changedFile !== 'manual' && changedFile !== 'keypress') return 0; // saves only; r and the API still reload
    const msg = JSON.stringify({ type: 'reload', file: changedFile });
    let count = 0;
    for (const p of peers) {
      if (p.send(msg)) count++;
    }
    return count;
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;

    // Room-auth unlock endpoint: /__tondavo/open?k=<roomSecret>
    if (pathname === '/__tondavo/open') {
      const k = parsedUrl.searchParams.get('k') || '';
      if (k.length !== roomSecret.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(roomSecret))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden — invalid room key');
        return;
      }
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      const cookieFlags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=28800${isHttps ? '; Secure' : ''}`;
      res.writeHead(302, {
        'Set-Cookie': `__tondavo_auth=${expectedCookie}; ${cookieFlags}`,
        'Cache-Control': 'no-store',
        Location: '/'
      });
      res.end();
      return;
    }

    // Local CLI / AI Agent control endpoints
    if (pathname.startsWith('/__tondavo/api/')) {
      if (req.headers['x-tondavo-control'] !== controlToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (pathname === '/__tondavo/api/status') {
        res.end(JSON.stringify({
          ok: true,
          targetPort,
          connectedDevices: peers.size,
          devices: deviceList(),
          eventCount: events.length,
          liveLogPath
        }));
        return;
      }
      if (pathname === '/__tondavo/api/logs') {
        const limit = Number(parsedUrl.searchParams.get('limit') || 50);
        const typeFilter = parsedUrl.searchParams.get('type') || '';
        const filtered = typeFilter ? events.filter((e) => e.type === typeFilter) : events;
        res.end(JSON.stringify({ ok: true, events: filtered.slice(-limit) }));
        return;
      }
      if (pathname === '/__tondavo/api/reload' && req.method === 'POST') {
        const reloaded = broadcastReload('manual');
        res.end(JSON.stringify({ ok: true, reloaded }));
        return;
      }
      if (pathname === '/__tondavo/api/eval' && req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const result = await dispatchRpc('rpc_eval', { code: String(body.code || '') }, body.timeoutMs || 5000);
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(502);
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Unknown control endpoint' }));
      return;
    }

    // Room-gate check for all browser routes when enabled
    if (!isAuthorizedRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('403 Forbidden — tondavo room capability required');
      return;
    }

    // Check the raw URL: the parsed pathname misreads `//.tondavo/…` as a hostname, and %2E / %2F hide it too.
    let rawPath = req.url.split('?')[0];
    try { rawPath = decodeURIComponent(rawPath); } catch (_) {}
    if (/(^|[\\/])\.tondavo([\\/]|$)/.test(rawPath)) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (pathname === '/__tondavo/sensor.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(sensorJs);
      return;
    }

    if (pathname === '/__tondavo/beacon' && req.method === 'POST') {
      try {
        const evt = await readJsonBody(req);
        if (evt && evt.type) recordEvent(evt);
      } catch (_) {}
      res.writeHead(204);
      res.end();
      return;
    }

    // Reverse proxy to local target server
    const outHeaders = asLocalOrigin({ ...req.headers });
    stripOwnCookie(outHeaders);
    // No X-Forwarded-Host/-Proto: the app should see itself at localhost, matching the Origin above. Next.js Server
    // Actions and React Router actions refused requests whose forwarded host was dev.tondavo.com.
    delete outHeaders['x-forwarded-host'];
    delete outHeaders['x-forwarded-proto'];
    outHeaders.host = `${targetHost}:${targetPort}`; // localhost gets past Vite allowedHosts / Next host checks
    // Request uncompressed HTML from localhost so head-first sensor injection is fast & clean
    outHeaders['accept-encoding'] = 'identity';
    delete outHeaders['if-none-match'];
    delete outHeaders['if-modified-since'];

    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: outHeaders
      },
      (proxyRes) => {
        const ct = String(proxyRes.headers['content-type'] || '');
        const isHtml = ct.includes('text/html');
        const resHeaders = { ...proxyRes.headers };

        // Bust Safari's sticky dev cache on HTML/JS/CSS
        if (isHtml || ct.includes('javascript') || ct.includes('text/css')) {
          resHeaders['cache-control'] = 'no-store, no-cache, must-revalidate';
          delete resHeaders.etag;
          delete resHeaders['last-modified'];
        }

        // An upstream that dies mid-response must end the phone's request, not leave it hanging
        proxyRes.on('close', () => { if (!proxyRes.complete) res.destroy(); });

        if (!isHtml || proxyRes.headers['content-encoding']) {
          res.writeHead(proxyRes.statusCode || 200, resHeaders);
          proxyRes.pipe(res);
          return;
        }
        delete resHeaders['content-security-policy']; // a strict CSP silently blocks the injected sensor

        const chunks = [];
        proxyRes.on('data', (c) => chunks.push(c));
        proxyRes.on('end', () => {
          const modified = injectSensorIntoHtml(Buffer.concat(chunks));
          resHeaders['content-length'] = String(modified.length);
          delete resHeaders['transfer-encoding'];
          res.writeHead(proxyRes.statusCode || 200, resHeaders);
          res.end(modified);
        });
      }
    );

    // Phone gone before the response finished (left an SSE page, cancelled a download): stop the app's side too.
    res.on('close', () => { if (!res.writableFinished) proxyReq.destroy(); });

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      res.end(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<body style="font-family:system-ui;background:#0f172a;color:#f8fafc;padding:24px">` +
        `<h3>Waiting for localhost:${targetPort}…</h3><p style="color:#94a3b8">${err.message}</p>` +
        `${SENSOR_TAG}</body>`
      );
    });

    req.pipe(proxyReq);
  });

  // WebSocket handling: sensor channel + passthrough upstream WebSockets
  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    if (!isAuthorizedRequest(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname === '/__tondavo/ws') {
      const peer = acceptWebSocket(req, socket, head);
      if (!peer) return;
      peers.add(peer);

      peer.on('message', (text) => {
        let evt;
        try { evt = JSON.parse(String(text)); } catch (_) { return; }
        peer.lastSeen = Date.now();
        // Phone clock minus ours, for command deadlines. Only from hello: after a reconnect the phone replays queued
        // events with their old timestamps, which would push every deadline into the past.
        const phoneTime = evt.type === 'hello' && Date.parse(evt.ts);
        if (phoneTime) peer.clockOffset = phoneTime - Date.now();
        if (evt.type === 'rpc_result') {
          const entry = pendingRpc.get(evt.id);
          if (entry) {
            clearTimeout(entry.timer);
            pendingRpc.delete(evt.id);
            entry.resolve(evt);
          }
          return;
        }
        if (evt.type === 'hello' || evt.type === 'visibility') peer.hidden = !!evt.hidden;
        if (evt.type === 'hello') {
          peer.deviceId = evt.deviceId;
          peer.page = evt.url;
          const ua = String(evt.ua || '');
          const os = /iPhone OS ([\d_]+)/.exec(ua) || /Android ([\d.]+)/.exec(ua);
          const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : 'Browser';
          const browser = /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'browser';
          peer.device = `${kind}${os ? ' ' + os[1].replace(/_/g, '.') : ''} (${browser})`;
        }
        recordEvent(evt);
        if (evt.type === 'hello' && opts.onHello) opts.onHello(peer.device, peer.deviceId);
      });

      peer.on('close', () => {
        peers.delete(peer);
      });
      peer.on('error', () => {
        peers.delete(peer);
      });
      return;
    }

    // Passthrough upstream app WebSockets (e.g. Vite HMR or app WS)
    const upstream = http.request({
      hostname: targetHost,
      port: targetPort,
      method: 'GET',
      path: req.url,
      headers: stripOwnCookie(asLocalOrigin({ ...req.headers, host: `${targetHost}:${targetPort}` }, req.headers.host))
    });
    upstream.on('upgrade', (upRes, upSocket, upHead) => {
      if (socket.destroyed) { upSocket.destroy(); return; } // the phone gave up during a slow upgrade
      if (isHmr(req)) {
        hmrSockets++;
        socket.once('close', () => { hmrSockets--; });
      }
      let raw = `HTTP/1.1 ${upRes.statusCode || 101} ${upRes.statusMessage || 'Switching Protocols'}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      raw += '\r\n';
      socket.write(raw);
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      socket.on('error', () => upSocket.destroy());
      upSocket.on('error', () => socket.destroy());
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    });
    upstream.on('response', (r) => {
      socket.end(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}\r\n\r\n`);
      r.resume();
    });
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    upstream.end();
  });

  const pingInterval = setInterval(() => {
    for (const p of peers) p.ping();
  }, 20000);
  pingInterval.unref();

  return {
    server,
    roomSecret,
    expectedCookie,
    controlToken,
    liveLogPath,
    sessionPath,
    events,
    peers,
    broadcastReload,
    dispatchRpc,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, listenHost, resolve);
      });
      const addr = server.address();
      const meta = {
        pid: process.pid,
        startedAt: new Date().toISOString(),
        targetPort,
        bridgePort: addr.port,
        controlToken,
        roomSecret,
        liveLogPath
      };
      fs.writeFileSync(sessionPath, JSON.stringify(meta, null, 2), { mode: 0o600 });
      fs.chmodSync(sessionPath, 0o600); // holds the control token; an older file may be 0644
      return meta;
    },
    async stop() {
      clearInterval(pingInterval);
      for (const p of peers) p.close(1001, 'Shutting down');
      try {
        if (JSON.parse(fs.readFileSync(sessionPath, 'utf8')).controlToken === controlToken) fs.unlinkSync(sessionPath);
      } catch (_) {}
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

module.exports = { localOrigin, createBridgeServer, injectSensorIntoHtml };
