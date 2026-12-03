'use strict';
// The start screen in a terminal: the QR with a live panel beside it, kept at the bottom while log lines scroll above.
// It folds away when a phone connects, which also takes the pairing secret off the screen.

const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const VERBS = [
  'polishing the lens', 'finding the camera app', 'charging to 1%', 'wiping off the fingerprints',
  'unlocking with Face ID', 'dismissing 3 notifications', 'checking under the couch', 'warming up Safari',
  'holding very still', 'squinting at pixels', 'turning the brightness up', 'ignoring the group chat'
];
const width = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, '')].length;

// QR lines with the side lines to their right when the terminal is wide enough, else the side lines below.
function layout(qrLines, side, cols) {
  const qrW = Math.max(...qrLines.map(width));
  const sideW = Math.max(0, ...side.map(width));
  if (cols < qrW + 3 + sideW) return [...qrLines, '', ...side.map((s) => '  ' + s)];
  const top = Math.max(0, Math.floor((qrLines.length - side.length) / 2));
  return qrLines.map((q, i) => {
    const s = side[i - top];
    return s === undefined ? q : q + ' '.repeat(qrW - width(q) + 3) + s;
  });
}

// side({ spin, verb, left }) returns the panel's lines; left is the pairing window's seconds remaining (or null).
function createPanel({ qr, side, pairSeconds = null, out = process.stdout, err = process.stderr }) {
  const realOut = out.write.bind(out);
  const realErr = err.write.bind(err);
  let lines = [];
  let live = false;
  let shown = false;
  let timer = null;
  let tick = 0;
  let closesAt = 0;

  const state = () => ({
    spin: SPIN[tick % SPIN.length],
    verb: VERBS[Math.floor(tick / 30) % VERBS.length], // a new one every 3 s
    left: pairSeconds == null ? null : Math.max(0, Math.round((closesAt - Date.now()) / 1000))
  });
  const render = () => layout(qr.split('\n'), side(state()), out.columns || 80);
  const clear = () => (lines.length ? `\x1b[${lines.length}A\r\x1b[J` : '');
  const draw = () => { lines = render(); return lines.join('\n') + '\n'; };

  // Rewrite only the rows that changed, in place: no flicker from redrawing the whole QR ten times a second.
  function refresh() {
    tick++;
    const next = render();
    if (next.length !== lines.length) { realOut(clear() + draw()); return; }
    let s = '';
    next.forEach((l, i) => {
      if (l !== lines[i]) s += `\x1b[${lines.length - i}A\r\x1b[2K${l}\x1b[${lines.length - i}B\r`;
    });
    lines = next;
    if (s) realOut(s);
  }

  // Log lines from anywhere (console.log, stderr) go above the panel.
  const above = (real) => (chunk, enc, cb) => {
    if (!live) return real(chunk, enc, cb);
    realOut(clear());
    lines = [];
    const r = real(chunk, enc, cb);
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    if (text && !text.endsWith('\n')) real('\n');
    realOut(draw());
    return r;
  };
  out.write = above(realOut);
  err.write = above(realErr);

  // Live only when the whole panel fits on screen, in height and width: moving the cursor above the top row,
  // or over lines the terminal wrapped, would garble it. Otherwise it is drawn once and log lines scroll past it.
  function paint() {
    clearInterval(timer);
    if (live) realOut(clear());
    const next = render();
    live = (out.rows || 0) >= next.length + 2 && (out.columns || 0) > Math.max(...next.map(width));
    lines = [];
    realOut(draw());
    if (!live) { lines = []; return; }
    timer = setInterval(refresh, 100);
    timer.unref();
  }
  const onResize = () => { if (live) paint(); };
  out.on('resize', onResize);

  return {
    show() {
      if (pairSeconds != null) closesAt = Date.now() + pairSeconds * 1000;
      shown = true;
      paint();
    },
    // Fold the QR away; `summary` lines stay printed in its place. (A panel that wasn't live stays in the scrollback.)
    hide(summary = []) {
      clearInterval(timer);
      if (live) realOut(clear());
      live = false;
      shown = false;
      lines = [];
      if (summary.length) realOut(summary.join('\n') + '\n');
    },
    get live() { return live; },
    get shown() { return shown; },
    stop() {
      clearInterval(timer);
      out.write = realOut;
      err.write = realErr;
      out.off('resize', onResize);
    }
  };
}

module.exports = { createPanel, layout, VERBS };
