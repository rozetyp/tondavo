#!/usr/bin/env node
'use strict';

// Demo app for tondavo: "Meetups near you". Works on a laptop, breaks on an iPhone (see DEMO.md).
//   node demo/server.js [port]   (default 8200)
const fs = require('fs');
const http = require('http');
const path = require('path');

const port = Number(process.argv[2] || 8200);
const files = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js' };
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

// Times come back the way many backends print them: "YYYY-MM-DD HH:MM", no "T", no zone.
const events = [
  { title: 'Founders breakfast', place: 'Dubai Marina', at: '2026-12-05 08:30' },
  { title: 'AI builders meetup', place: 'DIFC Innovation Hub', at: '2026-12-06 18:30' },
  { title: 'Product design jam', place: 'Alserkal Avenue', at: '2026-12-09 19:00' },
  { title: 'Night run', place: 'Kite Beach', at: '2026-12-11 21:15' }
];

http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(events));
  }
  const file = files[url];
  if (!file) return res.writeHead(404), res.end();
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] });
  fs.createReadStream(path.join(__dirname, file)).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`demo app on http://127.0.0.1:${port}`));
