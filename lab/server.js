#!/usr/bin/env node
'use strict';

// The lab app: one page with an element per capability, plus endpoints that succeed, fail and stall.
//   node lab/server.js [port]        (default 8123), then: tondavo 8123
const fs = require('fs');
const http = require('http');
const path = require('path');

const port = Number(process.argv[2] || 8123);
const page = path.join(__dirname, 'index.html');

http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/ok') return res.writeHead(200, { 'Content-Type': 'application/json' }), res.end('{"ok":true}');
  if (url === '/api/fail') return res.writeHead(500, { 'Content-Type': 'application/json' }), res.end('{"error":"failed on purpose"}');
  if (url === '/api/slow') return setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"slow":true}'); }, 5000);
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(page).pipe(res);
  }
  res.writeHead(404);
  res.end();
}).listen(port, '127.0.0.1', () => console.log(`tondavo lab on http://127.0.0.1:${port}`));
