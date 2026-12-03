'use strict';

// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1–6)
// Renders crisp black-on-white UTF-8 half-blocks so iPhone/Android cameras scan in dark or light terminals.

const VERSIONS = [
  null,
  { size: 21, total: 26, blocks: 1, dataPerBlock: 19, ecPerBlock: 7, align: [] },
  { size: 25, total: 44, blocks: 1, dataPerBlock: 34, ecPerBlock: 10, align: [6, 18] },
  { size: 29, total: 70, blocks: 1, dataPerBlock: 55, ecPerBlock: 15, align: [6, 22] },
  { size: 33, total: 100, blocks: 1, dataPerBlock: 80, ecPerBlock: 20, align: [6, 26] },
  { size: 37, total: 134, blocks: 1, dataPerBlock: 108, ecPerBlock: 26, align: [6, 30] },
  { size: 41, total: 172, blocks: 2, dataPerBlock: 68, ecPerBlock: 18, align: [6, 34] }
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function makeCodewords(bytes, spec) {
  const capacityBytes = spec.blocks * spec.dataPerBlock;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // Versions 1–9 use 8-bit character count for Byte mode
  for (const b of bytes) pushBits(b, 8);

  const maxBits = capacityBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(capacityBytes);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataWords[idx++] = v;
  }
  let padToggle = 0;
  while (idx < capacityBytes) {
    dataWords[idx++] = padToggle ? 0x11 : 0xec;
    padToggle ^= 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataWords.subarray(b * spec.dataPerBlock, (b + 1) * spec.dataPerBlock);
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
  }

  const out = [];
  for (let i = 0; i < spec.dataPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out.push(ecBlocks[b][i]);
  }
  return out;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r, _c) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function formatBits(maskId) {
  // ECC Level L = 0b01
  const data = (0b01 << 3) | maskId;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildMatrix(spec, codewords, maskId) {
  const n = spec.size;
  const grid = Array.from({ length: n }, () => new Uint8Array(n));
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    grid[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const placeFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(topR + dr, leftC + dc, inOuter && (onBorder || inCore));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, 0);
      setFunc(i, 8, 0);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, 0);
    if (i < 7) setFunc(n - 1 - i, 8, 0);
  }
  setFunc(n - 8, 8, 1);

  // Place data bits in 2-column upward/downward zig-zag
  const bitStream = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bitStream.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  const maskFn = MASKS[maskId];
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (!isFunc[r][c]) {
          const bit = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
          grid[r][c] = bit ^ (maskFn(r, c) ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }

  // Write actual format bits
  const fmt = formatBits(maskId);
  const topCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) grid[8][topCols[i]] = (fmt >>> (14 - i)) & 1;
  const leftRows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) grid[leftRows[i]][8] = (fmt >>> (6 - i)) & 1;
  for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = (fmt >>> (14 - i)) & 1;
  for (let i = 0; i < 8; i++) grid[8][n - 8 + i] = (fmt >>> (7 - i)) & 1;

  return grid;
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === grid[r - 1][c]) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  return score;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(text, 'utf8');
  let spec = null;
  for (let v = 1; v < VERSIONS.length; v++) {
    const cap = VERSIONS[v].blocks * VERSIONS[v].dataPerBlock - 2;
    if (bytes.length <= cap) {
      spec = VERSIONS[v];
      break;
    }
  }
  if (!spec) throw new Error(`QR text too long (${bytes.length} bytes; max 134)`);

  const codewords = makeCodewords(bytes, spec);
  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = buildMatrix(spec, codewords, m);
    const s = penaltyScore(g);
    if (s < bestScore) {
      bestScore = s;
      bestGrid = g;
    }
  }
  return bestGrid;
}

function renderQrTerminal(text, indent = '  ') {
  const grid = encodeQrMatrix(text);
  const n = grid.length;
  const q = 2; // 2-module quiet zone around QR
  const total = n + q * 2;
  const get = (r, c) => {
    const gr = r - q;
    const gc = c - q;
    if (gr < 0 || gc < 0 || gr >= n || gc >= n) return 0; // white quiet zone
    return grid[gr][gc];
  };

  // Explicit black-foreground (30) on bright-white-background (107) so both dark & light terminals scan reliably
  const STYLE = '\x1b[30;107m';
  const RESET = '\x1b[0m';
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let rowStr = indent + STYLE;
    for (let c = 0; c < total; c++) {
      const top = get(r, c);
      const bot = r + 1 < total ? get(r + 1, c) : 0;
      if (top && bot) rowStr += '█';
      else if (top && !bot) rowStr += '▀';
      else if (!top && bot) rowStr += '▄';
      else rowStr += ' ';
    }
    rowStr += RESET;
    lines.push(rowStr);
  }
  return lines.join('\n');
}

// The QR with lines of text to its right when the terminal is wide enough, else below it. Printed once: no cursor moves.
function besideQr(qr, side, cols) {
  const width = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, '')].length;
  const qrLines = qr.split('\n');
  const qrW = Math.max(...qrLines.map(width));
  const sideW = Math.max(0, ...side.map(width));
  if (cols < qrW + 3 + sideW) return [...side.map((s) => '  ' + s), '', ...qrLines].join('\n'); // QR last: still on screen in a short terminal
  const top = Math.max(0, Math.floor((qrLines.length - side.length) / 2));
  return qrLines.map((q, i) => (side[i - top] === undefined ? q : q + ' '.repeat(qrW - width(q) + 3) + side[i - top])).join('\n');
}

module.exports = { encodeQrMatrix, renderQrTerminal, besideQr };
