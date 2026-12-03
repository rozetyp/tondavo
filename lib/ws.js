'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsPeer extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = 1; // OPEN
    this._buf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._markClosed());
    socket.on('end', () => this._markClosed());
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this._markClosed();
    });
  }

  _markClosed() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  _onData(chunk) {
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this._buf.length < 4) return;
        len = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buf.length < 10) return;
        const big = this._buf.readBigUInt64BE(2);
        if (big > BigInt(32 * 1024 * 1024)) {
          this.close(1009, 'Frame too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (this._buf.length < offset + maskBytes + len) return;

      const payload = Buffer.from(this._buf.subarray(offset + maskBytes, offset + maskBytes + len));
      if (masked) {
        const m0 = this._buf[offset];
        const m1 = this._buf[offset + 1];
        const m2 = this._buf[offset + 2];
        const m3 = this._buf[offset + 3];
        const mask = [m0, m1, m2, m3];
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }
      this._buf = this._buf.subarray(offset + maskBytes + len);

      if (opcode === 0x8) {
        // Close
        if (this.readyState === 1) {
          try { this.socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch (_) {}
        }
        this.socket.end();
        this._markClosed();
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        if (this.readyState === 1) {
          try { this.socket.write(encodeFrame(0x0a, payload)); } catch (_) {}
        }
      } else if (opcode === 0x0a) {
        this.emit('pong', payload);
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._emitMessage(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0x0 && this._fragOpcode !== 0) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._emitMessage(op, full);
        }
      }
    }
  }

  _emitMessage(opcode, buf) {
    if (opcode === 0x1) {
      this.emit('message', buf.toString('utf8'), false);
    } else {
      this.emit('message', buf, true);
    }
  }

  send(data) {
    if (this.readyState !== 1) return false;
    try {
      if (typeof data === 'string') {
        this.socket.write(encodeFrame(0x1, Buffer.from(data, 'utf8')));
      } else {
        this.socket.write(encodeFrame(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data)));
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  ping() {
    if (this.readyState !== 1) return;
    try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch (_) {}
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 2;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch (_) {}
    this._markClosed();
  }
}

function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const peer = new WsPeer(socket);
  if (head && head.length > 0) peer._onData(head);
  return peer;
}

module.exports = { WsPeer, acceptWebSocket };
