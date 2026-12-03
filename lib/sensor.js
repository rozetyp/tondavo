'use strict';

function buildSensorScript(opts = {}) {
  return `(function(){
  var CAPTURE = ${opts.capture ? 'true' : 'false'};
  if (window.__TONDAVO_ACTIVE__) return;
  window.__TONDAVO_ACTIVE__ = true;

  var WS_URL = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/__tondavo/ws';
  var BEACON_URL = '/__tondavo/beacon';
  var deviceId = '';
  try {
    deviceId = sessionStorage.getItem('__tondavo_id') || '';
    if (!deviceId) {
      deviceId = Math.random().toString(36).slice(2, 8);
      sessionStorage.setItem('__tondavo_id', deviceId);
    }
  } catch (_) { deviceId = 'dev'; }

  var queue = [];
  var ws = null;
  var retryMs = 500;

  function describeEl(el) {
    if (!el || !el.tagName) return String(el);
    var s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.className && typeof el.className === 'string') {
      var cls = el.className.trim().split(/\\s+/).slice(0, 3).join('.');
      if (cls) s += '.' + cls;
    }
    return s;
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      var seg = describeEl(cur);
      parts.unshift(seg);
      if (cur.id) break;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function safeVal(v, depth) {
    if (depth === undefined) depth = 0;
    if (v === null || v === undefined) return v;
    var t = typeof v;
    if (t === 'string') return v.length > 1500 ? v.slice(0, 1500) + '…' : v;
    if (t === 'number' || t === 'boolean') return v;
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack || '' };
    if (typeof Element !== 'undefined' && v instanceof Element) return '<' + describeEl(v) + '>';
    if (v instanceof ArrayBuffer) return '[ArrayBuffer ' + v.byteLength + 'B]';
    if (ArrayBuffer.isView(v)) return '[' + v.constructor.name + ' ' + v.byteLength + 'B]';
    if (depth >= 3) return Object.prototype.toString.call(v);
    if (Array.isArray(v)) return v.slice(0, 25).map(function(x){ return safeVal(x, depth + 1); });
    if (t === 'object') {
      var out = {};
      var keys = Object.keys(v).slice(0, 30);
      for (var i = 0; i < keys.length; i++) {
        try { out[keys[i]] = safeVal(v[keys[i]], depth + 1); } catch (_) { out[keys[i]] = '[Thrown]'; }
      }
      return out;
    }
    return String(v);
  }

  function emit(type, payload, urgent) {
    var evt = Object.assign({
      ts: new Date().toISOString(),
      deviceId: deviceId,
      type: type,
      url: location.pathname + location.search,
      vw: window.innerWidth,
      vh: window.innerHeight
    }, payload || {});
    var json = JSON.stringify(evt);
    if (ws && ws.readyState === 1) {
      try { ws.send(json); return; } catch (_) {}
    }
    queue.push(json);
    if (queue.length > 100) queue.shift();
    if (urgent && navigator.sendBeacon) {
      try { navigator.sendBeacon(BEACON_URL, new Blob([json], { type: 'application/json' })); } catch (_) {}
    }
  }

  function connect() {
    try { ws = new WebSocket(WS_URL); } catch (_) { setTimeout(connect, retryMs); return; }
    ws.onopen = function() {
      retryMs = 500;
      emit('hello', {
        ua: navigator.userAgent,
        platform: navigator.platform || '',
        standalone: !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || !!navigator.standalone,
        secureContext: !!window.isSecureContext,
        hidden: !!document.hidden,
        dpr: window.devicePixelRatio || 1
      });
      while (queue.length > 0 && ws.readyState === 1) {
        ws.send(queue.shift());
      }
    };
    ws.onmessage = function(ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'reload') {
        try {
          sessionStorage.setItem('__tondavo_scroll', JSON.stringify({
            path: location.pathname,
            x: window.scrollX || 0,
            y: window.scrollY || 0
          }));
        } catch (_) {}
        location.reload();
      } else if (msg.type === 'rpc_eval') {
        // Frozen tabs (background, lock) get commands late; running one now would act after the agent gave up.
        if (msg.deadline && Date.now() > msg.deadline) emit('rpc_result', { id: msg.id, ok: false, error: 'arrived after the agent stopped waiting; not run' });
        else runEval(msg.id, msg.code);
      }
    };
    ws.onclose = function() {
      retryMs = Math.min(4000, Math.round(retryMs * 1.5));
      setTimeout(connect, retryMs);
    };
  }

  async function runEval(id, code) {
    try {
      var fn;
      try {
        fn = new Function('return (async () => (\\n' + code + '\\n))()');
      } catch (_) {
        fn = new Function('return (async () => {\\n' + code + '\\n})()');
      }
      var res = await fn();
      // Strings come back whole (the agent's JSON.stringify output); 512 KB stays under WebSocket message limits.
      var value = typeof res !== 'string' ? safeVal(res, 0) : res.length > 524288 ? res.slice(0, 524288) + '…[truncated at 512 KB]' : res;
      emit('rpc_result', { id: id, ok: true, value: value });
    } catch (err) {
      emit('rpc_result', { id: id, ok: false, error: err && (err.stack || err.message || String(err)) });
    }
  }

  function inspectNode(el) {
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    return {
      selector: cssPath(el),
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0,
      computed: {
        display: cs.display,
        position: cs.position,
        overflow: cs.overflow,
        zIndex: cs.zIndex,
        opacity: cs.opacity,
        pointerEvents: cs.pointerEvents
      },
      text: (el.innerText || el.textContent || '').trim().slice(0, 160),
      html: (el.outerHTML || '').slice(0, 400)
    };
  }

  window.__tondavoInspect = inspectNode; // used by "tondavo dom" through eval

  // 8. Screenshots ("tondavo shot"). Two sources, both tested on a real iPhone (2026-12-02):
  //  - live: a real frame of the whole screen (keyboard, browser bars) from getDisplayMedia. iOS only allows
  //    starting it from a tap, and a reload ends it, so it is opt-in (tondavo --capture) and starts on the
  //    user's first tap after each load.
  //  - snapshot: the page drawn by this browser's own engine (SVG foreignObject). No tap, works after reloads,
  //    but shows only the page: no keyboard or browser bars, and web fonts fall back to system fonts.
  var liveStream = null;
  if (CAPTURE && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
    var startCapture = function(e) {
      if (!e.isTrusted) return;
      window.removeEventListener('touchend', startCapture, true);
      window.removeEventListener('click', startCapture, true);
      navigator.mediaDevices.getDisplayMedia({ video: true }).then(function(s) {
        liveStream = s;
        s.getVideoTracks()[0].addEventListener('ended', function() { liveStream = null; emit('capture', { state: 'ended' }); });
        emit('capture', { state: 'live' });
      }, function(err) { emit('capture', { state: 'refused', error: err.name + ': ' + err.message }); });
    };
    window.addEventListener('touchend', startCapture, true);
    window.addEventListener('click', startCapture, true);
  }

  function liveFrame() {
    var v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.srcObject = liveStream;
    return v.play().then(function() { return new Promise(function(r) { setTimeout(r, 150); }); }).then(function() {
      var c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      v.srcObject = null;
      return c;
    });
  }

  function pageSnapshot() {
    var vw = innerWidth, vh = innerHeight, dpr = window.devicePixelRatio || 1;
    var src = document.documentElement, clone = src.cloneNode(true), scrolled = [];
    var a = [src].concat([].slice.call(src.querySelectorAll('*'))), b = [clone].concat([].slice.call(clone.querySelectorAll('*')));
    for (var i = 0; i < a.length; i++) {
      var el = a[i], cl = b[i];
      if (!cl || !cl.setAttribute) continue;
      var cs = getComputedStyle(el), css = '';
      for (var j = 0; j < cs.length; j++) css += cs[j] + ':' + cs.getPropertyValue(cs[j]) + ';';
      cl.setAttribute('style', css);
      if (el.tagName === 'TEXTAREA') cl.textContent = el.value;
      if (el.tagName === 'INPUT') cl.setAttribute('value', el.value);
      if (el.tagName === 'CANVAS') { try { cl.setAttribute('data-src', el.toDataURL()); } catch (_) {} }
      if (el !== src && el !== document.body && (el.scrollTop > 0 || el.scrollLeft > 0)) scrolled.push([cl, el.scrollTop, el.scrollLeft]);
    }
    // A copy is never scrolled, so a scrolled list (a chat) would show its top: shift its content by the same amount.
    scrolled.forEach(function(p) {
      var shift = document.createElement('div');
      shift.setAttribute('style', 'margin-top:' + (-p[1]) + 'px;margin-left:' + (-p[2]) + 'px;height:0;flex:none');
      p[0].insertBefore(shift, p[0].firstChild);
    });
    [].slice.call(clone.querySelectorAll('canvas[data-src]')).forEach(function(cv) {
      var img = document.createElement('img');
      img.src = cv.getAttribute('data-src'); img.setAttribute('style', cv.getAttribute('style'));
      cv.parentNode.replaceChild(img, cv);
    });
    [].slice.call(clone.querySelectorAll('script,noscript,link,style,meta,title,base,[data-tondavo-ui]')).forEach(function(n) { n.parentNode.removeChild(n); });
    var wrap = document.createElement('div');
    wrap.setAttribute('style', 'width:' + vw + 'px;height:' + vh + 'px;overflow:hidden;position:relative;background:' + getComputedStyle(document.body).backgroundColor);
    var inner = document.createElement('div');
    inner.setAttribute('style', 'position:absolute;left:' + (-scrollX) + 'px;top:' + (-scrollY) + 'px;width:' + src.scrollWidth + 'px');
    inner.appendChild(clone.querySelector('body') || clone);
    wrap.appendChild(inner);
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + vw + '" height="' + vh + '"><foreignObject width="100%" height="100%">' +
      new XMLSerializer().serializeToString(wrap) + '</foreignObject></svg>';
    return new Promise(function(resolve, reject) {
      var img = new Image();
      img.onload = function() {
        var c = document.createElement('canvas');
        c.width = Math.round(vw * dpr); c.height = Math.round(vh * dpr);
        var x = c.getContext('2d'); x.scale(dpr, dpr); x.drawImage(img, 0, 0);
        resolve(c);
      };
      img.onerror = function() { reject(new Error('snapshot could not be drawn')); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }

  // JPEG small enough for one eval reply (512 KB): lower quality, then halve the size, until it fits.
  function encode(c) {
    var q = [0.75, 0.55, 0.4], data = '';
    for (var i = 0; i < q.length; i++) { data = c.toDataURL('image/jpeg', q[i]); if (data.length < 480000) return data; }
    var h = document.createElement('canvas');
    h.width = Math.round(c.width / 2); h.height = Math.round(c.height / 2);
    h.getContext('2d').drawImage(c, 0, 0, h.width, h.height);
    return h.toDataURL('image/jpeg', 0.6);
  }

  // 9. Acting like a finger ("tondavo tap / type / swipe"). Events go to whatever is on top at that point,
  // so an invisible overlay eats a synthetic tap exactly like a real one. Scripted events are untrusted: apps
  // react to them, but iOS keeps the keyboard, permission prompts and screen capture for real taps.
  function pointAt(target) {
    if (typeof target === 'string') {
      var t = document.querySelector(target);
      if (!t) throw new Error('No element matches ' + target);
      t.scrollIntoView({ block: 'center', inline: 'center' });
      var r = t.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return { x: target[0], y: target[1] };
  }
  function fire(el, type, x, y) {
    var o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window };
    if (type.indexOf('touch') === 0) {
      if (typeof Touch === 'undefined' || typeof TouchEvent === 'undefined') return;
      var touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x + scrollX, pageY: y + scrollY });
      var list = type === 'touchend' ? [] : [touch];
      el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, composed: true, touches: list, targetTouches: list, changedTouches: [touch] }));
    } else if (type.indexOf('pointer') === 0) {
      el.dispatchEvent(new PointerEvent(type, Object.assign(o, { pointerId: 1, pointerType: 'touch', isPrimary: true })));
    } else {
      el.dispatchEvent(new MouseEvent(type, o));
    }
  }
  function sleepMs(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
  window.__tondavoAct = function(a) {
    var p = pointAt(a.target), el = document.elementFromPoint(p.x, p.y);
    if (!el) return Promise.reject(new Error('Nothing at ' + Math.round(p.x) + ',' + Math.round(p.y)));
    var hit = cssPath(el);
    if (a.type === 'tap' || a.type === 'longpress') {
      fire(el, 'pointerdown', p.x, p.y); fire(el, 'touchstart', p.x, p.y);
      return sleepMs(a.type === 'longpress' ? (a.ms || 700) : 60).then(function() {
        fire(el, 'pointerup', p.x, p.y); fire(el, 'touchend', p.x, p.y);
        fire(el, 'mousedown', p.x, p.y); fire(el, 'mouseup', p.x, p.y);
        if (el.focus) el.focus();
        if (typeof el.click === 'function') el.click(); else fire(el, 'click', p.x, p.y);
        return JSON.stringify({ did: a.type, at: [Math.round(p.x), Math.round(p.y)], hit: hit });
      });
    }
    if (a.type === 'swipe') {
      var q = pointAt(a.to), steps = 8, chain = Promise.resolve();
      fire(el, 'pointerdown', p.x, p.y); fire(el, 'touchstart', p.x, p.y);
      for (var i = 1; i <= steps; i++) (function(i) {
        chain = chain.then(function() {
          var x = p.x + (q.x - p.x) * i / steps, y = p.y + (q.y - p.y) * i / steps;
          fire(el, 'pointermove', x, y); fire(el, 'touchmove', x, y);
          return sleepMs(16);
        });
      })(i);
      return chain.then(function() {
        fire(el, 'pointerup', q.x, q.y); fire(el, 'touchend', q.x, q.y);
        return JSON.stringify({ did: 'swipe', from: [Math.round(p.x), Math.round(p.y)], to: [Math.round(q.x), Math.round(q.y)], hit: hit });
      });
    }
    if (a.type === 'type') {
      if (!('value' in el)) return Promise.reject(new Error(hit + ' is not a text field'));
      if (el.focus) el.focus();
      // The native setter, so frameworks that track input values (React) see the change.
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, a.text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return Promise.resolve(JSON.stringify({ did: 'type', hit: hit, value: el.value }));
    }
    if (a.type === 'keys') {
      // Key by key, so handlers on keydown (Enter to send) and beforeinput see what a keyboard would send.
      if (el.focus) el.focus();
      var field = 'value' in el ? el : null, chain2 = Promise.resolve();
      a.text.split('').forEach(function(ch) {
        chain2 = chain2.then(function() {
          var key = ch === '\\n' ? 'Enter' : ch;
          var o = { key: key, bubbles: true, cancelable: true };
          var go = el.dispatchEvent(new KeyboardEvent('keydown', o));
          if (go && key !== 'Enter' && field) {
            el.dispatchEvent(new InputEvent('beforeinput', { data: ch, inputType: 'insertText', bubbles: true, cancelable: true }));
            var pr = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(pr, 'value').set.call(el, el.value + ch);
            el.dispatchEvent(new InputEvent('input', { data: ch, inputType: 'insertText', bubbles: true }));
          }
          el.dispatchEvent(new KeyboardEvent('keyup', o));
          return sleepMs(15);
        });
      });
      return chain2.then(function() { return JSON.stringify({ did: 'keys', hit: hit, value: field ? field.value : null }); });
    }
    if (a.type === 'paste' || a.type === 'drop' || a.type === 'attach') {
      var dt = new DataTransfer();
      if (a.file) {
        var bytes = Uint8Array.from(atob(a.file.b64 || ''), function(c) { return c.charCodeAt(0); });
        dt.items.add(new File([bytes], a.file.name || 'file.bin', { type: a.file.type || 'application/octet-stream' }));
      }
      if (a.text) dt.setData('text/plain', a.text);
      if (a.type === 'paste') {
        var ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        if (!ev.clipboardData) Object.defineProperty(ev, 'clipboardData', { value: dt });
        el.dispatchEvent(ev);
      } else if (a.type === 'drop') {
        ['dragenter', 'dragover', 'drop'].forEach(function(t) {
          var d = new DragEvent(t, { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, dataTransfer: dt });
          if (!d.dataTransfer) Object.defineProperty(d, 'dataTransfer', { value: dt });
          el.dispatchEvent(d);
        });
      } else {
        if (el.type !== 'file') return Promise.reject(new Error(hit + ' is not a file input'));
        el.files = dt.files;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return Promise.resolve(JSON.stringify({ did: a.type, hit: hit, files: dt.files.length }));
    }
    if (a.type === 'pinch') {
      // Two fingers moving apart (scale > 1) or together; touch events plus Safari's gesture events.
      if (typeof Touch === 'undefined') return Promise.reject(new Error('This browser has no Touch events'));
      var sc = a.scale || 2, d0 = 40, steps2 = 8, chain3 = Promise.resolve();
      var mk = function(id, x, y) { return new Touch({ identifier: id, target: el, clientX: x, clientY: y, pageX: x + scrollX, pageY: y + scrollY }); };
      var send = function(t, d) {
        var ts = [mk(1, p.x - d, p.y), mk(2, p.x + d, p.y)];
        el.dispatchEvent(new TouchEvent(t, { bubbles: true, cancelable: true, touches: t === 'touchend' ? [] : ts, targetTouches: t === 'touchend' ? [] : ts, changedTouches: ts }));
      };
      var gesture = function(t, scale) {
        if (typeof GestureEvent === 'undefined') return;
        var g = document.createEvent('GestureEvent');
        if (g.initGestureEvent) { g.initGestureEvent(t, true, true, window, 0, 0, 0, p.x, p.y, false, false, false, false, el, scale, 0); el.dispatchEvent(g); }
      };
      send('touchstart', d0); gesture('gesturestart', 1);
      for (var k = 1; k <= steps2; k++) (function(k) {
        chain3 = chain3.then(function() {
          var f = 1 + (sc - 1) * k / steps2;
          send('touchmove', d0 * f); gesture('gesturechange', f);
          return sleepMs(16);
        });
      })(k);
      return chain3.then(function() {
        send('touchend', d0 * sc); gesture('gestureend', sc);
        return JSON.stringify({ did: 'pinch', hit: hit, scale: sc });
      });
    }
    return Promise.reject(new Error('Unknown action ' + a.type));
  };

  // 10. Simulating the phone's environment ("tondavo sim ..."): network, app switching, location, permissions,
  // and what the camera and microphone deliver. Everything is undone by "sim reset" or a reload.
  var simState = { net: null, origGUM: null, origGeo: null, hidden: null }; // net: 'offline' or a delay in ms, applied in the fetch hook (3.)
  function setHidden(h) {
    simState.hidden = h;
    Object.defineProperty(document, 'hidden', { configurable: true, get: function() { return h; } });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: function() { return h ? 'hidden' : 'visible'; } });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  function fakeMedia(kind, opt) {
    if (kind === 'camera') {
      var c = document.createElement('canvas'); c.width = 640; c.height = 480;
      var x = c.getContext('2d'), stream = c.captureStream(15), n = 0;
      var draw = function() {
        x.fillStyle = opt.color || '#1a6b5c'; x.fillRect(0, 0, 640, 480);
        x.fillStyle = '#fff'; x.font = 'bold 48px sans-serif'; x.fillText(opt.text || 'tondavo camera', 30, 260);
        x.font = '24px sans-serif'; x.fillText('frame ' + (n++), 30, 320);
        if (stream.getVideoTracks()[0].readyState === 'live') setTimeout(draw, 66);
      };
      draw();
      return stream;
    }
    var AC = window.AudioContext || window.webkitAudioContext, ctx = new AC();
    var dest = ctx.createMediaStreamDestination(), osc = ctx.createOscillator(), g = ctx.createGain();
    osc.frequency.value = opt.hz || 1000; g.gain.value = opt.gain || 0.5;
    osc.connect(g); g.connect(dest); osc.start();
    ctx.resume();
    dest.stream.__ctxState = function() { return ctx.state; };
    return dest.stream;
  }
  window.__tondavoSim = function(cmd, arg) {
    var md = navigator.mediaDevices;
    if (cmd === 'offline' || cmd === 'slow') {
      simState.net = cmd === 'slow' ? (Number(arg) || 3000) : 'offline';
      if (cmd === 'offline') {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: function() { return false; } });
        window.dispatchEvent(new Event('offline'));
      }
    } else if (cmd === 'online') {
      simState.net = null;
      delete navigator.onLine;
      window.dispatchEvent(new Event('online'));
    } else if (cmd === 'hidden' || cmd === 'visible') {
      setHidden(cmd === 'hidden');
    } else if (cmd === 'location') {
      var ll = String(arg || '25.2048,55.2708').split(',').map(Number);
      if (!simState.origGeo) simState.origGeo = { get: navigator.geolocation.getCurrentPosition, watch: navigator.geolocation.watchPosition };
      var pos = { coords: { latitude: ll[0], longitude: ll[1], accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() };
      navigator.geolocation.getCurrentPosition = function(ok) { setTimeout(function() { ok(pos); }, 50); };
      navigator.geolocation.watchPosition = function(ok) { setTimeout(function() { ok(pos); }, 50); return 1; };
    } else if (cmd === 'deny' || cmd === 'camera' || cmd === 'mic') {
      if (!simState.origGUM) simState.origGUM = md.getUserMedia.bind(md);
      md.getUserMedia = function(c) {
        var wants = c && c.video ? 'camera' : 'mic';
        if (cmd === 'deny' && (!arg || arg === wants)) return Promise.reject(new DOMException('Permission denied (tondavo sim)', 'NotAllowedError'));
        if (cmd === wants) return Promise.resolve(fakeMedia(wants, arg ? JSON.parse(arg) : {}));
        return simState.origGUM(c);
      };
    } else if (cmd === 'reset') {
      simState.net = null;
      delete navigator.onLine;
      if (simState.origGUM) md.getUserMedia = simState.origGUM;
      if (simState.origGeo) { navigator.geolocation.getCurrentPosition = simState.origGeo.get; navigator.geolocation.watchPosition = simState.origGeo.watch; }
      if (simState.hidden !== null) { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); simState.hidden = null; }
    } else {
      throw new Error('Unknown sim ' + cmd + ' (offline, online, slow <ms>, hidden, visible, location <lat,lon>, deny [camera|mic], camera <json>, mic <json>, reset)');
    }
    return JSON.stringify({ sim: cmd, arg: arg || null });
  };

  window.__tondavoShot = function() {
    var live = liveStream && liveStream.getVideoTracks()[0].readyState === 'live';
    return (live ? liveFrame() : pageSnapshot()).then(function(c) {
      return JSON.stringify({ kind: live ? 'live' : 'snapshot', capture: CAPTURE, width: c.width, height: c.height, url: location.href, data: encode(c) });
    });
  };

  // Keep the screen on while the page is open: an auto-locked iPhone freezes the page and the agent loses it.
  // iOS drops the lock when the page is hidden, so ask again when it comes back, and on a tap if Safari wants one.
  try { sessionStorage.removeItem('__tondavo_wait'); } catch (_) {} // the app loaded: reset the waiting page's backoff
  var wake = null, wakeSaid = ''; // report only changes: a refusal, then the lock after a tap
  function keepAwake() {
    if (!navigator.wakeLock || wake || document.visibilityState !== 'visible') return;
    wake = 'asking';
    navigator.wakeLock.request('screen').then(function(lock) {
      wake = lock;
      if (wakeSaid !== 'on') { wakeSaid = 'on'; emit('wake_lock', { on: true }); }
      lock.addEventListener('release', function() { wake = null; });
    }, function(err) {
      wake = null;
      if (wakeSaid !== 'off') { wakeSaid = 'off'; emit('wake_lock', { on: false, error: (err && err.name) || 'refused' }); }
    });
  }
  document.addEventListener('visibilitychange', keepAwake);
  // A touch counts as a user tap only when the finger lifts (pointerdown doesn't), and iOS needs a tap for the lock.
  ['touchend', 'pointerup', 'click'].forEach(function(t) { document.addEventListener(t, keepAwake, true); });
  keepAwake();

  // 1. Capture-phase error listener: catches SyntaxError in later scripts AND <script>/<img>/<link> 404/CORS failures
  window.addEventListener('error', function(e) {
    if (e.target && e.target !== window && e.target.tagName) {
      var t = e.target;
      var src = t.src || t.href || '';
      if (src && src.indexOf('__tondavo') !== -1) return;
      emit('asset_error', {
        tag: t.tagName.toLowerCase(),
        url: src,
        selector: cssPath(t)
      }, true);
      return;
    }
    emit('js_error', {
      message: e.message || 'Runtime error',
      source: e.filename || '',
      line: e.lineno || 0,
      col: e.colno || 0,
      stack: (e.error && e.error.stack) || ''
    }, true);
  }, true);

  window.addEventListener('unhandledrejection', function(e) {
    var r = e.reason;
    emit('promise_error', {
      message: r && (r.message || String(r)) || 'Unhandled rejection',
      stack: (r && r.stack) || ''
    }, true);
  });

  // 2. Console hook
  ['log', 'info', 'warn', 'error'].forEach(function(level) {
    var orig = console[level];
    if (!orig) return;
    console[level] = function() {
      var args = [];
      for (var i = 0; i < arguments.length; i++) args.push(safeVal(arguments[i], 0));
      emit('console', { level: level, args: args }, level === 'error');
      return orig.apply(console, arguments);
    };
  });

  // 3. Fetch error & >3.5s upload/request stall detector (catches iOS Safari raw ArrayBuffer body stalls)
  if (window.fetch) {
    var origFetch = window.fetch;
    window.fetch = function(input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('__tondavo') !== -1) return origFetch.apply(this, arguments);
      var method = (init && init.method) || (input && input.method) || 'GET';
      var body = init && init.body;
      var bodyKind = !body ? 'none' : (body instanceof ArrayBuffer ? 'ArrayBuffer(WebKit-stall-risk!)' : (body.constructor && body.constructor.name) || typeof body);
      var t0 = Date.now();
      var stallTimer = setTimeout(function() {
        emit('net_stall', { method: method, url: url, elapsedMs: Date.now() - t0, bodyKind: bodyKind }, true);
      }, 3500);

      var self = this, args = arguments;
      var sent = simState.net === 'offline' ? Promise.reject(new TypeError('Load failed (tondavo sim offline)'))
        : simState.net ? sleepMs(simState.net).then(function() { return origFetch.apply(self, args); })
        : origFetch.apply(self, args);
      return sent.then(function(res) {
        clearTimeout(stallTimer);
        if (res.status >= 400) {
          emit('net_error', { method: method, url: url, status: res.status, durationMs: Date.now() - t0 });
        }
        return res;
      }, function(err) {
        clearTimeout(stallTimer);
        emit('net_error', { method: method, url: url, status: 0, error: String(err && err.message || err), durationMs: Date.now() - t0 }, true);
        throw err;
      });
    };
  }

  // 4. WebAudio sampleRate mismatch & getUserMedia permission tracker
  var AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    var OrigAC = AC;
    var WrappedAC = function(opts) {
      var ctx = opts !== undefined ? new OrigAC(opts) : new OrigAC();
      var reqRate = opts && opts.sampleRate;
      emit('audio_ctx', {
        state: ctx.state,
        sampleRate: ctx.sampleRate,
        requestedSampleRate: reqRate || null,
        rateMismatch: !!(reqRate && reqRate !== ctx.sampleRate)
      });
      ctx.addEventListener('statechange', function() {
        emit('audio_ctx', { state: ctx.state, sampleRate: ctx.sampleRate });
      });
      return ctx;
    };
    WrappedAC.prototype = OrigAC.prototype;
    if (window.AudioContext) window.AudioContext = WrappedAC;
    if (window.webkitAudioContext) window.webkitAudioContext = WrappedAC;
  }

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    var origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function(constraints) {
      return origGUM(constraints).then(function(stream) {
        emit('media_ok', { tracks: stream.getTracks().map(function(t){ return t.kind + ':' + t.label; }) });
        return stream;
      }, function(err) {
        emit('media_denied', { name: err && err.name, message: err && err.message }, true);
        throw err;
      });
    };
  }

  // 5. Dead-Tap / Ghost-Overlay Detector + 3-Finger Tap "Point & Tell AI"
  var pickMode = false;
  var pickBanner = null;
  var lastTap = null;
  var lastTouchPrevented = false;

  function isInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'LABEL' || tag === 'SUMMARY') return true;
    if (el.getAttribute('role') === 'button' || el.hasAttribute('onclick') || el.tabIndex >= 0) return true;
    var cs = window.getComputedStyle(el);
    return cs.cursor === 'pointer';
  }

  function enterPickMode() {
    if (pickMode) return;
    pickMode = true;
    pickBanner = document.createElement('div');
    pickBanner.setAttribute('data-tondavo-ui', '1');
    pickBanner.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#0f172a;color:#f8fafc;padding:8px 14px;border-radius:999px;font:600 13px/1.2 -apple-system,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);display:flex;gap:10px;align-items:center;';
    pickBanner.innerHTML = '<span>Tap element to flag for AI</span><button type="button" style="background:#334155;color:#fff;border:0;border-radius:999px;padding:4px 10px;font:600 12px inherit;cursor:pointer;">Cancel</button>';
    pickBanner.querySelector('button').onclick = function(ev) {
      ev.stopPropagation();
      ev.preventDefault();
      exitPickMode();
    };
    document.documentElement.appendChild(pickBanner);
  }

  function exitPickMode() {
    pickMode = false;
    if (pickBanner && pickBanner.parentNode) pickBanner.parentNode.removeChild(pickBanner);
    pickBanner = null;
  }

  window.addEventListener('touchstart', function(e) {
    if (e.touches && e.touches.length === 3) {
      e.preventDefault();
      enterPickMode();
      return;
    }
    setTimeout(function() { lastTouchPrevented = !!e.defaultPrevented; }, 0);
  }, { passive: false, capture: false });

  window.addEventListener('pointerdown', function(e) {
    if (e.altKey && e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      var target = document.elementFromPoint(e.clientX, e.clientY);
      if (target) {
        var note = window.prompt('Note for AI coding agent about <' + describeEl(target) + '>:') || 'Inspect this element';
        emit('user_point', { note: note, element: inspectNode(target) }, true);
      }
      return;
    }
    if (pickMode) {
      if (e.target && e.target.closest && e.target.closest('[data-tondavo-ui]')) return;
      e.preventDefault();
      e.stopPropagation();
      exitPickMode();
      var picked = document.elementFromPoint(e.clientX, e.clientY);
      if (picked) {
        setTimeout(function() {
          var note = window.prompt('What looks wrong with <' + describeEl(picked) + '>?');
          if (note !== null) {
            emit('user_point', { note: note || 'Flagged on device', element: inspectNode(picked) }, true);
          }
        }, 30);
      }
      return;
    }

    var x = e.clientX, y = e.clientY;
    var stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)];
    var topEl = stack[0];
    if (!topEl) return;

    var interactiveSelf = null;
    var cur = topEl;
    while (cur && cur !== document.body) {
      if (isInteractive(cur)) { interactiveSelf = cur; break; }
      cur = cur.parentElement;
    }

    var underneathInteractive = null;
    if (!interactiveSelf) {
      for (var i = 1; i < stack.length; i++) {
        if (isInteractive(stack[i])) { underneathInteractive = stack[i]; break; }
      }
    }

    lastTap = {
      x: Math.round(x),
      y: Math.round(y),
      t: Date.now(),
      moved: false,
      clicked: false,
      topEl: topEl,
      interactiveSelf: interactiveSelf,
      underneathInteractive: underneathInteractive
    };

    setTimeout(function() {
      if (!lastTap || lastTap.moved || lastTap.clicked) return;
      if (underneathInteractive) {
        var topCs = window.getComputedStyle(topEl);
        emit('dead_tap', {
          reason: 'overlay_intercepted',
          x: lastTap.x,
          y: lastTap.y,
          interceptedBy: cssPath(topEl),
          overlayStyles: { zIndex: topCs.zIndex, opacity: topCs.opacity, position: topCs.position, pointerEvents: topCs.pointerEvents },
          intendedTarget: cssPath(underneathInteractive),
          intendedText: (underneathInteractive.innerText || '').trim().slice(0, 60)
        }, true);
      } else if (interactiveSelf && lastTouchPrevented) {
        emit('dead_tap', {
          reason: 'touchstart_prevented_click',
          x: lastTap.x,
          y: lastTap.y,
          intendedTarget: cssPath(interactiveSelf),
          intendedText: (interactiveSelf.innerText || '').trim().slice(0, 60)
        }, true);
      }
    }, 340);
  }, true);

  window.addEventListener('pointermove', function(e) {
    if (lastTap && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) > 12) {
      lastTap.moved = true;
    }
  }, true);

  window.addEventListener('click', function(e) {
    if (lastTap) lastTap.clicked = true;
    // 7. Activity trail: what the user does, so the agent can follow along. Never typed text.
    if (!e.isTrusted || !e.target || !e.target.closest || e.target.isContentEditable) return;
    if (e.target.closest('[data-tondavo-ui]')) return;
    var control = e.target.closest('a,button,select,label,summary,[role=button],[onclick]');
    var el = control || e.target.closest('input,textarea') || e.target;
    var text = control ? (control.innerText || control.getAttribute('aria-label') || '').trim().slice(0, 60) : '';
    emit('tap', { target: cssPath(el), text: text, x: Math.round(e.clientX), y: Math.round(e.clientY) });
  }, true);

  document.addEventListener('focusin', function(e) {
    var t = e.target;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) {
      emit('focus', { target: cssPath(t), inputType: t.type || t.tagName.toLowerCase() });
    }
  }, true);

  document.addEventListener('visibilitychange', function() {
    emit('visibility', { hidden: document.hidden });
  });

  var scrollTimer = null;
  window.addEventListener('scroll', function() {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(function() { emit('scroll', { y: Math.round(scrollY), max: Math.round(document.documentElement.scrollHeight - innerHeight) }); }, 500);
  }, { passive: true });

  // Single-page apps change pages without a load; report those too (only when the address really changes).
  var lastHref = location.href;
  function navChanged() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    emit('nav', { to: location.pathname + location.search + location.hash });
  }
  ['pushState', 'replaceState'].forEach(function(name) {
    var orig = history[name];
    history[name] = function() {
      var r = orig.apply(this, arguments);
      navChanged();
      return r;
    };
  });
  window.addEventListener('popstate', navChanged);

  // 6. Viewport / iOS Keyboard / Horizontal Overflow Bleed Detector
  var layoutTimer = null;
  var lastBleed = '';
  function checkLayout(trigger) {
    var docEl = document.documentElement;
    if (!docEl) return;
    var sw = docEl.scrollWidth;
    var iw = window.innerWidth;
    var vv = window.visualViewport;
    var expectedW = docEl.clientWidth; // layout width: pinch/auto-zoom changes innerWidth but is not overflow
    var bleedKey = sw > expectedW + 2 ? String(sw) : '';
    var changed = bleedKey !== lastBleed;
    lastBleed = bleedKey;
    if (bleedKey && (changed || trigger === 'load')) {
      var culprit = null;
      var maxRight = expectedW;
      var all = document.body ? document.body.querySelectorAll('*') : [];
      for (var i = 0; i < all.length && i < 600; i++) {
        var r = all[i].getBoundingClientRect();
        if (r.right > maxRight + 2) {
          maxRight = r.right;
          culprit = all[i];
        }
      }
      emit('layout_bleed', {
        trigger: trigger,
        scrollWidth: sw,
        expectedWidth: expectedW,
        overflowPx: Math.round(sw - expectedW),
        culprit: culprit ? cssPath(culprit) : 'unknown'
      });
    }
    if (trigger === 'visualViewport' && vv) {
      emit('viewport', {
        innerWidth: iw,
        innerHeight: window.innerHeight,
        visualHeight: Math.round(vv.height),
        keyboardApproxPx: Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
      });
    }
  }

  window.addEventListener('DOMContentLoaded', function() {
    try {
      var saved = JSON.parse(sessionStorage.getItem('__tondavo_scroll') || 'null');
      if (saved && saved.path === location.pathname) {
        window.scrollTo(saved.x, saved.y);
        sessionStorage.removeItem('__tondavo_scroll');
      }
    } catch (_) {}
    setTimeout(function(){ checkLayout('load'); }, 250);
  });

  // Content added after load (a tap opens a wide panel) can overflow too: re-check after the page changes,
  // and report only when the overflow appears or changes, so a busy page can't flood the log.
  var mutationTimer = null;
  if (window.MutationObserver) {
    new MutationObserver(function() {
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(function() { checkLayout('change'); }, 600);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function() {
      clearTimeout(layoutTimer);
      layoutTimer = setTimeout(function(){ checkLayout('visualViewport'); }, 180);
    });
  }

  connect();
})();`;
}

module.exports = { buildSensorScript };
