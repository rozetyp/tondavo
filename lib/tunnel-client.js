'use strict';

const http = require('http');

// Outbound uplink from the laptop to the edge (wss://dev.tondavo.com/__tondavo/tunnel/<id>).
// Uses Node 22+'s global WebSocket (undici), which accepts custom headers.
// Wire format (JSON text frames), bodies streamed in base64 chunks so big files never sit in one message:
//   edge -> cli: http_req {reqId, method, path, headers, body}, req_body {b64}, req_end, abort, ws_open/ws_msg/ws_close, pong
//   cli -> edge: http_res {reqId, status, headers: [[k, v], ...]}, res_body {b64}, res_end, abort, ws_msg/ws_close, ping
// `abort` either way means "this request is dead, drop it" (browser left, or the local app died mid-response).

const HOP_BY_HOP = new Set(['transfer-encoding', 'connection', 'keep-alive']); // content-length goes through: a cut-off body must fail, not look complete
const PING_MS = 10000;
const DEAD_MS = 25000; // no message (not even a pong) for this long: the uplink is half-open, replace it
// Flow control: at most WINDOW body chunks of one response in flight before the edge confirms them (res_ack).
// Without it a fast dev server queued a whole 50 MB file in memory and the uplink died mid-transfer.
const WINDOW = 32;
const MAX_BUFFERED = 8 * 1024 * 1024; // pause a response while this much is still waiting to go up the socket

function connectEdgeTunnel(opts) {
  const { edgeOrigin, tunnelId, roomSecret, edgeKey, localBridgePort, localCookie, pairSeconds = 600, onStateChange = () => {} } = opts;
  let pairUntil = Date.now() + pairSeconds * 1000;
  const localAuth = `__tondavo_auth=${localCookie}`; // the bridge gates even localhost (see bin/tondavo.js)
  const uplinkUrl = `${edgeOrigin.replace(/^http/i, 'ws').replace(/\/+$/, '')}/__tondavo/tunnel/${tunnelId}`;

  let stopped = false;
  let uplink = null;
  let lastSeen = 0;
  let lastBuffered = 0;
  let retryMs = 1500;
  const requests = new Map(); // reqId -> local http.ClientRequest
  const flows = new Map(); // reqId -> { inflight, res }, for responses being streamed to the edge
  let acksSeen = false; // an edge that sends res_ack; older edges don't, so flow control stays off with them
  const sockets = new Map(); // wsId -> { ws, ready, queue }

  function send(msg) {
    if (uplink && uplink.readyState === WebSocket.OPEN) uplink.send(JSON.stringify(msg));
  }

  // Forget everything tied to `ws` and dial again. Runs once per uplink, from close or the liveness check.
  function drop(ws) {
    if (uplink !== ws) return;
    uplink = null;
    try { ws.close(); } catch (_) {}
    if (!stopped) onStateChange('disconnected'); // after replaced, expired or stop() there is no reconnect to announce
    for (const [, req] of requests) req.destroy();
    requests.clear();
    for (const [, entry] of sockets) {
      try { entry.ws.close(); } catch (_) {}
    }
    sockets.clear();
    if (!stopped) setTimeout(openUplink, retryMs);
    retryMs = Math.min(retryMs * 2, 15000); // offline or rate-limited: don't hammer the edge
  }

  function openUplink() {
    if (stopped) return;
    const ws = new WebSocket(uplinkUrl, {
      // No key = the free tier (REPO-MEMORY.md); the owner's key lifts its limits.
      headers: { ...(edgeKey ? { Authorization: `Bearer ${edgeKey}` } : {}), 'X-Tondavo-Secret': roomSecret }
    });
    uplink = ws;
    acksSeen = false; // the edge says again with its first frame (caps); an older edge never does
    lastSeen = Date.now();
    lastBuffered = 0;

    ws.addEventListener('open', () => {
      lastSeen = Date.now();
      retryMs = 1500;
      // Pairing stays open until pairUntil, across reconnects: resending the full window on every reconnect
      // reopened a window the terminal and page already showed as closed. Resent because the edge may have restarted.
      const left = Math.round((pairUntil - Date.now()) / 1000);
      if (left > 0) send({ t: 'pair', seconds: left });
      onStateChange('connected');
    });
    ws.addEventListener('message', (ev) => {
      lastSeen = Date.now();
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
      if (msg.t === 'http_req') startLocalRequest(msg);
      else if (msg.t === 'req_body') requests.get(msg.reqId)?.write(Buffer.from(msg.b64, 'base64'));
      else if (msg.t === 'req_end') requests.get(msg.reqId)?.end();
      else if (msg.t === 'caps') acksSeen = !!msg.acks; // the edge says up front that it confirms body chunks
      else if (msg.t === 'res_ack') {
        const flow = flows.get(msg.reqId);
        if (flow && --flow.inflight < WINDOW / 2 && flow.res.isPaused()) flow.res.resume();
      }
      else if (msg.t === 'abort') {
        requests.get(msg.reqId)?.destroy();
        requests.delete(msg.reqId);
      } else if (msg.t === 'ws_open') openLocalWs(msg.wsId, msg.path, msg.protocols);
      else if (msg.t === 'ws_msg') {
        const entry = sockets.get(msg.wsId);
        if (!entry) return;
        const payload = msg.bin ? Buffer.from(msg.data, 'base64') : msg.data;
        if (entry.ready) entry.ws.send(payload);
        else entry.queue.push(payload);
      } else if (msg.t === 'ws_close') {
        const entry = sockets.get(msg.wsId);
        if (entry) {
          sockets.delete(msg.wsId);
          try { entry.ws.close(); } catch (_) {}
        }
      }
    });
    ws.addEventListener('close', (ev) => {
      // 4000 = the edge gave this room to another tondavo with the same room.json; redialing would fight it forever.
      if (uplink === ws && ev.code === 4000) {
        stopped = true;
        onStateChange('replaced');
      }
      if (uplink === ws && ev.code === 4001) { // the edge ended this session (free tier: 8 h)
        stopped = true;
        onStateChange('expired');
      }
      drop(ws);
    });
    ws.addEventListener('error', () => {});
  }

  const liveness = setInterval(() => {
    if (!uplink) return;
    // A big response queued in the socket delays the pong; still draining means alive, not dead.
    if (uplink.bufferedAmount < lastBuffered) lastSeen = Date.now();
    lastBuffered = uplink.bufferedAmount;
    if (Date.now() - lastSeen > DEAD_MS) drop(uplink);
    else send({ t: 'ping' });
  }, PING_MS);

  // Pause a response until the uplink's send buffer drains (shortcut: polled, not event driven; 50 ms is plenty here).
  function waitForDrain(res) {
    res.pause();
    const t = setInterval(() => {
      if (!uplink || res.destroyed || uplink.bufferedAmount < MAX_BUFFERED / 4) {
        clearInterval(t);
        const flow = [...flows.values()].find((f) => f.res === res);
        if (!flow || flow.inflight < WINDOW) res.resume();
      }
    }, 50);
  }

  function startLocalRequest(msg) {
    const { reqId } = msg;
    let responded = false;
    const headers = { ...(msg.headers || {}) };
    headers.cookie = headers.cookie ? `${headers.cookie}; ${localAuth}` : localAuth;
    const req = http.request(
      { hostname: '127.0.0.1', port: localBridgePort, method: msg.method || 'GET', path: msg.path || '/', headers },
      (res) => {
        responded = true;
        const pairs = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          if (!HOP_BY_HOP.has(res.rawHeaders[i].toLowerCase())) pairs.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
        }
        send({ t: 'http_res', reqId, status: res.statusCode || 200, headers: pairs });
        const flow = { inflight: 0, res };
        flows.set(reqId, flow);
        res.on('data', (c) => {
          send({ t: 'res_body', reqId, b64: c.toString('base64') });
          if (acksSeen && ++flow.inflight >= WINDOW) res.pause(); // resumed by res_ack
          else if (uplink && uplink.bufferedAmount > MAX_BUFFERED) waitForDrain(res); // safety net, whatever the edge does
        });
        res.on('end', () => send({ t: 'res_end', reqId }));
        res.on('close', () => {
          if (flows.get(reqId) === flow) flows.delete(reqId);
          if (requests.get(reqId) !== req) return; // already aborted from the edge side
          requests.delete(reqId);
          if (!res.complete) send({ t: 'abort', reqId });
        });
      }
    );
    requests.set(reqId, req);

    req.on('error', (err) => {
      if (requests.get(reqId) !== req) return;
      requests.delete(reqId);
      if (responded) return send({ t: 'abort', reqId });
      send({ t: 'http_res', reqId, status: 502, headers: [['content-type', 'text/plain; charset=utf-8']] });
      send({ t: 'res_body', reqId, b64: Buffer.from(`Local bridge error: ${err.message}`).toString('base64') });
      send({ t: 'res_end', reqId });
    });

    if (!msg.body) req.end();
  }

  function openLocalWs(wsId, wsPath, protocols) {
    const ws = new WebSocket(`ws://127.0.0.1:${localBridgePort}${wsPath}`, {
      protocols: protocols && protocols.length ? protocols : undefined,
      headers: { Cookie: localAuth }
    });
    const entry = { ws, ready: false, queue: [] };
    sockets.set(wsId, entry);

    ws.addEventListener('open', () => {
      entry.ready = true;
      while (entry.queue.length > 0) ws.send(entry.queue.shift());
    });
    ws.addEventListener('message', async (ev) => {
      if (typeof ev.data === 'string') send({ t: 'ws_msg', wsId, data: ev.data, bin: false });
      else {
        const ab = ev.data instanceof ArrayBuffer ? ev.data : await ev.data.arrayBuffer();
        send({ t: 'ws_msg', wsId, data: Buffer.from(ab).toString('base64'), bin: true });
      }
    });
    ws.addEventListener('close', () => {
      if (sockets.get(wsId) !== entry) return;
      sockets.delete(wsId);
      send({ t: 'ws_close', wsId });
    });
    ws.addEventListener('error', () => {});
  }

  openUplink();

  return {
    openPairing() {
      pairUntil = Date.now() + pairSeconds * 1000;
      send({ t: 'pair', seconds: pairSeconds });
    },
    stop() {
      stopped = true;
      clearInterval(liveness);
      if (uplink) drop(uplink);
    }
  };
}

module.exports = { connectEdgeTunnel };
